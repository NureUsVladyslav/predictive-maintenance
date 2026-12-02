"""Модель вартості операцій (ЛР 4): на одну операцію і на місяць, основна мережа (L1) і мережа другого рівня (L2).

Газ — виміряний у ЛР 4 (exp01: локальний вузол із правилами Osaka, вбудована мережа з правилами Amsterdam, мережа Sepolia).
Ціна газу й курс ETH — значення з ЛР 2 (знімки Etherscan), не виміри: дата знімків указана в ЛР 2.
L2: у документації Arbitrum і OP Mainnet наведено формули плати (виконання + дані L1), але не числа; тому ціна газу L2 тут —
припущення (параметр), а плата за дані L1 в оцінку НЕ входить (нижня межа). Це не прогноз, а чутливість.
"""
import json
from common_plot import *
from lb4.lib.common import RESULTS

ETH_USD = 1701.41                      # ЛР 2, Etherscan 22.11.2026 12:38 UTC
L1_GWEI = {"звичайна (0.197 gwei)": 0.197, "підвищена (28.596 gwei)": 28.596}   # ЛР 2
L2_GWEI = {"L2 0.01 gwei (припущення)": 0.01, "L2 0.1 gwei (припущення)": 0.1}
LABELS = {"localhost": "правила Osaka (локально)", "inprocess-amsterdam": "правила Amsterdam (локально)", "sepolia": "мережа Sepolia"}
OPS_PER_DAY = 1000                     # умовне навантаження для місячної оцінки: 1000 прогнозів на добу
SCENARIOS_PER_MONTH = 100              # умовно: 100 повних сценаріїв «прогноз → ремонт → гарантія» на місяць

def usd(gas, gwei): return gas * gwei * 1e-9 * ETH_USD

out = RESULTS / "cost_model"; out.mkdir(parents=True, exist_ok=True)
c1 = {}
for net in LABELS:
    f = RESULTS / "exp01_latency" / net / "raw.json"
    if f.exists(): c1[net] = json.loads(f.read_text(encoding="utf-8"))
def per_op(d):
    g = {}
    for r in d["scenarioRuns"]:
        for s in r["steps"]: g.setdefault(s["method"], []).append(int(s["gasUsed"]))
    for o in d["opsPublishPrediction"]: g.setdefault("publishPrediction(оновлення)", []).append(int(o["gasUsed"]))
    return {k: int(np.median(v)) for k, v in g.items()}, int(np.median([sum(int(s["gasUsed"]) for s in r["steps"]) for r in d["scenarioRuns"]]))
tables, summary = [], {"assumptions": {"eth_usd": ETH_USD, "l1_gwei": L1_GWEI, "l2_gwei_assumed": L2_GWEI, "ops_per_day": OPS_PER_DAY, "scenarios_per_month": SCENARIOS_PER_MONTH}}
for net, d in c1.items():
    ops, total = per_op(d)
    label = LABELS[net]
    summary[label] = {"scenario_gas_median": total, "per_op_gas": ops}
    rows = [(k, v, *(f"{usd(v, g):.4f}" for g in L1_GWEI.values()), *(f"{usd(v, g):.6f}" for g in L2_GWEI.values())) for k, v in sorted(ops.items(), key=lambda kv: -kv[1])]
    rows.append(("ПОВНИЙ СЦЕНАРІЙ", total, *(f"{usd(total, g):.2f}" for g in L1_GWEI.values()), *(f"{usd(total, g):.4f}" for g in L2_GWEI.values())))
    tables.append((label, rows))
hdr = ["операція", "газ (медіана)", *(f"USD, L1 {k}" for k in L1_GWEI), *(f"USD, {k}" for k in L2_GWEI)]
md = "# Модель вартості\n\n> Допущення: курс ETH " + f"{ETH_USD} USD і ціни газу L1 — зі знімків Etherscan із ЛР 2 (не виміряні); ціна газу L2 — припущення; плата за дані L1 для L2 НЕ врахована.\n\n"
for label, rows in tables: md += f"## {label}\n\n" + md_table(hdr, rows) + "\n"
# місяць
mrows = []
for net, rule in (("localhost", "Osaka"), ("inprocess-amsterdam", "Amsterdam"), ("sepolia", "Sepolia")):
    sec = summary.get(LABELS[net], {})
    gas_pub = sec.get("per_op_gas", {}).get("publishPrediction(оновлення)")
    if gas_pub:
        m = OPS_PER_DAY * 30
        mrows.append((f"{OPS_PER_DAY} publishPrediction/добу × 30 діб ({rule})", m, *(f"{m*usd(gas_pub,g):,.0f}" for g in L1_GWEI.values()), *(f"{m*usd(gas_pub,g):,.2f}" for g in L2_GWEI.values())))
    tot = sec.get("scenario_gas_median")
    if tot:
        mrows.append((f"{SCENARIOS_PER_MONTH} повних сценаріїв/міс ({rule})", SCENARIOS_PER_MONTH, *(f"{SCENARIOS_PER_MONTH*usd(tot,g):,.0f}" for g in L1_GWEI.values()), *(f"{SCENARIOS_PER_MONTH*usd(tot,g):,.2f}" for g in L2_GWEI.values())))
md += "## На місяць\n\n" + md_table(["навантаження", "кількість", *(f"USD/міс, L1 {k}" for k in L1_GWEI), *(f"USD/міс, {k}" for k in L2_GWEI)], mrows)
md += "\nНе оцінено (немає реальних тарифів, вигадувати не буду): оренда серверів для сервісу моделі, API, оракула й вузла; плата за зберігання в IPFS; підтримка. Пропускну здатність сервісу моделі див. exp03.\n"
(out / "cost_model.md").write_text(md, encoding="utf-8")
(out / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
# графік: вартість операцій L1/L2 (лог. шкала)
if tables:
    label, rows = tables[0]
    ops = [r for r in rows if r[0] != "ПОВНИЙ СЦЕНАРІЙ"]
    fig, ax = plt.subplots(figsize=(7, 5), layout="constrained"); y = np.arange(len(ops))
    ax.barh(y - 0.27, [usd(r[1], 0.197) for r in ops], 0.27, label="L1, 0.197 gwei")
    ax.barh(y, [usd(r[1], 28.596) for r in ops], 0.27, label="L1, 28.596 gwei")
    ax.barh(y + 0.27, [usd(r[1], 0.01) for r in ops], 0.27, label="L2, 0.01 gwei (припущення, без плати за дані L1)", color="C3")
    ax.set_yticks(y); ax.set_yticklabels([r[0] for r in ops], fontsize=8); ax.invert_yaxis(); ax.set_xscale("log"); ax.set(xlabel="USD за операцію (логарифмічна шкала)", title=f"Вартість однієї операції: {label}")
    fig.legend(loc="outside lower center", ncol=2, fontsize=7.5)
    fig.savefig(out / "fig_cost_per_op.png"); plt.close(fig)
print(md[:3500])
