"""Експеримент 8. Централізований варіант (FastAPI + SQLite) проти блокчейну: затримка, пропускна здатність, еквівалентність, підміна.

Гіпотеза: централізована БД на порядки швидша за публічну мережу й помітно швидша за локальний вузол, але (а) не дає захисту від підміни
  історії адміністратором і (б) має ті самі бізнес-результати сценарію.
Метод: 1) той самий сценарій (паспорт → угода → 2 прогнози → фінансування → прийняття → звіт → підтвердження → виведення → відмова →
  виведення) RUNS разів через HTTP, час кожного кроку; 2) пропускна здатність запису POST /predictions при 10/50/100/200 клієнтах
  (5 повторів по SECONDS с, різні паспорти); 3) правила: набір перевірок відхилень/виплат за логікою контрактів; 4) підміна:
  адміністратор БД змінює старий прогноз напряму в SQLite — чи помітить це система.
Запуск: python lb4/scripts/exp08_centralized.py
"""
import asyncio, os, sqlite3, subprocess, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import httpx, numpy as np
from lb4.lib.common import ROOT, RUNTIME, environment_info, exp_dir, write_json
from lb4.lib.stack import Proc

PORT = int(os.environ.get("LB4_CENTRAL_PORT", 8200))
RUNS = int(os.environ.get("LB4_RUNS", 10))
LEVELS = [int(x) for x in os.environ.get("LB4_LEVELS", "10,50,100,200").split(",")]
REPEATS = int(os.environ.get("LB4_REPEATS", 5))
SECONDS = float(os.environ.get("LB4_SECONDS", 3))
BASE = f"http://127.0.0.1:{PORT}"
DBF = RUNTIME / "central.db"
RUNTIME.mkdir(parents=True, exist_ok=True)
for suffix in ("", "-wal", "-shm"):
    Path(str(DBF) + suffix).unlink(missing_ok=True)
out = exp_dir("exp08_centralized")
H = lambda u: {"X-User": u}
MODEL = "0x" + "ab" * 32
HASH = "0x" + "cd" * 32


def call(c, path, user, body=None, expect=200):
    t0 = time.perf_counter()
    r = c.post(BASE + path, json=body, headers=H(user)) if body is not None else c.post(BASE + path, headers=H(user))
    ms = (time.perf_counter() - t0) * 1000
    if r.status_code != expect:
        raise RuntimeError(f"{path}: очікувано {expect}, отримано {r.status_code} {r.text}")
    return ms, r.json()


def scenario(c, token, serial_cycle=100):
    steps = {}
    steps["mint"], _ = call(c, "/passports", "manufacturer", {"token": token, "owner": "owner", "serial": f"S{token}", "doc_hash": HASH, "doc_ref": "ref"})
    steps["createAgreement"], _ = call(c, "/agreements", "manufacturer", {"token": token, "payout": 1000, "tolerance": 5, "model": MODEL})
    steps["publishPrediction (без наряду)"], _ = call(c, "/predictions", "oracle", {"token": token, "cycle": 50, "remaining": 90, "model": MODEL, "input_hash": HASH, "input_ref": "r"})
    steps["publishPrediction (створює наряд)"], r = call(c, "/predictions", "oracle", {"token": token, "cycle": 100, "remaining": 15, "model": MODEL, "input_hash": HASH, "input_ref": "r"})
    oid = r["order"]
    steps["fundOrder"], _ = call(c, "/orders/fund", "owner", {"order": oid, "amount": 300})
    steps["acceptOrder"], _ = call(c, "/orders/accept", "contractor", {"order": oid})
    steps["markDone"], _ = call(c, "/orders/done", "contractor", {"order": oid, "report_hash": HASH, "report_ref": "rep"})
    steps["confirmWork"], _ = call(c, "/orders/confirm", "owner", {"order": oid})
    steps["withdraw (підрядник)"], w1 = call(c, "/withdraw", "contractor")
    steps["recordFailure"], f = call(c, "/failures", "oracle", {"token": token, "cycle": 115})
    steps["withdraw (гарантія)"], w2 = call(c, "/withdraw", "manufacturer")
    return steps, {"contractor_paid": w1["amount"], "warranty_reason": f["reason"], "warranty_paid_to_owner": False, "manufacturer_refund": w2["amount"]}


