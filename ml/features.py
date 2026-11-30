"""Ознаки: нормалізація, вікна показників і віконні ознаки для Random Forest.

Цей самий код використовують і навчання, і сервіс моделі в роботі системи.
Так модель під час роботи отримує ознаки точно так, як під час навчання.
"""

from dataclasses import dataclass

import numpy as np
import pandas as pd
from numpy.lib.stride_tricks import sliding_window_view

from .config import SENSORS, WINDOW


@dataclass
class Standardizer:
    """Нормалізація «середнє 0, розкид 1». Параметри обчислюються лише за навчальними двигунами."""

    mean: np.ndarray
    std: np.ndarray

    @classmethod
    def fit(cls, values: np.ndarray) -> "Standardizer":
        mean = values.mean(axis=0)
        std = values.std(axis=0)
        std[std == 0] = 1.0  # захист від ділення на нуль для сталих ознак
        return cls(mean=mean, std=std)

    def transform(self, values: np.ndarray) -> np.ndarray:
        return (values - self.mean) / self.std

    def to_dict(self) -> dict:
        return {"mean": self.mean.tolist(), "std": self.std.tolist()}

    @classmethod
    def from_dict(cls, data: dict) -> "Standardizer":
        return cls(mean=np.array(data["mean"], dtype=float), std=np.array(data["std"], dtype=float))


def engine_windows(values: np.ndarray, window: int = WINDOW) -> np.ndarray:
    """Вікна одного двигуна.

    values: масив (кількість циклів, кількість датчиків), цикли йдуть підряд.
    Результат: масив (кількість циклів, window, кількість датчиків); вікно i закінчується на циклі i.
    На початку життя, коли циклів менше за window, перший рядок повторюється.
    """
    pad = np.repeat(values[:1], window - 1, axis=0)
    padded = np.concatenate([pad, values], axis=0)
    windows = sliding_window_view(padded, (window, values.shape[1]))[:, 0]
    return np.ascontiguousarray(windows)


def build_windows(df: pd.DataFrame, scaler: Standardizer, window: int = WINDOW):
    """Вікна для всіх двигунів таблиці (кожен двигун окремо, щоб вікна не перетинали межі двигунів).

    Повертає масив вікон і таблицю з номером двигуна та циклом кожного вікна.
    """
    df = df.sort_values(["unit", "cycle"])
    parts, meta = [], []
    for unit, g in df.groupby("unit", sort=True):
        values = scaler.transform(g[SENSORS].to_numpy(dtype=float))
        parts.append(engine_windows(values, window))
        meta.append(g[["unit", "cycle"]])
    return np.concatenate(parts, axis=0), pd.concat(meta, ignore_index=True)


def last_windows(df: pd.DataFrame, scaler: Standardizer, window: int = WINDOW):
    """Одне вікно на двигун: останнє відоме вікно (так оцінюється тест і працює оракул)."""
    windows, meta = [], []
    for unit, g in df.sort_values(["unit", "cycle"]).groupby("unit", sort=True):
        values = scaler.transform(g[SENSORS].to_numpy(dtype=float))
        windows.append(engine_windows(values, window)[-1:])
        meta.append({"unit": unit, "cycle": int(g["cycle"].iloc[-1])})
    return np.concatenate(windows, axis=0), pd.DataFrame(meta)


# --- Віконні ознаки для Random Forest --------------------------------------
STAT_NAMES = ["last", "mean", "std", "slope"]


def feature_names() -> list[str]:
    return [f"{sensor}_{stat}" for sensor in SENSORS for stat in STAT_NAMES]


def window_features(windows: np.ndarray) -> np.ndarray:
    """Із кожного вікна (window x датчики) робить 4 ознаки на датчик:
    останнє значення, середнє, розкид і нахил тренду (зміна за цикл)."""
    n, w, f = windows.shape
    t = np.arange(w, dtype=float)
    t_centered = t - t.mean()
    last = windows[:, -1, :]
    mean = windows.mean(axis=1)
    std = windows.std(axis=1)
    slope = (windows - mean[:, None, :]).__mul__(t_centered[None, :, None]).sum(axis=1) / (t_centered**2).sum()
    # порядок стовпців: s2_last, s2_mean, s2_std, s2_slope, s3_last, ...
    stacked = np.stack([last, mean, std, slope], axis=2)  # (n, f, 4)
    return stacked.reshape(n, f * 4)
