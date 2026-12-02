"""Аналіз експериментів 6 (стійкість) і 7 (крива навчання)."""
import json
from common_plot import *
import pandas as pd
from lb4.lib.common import RESULTS

names = {"baseline": "базовий", "rf": "Random Forest", "lstm": "LSTM"}
kinds = {"noise": "шум, k·σ", "missing": "частка пропусків", "drift": "зсув (дрейф), k·σ", "spikes": "частка викидів"}
dd = RESULTS / "exp06_robustness"
if (dd / "raw.json").exists():
    d = json.loads((dd / "raw.json").read_text(encoding="utf-8")); df = pd.DataFrame(d["rows"])
    clean = df[df.kind == "clean"].set_index("model")
    dist = df[df.kind != "clean"]
    agg = dist.groupby(["kind", "level", "model"]).agg(rmse=("rmse", "mean"), rmse_std=("rmse", "std"), recall=("alarm_recall", "mean"), precision=("alarm_precision", "mean"),
                                                    rejected=("rejected_by_service", "mean"), shift=("mean_pred_shift", "mean")).reset_index()
    agg.to_csv(dd / "summary.csv", index=False)
    fig, ax = plt.subplots(4, 2, figsize=(7, 9.3), layout="constrained")
    for j, (k, lab) in enumerate(kinds.items()):
        for m in names:
            s = agg[(agg.kind == k) & (agg.model == m)]
            line = ax[j, 0].errorbar(s.level, s.rmse, yerr=s.rmse_std, marker="o", ms=4, capsize=2, label=names[m])
            ax[j, 0].axhline(clean.loc[m, "rmse"], color=line[0].get_color(), lw=0.9, ls=":")
            ax[j, 1].plot(s.level, s.recall, marker="o", ms=4, label=names[m])
        ax[j, 0].set(title=f"RMSE: {lab}", xlabel=lab, ylabel="RMSE"); ax[j, 1].set(title=f"Повнота тривоги: {lab}", xlabel=lab, ylabel="повнота", ylim=(0, 1.05))
    handles, labels = ax[0, 0].get_legend_handles_labels()
    fig.legend(handles, labels, loc="outside lower center", ncol=3, title="пунктир — RMSE тієї самої моделі на чистих даних")
    fig.savefig(dd / "fig_robustness.png"); plt.close(fig)
    rows = []
    for (k, lv), g in agg.groupby(["kind", "level"]):
        r = lambda m, c: g[g.model == m][c].iloc[0]
        rows.append((kinds[k], lv, *(f"{r(m,'rmse'):.1f}" for m in names), *(f"{r(m,'recall'):.2f}" for m in ("rf", "lstm")), f"{r('rf','rejected'):.1f}"))
    md = "# Експеримент 6: стійкість до спотворень (100 тестових двигунів, середнє за 5 повторів)\n\nЧисті дані: RMSE " + ", ".join(f"{names[m]} {clean.loc[m,'rmse']:.1f}" for m in names) + "; повнота тривоги RF " + f"{clean.loc['rf','alarm_recall']:.2f}, LSTM {clean.loc['lstm','alarm_recall']:.2f}.\n\n"
    md += md_table(["спотворення", "рівень", "RMSE базовий", "RMSE RF", "RMSE LSTM", "повнота RF", "повнота LSTM", "двигунів відхилив би сервіс (|z|>8)"], rows)
    (dd / "summary.md").write_text(md, encoding="utf-8"); print(md)
dd = RESULTS / "exp07_learning_curve"
if (dd / "raw.json").exists():
    d = json.loads((dd / "raw.json").read_text(encoding="utf-8")); df = pd.DataFrame(d["rows"])
    agg = df.groupby(["model", "n_engines"]).agg(test=("test_rmse", "mean"), test_std=("test_rmse", "std"), train=("train_rmse", "mean"), sec=("seconds", "mean"), reps=("repeat", "count")).reset_index()
    agg.to_csv(dd / "summary.csv", index=False)
    fig, ax = plt.subplots(1, 2, figsize=(7, 3.9), layout="constrained")
    for m in names:
        s = agg[agg.model == m]
        if s.empty: continue
        l = ax[0].errorbar(s.n_engines, s.test, yerr=s.test_std, marker="o", ms=4, capsize=3, label=f"{names[m]}: тест")
        ax[0].plot(s.n_engines, s.train, "--", color=l[0].get_color(), alpha=0.6, label=f"{names[m]}: навчання")
    ax[0].set(xlabel="навчальних двигунів", ylabel="RMSE", title="Крива навчання (5 повторів, ±σ)")
    for m in names:
        s = agg[agg.model == m]
        if m != "baseline" and not s.empty: ax[1].plot(s.n_engines, s.sec, marker="o", ms=4, label=names[m], color=f"C{list(names).index(m)}")
    ax[1].set(xlabel="навчальних двигунів", ylabel="час навчання, с", title="Час навчання")
    handles, labels = ax[0].get_legend_handles_labels()
    fig.legend(handles, labels, loc="outside lower center", ncol=3, fontsize=7.5)
    fig.savefig(dd / "fig_learning_curve.png"); plt.close(fig)
    md = "# Експеримент 7: крива навчання\n\n" + md_table(["модель", "n двигунів", "повторів", "RMSE тест", "σ", "RMSE навчання", "с"],
        [(names[r.model], int(r.n_engines), int(r.reps), f"{r.test:.2f}", f"{r.test_std:.2f}", f"{r.train:.2f}", f"{r.sec:.1f}") for r in agg.itertuples()])
    (dd / "summary.md").write_text(md, encoding="utf-8"); print(md)
