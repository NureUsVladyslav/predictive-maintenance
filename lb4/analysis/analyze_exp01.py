"""Аналіз експерименту 1 (затримка). Читає raw.json, пише summary.json, summary.md і графіки."""
import json, sys
from pathlib import Path
from common_plot import *
from lb4.lib.common import RESULTS

for net_dir in sorted((RESULTS / "exp01_latency").glob("*/raw.json")):
    d = json.loads(net_dir.read_text(encoding="utf-8")); out = net_dir.parent
    ops = d["opsPublishPrediction"]
    sub = [o["submitMs"] for o in ops]; conf = [o["confirmMs"] for o in ops]; tot = [o["totalMs"] for o in ops]
    summary = {"network": d["meta"]["network"], "publishPrediction": {"submitMs": stats(sub), "confirmMs": stats(conf), "totalMs": stats(tot)}}
    # сценарій: за кроками
    steps = {}
    for r in d["scenarioRuns"]:
        for s in r["steps"]:
            steps.setdefault(s["step"], []).append(s["totalMs"])
    summary["scenarioSteps"] = {k: stats(v) for k, v in steps.items()}
    summary["scenarioWallMs"] = stats([r["wallMs"] for r in d["scenarioRuns"]])
    (out / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")

    unit, k = ("с", 1000.0) if np.median(tot) > 1000 else ("мс", 1.0)  # Sepolia — секунди, локальні мережі — мілісекунди
    t = [v / k for v in tot]
    fig, ax = plt.subplots(1, 2, figsize=(7, 3.8))
    ax[0].hist(t, bins=15, color="#4C78A8", edgecolor="white")
    ax[0].axvline(np.median(t), color="k", ls="--", label=f"медіана {np.median(t):.1f} {unit}")
    ax[0].axvline(pct(t, 95), color="r", ls=":", label=f"p95 {pct(t,95):.1f} {unit}")
    ax[0].set(title=f"Розподіл повного часу (n={len(t)})", xlabel=unit, ylabel="к-сть")
    ax[0].legend(loc="upper center", bbox_to_anchor=(0.5, -0.16), ncol=2, frameon=False)
    ax[1].boxplot([[v / k for v in sub], [v / k for v in conf], t], tick_labels=["відправка", "очікування", "разом"])
    ax[1].set(title="Складові затримки", ylabel=unit)
    fig.suptitle(f"publishPrediction ({d['meta']['network']})")
    fig.tight_layout(); fig.savefig(out / "fig_latency_publishPrediction.png"); plt.close(fig)

    names = list(steps); med = [np.median(steps[n]) / k for n in names]; p95 = [pct(steps[n], 95) / k for n in names]
    fig, ax = plt.subplots(figsize=(7, 0.36 * len(names) + 1.5)); y = np.arange(len(names))
    ax.barh(y - 0.2, med, 0.4, label="медіана", color="#4C78A8"); ax.barh(y + 0.2, p95, 0.4, label="p95", color="#F58518")
    ax.set_yticks(y); ax.set_yticklabels(names, fontsize=7.5); ax.invert_yaxis()
    ax.set(xlabel=unit); ax.legend()
    fig.suptitle(f"Час кроків сценарію ({d['meta']['network']}, прогонів: {len(d['scenarioRuns'])})")
    fig.tight_layout(); fig.savefig(out / "fig_latency_scenario_steps.png"); plt.close(fig)

    rows = [(k, v["n"], f"{v['median']:.1f}", f"{v['p95']:.1f}", f"{v['std']:.1f}") for k, v in summary["scenarioSteps"].items()]
    md = f"# Експеримент 1: затримка ({d['meta']['network']})\n\n## publishPrediction, n={len(tot)}\n\n" + md_table(
        ["показник", "медіана, мс", "p95, мс", "σ, мс"],
        [(k, f"{v['median']:.1f}", f"{v['p95']:.1f}", f"{v['std']:.1f}") for k, v in summary["publishPrediction"].items()])
    md += "\n## Кроки сценарію\n\n" + md_table(["крок", "n", "медіана, мс", "p95, мс", "σ, мс"], rows)
    (out / "summary.md").write_text(md, encoding="utf-8")
    print("exp01", out, "median total", f"{np.median(tot):.1f} ms")
