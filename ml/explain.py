"""Пояснення рішень моделі.

Для Random Forest використовується SHAP (TreeExplainer): прогноз = середній прогноз + сума внесків ознак.
Для LSTM, де швидкого точного SHAP немає, використовується метод «вимкнення датчика»: датчик у вікні
замінюється середнім навчальним значенням, і дивимось, як змінився прогноз. Це не SHAP, і так це й
позначається в відповіді сервісу.
"""

import numpy as np
import shap

from .config import SENSORS
from .features import feature_names, window_features
from .models import predict_lstm


def compute_rf_shap(rf, windows: np.ndarray, fast: bool = False, n_sample: int = 800, seed: int = 42) -> dict:
    """Глобальні SHAP-значення на випадковій вибірці навчальних вікон (для графіків важливості ознак)."""
    rng = np.random.default_rng(seed)
    n = 150 if fast else n_sample
    idx = rng.choice(len(windows), size=min(n, len(windows)), replace=False)
    feats = window_features(windows[idx])
    explainer = shap.TreeExplainer(rf)
    values = explainer.shap_values(feats)
    return {"values": np.asarray(values), "features": feats, "names": feature_names(), "expected": float(np.ravel(explainer.expected_value)[0])}


class RFExplainer:
    """Пояснення одного рішення Random Forest. Створюється один раз: побудова TreeExplainer недешева."""

    method = "SHAP (TreeExplainer)"

    def __init__(self, rf):
        self.explainer = shap.TreeExplainer(rf)
        self.names = feature_names()

    def explain(self, window: np.ndarray, top: int = 5) -> dict:
        """window: (1, вікно, датчики), нормалізоване. Внесок у циклах: від'ємний скорочує прогнозований RUL."""
        feats = window_features(window)
        values = np.asarray(self.explainer.shap_values(feats))[0]
        expected = float(np.ravel(self.explainer.expected_value)[0])
        per_sensor = values.reshape(len(SENSORS), 4).sum(axis=1)  # внески чотирьох ознак датчика додаємо
        order = np.argsort(-np.abs(per_sensor))[:top]
        return {
            "method": self.method,
            "expected": expected,
            "raw_prediction": expected + float(values.sum()),
            "factors": [{"sensor": SENSORS[i], "impact_cycles": float(per_sensor[i])} for i in order],
        }


class OcclusionExplainer:
    method = "вимкнення датчика (не SHAP)"

    def __init__(self, lstm_model):
        self.model = lstm_model

    def explain(self, window: np.ndarray, top: int = 5) -> dict:
        base = float(predict_lstm(self.model, window)[0])
        impacts = []
        for j in range(len(SENSORS)):
            muted = window.copy()
            muted[:, :, j] = 0.0  # після нормалізації 0 = середнє навчальне значення
            impacts.append(base - float(predict_lstm(self.model, muted)[0]))
        impacts = np.array(impacts)
        order = np.argsort(-np.abs(impacts))[:top]
        return {"method": self.method, "expected": None, "raw_prediction": base,
                "factors": [{"sensor": SENSORS[i], "impact_cycles": float(impacts[i])} for i in order]}
