"""Аналіз експерименту 3: пропускна здатність, затримка, CPU за рівнями навантаження."""
import json
from common_plot import *
from matplotlib.ticker import NullLocator
from lb4.lib.common import RESULTS

dd = RESULTS / "exp03_load"
targets = {}
for f in sorted(dd.glob("raw*.json")):
    d = json.loads(f.read_text(encoding="utf-8"))
    ttl = str(d["meta"].get("apiTtlMs"))
    for name, runs in d["targets"].items():
        key = name if not name.startswith("api_") else f"{name}[ttl={ttl.split(' ')[0]}]"
        targets[key] = runs
levels = sorted({r["concurrency"] for runs in targets.values() for r in runs})
summary = {}
for name, runs in targets.items():
    summary[name] = {}
    for n in levels:
        sub = [r for r in runs if r["concurrency"] == n]
        if not sub: continue
        cpu = {}
        for k in sub[0]["cpuMeanPct"]:
            vals = [r["cpuMeanPct"][k] for r in sub if r["cpuMeanPct"][k] is not None]
            cpu[k] = float(np.median(vals)) if vals else None
        summary[name][n] = {"repeats": len(sub), "rps_median": float(np.median([r["rps"] for r in sub])),
                            "rps_min": float(min(r["rps"] for r in sub)), "rps_max": float(max(r["rps"] for r in sub)),
                            "p50_ms": float(np.median([r["p50"] for r in sub])), "p95_ms": float(np.median([r["p95"] for r in sub])),
                            "p99_ms": float(np.median([r["p99"] for r in sub])), "errors": int(sum(r["errors"] for r in sub)),
                            "requests": int(sum(r["ok"] + r["errors"] for r in sub)), "cpuMeanPct": cpu}
(dd / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
fig = plt.figure(figsize=(7, 6.8), layout="constrained")
upper, lower = fig.subfigures(2, 1, height_ratios=[1.15, 1])
ax = list(upper.subplots(1, 2)) + [lower.subplots()]
for name, s in summary.items():
    xs = sorted(int(k) for k in s)
    ax[0].plot(xs, [s[x]["rps_median"] for x in xs], "o-", label=name)
    ax[1].plot(xs, [s[x]["p95_ms"] for x in xs], "o-", label=name)
ax[0].set(xlabel="паралельних клієнтів", ylabel="запитів/с (медіана)", title="Пропускна здатність", xscale="log", yscale="log")
ax[1].set(xlabel="паралельних клієнтів", ylabel="p95, мс", title="Затримка p95", xscale="log", yscale="log")
for a in ax[:2]:
    a.set_xticks(levels, [str(v) for v in levels]); a.xaxis.set_minor_locator(NullLocator())
handles, labels = ax[0].get_legend_handles_labels()
upper.legend(handles, labels, loc="outside lower center", ncol=2, frameon=False)  # легенда під графіками, щоб не закривати лінії
top = "model_predict"
if top in summary:
    xs = sorted(int(k) for k in summary[top]); comps = list(summary[top][xs[0]]["cpuMeanPct"])
    w = 0.8 / len(comps)
    for i, c in enumerate(comps):
        ax[2].bar(np.arange(len(xs)) + i * w, [summary[top][x]["cpuMeanPct"][c] or 0 for x in xs], w, label=c)
    ax[2].set_xticks(np.arange(len(xs)) + 0.4 - w / 2); ax[2].set_xticklabels(xs)
    ax[2].set(xlabel="паралельних клієнтів", ylabel="CPU, % одного ядра", title="CPU процесів під навантаженням на /predict"); ax[2].set_ylim(0, 135); ax[2].legend(fontsize=7.5, ncol=min(5, len(comps)), loc="upper center")
fig.savefig(dd / "fig_load.png"); plt.close(fig)
rows = [(nm, n, v["rps_median"].__round__(1), round(v["p50_ms"], 1), round(v["p95_ms"], 1), round(v["p99_ms"], 1), f"{v['errors']}/{v['requests']}")
        for nm, s in summary.items() for n, v in s.items()]
(dd / "summary.md").write_text("# Експеримент 3: навантаження\n\n" + md_table(["ціль", "клієнтів", "запитів/с", "p50, мс", "p95, мс", "p99, мс", "помилки/запити"], rows), encoding="utf-8")
print(len(rows), "рядків")