async def load(token_base, n, seconds, client):
    lat, errs, counter = [], 0, [token_base]
    stop = time.perf_counter() + seconds

    async def worker():
        nonlocal errs
        while time.perf_counter() < stop:
            counter[0] += 1
            token = counter[0]
            t0 = time.perf_counter()
            try:
                r = await client.post(BASE + "/passports", json={"token": token, "owner": "owner", "serial": "S", "doc_hash": HASH, "doc_ref": "r"}, headers=H("manufacturer"))
                r2 = await client.post(BASE + "/predictions", json={"token": token, "cycle": 1, "remaining": 90, "model": MODEL, "input_hash": HASH, "input_ref": "r"}, headers=H("oracle"))
                if r.status_code != 200 or r2.status_code != 200:
                    errs += 1
                else:
                    lat.append((time.perf_counter() - t0) * 1000)
            except Exception:
                errs += 1
    t0 = time.perf_counter()
    await asyncio.gather(*[worker() for _ in range(n)])
    el = time.perf_counter() - t0
    a = np.array(lat) if lat else np.array([np.nan])
    return {"concurrency": n, "pairs_ok": len(lat), "errors": errs, "tx_per_s": 2 * len(lat) / el, "p50": float(np.percentile(a, 50)), "p95": float(np.percentile(a, 95)), "p99": float(np.percentile(a, 99))}


def _up():
    try:
        return httpx.get(BASE + "/health", timeout=2).status_code == 200
    except httpx.HTTPError:
        return False


