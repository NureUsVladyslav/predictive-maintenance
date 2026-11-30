"""Графіки ЛР 3. Кольори з палітри Окабе-Іто (розрізняються і за наявності порушень кольоросприйняття).

Для кожного графіка висновок у звіті пишеться за його фактичним результатом.
"""

import json

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import shap

from .config import ALARM_THRESHOLD, STAGES

COLORS = {"baseline": "#666666", "rf": "#0072B2", "lstm": "#D55E00"}
LABELS = {"baseline": "Базовий метод", "rf": "Random Forest", "lstm": "LSTM"}
MODELS = ["baseline", "rf", "lstm"]

plt.rcParams.update({
    "figure.dpi": 100, "savefig.dpi": 150, "axes.spines.top": False, "axes.spines.right": False,
    "axes.grid": True, "grid.alpha": 0.25, "font.size": 10, "axes.titlesize": 11, "legend.frameon": False,
})


def _save(fig, ctx, name):
    path = ctx["fig_dir"] / name
    fig.tight_layout()
    fig.savefig(path, bbox_inches="tight", facecolor="white")
    plt.close(fig)
    return path


def fig_lstm_learning(ctx):
    """Крива навчання LSTM: RMSE за епохою на навчальних і перевірочних двигунах."""
    best = ctx["best"]["lstm"]["combo"]
    hists = ctx["cv"]["lstm"][3][best]
    n_ep = max(len(h["train_rmse"]) for h in hists)
    def stack(key):
        arr = np.full((len(hists), n_ep), np.nan)
        for i, h in enumerate(hists):
            arr[i, : len(h[key])] = h[key]
        return arr
    fig, ax = plt.subplots(figsize=(6.4, 4))
    epochs = np.arange(1, n_ep + 1)
    for key, label, style in [("train_rmse", "навчальні двигуни", "-"), ("val_rmse_cap", "перевірочні двигуни", "--")]:
        arr = stack(key)
        mean, std = np.nanmean(arr, axis=0), np.nanstd(arr, axis=0)
        color = COLORS["lstm"] if key == "val_rmse_cap" else COLORS["rf"]
        ax.plot(epochs, mean, style, color=color, label=label)
        ax.fill_between(epochs, mean - std, mean + std, color=color, alpha=0.12, linewidth=0)
    ax.axvline(ctx["lstm_epochs"], color="#999999", linestyle=":", label=f"обрана кількість епох ({ctx['lstm_epochs']})")
    ax.set_xlabel("Епоха"); ax.set_ylabel("RMSE, цикли (RUL обмежено 125)")
    ax.set_title("Крива навчання LSTM (середнє й розкид по 5 фолдах)")
    ax.legend()
    return _save(fig, ctx, "fig_ml_01_lstm_learning_curve.png")


def fig_rf_learning(ctx):
    """Крива навчання Random Forest за розміром навчальної вибірки."""
    g = ctx["rf_curve"].groupby("n_engines")["rmse"].agg(["mean", "std"]).reset_index()
    fig, ax = plt.subplots(figsize=(6.4, 4))
    ax.errorbar(g["n_engines"], g["mean"], yerr=g["std"], color=COLORS["rf"], marker="o", capsize=3)
    ax.set_xlabel("Кількість навчальних двигунів"); ax.set_ylabel("RMSE на перевірочних двигунах, цикли")
    ax.set_title("Крива навчання Random Forest за розміром вибірки")
    return _save(fig, ctx, "fig_ml_02_rf_learning_curve.png")


def fig_pred_vs_actual(ctx):
    """Прогноз проти факту на тестових двигунах (для регресії це замість матриці помилок)."""
    t = ctx["test_table"]
    fig, axes = plt.subplots(1, 3, figsize=(11, 3.9), sharex=True, sharey=True)
    lim = max(t["rul_true"].max(), 130) + 5
    for ax, name in zip(axes, MODELS):
        ax.scatter(t["rul_true"], t[f"pred_{name}"], s=16, color=COLORS[name], alpha=0.8)
        ax.plot([0, lim], [0, lim], color="#999999", linestyle="--", linewidth=1)
        ax.set_title(f"{LABELS[name]}: RMSE {ctx['results'][name]['rmse']:.1f}")
        ax.set_xlabel("Справжній RUL, цикли")
        ax.set_xlim(0, lim); ax.set_ylim(0, lim)
    axes[0].set_ylabel("Прогноз RUL, цикли")
    fig.suptitle("Прогноз проти факту на 100 тестових двигунах (пунктир: ідеальний прогноз)", y=1.02)
    return _save(fig, ctx, "fig_ml_03_pred_vs_actual.png")


