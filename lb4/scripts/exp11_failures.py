"""Експеримент 11. Поведінка при відмовах компонентів (ЛР 4, обов'язковий пункт).

Гіпотеза: оракул не публікує прогнозів з неповними даними і не створює дублікатів; після усунення відмови система сама
  повертається до роботи за час порядку інтервалу опитування оракула + час повторних спроб.
Метод: піднімається вся система (ланцюг, модель, імітатор, оракул, API). Для кожної відмови: (1) контрольна публікація; (2) відмова
  вноситься; (3) двигун «старіє» на 5 циклів, 10 с спостерігаємо: кількість нових прогнозів у ланцюзі й відповідь API; (4) відмову знімають і
  вимірюється час до публікації нового прогнозу (відновлення, MTTR); (5) перевірка: на кожен цикл рівно один прогноз.
Відмови: F1 сервіс моделі зупинено; F2 імітатор зупинено; F3 вузол ланцюга «заморожено» (призупинення процесу); F4 сховище недоступне;
  F5 оракул вбито (kill -9) і перезапущено; F6 контракт на паузі (транзакції відхиляються).
Запуск: python lb4/scripts/exp11_failures.py
"""
import os, signal, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import httpx, psutil
from lb4.lib.common import LOGS, ROOT, RUNTIME, StoreGuard, exp_dir, now_iso, write_json
from lb4.lib.stack import Stack, url

UNIT = 34
OBSERVE = float(os.environ.get("LB4_OBSERVE", 10))
RECOVER_TIMEOUT = float(os.environ.get("LB4_RECOVER_TIMEOUT", 60))
guard = StoreGuard().__enter__()
st = Stack(chain=True, model=True, simulator=True, oracle=True, api=True)
results = []
c = httpx.Client(timeout=20)
A, S = url("api"), url("sim")


def cycles():
    try:
        r = c.get(A + "/api/passports/1/predictions?fresh=" + str(int(time.time() * 1000)), timeout=5)
        return [e["cycle"] for e in r.json()] if r.status_code == 200 else None
    except httpx.HTTPError:
        return None


def advance(n=5):
    return c.post(S + f"/engines/{UNIT}/advance", json={"cycles": n}).status_code


def wait_new(prev_len, timeout):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            cy = cycles()
            if cy is not None and len(cy) > prev_len:
                return time.time() - t0, cy
        except httpx.HTTPError:
            pass
        time.sleep(0.5)
    return None, cycles()


def api_probe():
    try:
        r = c.get(A + f"/api/passports/1/decision?fresh={int(time.time()*1000)}", timeout=5)
        body = r.json()
        return f"HTTP {r.status_code}; " + (body.get("explanation", {}).get("reason") or body.get("error", {}).get("message") or "відповідь отримано")[:120]
    except Exception as e:
        return f"{type(e).__name__}"


def scenario(fid, name, inject, repair, expect):
    base = cycles() or []
    inject()
    advanced = advance() if fid != "F2" else "імітатор зупинено"
    time.sleep(OBSERVE)
    during = cycles()
    published_during = (len(during) - len(base)) if during is not None else "API недоступне (прогнози не прочитати)"
    probe = api_probe()
    repair()
    extra = {}
    prev = len(base) + (published_during if isinstance(published_during, int) else 0)
    t_next = None
    if fid == "F6":
        # цикл, відхилений контрактом на паузі, оракул пам'ятає як «rejected» до перезапуску; дивимось, чи повториться він сам і що буде на наступному циклі
        t_rec, after = wait_new(prev, 20)
        advance(); t_next, after = wait_new(prev, RECOVER_TIMEOUT)
        if t_next is None:
            # самостійно не відновився: перевіряємо причину в журналі оракула і чи лікується перезапуском
            logtxt = (LOGS / "oracle.log").read_text(encoding="utf-8", errors="replace")
            extra["nonce_errors_in_oracle_log"] = logtxt.count("Nonce too high")
            st.stop_one("oracle"); st.start_one("oracle")
            t_restart, after = wait_new(prev, RECOVER_TIMEOUT); extra["seconds_to_publish_after_oracle_restart"] = t_restart
    elif fid == "F2":
        # поки імітатор стояв, двигун не «старів»; після повернення зсуваємо його й чекаємо прогноз
        advance(); t_rec, after = wait_new(len(base), RECOVER_TIMEOUT)
    else:
        t_rec, after = wait_new(prev, RECOVER_TIMEOUT)
    dup = len(after) != len(set(after)) if after else None
    results.append({"id": fid, "failure": name, "published_during_failure": published_during, "api_during_failure": probe, "recovery_seconds": t_rec, "recovery_seconds_after_next_cycle": t_next,
                    "duplicates_in_chain": dup, "expected": expect, **extra, "predictions_total": len(after) if after else None})
    print(f"{fid} {name}: під час відмови нових прогнозів {published_during}; API: {probe}; відновлення {t_rec if t_rec is None else round(t_rec,1)} с; дублікати: {dup}", flush=True)


