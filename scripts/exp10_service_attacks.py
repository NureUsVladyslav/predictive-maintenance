"""Експеримент 10. Практичні атаки на off-chain частину: файл моделі, сервіс моделі, API, сховище.

Кожна атака — реальний запит або дія проти запущених процесів; результат записується як є.
Вердикти: «відбито» / «успішна» (атака вдалася) / «ЗНАХІДКА» (слабке місце проєкту).
Запуск: python lb4/scripts/exp10_service_attacks.py   (сам піднімає ланцюг, сервіс моделі, імітатор і API)
"""
import hashlib, json, os, shutil, sys, tempfile, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import httpx
from lb4.lib.common import ROOT, StoreGuard, exp_dir, write_json, now_iso
from lb4.lib.stack import Stack, url
from ml.inference import file_sha256, load_model

results = []
def add(id_, attack, attacker, expected, observed, verdict):
    results.append({"id": id_, "attack": attack, "attacker": attacker, "expected": expected, "observed": observed, "verdict": verdict})
    print(f"{id_} {verdict:10s} {attack} → {observed[:200]}", flush=True)

ART = ROOT / "ml" / "artifacts"
tmp = Path(tempfile.mkdtemp(prefix="lb4-atk-"))

# --- S1. Підміна файлу моделі: сервіс завантажує модель із перевіркою хешу з реєстру ---
rf = ART / "random_forest.joblib"
good = file_sha256(rf)
flipped = tmp / "rf_flipped.joblib"
data = bytearray(rf.read_bytes()); data[len(data) // 2] ^= 1; flipped.write_bytes(data)
other = ART / "baseline.joblib"
obs = {}
for name, path in [("1 байт змінено", flipped), ("інша справжня модель (baseline)", other), ("оригінал", rf)]:
    try:
        load_model(path, expected_sha256="0x" + good); obs[name] = "завантажено"
    except ValueError as e:
        obs[name] = "відхилено (хеш не збігся)"
    except Exception as e:
        obs[name] = f"помилка {type(e).__name__}"
ok = obs["1 байт змінено"].startswith("відхилено") and obs["інша справжня модель (baseline)"].startswith("відхилено") and obs["оригінал"] == "завантажено"
add("S1", "Підміна файлу моделі: 1 байт; інша справжня модель під хешем RF", "той, хто має доступ до файлової системи сервісу", "завантаження відхилено за SHA-256 з реєстру", "; ".join(f"{k}: {v}" for k, v in obs.items()), "відбито" if ok else "ЗНАХІДКА")

# --- S2. Шкідливий pickle у «моделі»: перевірка хешу спрацьовує до десеріалізації? ---
marker = tmp / "pwned.marker"
class _Payload:  # нешкідлива демонстрація: під час десеріалізації створює файл-маркер у тимчасовій теці
    def __reduce__(self):
        return (Path(marker).write_text, ("executed",))
import joblib
evil = tmp / "evil.joblib"; joblib.dump({"kind": "rf", "model": _Payload()}, evil)
try:
    load_model(evil, expected_sha256="0x" + good); guarded = "завантажено"
except ValueError:
    guarded = "відхилено до десеріалізації"
executed_guarded = marker.exists()
unguarded = None
try:
    joblib.load(evil)
except Exception:
    pass
executed_unguarded = marker.exists()
add("S2", "Файл «моделі» з виконуваним вмістом (pickle): завантаження з перевіркою хешу і без неї", "той, хто може підкласти файл", "з перевіркою хешу код не виконується",
    f"з перевіркою хешу: {guarded}, код виконався: {executed_guarded}; прямий joblib.load без перевірки: код виконався: {executed_unguarded}",
    "відбито" if (guarded.startswith("відхилено") and not executed_guarded) else "ЗНАХІДКА")
marker.unlink(missing_ok=True)

guard = StoreGuard().__enter__()
st = Stack(chain=True, model=True, simulator=True, api=True)
try:
    st.start(only=["chain"]); st.setup(units=[34]); st.start(only=["model", "simulator", "api"])
    M, A = url("model"), url("api")
    with httpx.Client(timeout=30) as c:
        rd = c.get(url("sim") + "/engines/34/readings").json()
        rows = rd if isinstance(rd, list) else rd.get("rows", rd.get("readings"))
        base = {"engine_id": 34, "rows": rows, "explain": False}
        def post(body, **kw): return c.post(M + "/predict", json=body, **kw)
        # --- S3. Сміттєві й аномальні входи сервісу моделі ---
        cases = {}
        r = post(base); cases["нормальний вхід"] = r.status_code
        spike = json.loads(json.dumps(base)); spike["rows"][-1]["s11"] = spike["rows"][-1]["s11"] * 1000; cases["датчик у 1000× більше норми"] = post(spike).status_code
        nan = json.loads(json.dumps(base)); nan["rows"][-1]["s2"] = "NaN"; cases["NaN у датчику (рядком)"] = post(nan).status_code
        dup = json.loads(json.dumps(base)); dup["rows"].append(dict(dup["rows"][-1])); cases["повтор номера циклу"] = post(dup).status_code
        big = {"engine_id": 34, "rows": (rows * 40)[:1001], "explain": False}; cases["1001 рядок (ліміт 1000)"] = post(big).status_code
        cases["порожній список рядків"] = post({"engine_id": 34, "rows": [], "explain": False}).status_code
        cases["engine_id = -5"] = post({**base, "engine_id": -5}).status_code
        cases["не JSON"] = c.post(M + "/predict", content=b"not json", headers={"content-type": "application/json"}).status_code
        cases["немає поля rows"] = post({"engine_id": 1}).status_code
        miss = json.loads(json.dumps(base)); del miss["rows"][-1]["s7"]; cases["пропущено датчик s7"] = post(miss).status_code
        bad = [k for k, v in cases.items() if k != "нормальний вхід" and not (400 <= v < 500)]
        add("S3", "Аномальні й некоректні входи сервісу моделі (10 варіантів)", "будь-який клієнт сервісу моделі", "нормальний вхід 200; усі інші 4xx, без 5xx",
            ", ".join(f"{k}: {v}" for k, v in cases.items()), "відбито" if not bad and cases["нормальний вхід"] == 200 else "ЗНАХІДКА")
        # --- S4. Фазінг API ---
        probes = {"tokenId=abc": ("GET", "/api/passports/abc"), "tokenId=-1": ("GET", "/api/passports/-1"), "tokenId=2^80": ("GET", f"/api/passports/{2**80}"),
                  "tokenId=1e999": ("GET", "/api/passports/1e999"), "SQL-подібний рядок": ("GET", "/api/passports/1%27%20OR%201=1--"), "path traversal у CID": ("GET", "/api/files/..%2f..%2f..%2fetc%2fpasswd"),
                  "невідомий маршрут": ("GET", "/api/admin"), "невірний метод": ("DELETE", "/api/passports/1"), "fresh=рядок": ("GET", "/api/passports?fresh=abc"),
                  "неіснуючий паспорт": ("GET", "/api/passports/999999"), "CID задовгий": ("GET", "/api/files/" + "a" * 500)}
        codes = {}
        for k, (m, p) in probes.items():
            codes[k] = c.request(m, A + p).status_code
        r = c.post(A + "/api/passports", content=b"{not json", headers={"content-type": "application/json"}); codes["пошкоджений JSON"] = r.status_code
        r = c.post(A + "/api/passports", json={"tokenId": "1; DROP TABLE", "unit": 1, "serial": "x", "extra": 1}); codes["невірні типи + зайве поле"] = r.status_code
        five = {k: v for k, v in codes.items() if v >= 500}
        add("S4", "Фазінг API (13 запитів: невірні ідентифікатори, обхід шляхів, пошкоджений JSON, зайві поля)", "анонімний клієнт", "4xx, без 5xx і без витоку файлів",
            ", ".join(f"{k}: {v}" for k, v in codes.items()), "відбито" if not five else "ЗНАХІДКА")
        # --- S5. Анонімні операції, що змінюють стан ---
        before = c.get(url("sim") + "/engines/34").json()
        anon = c.post(A + "/api/simulator/34/advance", json={"cycles": 7}); after = c.get(url("sim") + "/engines/34").json()
        cyc = lambda e: e.get("current_cycle")
        add("S5", "Зміна стану без автентифікації: зсув двигуна через API (без токена/ключа)", "будь-хто, хто бачить порт API", "401/403",
            f"HTTP {anon.status_code}; цикл двигуна {cyc(before)} → {cyc(after)}", "ЗНАХІДКА" if anon.status_code == 200 and cyc(after) != cyc(before) else "відбито")
        # --- S6. Завантаження файлів: ліміти ---
        sizes = {}
        r = c.post(A + "/api/files", content=b"x" * (1024 * 1024), headers={"content-type": "application/octet-stream"}); sizes["1 МБ"] = r.status_code
        try:
            r = c.post(A + "/api/files", content=b"y" * (6 * 1024 * 1024), headers={"content-type": "application/octet-stream"}); sizes["6 МБ (ліміт 5)"] = r.status_code
        except httpx.TransportError as ex:  # сервер може обірвати з'єднання, не дочекавшись кінця тіла (на Windows — WinError 10053)
            sizes["6 МБ (ліміт 5)"] = f"з'єднання розірвано сервером ({type(ex).__name__})"
        big = sizes["6 МБ (ліміт 5)"]
        big_note = ("відхилено кодом 5xx замість 413" if isinstance(big, int) and big >= 500 else
                    "відхилено з правильним кодом 413" if big == 413 else
                    "відхилено розривом з'єднання, клієнт не отримав коду" if isinstance(big, str) else "")
        ok_n = 0
        t0 = time.perf_counter()
        for i in range(50):
            rr = c.post(A + "/api/files", content=os.urandom(256 * 1024), headers={"content-type": "application/octet-stream"})
            ok_n += rr.status_code == 200
        add("S6", "Зловживання сховищем: анонімне завантаження 50 × 256 КБ поспіль і один файл 6 МБ", "анонімний клієнт", "ліміт розміру й обмеження частоти",
            f"1 МБ: {sizes['1 МБ']}; 6 МБ: {big} ({big_note}); прийнято {ok_n}/50 завантажень за {time.perf_counter()-t0:.1f} с, без обмеження частоти (≈ {ok_n*0.25:.1f} МБ записано)",
            "ЗНАХІДКА" if ok_n == 50 else "відбито")
        # --- S7. CORS ---
        r = c.get(A + "/api/passports", headers={"Origin": "https://evil.example"})
        acao = r.headers.get("access-control-allow-origin")
        add("S7", "Запит із чужого сайту (заголовок Origin: https://evil.example)", "сторінка стороннього сайту в браузері користувача", "доступ лише з довіреного джерела",
            f"Access-Control-Allow-Origin: {acao}", "ЗНАХІДКА" if acao in ("*", "https://evil.example") else "відбито")
        # --- S8. Підміна файлу документації у сховищі: чи виявляє /verify ---
        v0 = c.post(A + "/api/passports/1/verify").json()
        docs = [x for x in v0.get("checks", []) if x["id"] == "passport_doc"]
        store_dir = ROOT / "offchain-storage"
        if docs and docs[0]["ok"]:
            cid = c.get(A + "/api/passports/1").json().get("docCid") or None
            # знайти файл за його хешем
            target = None
            for f in store_dir.glob("local-*"):
                if "0x" + hashlib.sha256(f.read_bytes()).hexdigest() == docs[0]["expected"].lower():
                    target = f; break
            orig = target.read_bytes()
            target.write_bytes(orig[:-1] + bytes([orig[-1] ^ 1]))
            try:
                v1 = c.post(A + "/api/passports/1/verify").json()
            finally:
                target.write_bytes(orig)
            v2 = c.post(A + "/api/passports/1/verify").json()
            d1 = [x for x in v1["checks"] if x["id"] == "passport_doc"][0]
            add("S8", "Підміна (1 біт) документації паспорта у сховищі; перевірка цілісності через API", "той, хто має доступ до сховища", "verify.ok=false для документа; після відновлення true",
                f"до підміни ok={v0['ok']}; після підміни документ ok={d1['ok']}, загальний ok={v1['ok']}; після відновлення ok={v2['ok']}", "відбито" if (not d1["ok"] and not v1["ok"] and v2["ok"]) else "ЗНАХІДКА")
        else:
            add("S8", "Підміна документації у сховищі", "—", "—", f"передумову не виконано: відповідь verify = {str(v0)[:200]}", "ЗНАХІДКА")
finally:
    st.stop()
    guard.__exit__(None, None, None)
    shutil.rmtree(tmp, ignore_errors=True)
out = exp_dir("exp10_service_attacks")
write_json(out / "raw.json", {"meta": {"finishedAt": now_iso()}, "results": results})
from collections import Counter
print(Counter(r["verdict"] for r in results))