def fig_residuals(ctx):
    """Розподіл залишків (прогноз - факт) на тесті. Праворуч від нуля: прогноз запізнілий, небезпечніший."""
    t = ctx["test_table"]
    fig, axes = plt.subplots(1, 3, figsize=(11, 3.6), sharex=True, sharey=True)
    bins = np.arange(-80, 81, 8)
    for ax, name in zip(axes, MODELS):
        res = t[f"pred_{name}"] - t["rul_true"]
        ax.hist(res, bins=bins, color=COLORS[name], alpha=0.85, edgecolor="white")
        ax.axvline(0, color="#333333", linewidth=1)
        ax.set_title(f"{LABELS[name]}: середня помилка {res.mean():+.1f}, розкид {res.std():.1f}")
        ax.set_xlabel("Залишок = прогноз - факт, цикли")
    axes[0].set_ylabel("Кількість двигунів")
    fig.suptitle("Розподіл залишків на тестових двигунах", y=1.02)
    return _save(fig, ctx, "fig_ml_04_residuals.png")


def fig_importance(ctx):
    """Важливість ознак Random Forest за середнім модулем SHAP."""
    s = ctx["shap"]
    imp = np.abs(s["values"]).mean(axis=0)
    order = np.argsort(imp)[::-1][:15][::-1]
    fig, ax = plt.subplots(figsize=(6.4, 5))
    ax.barh([s["names"][i] for i in order], imp[order], color=COLORS["rf"])
    ax.set_xlabel("Середній модуль внеску SHAP, цикли")
    ax.set_title("15 найважливіших ознак Random Forest")
    ax.grid(axis="y", visible=False)
    return _save(fig, ctx, "fig_ml_05_feature_importance.png")


def fig_shap_summary(ctx):
    """Зведений графік SHAP: як значення ознаки зсуває прогноз (червоний = велике значення ознаки)."""
    s = ctx["shap"]
    plt.figure(figsize=(7.5, 5.5))
    shap.summary_plot(s["values"], s["features"], feature_names=s["names"], max_display=12, show=False)
    plt.xlabel("Внесок SHAP у прогноз RUL, цикли")
    fig = plt.gcf()
    cbar_ax = fig.axes[-1]  # шкала кольору: підписи за замовчуванням англійською
    cbar_ax.set_ylabel("Значення ознаки")
    cbar_ax.set_yticks(cbar_ax.get_ylim())
    cbar_ax.set_yticklabels(["низьке", "високе"])
    return _save(fig, ctx, "fig_ml_06_shap_summary.png")


def fig_comparison(ctx):
    """Порівняння моделей: розкид по фолдах (a) і тест із довірчим інтервалом (b)."""
    fig, axes = plt.subplots(1, 2, figsize=(10, 4))
    cv = [ctx["best"][n]["row"] for n in MODELS]
    axes[0].bar([LABELS[n] for n in MODELS], [r["cv_rmse_mean"] for r in cv], yerr=[r["cv_rmse_std"] for r in cv],
                color=[COLORS[n] for n in MODELS], capsize=4, width=0.55)
    axes[0].set_ylabel("RMSE, цикли"); axes[0].set_title("а) Перехресна перевірка: середнє ± розкид по 5 фолдах")
    res = [ctx["results"][n] for n in MODELS]
    low = [r["rmse"] - r["rmse_ci"][0] for r in res]; high = [r["rmse_ci"][1] - r["rmse"] for r in res]
    axes[1].bar([LABELS[n] for n in MODELS], [r["rmse"] for r in res], yerr=[low, high],
                color=[COLORS[n] for n in MODELS], capsize=4, width=0.55)
    target = ctx["results"]["baseline"]["rmse"] * 0.9
    axes[1].axhline(target, color="#333333", linestyle=":", linewidth=1)
    axes[1].text(2.45, target, " вимога NFR-3:\n базовий -10 %", va="bottom", ha="right", fontsize=8)
    axes[1].set_title("б) Тест: RMSE і 95 % довірчий інтервал")
    for ax in axes:
        ax.grid(axis="x", visible=False)
    return _save(fig, ctx, "fig_ml_07_model_comparison.png")