try:
    st.start(only=["chain"]); st.setup(units=[UNIT]); st.start(only=["model", "simulator", "oracle", "api"])
    c.post(A + "/api/simulator/34/reset")
    t, base = wait_new(0, 60)
    print("контрольна публікація:", None if t is None else round(t, 1), "с; прогнозів:", base)
    assert t is not None, "оракул не опублікував контрольний прогноз за 60 с (перевірте lb4/results/logs/oracle.log і stack-setup.log)"

    scenario("F1", "сервіс моделі зупинено", lambda: st.stop_one("model"), lambda: st.start_one("model"), "прогнозів немає, API повідомляє про недоступність моделі, відновлення автоматичне")
    scenario("F2", "імітатор зупинено", lambda: st.stop_one("simulator"), lambda: st.start_one("simulator"), "прогнозів немає; після повернення — публікація")
    frozen = []
    def freeze():
        for pid in st.procs["chain"].pids():
            p = psutil.Process(pid); p.suspend(); frozen.append(p)
    def thaw():
        for p in frozen:
            p.resume()
        frozen.clear()
    scenario("F3", "вузол ланцюга заморожено (призупинення процесу)", freeze, thaw, "прогнозів немає; після розморожування — публікація без дублікатів")
    store = ROOT / "offchain-storage"; hidden = ROOT / "offchain-storage.lb4-hidden"
    def break_store():
        if store.exists(): store.rename(hidden)
        store.write_text("not a directory")
    def fix_store():
        store.unlink(); 
        if hidden.exists(): hidden.rename(store)
    scenario("F4", "сховище недоступне (замість каталогу — файл)", break_store, fix_store, "прогноз не публікується без збереження вхідних даних; після полагодження — публікація")
    scenario("F5", "оракул вбито (kill -9) і перезапущено", lambda: st.stop_one("oracle"), lambda: st.start_one("oracle"), "після перезапуску публікує бракуючий прогноз, дублікатів немає (журнал)")
    def admin(action):
        st.hardhat("lb4/scripts/admin-action.ts", env={"LB4_ACTION": action})
    scenario("F6", "контракт MaintenanceOrders на паузі", lambda: admin("pause"), lambda: admin("unpause"), "транзакції відхиляються, оракул не засипає ланцюг повторами; після unpause — публікація")
    st_oracle = c.get(A + "/api/oracle/status").json()
    results.append({"id": "oracle_status", "journal": st_oracle})
finally:
    try:
        if (ROOT / "offchain-storage.lb4-hidden").exists():
            p = ROOT / "offchain-storage"
            if p.is_file(): p.unlink()
            (ROOT / "offchain-storage.lb4-hidden").rename(p)
    except OSError:
        pass
    for p in list(globals().get("frozen", [])):
        try: p.resume()
        except psutil.Error: pass
    st.stop(); guard.__exit__(None, None, None)
write_json(exp_dir("exp11_failures") / "raw.json", {"meta": {"observeSeconds": OBSERVE, "recoverTimeout": RECOVER_TIMEOUT, "finishedAt": now_iso()}, "results": results})
