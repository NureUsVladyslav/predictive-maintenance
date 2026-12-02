"""Аналіз експерименту 4: розклад часу сценарію за компонентами."""
import json
from collections import defaultdict
from common_plot import *
from lb4.lib.common import RESULTS

raw = RESULTS / "exp04_e2e_breakdown" / "raw.json"
d = json.loads(raw.read_text(encoding="utf-8")); out = raw.parent
comp_names = {"simulator": "імітатор", "model": "сервіс моделі", "storage": "сховище", "chain-read": "ланцюг: читання",
              "chain-send": "ланцюг: відправка tx", "chain-confirm": "ланцюг: підтвердження", "api": "API"}
per_run = []
for r in d["runs"]:
    t = defaultdict(float)
    for s in r["segments"]:
        if s["phase"].startswith("0 "): continue
        t[s["component"]] += s["ms"]
    per_run.append({"run": r["run"], "wallMs": r["wallMs"], "byComponent": dict(t), "accounted": sum(t.values())})
comps = [c for c in comp_names if any(c in p["byComponent"] for p in per_run)]
med = {c: float(np.median([p["byComponent"].get(c, 0) for p in per_run])) for c in comps}
wall = [p["wallMs"] for p in per_run]
# за фазами
ph = defaultdict(list)
for r in d["runs"]:
    t = defaultdict(float)
    for s in r["segments"]:
        if not s["phase"].startswith("0 "): t[s["phase"]] += s["ms"]
    for k, v in t.items(): ph[k].append(v)
ops = defaultdict(list)
for r in d["runs"]:
    t = defaultdict(float)
    for s in r["segments"]:
        if not s["phase"].startswith("0 "): t[(s["component"], s["op"])] += s["ms"]
    for k, v in t.items(): ops[k].append(v)
summary = {"network": d["meta"]["network"], "runs": len(per_run), "wallMs": stats(wall),
           "medianByComponentMs": med, "phases": {k: stats(v) for k, v in sorted(ph.items(), key=lambda kv: int(kv[0].split()[0]))},
           "topOperations": {f"{c}:{o}": stats(v) for (c, o), v in sorted(ops.items(), key=lambda kv: -np.median(kv[1]))[:12]}}
(out / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")

fig, ax = plt.subplots(2, 1, figsize=(7, 6.6), height_ratios=[1, 1.5], layout="constrained")
ax[0].barh(range(len(comps)), [med[c] for c in comps], color="#4C78A8")
ax[0].set_yticks(range(len(comps))); ax[0].set_yticklabels([comp_names[c] for c in comps]); ax[0].invert_yaxis()
ax[0].set(xlabel="мс (медіана за прогонами)", title="За компонентами")
names = list(summary["phases"]); ax[1].barh(range(len(names)), [summary["phases"][n]["median"] for n in names], color="#F58518")
ax[1].set_yticks(range(len(names))); ax[1].set_yticklabels(names, fontsize=7.5); ax[1].invert_yaxis(); ax[1].set(xlabel="мс (медіана за прогонами)", title="За фазами")
fig.suptitle(f"Час сценарію: n={len(per_run)}, медіана повного сценарію {np.median(wall):.0f} мс")
fig.savefig(out / "fig_e2e_breakdown.png"); plt.close(fig)
rows = [(comp_names[c], f"{med[c]:.1f}", f"{100*med[c]/sum(med.values()):.1f}%") for c in comps]
(out / "summary.md").write_text("# Експеримент 4: розклад сценарію\n\n" + md_table(["компонент", "медіана, мс", "частка суми"], rows)
    + f"\nПовний сценарій: медіана {np.median(wall):.0f} мс, p95 {pct(wall,95):.0f} мс, n={len(wall)}.\n", encoding="utf-8")
print(rows, f"wall median {np.median(wall):.0f}")
