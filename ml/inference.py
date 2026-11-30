"""Збереження, завантаження й використання навченої моделі.

Модель зберігається одним файлом разом із параметрами нормалізації, списком датчиків і довжиною вікна.
SHA-256 цього файлу є версією моделі (modelVersion), яка реєструється в контракті.
Сервіс моделі й навчання користуються одним і тим самим кодом, тому розбіжностей в ознаках немає.
"""

import hashlib
from dataclasses import dataclass
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
import torch

from .config import RUL_CAP, SENSORS, WINDOW
from .features import Standardizer, engine_windows
from .models import LSTMRegressor, predict_baseline, predict_lstm, predict_rf


def file_sha256(path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def save_sklearn_bundle(path: Path, kind: str, model, scaler: Standardizer, extra: dict | None = None) -> None:
    bundle = {"kind": kind, "model": model, "scaler": scaler.to_dict(), "sensors": SENSORS, "window": WINDOW, "rul_cap": RUL_CAP}
    bundle.update(extra or {})
    joblib.dump(bundle, path, compress=3)


def save_lstm_bundle(path: Path, model: LSTMRegressor, scaler: Standardizer, params: dict, extra: dict | None = None) -> None:
    bundle = {
        "kind": "lstm",
        "state_dict": model.state_dict(),
        "hidden": int(params["hidden"]),
        "dropout": float(params.get("dropout", 0.2)),
        "scaler": scaler.to_dict(),
        "sensors": SENSORS,
        "window": WINDOW,
        "rul_cap": RUL_CAP,
    }
    bundle.update(extra or {})
    torch.save(bundle, path)


@dataclass
class LoadedModel:
    kind: str
    model: object
    scaler: Standardizer
    window: int
    sensors: list
    sha256: str
    path: Path

    def predict_windows(self, windows: np.ndarray) -> np.ndarray:
        if self.kind == "baseline":
            return predict_baseline(self.model, windows)
        if self.kind == "rf":
            return predict_rf(self.model, windows)
        return predict_lstm(self.model, windows)

    def window_from_rows(self, rows: pd.DataFrame) -> np.ndarray:
        """rows: показники одного двигуна по циклах (стовпці cycle і датчики). Повертає останнє вікно (1, window, датчики)."""
        rows = rows.sort_values("cycle")
        values = self.scaler.transform(rows[self.sensors].to_numpy(dtype=float))
        return engine_windows(values, self.window)[-1:]

    def predict_rows(self, rows: pd.DataFrame) -> float:
        return float(self.predict_windows(self.window_from_rows(rows))[0])


def load_model(path, expected_sha256: str | None = None) -> LoadedModel:
    """Завантажує модель. Якщо передано очікуваний хеш (з контракту), файл із іншим хешем не відкривається."""
    path = Path(path)
    digest = file_sha256(path)
    if expected_sha256 is not None and digest.lower() != expected_sha256.lower().removeprefix("0x"):
        raise ValueError(f"Хеш файлу моделі {digest} не збігається з очікуваним {expected_sha256}")
    if path.suffix == ".pt":
        bundle = torch.load(path, weights_only=True)  # лише тензори й прості типи, без виконання коду з файлу
        model = LSTMRegressor(len(bundle["sensors"]), hidden=bundle["hidden"], dropout=bundle["dropout"])
        model.load_state_dict(bundle["state_dict"])
        model.eval()
    else:
        bundle = joblib.load(path)
        model = bundle["model"]
        if hasattr(model, "n_jobs"):
            model.n_jobs = 1  # послідовне усереднення дерев: той самий вхід дає той самий результат до останнього біта
    return LoadedModel(
        kind=bundle["kind"],
        model=model,
        scaler=Standardizer.from_dict(bundle["scaler"]),
        window=bundle["window"],
        sensors=bundle["sensors"],
        sha256=digest,
        path=path,
    )
