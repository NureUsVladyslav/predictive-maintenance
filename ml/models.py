"""Три моделі з ЛР 1: базовий метод (лінійна регресія), Random Forest і LSTM.

Кожна функція fit_* приймає вікна показників (масив: вікно x датчики) і повертає навчену модель.
Прогноз завжди обмежується діапазоном 0...RUL_CAP: залишковий ресурс не може бути від'ємним,
а навчальні значення обмежено числом 125.
"""

import copy
import time

import numpy as np
import torch
from sklearn.ensemble import RandomForestRegressor
from sklearn.linear_model import LinearRegression
from torch import nn

from .config import BASELINE_SENSORS, EVAL_MAX_RUL, RUL_CAP, SEED, SENSORS
from .features import window_features
from .metrics import rmse

BASELINE_IDX = [SENSORS.index(s) for s in BASELINE_SENSORS]


def clip_rul(pred) -> np.ndarray:
    return np.clip(np.asarray(pred, dtype=float), 0.0, float(RUL_CAP))


# --- 1. Базовий метод: лінійна регресія на показниках останнього циклу ------------
def baseline_features(windows: np.ndarray) -> np.ndarray:
    return windows[:, -1, BASELINE_IDX]


def fit_baseline(windows: np.ndarray, y: np.ndarray) -> LinearRegression:
    return LinearRegression().fit(baseline_features(windows), y)


def predict_baseline(model, windows: np.ndarray) -> np.ndarray:
    return clip_rul(model.predict(baseline_features(windows)))


# --- 2. Random Forest на віконних ознаках --------------------------------------
def fit_rf(windows: np.ndarray, y: np.ndarray, params: dict) -> RandomForestRegressor:
    model = RandomForestRegressor(
        n_estimators=params.get("n_estimators", 200),
        max_depth=params.get("max_depth"),
        min_samples_leaf=params.get("min_samples_leaf", 5),
        max_features=params.get("max_features", 0.5),
        n_jobs=-1,
        random_state=SEED,
    )
    return model.fit(window_features(windows), y)


def predict_rf(model, windows: np.ndarray) -> np.ndarray:
    return clip_rul(model.predict(window_features(windows)))


# --- 3. LSTM ---------------------------------------------------------------------
class LSTMRegressor(nn.Module):
    """Читає вікно показників цикл за циклом; за останнім прихованим станом видає RUL / RUL_CAP."""

    def __init__(self, n_features: int, hidden: int = 64, dropout: float = 0.2):
        super().__init__()
        self.lstm = nn.LSTM(n_features, hidden, batch_first=True)
        self.drop = nn.Dropout(dropout)
        self.head = nn.Linear(hidden, 1)

    def forward(self, x):
        out, _ = self.lstm(x)
        return self.head(self.drop(out[:, -1, :])).squeeze(-1)


def predict_lstm(model: LSTMRegressor, windows: np.ndarray, batch: int = 2048) -> np.ndarray:
    model.eval()
    preds = []
    with torch.no_grad():
        for i in range(0, len(windows), batch):
            x = torch.as_tensor(windows[i : i + batch], dtype=torch.float32)
            preds.append(model(x).numpy())
    return clip_rul(np.concatenate(preds) * RUL_CAP)


def fit_lstm(
    windows: np.ndarray,
    y: np.ndarray,
    params: dict,
    val_windows: np.ndarray | None = None,
    val_y_true: np.ndarray | None = None,
    val_y_cap: np.ndarray | None = None,
    max_epochs: int = 40,
    patience: int = 8,
    fixed_epochs: int | None = None,
    seed: int = SEED,
):
    """Навчає LSTM.

    Якщо передано перевірочні дані, після кожної епохи рахується RMSE на них, зберігається найкраща
    епоха (рання зупинка). Якщо задано fixed_epochs, навчання йде рівно стільки епох (для фінальної
    моделі на всіх навчальних двигунах, де перевірочних даних немає).
    Повертає (модель, історія); історія містить train_rmse, val_rmse, val_rmse_cap для кожної епохи.
    """
    torch.manual_seed(seed)
    np.random.seed(seed)
    rng = np.random.default_rng(seed)

    model = LSTMRegressor(windows.shape[2], hidden=params["hidden"], dropout=params.get("dropout", 0.2))
    opt = torch.optim.Adam(model.parameters(), lr=params["lr"])
    loss_fn = nn.MSELoss()
    x_all = torch.as_tensor(windows, dtype=torch.float32)
    y_all = torch.as_tensor(y / RUL_CAP, dtype=torch.float32)
    batch = params.get("batch", 256)
    epochs = fixed_epochs or max_epochs

    history = {"train_rmse": [], "val_rmse": [], "val_rmse_cap": []}
    best_val, best_state, best_epoch, bad = float("inf"), None, 0, 0
    for epoch in range(1, epochs + 1):
        model.train()
        order = rng.permutation(len(x_all))
        total, count = 0.0, 0
        for i in range(0, len(order), batch):
            idx = torch.as_tensor(order[i : i + batch])
            opt.zero_grad()
            loss = loss_fn(model(x_all[idx]), y_all[idx])
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            total += loss.item() * len(idx)
            count += len(idx)
        history["train_rmse"].append(float(np.sqrt(total / count)) * RUL_CAP)

        if val_windows is not None:
            pred = predict_lstm(model, val_windows)
            val = rmse(val_y_true, pred)  # на справжніх значеннях RUL (так оцінюємо моделі)
            history["val_rmse"].append(val)
            history["val_rmse_cap"].append(rmse(val_y_cap, pred))  # на обмежених, для порівняння з train_rmse
            if val < best_val - 1e-6:
                best_val, best_state, best_epoch, bad = val, copy.deepcopy(model.state_dict()), epoch, 0
            else:
                bad += 1
                if fixed_epochs is None and bad >= patience:
                    break

    if best_state is not None and fixed_epochs is None:
        model.load_state_dict(best_state)
    history["best_epoch"] = best_epoch if best_state is not None else epochs
    return model, history


def timed(fn, *args, **kwargs):
    start = time.perf_counter()
    result = fn(*args, **kwargs)
    return result, time.perf_counter() - start
