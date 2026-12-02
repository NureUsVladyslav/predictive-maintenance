"""Аналіз експерименту 5: таблиця моделей (середнє ± σ за seed), значущість, графіки."""
import json
from common_plot import *
import pandas as pd
from lb4.lib.common import RESULTS

dd = RESULTS / "exp05_model_comparison"
d = json.loads((dd / "raw.json").read_text(encoding="utf-8"))
df = pd.DataFrame(d["runs"])
names = {"baseline": "Базовий (лінійна)", "rf": "Random Forest", "lstm": "LSTM"}
rows, summ = [], {}
for m in ("baseline", "rf", "lstm"):
    s = df[df.model == m]
    summ[m] = {k: {"mean": float(s[k].mean()), "std": float(s[k].std(ddof=1)) if len(s) > 1 else 0.0, "min": float(s[k].min()), "max": float(s[k].max())}
               for k in ("rmse", "mae", "nasa_score", "alarm_recall", "alarm_precision", "train_seconds")}
    f = lambda k, p=2: f"{summ[m][k]['mean']:.{p}f} ± {summ[m][k]['std']:.{p}f}"
    rows.append((names[m], f("rmse"), f("mae"), f("nasa_score", 0), f("alarm_recall"), f("alarm_precision"), f("train_seconds", 1)))
sig = []
for pair, label in [("rf_vs_baseline", "RF − базовий"), ("lstm_vs_baseline", "LSTM − базовий"), ("rf_vs_lstm", "RF − LSTM")]:
    diffs = [d["tests"][s][pair] for s in d["tests"]]
    sig.append((label, f"{np.mean([x['mean_diff_rmse'] for x in diffs]):+.2f}",
                f"[{np.mean([x['ci95'][0] for x in diffs]):+.2f}; {np.mean([x['ci95'][1] for x in diffs]):+.2f}]",
                f"{max(x['p_two_sided_boot'] for x in diffs):.4f}", f"{max(x['wilcoxon_abs_err_p'] for x in diffs):.4f}",
                f"{sum(x['p_two_sided_boot'] < 0.05 for x in diffs)}/{len(diffs)}"))
summary = {"models": summ, "gain_vs_baseline": d["gain_vs_baseline"], "nfr3_required": d["nfr3_required_gain"], "reproduction": d["reproduction_check"]}
(dd / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
md = "# Експеримент 5: порівняння моделей (тест, 100 двигунів, 5 seed навчання)\n\n" + md_table(["модель", "RMSE", "MAE", "NASA score", "повнота тривоги", "точність тривоги", "навчання, с"], rows)
md += "\n## Різниця RMSE і значущість (парний bootstrap за двигунами; p — найгірше за seed; Вілкоксон на |помилка|)\n\n" + md_table(
    ["пара", "ΔRMSE (серед. за seed)", "95% ДІ (серед.)", "p bootstrap (макс.)", "p Вілкоксон (макс.)", "seed із p<0.05"], sig)
md += f"\nВиграш RMSE проти базового: RF {100*d['gain_vs_baseline']['rf']:.1f}%, LSTM {100*d['gain_vs_baseline']['lstm']:.1f}% (вимога NFR-3: ≥10%).\n"
md += "\nВідтворення збережених моделей (макс. |Δ| проти predictions_test.csv): " + ", ".join(f"{k}: {v['max_abs_diff_vs_csv']:.1e}" for k, v in d["reproduction_check"].items()) + "\n"
(dd / "summary.md").write_text(md, encoding="utf-8")

fig = plt.figure(figsize=(7, 7), layout="constrained")
grid = fig.add_gridspec(2, 2, height_ratios=[1, 1.35])
ax = [fig.add_subplot(grid[0, 0]), fig.add_subplot(grid[1, :]), fig.add_subplot(grid[0, 1])]
data = [df[df.model == m]["rmse"] for m in ("baseline", "rf", "lstm")]
ax[0].boxplot(data, tick_labels=["базовий", "RF", "LSTM"]); ax[0].set(ylabel="RMSE на тесті", title="RMSE за 5 seed навчання")
for i, m in enumerate(names):
    ax[0].scatter([i + 1] * len(data[i]), data[i], color="k", s=10, zorder=3)
pr = pd.read_csv(dd / "predictions_by_seed.csv")
for key, col, lab in [("b", "pred_baseline", "базовий"), ("rf", "pred_rf_seed42", "RF"), ("lstm", "pred_lstm_seed42", "LSTM")]:
    ax[1].scatter(pr["rul_true"], pr[col], s=12, label=lab, alpha=0.7)
lim = [0, 150]; ax[1].plot(lim, lim, "k--", lw=1); ax[1].axhline(20, color="r", ls=":", lw=1); ax[1].axvline(20, color="r", ls=":", lw=1)
ax[1].set(xlabel="справжній залишок, цикли", ylabel="прогноз, цикли", title="Прогноз проти істини (seed 42); червоні лінії — поріг 20"); ax[1].legend()
stages = [("≤30", 0, 30), ("30–100", 30, 100), (">100", 100, 1e9)]
w = 0.25
for i, (lab, col) in enumerate([("базовий", "pred_baseline"), ("RF", "pred_rf_seed42"), ("LSTM", "pred_lstm_seed42")]):
    ax[2].bar(np.arange(3) + i * w, [np.sqrt(np.mean((pr.loc[(pr.rul_true > a) & (pr.rul_true <= b) | ((a == 0) & (pr.rul_true == 0)), col] - pr.loc[(pr.rul_true > a) & (pr.rul_true <= b) | ((a == 0) & (pr.rul_true == 0)), "rul_true"]) ** 2)) for _, a, b in stages], w, label=lab)
ax[2].set_xticks(np.arange(3) + w); ax[2].set_xticklabels([s[0] for s in stages]); ax[2].set(xlabel="справжній залишок, цикли", ylabel="RMSE", title="Помилка за стадіями життя (seed 42)"); ax[2].set_ylim(0, ax[2].get_ylim()[1] * 1.22); ax[2].legend(loc="upper center", ncol=3, fontsize=7.5)
fig.savefig(dd / "fig_model_comparison.png"); plt.close(fig)
print(md)
