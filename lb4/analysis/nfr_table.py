"""Таблиця нефункціональних вимог ЛР 1 (NFR-1…NFR-7): цільове, досягнуте, виконано, пояснення. Числа беруться з raw/summary файлів."""
import json
import re
from datetime import datetime
from common_plot import *
from lb4.lib.common import RESULTS, ROOT

def J(*p): return json.loads((RESULTS.joinpath(*p)).read_text(encoding="utf-8"))
def maybe(*p):
    f = RESULTS.joinpath(*p); return json.loads(f.read_text(encoding="utf-8")) if f.exists() else None

# NFR-2: максимум газу за всіма точками exp02 для кожної функції запису
def gas_max(net):
    d = J("exp02_gas_scaling", net, "raw.json"); out = {}
    for name, ser in d["series"].items():
        if name.startswith("view_") or name.endswith("_kinds"): continue
        fn = name.split("_vs_")[0]
        out[fn] = max(out.get(fn, 0), max(float(p["gas"]) for p in ser["points"]))
    return out
g_def, g_ams = gas_max("inprocess-default"), gas_max("inprocess-amsterdam")
def worst_other(g): return max(((k, v) for k, v in g.items() if not k.startswith("mintPassport")), key=lambda kv: kv[1])
mint_d, mint_a = g_def["mintPassport"], g_ams["mintPassport"]
wo_d, wo_a = worst_other(g_def), worst_other(g_ams)
nfr2_ok_d = mint_d <= 300_000 and wo_d[1] <= 200_000
nfr2_ok_a = mint_a <= 300_000 and wo_a[1] <= 200_000
e5 = J("exp05_model_comparison", "summary.json")
rf, ls, bl = e5["models"]["rf"], e5["models"]["lstm"], e5["models"]["baseline"]
e4 = J("exp04_e2e_breakdown", "summary.json")
oracle_phases = [e4["phases"][k] for k in e4["phases"] if k.startswith(("2 ", "4 ", "11 "))]
p95_oracle = max(p["p95"] for p in oracle_phases)
model_ms = e4["topOperations"].get("model:predict", {}).get("p95")
e9 = {r["id"]: r for r in J("exp09_attacks", "raw.json")["results"]}
e3 = J("exp03_load", "summary.json")
local = maybe("exp01_latency", "localhost", "summary.json")
sepolia = maybe("exp01_latency", "sepolia", "summary.json")
def load_p95(target):
    lv = e3.get(target) or {}
    if not lv: return None, None
    n = max(lv, key=int); return int(n), lv[n]["p95_ms"]
n_pred, p95_pred = load_p95("model_predict"); n_expl, p95_expl = load_p95("model_predict_explain")
def first_over(target, limit_ms):
    lv = e3.get(target) or {}
    over = [int(n) for n in lv if lv[n]["p95_ms"] > limit_ms]
    return min(over) if over else None
over_pred, over_expl = first_over("model_predict", 5000), first_over("model_predict_explain", 5000)
single_ok = p95_oracle <= 90000 and model_ms is not None and model_ms <= 5000
nfr6_verdict = ("так для одного потоку" if single_ok else "ні") + (f"; під навантаженням p95 розрахунку моделі > 5 с уже від {over_pred} паралельних клієнтів" if over_pred else "; під навантаженням (до " + str(n_pred) + " клієнтів) p95 розрахунку моделі ≤ 5 с") + (f", з поясненням — від {over_expl}" if over_expl else "") + "; Sepolia не перевірено"

def read_report(*names):
    """Найновіший із наявних файлів звіту (reports/<ім'я> або <ім'я> у корені); None, якщо файлів немає. Знімає службові коди кольору й розпізнає UTF-16."""
    found = [f for f in (p for n in names for p in (ROOT / "reports" / n, ROOT / n)) if f.exists()]
    if not found:
        return None, None
    f = max(found, key=lambda x: x.stat().st_mtime)
    raw = f.read_bytes()
    text = raw.decode("utf-16") if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else raw.decode("utf-8", errors="replace")
    return re.sub(r"\x1b\[[0-9;]*m", "", text), datetime.fromtimestamp(f.stat().st_mtime).strftime("%d.%m.%Y")

