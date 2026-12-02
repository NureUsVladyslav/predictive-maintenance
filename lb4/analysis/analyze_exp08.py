"""Аналіз експерименту 8: централізований варіант проти ланцюга."""
import json
from collections import defaultdict
from common_plot import *
from matplotlib.ticker import NullLocator
from lb4.lib.common import RESULTS

dd = RESULTS / "exp08_centralized"
d = json.loads((dd / "raw.json").read_text(encoding="utf-8"))
c1 = json.loads((RESULTS / "exp01_latency" / "localhost" / "raw.json").read_text(encoding="utf-8"))
central = defaultdict(list)
for r in d["scenarioRuns"]:
    for k, v in r["steps"].items(): central[k.split(" ")[0]].append(v)
chain = defaultdict(list)
for r in c1["scenarioRuns"]:
    for s in r["steps"]: chain[s["method"]].append(s["totalMs"])
for o in c1["opsPublishPrediction"]: chain["publishPrediction"].append(o["totalMs"])
pairs = [("mint", "mintPassport"), ("createAgreement", "createAgreement"), ("publishPrediction", "publishPrediction"), ("fundOrder", "fundOrder"),
         ("acceptOrder", "acceptOrder"), ("markDone", "markDone"), ("confirmWork", "confirmWork"), ("withdraw", "withdraw"), ("recordFailure", "recordFailure")]
rows, comp = [], {}
for ck, bk in pairs:
    if ck in central and bk in chain:
        a, b = np.median(central[ck]), np.median(chain[bk])
        comp[ck] = {"central_ms": float(a), "chain_local_ms": float(b), "ratio": float(b / a)}
        rows.append((ck, f"{a:.1f}", f"{b:.1f}", f"{b/a:.2f}"))
tot_c = [r["total_ms"] for r in d["scenarioRuns"]]
# порівнюємо суму часу кроків (а не настінний час ланцюжка, куди входять читання й паузи між кроками)
tot_b = [sum(x["totalMs"] for x in r["steps"]) for r in c1["scenarioRuns"]]
n_steps_c = len(d["scenarioRuns"][0]["steps"]); n_steps_b = len(c1["scenarioRuns"][0]["steps"])
per_step_c = [t / n_steps_c for t in tot_c]; per_step_b = [t / n_steps_b for t in tot_b]
wall_b = [r["wallMs"] for r in c1["scenarioRuns"]]
# навантаження
lv = sorted({x["concurrency"] for x in d["load"]})
thr = {n: float(np.median([x["tx_per_s"] for x in d["load"] if x["concurrency"] == n])) for n in lv}
p95 = {n: float(np.median([x["p95"] for x in d["load"] if x["concurrency"] == n])) for n in lv}
seq_chain = 1000 / np.median(chain["publishPrediction"])
summary = {"scenario_total_ms": {"central": stats(tot_c), "chain_local_exp01_sum_of_steps": stats(tot_b), "chain_local_exp01_wall": stats(wall_b)},
           "scenario_steps": {"central": n_steps_c, "chain": n_steps_b}, "scenario_ms_per_step": {"central": stats(per_step_c), "chain": stats(per_step_b)}, "per_op": comp, "central_write_throughput_tx_s": thr, "central_p95_ms_pair": p95,
           "chain_local_sequential_publishPrediction_tx_s": float(seq_chain), "rules_passed": f"{sum(r['pass'] for r in d['rules'])}/{len(d['rules'])}", "tamper": d["tamper"]}
(dd / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
x = np.arange(len(comp)); w = 0.38
fig, ax = plt.subplots(figsize=(7, 4))
ax.bar(x - w / 2, [comp[k]["central_ms"] for k in comp], w, label="централізований (SQLite)"); ax.bar(x + w / 2, [comp[k]["chain_local_ms"] for k in comp], w, label="ланцюг (локальний вузол Hardhat)")
top = max(max(v["central_ms"], v["chain_local_ms"]) for v in comp.values())
ax.set_xticks(x); ax.set_xticklabels(list(comp), rotation=35, ha="right", fontsize=8); ax.set(ylabel="мс (медіана)", title="Час операції на одній машині", ylim=(0, top * 1.3)); ax.legend(loc="upper left", ncol=2)
fig.tight_layout(); fig.savefig(dd / "fig_central_vs_chain_latency.png"); plt.close(fig)
fig, ax = plt.subplots(figsize=(7, 4))
ax.plot(lv, [thr[n] for n in lv], "o-", label="централізований: записів/с (паралельні клієнти)"); ax.axhline(seq_chain, color="C1", ls="--", label=f"ланцюг (локальний), послідовно: {seq_chain:.0f} tx/с")
ax.set(xlabel="паралельних клієнтів", ylabel="записів/с", title="Пропускна здатність запису (різні умови: див. текст)", xscale="log")
ax.set_xticks(lv, [str(v) for v in lv]); ax.xaxis.set_minor_locator(NullLocator()); ax.set_ylim(0, max(max(thr.values()), seq_chain) * 1.25); ax.legend(loc="upper right")
fig.tight_layout(); fig.savefig(dd / "fig_central_vs_chain_throughput.png"); plt.close(fig)
md = "# Експеримент 8: централізований варіант\n\n" + md_table(["операція", "централізований, мс", "ланцюг (локально), мс", "відношення"], rows)
md += (f"\nПовний сценарій (сума часу кроків, медіана): централізований {np.median(tot_c):.0f} мс за {n_steps_c} кроків; ланцюг (локальний вузол, exp01) {np.median(tot_b):.0f} мс за {n_steps_b} кроків. "
       f"Кроки різні: у сценарії ланцюга є ще transferFrom (передача паспорта) і третій прогноз, тому порівнюйте середній час кроку: централізований {np.median(per_step_c):.1f} мс, ланцюг {np.median(per_step_b):.1f} мс "
       f"(відношення {np.median(per_step_b)/np.median(per_step_c):.2f}). Настінний час ланцюжка в exp01 (з читаннями й паузами між кроками) — {np.median(wall_b):.0f} мс, з сумою кроків його порівнювати не можна.\n")
md += "\n" + md_table(["клієнтів", "записів/с", "p95 пари паспорт+прогноз, мс"], [(n, f"{thr[n]:.0f}", f"{p95[n]:.0f}") for n in lv])
md += "\n" + md_table(["правило", "очікувано", "отримано", "пройдено"], [(r["rule"], r["expected"], r["got"], "так" if r["pass"] else "НІ") for r in d["rules"]])
(dd / "summary.md").write_text(md, encoding="utf-8"); print(md)
