"""Метрики якості (ЛР 1, таблиця 6.4): RMSE, Score, RMSE за стадіями; додатково MAE, R² і довірчий інтервал."""

import numpy as np

from .config import STAGES


def rmse(y_true, y_pred) -> float:
    return float(np.sqrt(np.mean((np.asarray(y_pred) - np.asarray(y_true)) ** 2)))


def mae(y_true, y_pred) -> float:
    return float(np.mean(np.abs(np.asarray(y_pred) - np.asarray(y_true))))


def r2(y_true, y_pred) -> float:
    y_true, y_pred = np.asarray(y_true, float), np.asarray(y_pred, float)
    ss_res = np.sum((y_true - y_pred) ** 2)
    ss_tot = np.sum((y_true - y_true.mean()) ** 2)
    return float(1 - ss_res / ss_tot)


def nasa_score(y_true, y_pred) -> float:
    """Асиметричний Score з [14]: d = прогноз - факт. Запізнілий прогноз (d > 0) штрафується сильніше."""
    d = np.asarray(y_pred, float) - np.asarray(y_true, float)
    return float(np.sum(np.where(d < 0, np.exp(-d / 13) - 1, np.exp(d / 10) - 1)))


def stage_rmse(y_true, y_pred) -> dict:
    """RMSE окремо для стадій життя: поблизу відмови, посередині, на початку."""
    y_true, y_pred = np.asarray(y_true, float), np.asarray(y_pred, float)
    out = {}
    for name, lo, hi in STAGES:
        mask = (y_true > lo) & (y_true <= hi) if lo > 0 else (y_true <= hi)
        out[name] = rmse(y_true[mask], y_pred[mask]) if mask.any() else float("nan")
    return out


def all_metrics(y_true, y_pred) -> dict:
    return {
        "rmse": rmse(y_true, y_pred),
        "mae": mae(y_true, y_pred),
        "score": nasa_score(y_true, y_pred),
        "r2": r2(y_true, y_pred),
        **{f"rmse_{name}": value for name, value in stage_rmse(y_true, y_pred).items()},
    }


def bootstrap_ci(y_true, y_pred, metric=rmse, n_boot: int = 2000, seed: int = 42, alpha: float = 0.05):
    """95 % довірчий інтервал методом бутстрепу: випадково перебираємо двигуни з поверненням."""
    y_true, y_pred = np.asarray(y_true, float), np.asarray(y_pred, float)
    rng = np.random.default_rng(seed)
    n = len(y_true)
    values = np.empty(n_boot)
    for i in range(n_boot):
        idx = rng.integers(0, n, n)
        values[i] = metric(y_true[idx], y_pred[idx])
    return float(np.quantile(values, alpha / 2)), float(np.quantile(values, 1 - alpha / 2))