# NFR-5: покриття й кількість тестів із виводу `npm run coverage` (роздільники таблиці можуть бути зіпсовані кодуванням консолі, тому \D)
cov_text, cov_date = read_report("coverage.txt")
cov = None
if cov_text:
    files_cov = re.findall(r"(contracts[\\/][\w\\/]+\.sol)\D{1,60}?(\d+\.\d+)\D{1,60}?(\d+\.\d+)", cov_text)
    total_cov = re.search(r"Total\D{1,60}?(\d+\.\d+)\D{1,60}?(\d+\.\d+)", cov_text)
    passing = re.search(r"(\d+) passing", cov_text)
    own = [(n, float(a), float(b)) for n, a, b in files_cov if "mocks" not in n]
    if own and total_cov:
        cov = {"min_line": min(a for _, a, _ in own), "min_stmt": min(b for _, _, b in own), "n_files": len(own),
               "total_line": float(total_cov.group(1)), "passing": int(passing.group(1)) if passing else None}

# NFR-4: підсумок Slither із reports/slither-report.txt (його створює `npm run slither`)
sl_text, sl_date = read_report("slither-report.txt")
sl = None
if sl_text:
    totals = re.search(r"власних контрактах: (\d+); у всіх файлах[^:]*: (\d+)", sl_text)
    summary_line = sl_text.split("Підсумок за рівнем:")[-1] if "Підсумок за рівнем:" in sl_text else ""
    counts = {k: int(v) for k, v in re.findall(r"(High|Medium|Low|Informational|Optimization): (\d+)", summary_line)}
    if totals and int(totals.group(2)) > 0:
        sl = {"own": int(totals.group(1)), "all": int(totals.group(2)), "counts": counts,
              "medium": re.findall(r"\[Medium / \w+\] ([\w-]+)\s+\((contracts/\w+\.sol)", sl_text)}
    else:
        sl = "invalid"