def _best_by_value(df, col):
    return df.loc[df.groupby(col, dropna=False)["cv_rmse_mean"].idxmin()].sort_values(col)


def fig_hyperparameters(ctx):
    """Вплив ключових гіперпараметрів: для кожного значення береться найкраща комбінація інших параметрів."""
    rf, lstm = ctx["cv"]["rf"][0], ctx["cv"]["lstm"][0]
    panels = [(rf, "min_samples_leaf", "RF: мінімум об'єктів у листі", COLORS["rf"]),
              (rf, "max_features", "RF: частка ознак у розбитті", COLORS["rf"]),
              (lstm, "hidden", "LSTM: розмір прихованого стану", COLORS["lstm"])]
    fig, axes = plt.subplots(1, 3, figsize=(11, 3.8))
    for ax, (df, col, title, color) in zip(axes, panels):
        b = _best_by_value(df, col)
        ax.errorbar(range(len(b)), b["cv_rmse_mean"], yerr=b["cv_rmse_std"], color=color, marker="o", capsize=3)
        ax.set_xticks(range(len(b))); ax.set_xticklabels([str(v) for v in b[col]])
        ax.set_xlabel(title); ax.set_ylabel("RMSE у перехресній перевірці, цикли")
    fig.suptitle("Вплив гіперпараметра на якість (найкраща комбінація решти параметрів, ± розкид по фолдах)", y=1.02)
    return _save(fig, ctx, "fig_ml_08_hyperparameters.png")


def fig_error_by_stage(ctx):
    """Помилка за стадіями життя (прогнози поза навчанням у перехресній перевірці)."""
    oof = ctx["oof_table"]
    from .metrics import rmse
    names = [s[0] for s in STAGES]
    fig, ax = plt.subplots(figsize=(7.5, 4))
    width = 0.26
    for k, name in enumerate(MODELS):
        vals = []
        for _, lo, hi in STAGES:
            m = (oof["rul"] > lo) & (oof["rul"] <= hi) if lo > 0 else (oof["rul"] <= hi)
            vals.append(rmse(oof.loc[m, "rul"], oof.loc[m, f"pred_{name}"]))
        ax.bar(np.arange(3) + (k - 1) * width, vals, width, color=COLORS[name], label=LABELS[name])
    ax.set_xticks(range(3)); ax.set_xticklabels(names)
    ax.set_ylabel("RMSE, цикли"); ax.set_title("Помилка за стадіями життя двигуна (RUL ≤ 150)")
    ax.legend(); ax.grid(axis="x", visible=False)
    return _save(fig, ctx, "fig_ml_09_error_by_stage.png")


def fig_bias_by_rul(ctx):
    """Середня знакова помилка залежно від справжнього RUL: вище нуля прогноз запізнілий (небезпечний)."""
    oof = ctx["oof_table"]
    edges = np.arange(0, 151, 15)
    centers = (edges[:-1] + edges[1:]) / 2
    fig, ax = plt.subplots(figsize=(7.5, 4))
    for name in MODELS:
        bias = [(oof.loc[(oof["rul"] > lo) & (oof["rul"] <= hi), f"pred_{name}"] - oof.loc[(oof["rul"] > lo) & (oof["rul"] <= hi), "rul"]).mean()
                for lo, hi in zip(edges[:-1], edges[1:])]
        ax.plot(centers, bias, marker="o", color=COLORS[name], label=LABELS[name])
    ax.axhline(0, color="#333333", linewidth=1)
    ax.set_xlabel("Справжній RUL, цикли"); ax.set_ylabel("Середня помилка = прогноз - факт, цикли")
    ax.set_title("Зсув прогнозу залежно від стадії (вище нуля: прогноз запізнілий)")
    ax.legend()
    return _save(fig, ctx, "fig_ml_10_bias_by_rul.png")