py = sys.executable
srv = Proc("central", [py, "-m", "uvicorn", "app:app", "--app-dir", "lb4/centralized", "--port", str(PORT), "--log-level", "warning"], {"CENTRAL_DB": str(DBF)}, lambda: _up())
try:
    srv.start(timeout=60)
    with httpx.Client(timeout=30) as c:
        runs = []
        for r in range(RUNS):
            steps, outcome = scenario(c, 1000 + r)
            runs.append({"run": r + 1, "steps": steps, "total_ms": sum(steps.values()), "outcome": outcome})
        print(f"сценарій: медіана {np.median([x['total_ms'] for x in runs]):.1f} мс (n={RUNS})", flush=True)

        # правила (за логікою контрактів): очікувані коди відповідей
        rules = []
        def rule(name, got, expected): rules.append({"rule": name, "expected": expected, "got": got, "pass": got == expected})
        T = 5000
        call(c, "/passports", "manufacturer", {"token": T, "owner": "owner", "serial": "R", "doc_hash": HASH, "doc_ref": "r"})
        rule("повторний паспорт відхиляється", c.post(BASE + "/passports", json={"token": T, "owner": "owner", "serial": "R", "doc_hash": HASH, "doc_ref": "r"}, headers=H("manufacturer")).status_code, 409)
        rule("угоду створює лише виробник паспорта", c.post(BASE + "/agreements", json={"token": T, "payout": 1, "tolerance": 1, "model": MODEL}, headers=H("owner")).status_code, 409)
        rule("прогноз приймає лише оракул", c.post(BASE + "/predictions", json={"token": T, "cycle": 1, "remaining": 50, "model": MODEL, "input_hash": HASH, "input_ref": "r"}, headers=H("owner")).status_code, 409)
        call(c, "/predictions", "oracle", {"token": T, "cycle": 10, "remaining": 50, "model": MODEL, "input_hash": HASH, "input_ref": "r"})
        rule("цикл прогнозу не може не зростати", c.post(BASE + "/predictions", json={"token": T, "cycle": 10, "remaining": 50, "model": MODEL, "input_hash": HASH, "input_ref": "r"}, headers=H("oracle")).status_code, 409)
        _, r20 = call(c, "/predictions", "oracle", {"token": T, "cycle": 11, "remaining": 20, "model": MODEL, "input_hash": HASH, "input_ref": "r"})
        rule("прогноз 20 (= порогу) створює наряд", r20["order"] is not None, True)
        _, r19 = call(c, "/predictions", "oracle", {"token": T, "cycle": 12, "remaining": 19, "model": MODEL, "input_hash": HASH, "input_ref": "r"})
        rule("другий наряд при відкритому не створюється", r19["order"], None)
        rule("фінансування чужим відхиляється", c.post(BASE + "/orders/fund", json={"order": r20["order"], "amount": 5}, headers=H("contractor")).status_code, 409)
        rule("відмова раніше за останній прогноз відхиляється", c.post(BASE + "/failures", json={"token": T, "cycle": 5}, headers=H("oracle")).status_code, 409)
        rule("виведення без балансу відхиляється", c.post(BASE + "/withdraw", headers=H("owner")).status_code, 409)
        # гарантійні випадки
        def warranty(token, model, fail_cycle, pred_model=MODEL):
            call(c, "/passports", "manufacturer", {"token": token, "owner": "owner", "serial": "W", "doc_hash": HASH, "doc_ref": "r"})
            call(c, "/agreements", "manufacturer", {"token": token, "payout": 10, "tolerance": 5, "model": MODEL})
            call(c, "/predictions", "oracle", {"token": token, "cycle": 100, "remaining": 50, "model": pred_model, "input_hash": HASH, "input_ref": "r"})
            return call(c, "/failures", "oracle", {"token": token, "cycle": fail_cycle})[1]["reason"]
        rule("відмова раніше прогнозу на понад допуск → виплата власнику", warranty(6001, MODEL, 130), "EarlierThanPrediction")
        rule("відмова в межах допуску → повернення виробнику", warranty(6002, MODEL, 148), "WithinTolerance")
        rule("інша версія моделі → виплата власнику", warranty(6003, MODEL, 150, "0x" + "ee" * 32), "ModelMismatch")
        # підміна адміністратором БД
        before = c.get(BASE + "/passports/1000/state").json()["predictions"][-1]["remaining"]
        con = sqlite3.connect(DBF); con.execute("UPDATE predictions SET remaining = 99 WHERE token = 1000 AND cycle = 100"); con.commit(); con.close()
        after = c.get(BASE + "/passports/1000/state").json()["predictions"][-1]["remaining"]
        tamper = {"remaining_before": before, "remaining_after_admin_edit": after, "system_detected_change": False,
                  "note": "У відповіді API немає хешу чи підпису, за яким клієнт міг би помітити зміну; у блокчейні запис прогнозу змінити не можна (події незмінні), а вхідні дані звіряються за хешем."}
        assert before != after
    # пропускна здатність
    results, tokenbase = [], 100000
    with httpx.Client(timeout=5) as warm:
        pass
    async def run_load():
        for n in LEVELS:
            async with httpx.AsyncClient(timeout=60, limits=httpx.Limits(max_connections=n + 5, max_keepalive_connections=n + 5)) as client:
                await load(tokenbase, min(n, 5), 0.5, client)
                for rep in range(REPEATS):
                    x = await load(tokenbase + (len(results) + 1) * 1_000_000, n, SECONDS, client)
                    x["repeat"] = rep + 1; results.append(x)
                sub = [x for x in results if x["concurrency"] == n]
                print(f"N={n:3d}: {np.median([x['tx_per_s'] for x in sub]):8.1f} записів/с, p95 {np.median([x['p95'] for x in sub]):7.1f} мс, помилок {sum(x['errors'] for x in sub)}", flush=True)
    asyncio.run(run_load())
    write_json(out / "raw.json", {"meta": {"runs": RUNS, "levels": LEVELS, "repeats": REPEATS, "seconds": SECONDS, "sqlite": {"journal_mode": "WAL", "synchronous": "FULL"}, **environment_info()},
                                  "scenarioRuns": runs, "rules": rules, "tamper": tamper, "load": results})
    print("правил пройдено:", sum(r["pass"] for r in rules), "з", len(rules))
finally:
    srv.stop()
