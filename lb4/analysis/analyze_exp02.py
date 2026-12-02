"""Аналіз експерименту 2 (газ): таблиця нахилів, R², графіки для кожного правила газу."""
import json
from pathlib import Path
from common_plot import *
from matplotlib.ticker import FuncFormatter, MaxNLocator
from lb4.lib.common import RESULTS

X_SHORT = {"CidLength": "довжина CID, байт", "cidLength": "довжина CID, байт", "ordersCount": "нарядів у контракті",
           "repairsOnPassport": "ремонтів у паспорті", "repairs": "ремонтів у паспорті", "passportsCount": "паспортів",
           "agreementsCount": "угод", "versionsCount": "версій моделі"}

for raw in sorted((RESULTS / "exp02_gas_scaling").glob("*/raw.json")):
    d = json.loads(raw.read_text(encoding="utf-8")); out = raw.parent
    rows, summary = [], {}
    groups = {}
    for name, ser in d["series"].items():
        raw_pts = ser["points"]
        by_x = {}
        for p in raw_pts:
            by_x.setdefault(p["x"], []).append(float(p["gas"]))
        pts = [{"x": x, "gas": g} for x, g in sorted(by_x.items())]
        xs = [p["x"] for p in pts for _ in p["gas"]]
        ys = [g for p in pts for g in p["gas"]]
        fit = linfit(xs, ys)
        categorical = name.endswith("_kinds")
        if categorical:
            fit = {"slope": None, "intercept": None, "r2": None}
        summary[name] = {"description": ser["description"], "note": "R²<0.1 при ненульовому нахилі означає не зростання, а перепад між першим викликом і наступними (механізм не досліджувався)" , "xLabel": ser["xLabel"], **fit,
                         "yAtMinX": float(np.median(pts[0]["gas"])), "yAtMaxX": float(np.median(pts[-1]["gas"])),
                         "xMin": pts[0]["x"], "xMax": pts[-1]["x"]}
        rows.append((name, ser["xLabel"], (f"{fit['slope']:.2f}" if fit["slope"] is not None else "категорійна"), (f"{fit['r2']:.4f}" if fit["r2"] is not None else "–"),
                     f"{summary[name]['yAtMinX']:.0f}", f"{summary[name]['yAtMaxX']:.0f}"))
        groups[name] = (pts, ser)
    (out / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    (out / "summary.md").write_text(f"# Експеримент 2: газ ({d['meta']['network']})\n\n" + md_table(
        ["серія", "вісь X", "нахил, газу/од.", "R²", "газ при мін. X", "газ при макс. X"], rows), encoding="utf-8")

    def plot(names, fname, title, cols):
        names = [n for n in names if n in groups]
        if not names: return
        n = len(names); rws = (n + cols - 1) // cols
        fig, axs = plt.subplots(rws, cols, figsize=(7, 2.15 * rws + 0.4), squeeze=False, layout="constrained")
        for ax, nm in zip(axs.flat, names):
            pts, ser = groups[nm]
            x = [p["x"] for p in pts]; med = [np.median(p["gas"]) for p in pts]
            lo = [min(p["gas"]) for p in pts]; hi = [max(p["gas"]) for p in pts]
            ax.errorbar(x, med, yerr=[np.array(med) - lo, np.array(hi) - med], fmt="o-", ms=3.5, capsize=2)
            s = summary[nm]; fn, _, var = nm.removeprefix("view_").partition("_vs_")
            fit = "" if s["slope"] is None else f"нахил {round(s['slope'], 1) + 0.0:.1f}" + ("" if s["r2"] is None else f"; R² {s['r2']:.2f}")
            ax.set_title(fn.replace("_createsOrder", " (з нарядом)") + "\n" + fit, fontsize=8.5)
            xlab = next((v for k, v in X_SHORT.items() if var.endswith(k)), ser["xLabel"])
            ax.set(xlabel=xlab, ylabel="газ")
            ax.yaxis.set_major_locator(MaxNLocator(nbins=5, integer=True))
            ax.yaxis.set_major_formatter(FuncFormatter(lambda v, _: f"{v:,.0f}".replace(",", " ")))
            ax.tick_params(labelsize=7.5)
        for ax in list(axs.flat)[n:]: ax.axis("off")
        fig.suptitle(f"{title} ({d['meta']['network']})"); fig.savefig(out / fname); plt.close(fig)

    writes = [n for n in groups if not n.startswith("view_") and not n.endswith("_kinds")]
    plot([n for n in writes if "cidlength" in n.lower()], "fig_gas_vs_cid_length.png", "Газ залежно від довжини CID", 3)
    plot([n for n in writes if "cidlength" not in n.lower()], "fig_gas_vs_record_count.png", "Газ залежно від кількості записів", 3)
    plot([n for n in groups if n.startswith("view_")], "fig_gas_view_calls.png", "Газ view-функцій залежно від кількості записів", 2)
    print("exp02", out, len(summary), "серій")
