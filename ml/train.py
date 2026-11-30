"""Перехресна перевірка, підбір гіперпараметрів і фінальне навчання трьох моделей.

Схема (ЛР 1, розділ 6.4):
 - навчальні двигуни ділимо на 5 груп (GroupKFold за двигунами, групи записані в data/processed/train.csv);
 - у кожному фолді нормалізацію обчислюємо лише за навчальними двигунами фолда;
 - гіперпараметри обираємо за середнім RMSE на перевірочних двигунах фолдів;
 - тестову вибірку (test_FD001) не використовуємо до фінального оцінювання.
"""

import itertools
import time
from dataclasses import dataclass

import numpy as np
import pandas as pd

from .config import EVAL_MAX_RUL, N_FOLDS, SEED, SENSORS
from .features import Standardizer, build_windows
from .metrics import all_metrics, rmse
from .models import fit_baseline, fit_lstm, fit_rf, predict_baseline, predict_lstm, predict_rf

# --- Сітки гіперпараметрів ---------------------------------------------------
GRID_RF = {"max_depth": [8, 12, None], "min_samples_leaf": [5, 10, 20], "max_features": [0.3, 0.6]}
RF_FIXED = {"n_estimators": 150}
GRID_LSTM = {"hidden": [32, 64], "lr": [0.001, 0.003]}
LSTM_FIXED = {"dropout": 0.2, "batch": 256}
LSTM_MAX_EPOCHS = 40

GRID_RF_FAST = {"max_depth": [8, 12], "min_samples_leaf": [10], "max_features": [0.5]}
RF_FIXED_FAST = {"n_estimators": 40}
GRID_LSTM_FAST = {"hidden": [32], "lr": [0.003]}
LSTM_MAX_EPOCHS_FAST = 6


def expand(grid: dict, fixed: dict) -> list[dict]:
    keys = list(grid)
    return [{**fixed, **dict(zip(keys, values))} for values in itertools.product(*(grid[k] for k in keys))]


@dataclass
class FoldData:
    fold: int
    Xtr: np.ndarray        # вікна навчальних двигунів фолда
    ytr: np.ndarray        # RUL, обмежений числом 125
    unit_tr: np.ndarray    # номер двигуна кожного навчального вікна
    Xva: np.ndarray        # вікна перевірочних двигунів (лише рядки з RUL <= 150)
    yva: np.ndarray        # справжній RUL перевірочних рядків
    yva_cap: np.ndarray    # той самий RUL, обмежений числом 125 (лише для кривої навчання)
    meta: pd.DataFrame     # unit, cycle, rul, fold перевірочних рядків


def make_folds(train: pd.DataFrame) -> list[FoldData]:
    train = train.sort_values(["unit", "cycle"]).reset_index(drop=True)
    folds = []
    for fold in range(N_FOLDS):
        tr = train[train["fold"] != fold]
        va = train[train["fold"] == fold]
        # захист від витоку: жоден двигун не може бути одразу в навчанні й перевірці
        assert set(tr["unit"]).isdisjoint(set(va["unit"]))
        scaler = Standardizer.fit(tr[SENSORS].to_numpy(dtype=float))  # лише за навчальними двигунами
        Xtr, _ = build_windows(tr, scaler)
        Xva_all, _ = build_windows(va, scaler)
        mask = (va["rul"] <= EVAL_MAX_RUL).to_numpy()
        folds.append(
            FoldData(
                fold=fold,
                Xtr=Xtr,
                ytr=tr["rul_cap"].to_numpy(dtype=float),
                unit_tr=tr["unit"].to_numpy(),
                Xva=Xva_all[mask],
                yva=va["rul"].to_numpy(dtype=float)[mask],
                yva_cap=va["rul_cap"].to_numpy(dtype=float)[mask],
                meta=va.loc[mask, ["unit", "cycle", "rul"]].assign(fold=fold).reset_index(drop=True),
            )
        )
    return folds


def _summarize(rows: list[dict]) -> dict:
    df = pd.DataFrame(rows)
    return {
        "cv_rmse_mean": df["rmse"].mean(), "cv_rmse_std": df["rmse"].std(ddof=1),
        "cv_score_mean": df["score"].mean(), "cv_score_std": df["score"].std(ddof=1),
        "cv_mae_mean": df["mae"].mean(), "cv_r2_mean": df["r2"].mean(),
        "fit_seconds_mean": df["fit_seconds"].mean(),
    }


def run_cv(name: str, combos: list[dict], fds: list[FoldData], fit, predict, log=print):
    """Перебирає комбінації гіперпараметрів. fit(fd, params) -> (модель, історія або None).

    Повертає: таблицю комбінацій, таблицю фолдів, прогнози поза навчанням (OOF) і історії навчання."""
    combo_rows, fold_rows, oof, histories = [], [], {}, {}
    for ci, params in enumerate(combos):
        rows, preds, hists = [], [], []
        for fd in fds:
            start = time.perf_counter()
            model, hist = fit(fd, params)
            secs = time.perf_counter() - start
            pred = predict(model, fd.Xva)
            m = all_metrics(fd.yva, pred)
            rows.append({**m, "fit_seconds": secs, "best_epoch": (hist or {}).get("best_epoch")})
            fold_rows.append({"model": name, "combo": ci, "fold": fd.fold, **m, "fit_seconds": secs})
            preds.append(pred)
            hists.append(hist)
        summary = _summarize(rows)
        best_epochs = [r["best_epoch"] for r in rows if r["best_epoch"] is not None]
        combo_rows.append({"model": name, "combo": ci, **params, **summary,
                           "best_epoch_mean": float(np.mean(best_epochs)) if best_epochs else None})
        oof[ci], histories[ci] = np.concatenate(preds), hists
        log(f"  [{name}] {ci + 1}/{len(combos)} {params} -> RMSE {summary['cv_rmse_mean']:.2f} ± {summary['cv_rmse_std']:.2f}")
    return pd.DataFrame(combo_rows), pd.DataFrame(fold_rows), oof, histories


# --- Адаптери fit/predict для кожної моделі ------------------------------------
def fit_baseline_fold(fd, params):
    return fit_baseline(fd.Xtr, fd.ytr), None


def fit_rf_fold(fd, params):
    return fit_rf(fd.Xtr, fd.ytr, params), None


def make_lstm_fold_fit(max_epochs):
    def _fit(fd, params):
        return fit_lstm(fd.Xtr, fd.ytr, params, val_windows=fd.Xva, val_y_true=fd.yva, val_y_cap=fd.yva_cap, max_epochs=max_epochs)
    return _fit


def rf_learning_curve(fds: list[FoldData], params: dict, sizes: list[int], log=print) -> pd.DataFrame:
    """Крива навчання за розміром вибірки: RMSE на перевірочних двигунах залежно від кількості навчальних двигунів."""
    rng = np.random.default_rng(SEED)
    rows = []
    for fd in fds:
        units = np.unique(fd.unit_tr)
        order = rng.permutation(units)
        for n in sizes:
            chosen = order[:n]
            mask = np.isin(fd.unit_tr, chosen)
            model = fit_rf(fd.Xtr[mask], fd.ytr[mask], params)
            rows.append({"fold": fd.fold, "n_engines": n, "rmse": rmse(fd.yva, predict_rf(model, fd.Xva))})
        log(f"  [крива навчання RF] фолд {fd.fold} готовий")
    return pd.DataFrame(rows)


def oof_meta(fds: list[FoldData]) -> pd.DataFrame:
    return pd.concat([fd.meta for fd in fds], ignore_index=True)
