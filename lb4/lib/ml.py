"""Спільне для ML-експериментів ЛР 4: дані, масштабування, параметри моделей із ЛР 3, метрики сигналу тривоги."""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestRegressor

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from ml.config import ALARM_THRESHOLD, ARTIFACTS, SENSORS  # noqa: E402
from ml.data import load_processed  # noqa: E402
from ml.features import Standardizer, build_windows, last_windows, window_features  # noqa: E402
from ml.metrics import all_metrics, nasa_score, rmse  # noqa: E402
from ml.models import clip_rul, fit_baseline, fit_lstm, predict_baseline, predict_lstm, predict_rf  # noqa: E402

# Параметри, обрані в ЛР 3 перехресною перевіркою (див. ml/artifacts/metrics.json: best_rf, best_lstm, lstm_final_epochs)
RF_PARAMS = {"n_estimators": 150, "max_depth": None, "min_samples_leaf": 5, "max_features": 0.3}
LSTM_PARAMS = {"hidden": 64, "lr": 0.003, "dropout": 0.2, "batch": 256}
LSTM_EPOCHS = 16


def fit_rf_seed(windows, y, seed: int, params: dict = RF_PARAMS):
    """Те саме, що ml.models.fit_rf, але з довільним seed (там він зафіксований константою)."""
    m = RandomForestRegressor(n_estimators=params["n_estimators"], max_depth=params["max_depth"], min_samples_leaf=params["min_samples_leaf"],
                              max_features=params["max_features"], n_jobs=-1, random_state=seed)
    return m.fit(window_features(windows), y)


def load_data():
    train, test, labels = load_processed()
    train = train.sort_values(["unit", "cycle"]).reset_index(drop=True)
    return train, test, labels


def test_set(test, labels, scaler):
    X, meta = last_windows(test, scaler)
    y = labels.set_index("unit").loc[meta["unit"], "rul"].to_numpy(dtype=float)
    return X, y, meta


def alarm_metrics(y_true, y_pred, thr: int = ALARM_THRESHOLD) -> dict:
    """Тривога = прогноз ≤ thr (так оракул створює наряд). Позитив = справжній залишок ≤ thr."""
    pos = y_true <= thr
    alarm = y_pred <= thr
    tp = int((pos & alarm).sum()); fp = int((~pos & alarm).sum()); fn = int((pos & ~alarm).sum())
    return {"positives": int(pos.sum()), "alarms": int(alarm.sum()), "tp": tp, "fp": fp, "fn": fn,
            "recall": tp / (tp + fn) if tp + fn else None, "precision": tp / (tp + fp) if tp + fp else None}


def metrics_row(y_true, y_pred) -> dict:
    m = all_metrics(y_true, y_pred)
    return {"rmse": float(m["rmse"]), "mae": float(m["mae"]), "nasa_score": float(m["score"]) if "score" in m else float(nasa_score(y_true, y_pred)), **{f"alarm_{k}": v for k, v in alarm_metrics(y_true, y_pred).items()}}