role_ids = ["A1", "A5", "A8"]
role_txt = ", ".join(f"{i}: {e9[i]['verdict']}" for i in role_ids if i in e9)
role_ok = all(e9[i]["verdict"] == "відбито" for i in role_ids if i in e9)
loc_txt = (f"Локально: медіана {local['publishPrediction']['totalMs']['median']:.1f} мс, p95 {local['publishPrediction']['totalMs']['p95']:.1f} мс — це не відповідь на NFR-1, бо локальний вузол мінить блок миттєво" if local else "не виміряно")
rows = [
    ("NFR-1", "Підтвердження транзакції в Sepolia: медіана ≤ 15 с, p95 ≤ 60 с, 100 транзакцій",
     (f"Sepolia: медіана {sepolia['publishPrediction']['totalMs']['median']/1000:.1f} с, p95 {sepolia['publishPrediction']['totalMs']['p95']/1000:.1f} с" if sepolia else "НЕ ВИМІРЯНО в Sepolia (немає результатів exp01 для sepolia). " + loc_txt),
     "так" if sepolia and sepolia['publishPrediction']['totalMs']['median'] <= 15000 and sepolia['publishPrediction']['totalMs']['p95'] <= 60000 else ("ні" if sepolia else "не перевірено"),
     "Вимірюється: python lb4/run_all.py --only exp01 --sepolia (100 транзакцій)."),
    ("NFR-2", "Випуск паспорта ≤ 300 000 газу, інша функція запису ≤ 200 000",
     f"Osaka (локально): паспорт ≤ {mint_d:,.0f}, найдорожча інша — {wo_d[0]} {wo_d[1]:,.0f}. Amsterdam: паспорт ≤ {mint_a:,.0f}, найдорожча інша — {wo_a[0]} {wo_a[1]:,.0f}".replace(",", " "),
     "так (Osaka) / ні (Amsterdam)" if nfr2_ok_d and not nfr2_ok_a else ("так" if nfr2_ok_d and nfr2_ok_a else ("ні (Osaka) / так (Amsterdam)" if nfr2_ok_a else "ні")),
     "Максимум за всіма точками експерименту 2 (довжина CID до 2048 байт, багато записів). Sepolia працює за правилами Amsterdam (див. ЛР 2), тому вирішальні значення Amsterdam."),
    ("NFR-3", "RMSE моделі нижчий за базовий щонайменше на 10 %, Score не гірший",
     f"RF: RMSE {rf['rmse']['mean']:.2f}±{rf['rmse']['std']:.2f} проти {bl['rmse']['mean']:.2f} (−{100*e5['gain_vs_baseline']['rf']:.1f} %), Score {rf['nasa_score']['mean']:.0f} проти {bl['nasa_score']['mean']:.0f}; LSTM: {ls['rmse']['mean']:.2f}±{ls['rmse']['std']:.2f} (−{100*e5['gain_vs_baseline']['lstm']:.1f} %), Score {ls['nasa_score']['mean']:.0f}",
     "так" if min(e5['gain_vs_baseline']['rf'], e5['gain_vs_baseline']['lstm']) >= 0.10 else "ні (не для обох моделей)",
     "Статистична значущість (парний bootstrap за двигунами, тест Вілкоксона) — у exp05_model_comparison/summary.md. Продакшн-модель — RF."),
    ("NFR-4", "100 % викликів без потрібної ролі відхиляються; Slither без проблем високої/середньої критичності",
     (f"Практичні атаки exp09 на ролі: {role_txt}. " + (
         f"Slither ({sl_date}, власні контракти, усього висновків {sl['own']}): високих {sl['counts'].get('High', 0)}, середніх {sl['counts'].get('Medium', 0)}"
         + (" (" + "; ".join(f"{c} у {f.split('/')[-1]}" for c, f in sl['medium']) + ")" if sl['medium'] else "")
         + f", низьких {sl['counts'].get('Low', 0)}, інформаційних {sl['counts'].get('Informational', 0)}"
         if isinstance(sl, dict) else
         ("Slither: звіт є, але в ньому 0 висновків у всіх файлах — запуск не відбувся, перевірте reports/slither-raw.json (поле error)" if sl == "invalid" else "Slither у ЛР 4 не запускався"))),
     ("так (за перевіреними спробами); Slither: високих немає" + (f", середніх {sl['counts'].get('Medium', 0)} потребують розбору (див. звіт)" if sl['counts'].get('Medium', 0) else ", середніх немає")
      if role_ok and isinstance(sl, dict) and sl['counts'].get('High', 0) == 0 else
      ("ні (є високі висновки Slither або відбито не всі атаки)" if isinstance(sl, dict) else ("так (за перевіреними спробами); Slither не виконано" if role_ok else "ні (див. exp09)"))),
     "Атаки — це вибірка, а не доказ повноти. Slither дає попередження, а не вирок: кожне середнє потрібно розібрати вручну. A6 — не порушення ролей, а відсутній вихід зі стану «У роботі» (див. exp09)."),
    ("NFR-5", "Покриття рядків контрактів ≥ 90 %, кожен FR має автотест",
     (f"Покриття рядків у кожному з {cov['n_files']} власних контрактів не нижче {cov['min_line']:.2f} %, операторів не нижче {cov['min_stmt']:.2f} %"
      + (f"; автотестів {cov['passing']}" if cov['passing'] else "") + f" (вивід npm run coverage від {cov_date})") if cov else
     "У ЛР 4 не вимірюється: немає reports/coverage.txt (його створює `npm run coverage`)",
     ("так (покриття); відповідність кожного FR автотесту — за ЛР 2" if cov['min_line'] >= 90 else "ні") if cov else "не перевірено в ЛР 4",
     "Hardhat 3 не показує покриття гілок (див. ЛР 2). Повне покриття рядків не гарантує, що перевірено відсутню поведінку (порівняйте A6 в exp09). Таблицю «FR → автотест» у ЛР 4 не перевіряли."),
    ("NFR-6", "Від надходження показників до запису прогнозу в ланцюг ≤ 90 с (p95); розрахунок моделі ≤ 5 с",
     (f"Локально: найповільніший прохід оракула p95 {p95_oracle/1000:.2f} с; /predict p95 {model_ms:.0f} мс (exp04)" + (f"; при {n_pred} клієнтах p95 /predict {p95_pred/1000:.2f} с, з поясненням при {n_expl} клієнтах — {p95_expl/1000:.2f} с (exp03)" if p95_pred and p95_expl else "")) if model_ms else "див. exp04",
     nfr6_verdict,
     "У Sepolia до часу проходу додається очікування включення (NFR-1), тому 90 с там без вимірювання не підтверджено. Складові — у exp04 і exp03."),
    ("NFR-7", "Поле, що записується в ланцюг, ≤ 64 байти; файли й сирі показники в ланцюг не записуються",
     "Хеші — bytes32 (32 байти). CID рядком: LocalFileStore дає «local-<64 hex>» = 70 байт (scripts/lib/storage.ts); для IPFS довжину CID не перевірено",
     "частково: файли й сирі показники в ланцюг не потрапляють, але рядок CID із локального сховища 70 > 64 байт",
     "Контракти не обмежують довжину CID; вартість росте лінійно з довжиною рядка (нахил — у exp02_gas_scaling/*/summary.md). Для відповідності NFR-7 з локальним сховищем треба скоротити ідентифікатор або змінити вимогу."),
]
md = "# Нефункціональні вимоги ЛР 1: досягнуті значення\n\n" + md_table(["№", "цільове значення", "досягнуто", "виконано", "пояснення"], rows)
(RESULTS.parent / "docs").mkdir(exist_ok=True)
(RESULTS.parent / "docs" / "NFR.md").write_text(md, encoding="utf-8"); print(md)