def confusion_counts(oof, pred_col, threshold=ALARM_THRESHOLD):
    actual = oof["rul"] <= threshold
    pred = oof[pred_col] <= threshold
    return int((actual & pred).sum()), int((~actual & pred).sum()), int((actual & ~pred).sum()), int((~actual & ~pred).sum())  # TP, FP, FN, TN


def fig_alarm_confusion(ctx):
    """Матриця помилок для рішення контракту «RUL ≤ 20: створити наряд» (модель для оракула)."""
    name = ctx["production"]["name"]
    tp, fp, fn, tn = confusion_counts(ctx["oof_table"], f"pred_{name}")
    mat = np.array([[tn, fp], [fn, tp]])
    fig, ax = plt.subplots(figsize=(5.2, 4.4))
    ax.imshow(mat, cmap="Blues")
    for i in range(2):
        for j in range(2):
            ax.text(j, i, f"{mat[i, j]}", ha="center", va="center", fontsize=14, color="white" if mat[i, j] > mat.max() / 2 else "black")
    ax.set_xticks([0, 1]); ax.set_xticklabels([f"прогноз RUL > {ALARM_THRESHOLD}", f"прогноз RUL ≤ {ALARM_THRESHOLD}"])
    ax.set_yticks([0, 1]); ax.set_yticklabels([f"факт RUL > {ALARM_THRESHOLD}", f"факт RUL ≤ {ALARM_THRESHOLD}"])
    ax.grid(False)
    recall = tp / (tp + fn) if tp + fn else float("nan"); precision = tp / (tp + fp) if tp + fp else float("nan")
    ax.set_title(f"{LABELS[name]}: рішення «створити наряд»\nповнота {recall:.2f}, точність {precision:.2f}")
    ctx["alarm"] = {"tp": tp, "fp": fp, "fn": fn, "tn": tn, "recall": recall, "precision": precision}
    return _save(fig, ctx, "fig_ml_11_alarm_confusion.png")


def fig_trajectories(ctx):
    """Прогноз протягом життя чотирьох перевірочних двигунів (модель для оракула)."""
    name = ctx["production"]["name"]
    oof = ctx["oof_table"]
    lengths = oof.groupby("unit")["cycle"].max().sort_values()
    units = [lengths.index[int(q * (len(lengths) - 1))] for q in (0.1, 0.4, 0.7, 0.95)]
    fig, axes = plt.subplots(2, 2, figsize=(10, 6), sharey=True)
    for ax, u in zip(axes.ravel(), units):
        g = oof[oof["unit"] == u].sort_values("cycle")
        ax.plot(g["cycle"], g["rul"], color="#333333", label="справжній RUL")
        ax.plot(g["cycle"], g[f"pred_{name}"], color=COLORS[name], label="прогноз", alpha=0.9)
        ax.axhline(ALARM_THRESHOLD, color="#999999", linestyle=":")
        ax.set_title(f"Двигун {u}")
        ax.set_xlabel("Цикл"); ax.set_ylabel("RUL, цикли")
    axes[0, 0].legend()
    fig.suptitle(f"Прогноз {LABELS[name]} протягом життя двигуна (пунктир: поріг наряду, {ALARM_THRESHOLD} циклів)", y=1.0)
    return _save(fig, ctx, "fig_ml_12_trajectories.png")


def make_all(ctx):
    paths = []
    for fn in (fig_lstm_learning, fig_rf_learning, fig_pred_vs_actual, fig_residuals, fig_importance, fig_shap_summary,
               fig_comparison, fig_hyperparameters, fig_error_by_stage, fig_bias_by_rul, fig_alarm_confusion, fig_trajectories):
        paths.append(fn(ctx))
    ctx["figure_paths"] = paths
    return paths
