"""Експеримент 6. Стійкість моделей до спотворених даних датчиків (ЛР 4: не менше трьох рівнів спотворення).

Гіпотеза: помилка зростає з рівнем спотворення; Random Forest стійкіший до шуму, ніж LSTM; зсув (дрейф калібрування)
  шкодить найбільше, бо його неможливо усереднити; повнота сигналу тривоги (прогноз ≤ 20 при справжньому ≤ 20) падає раніше за RMSE.
Метод: у вікні кожного тестового двигуна (100 двигунів, усі рядки двигуна) спотворюються показники датчиків, потім модель із
  ml/artifacts (ті самі файли, що працюють у системі) дає прогноз. Типи спотворень, по 4 рівні, REPEATS випадкових повторів кожен:
  noise  — гауссів шум із σ = k · (σ датчика у навчальних даних), k = 0.1, 0.25, 0.5, 1.0;
  missing — частка p = 0.05, 0.10, 0.20, 0.40 показників зникає; пропуски заповнює попереднє значення (forward fill);
  drift  — усі датчики зсунуто на k · σ із випадковим знаком, k = 0.25, 0.5, 1.0, 2.0;
  spikes — частка p = 0.02, 0.05, 0.10 показників замінено викидом ±(5…8)·σ.
  Додатково: скільки вхідних даних відхилив би сервіс моделі (правило |z| > 8, model-service/app.py: MAX_ABS_Z).
Запуск: python lb4/scripts/exp06_robustness.py   (LB4_REPEATS=5)
"""
import os, sys, zlib
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import numpy as np, pandas as pd
from lb4.lib import ml
from lb4.lib.common import environment_info, exp_dir, write_json
from ml.inference import load_model

REPEATS = int(os.environ.get("LB4_REPEATS", 5))
MAX_ABS_Z = 8.0  # model-service/app.py
out = exp_dir("exp06_robustness")
train, test, labels = ml.load_data()
sensors = ml.SENSORS
sigma = train[sensors].std().to_numpy(float)
mu = train[sensors].mean().to_numpy(float)
models = {"baseline": "baseline.joblib", "rf": "random_forest.joblib", "lstm": "lstm.pt"}
loaded = {k: load_model(ml.ARTIFACTS / v) for k, v in models.items()}
units = sorted(test["unit"].unique())
y_true = labels.set_index("unit").loc[units, "rul"].to_numpy(float)
by_unit = {u: test[test["unit"] == u].sort_values("cycle")[["cycle"] + sensors].reset_index(drop=True) for u in units}
WINDOW = 30


def distort(df: pd.DataFrame, kind: str, level: float, rng) -> pd.DataFrame:
    d = df.copy()
    v = d[sensors].to_numpy(float).copy()
    if kind == "noise":
        v += rng.normal(0, level, v.shape) * sigma
    elif kind == "drift":
        v += rng.choice([-1.0, 1.0], size=len(sensors)) * level * sigma
    elif kind == "spikes":
        mask = rng.random(v.shape) < level
        v[mask] += rng.choice([-1.0, 1.0], size=v.shape)[mask] * rng.uniform(5, 8, v.shape)[mask] * np.broadcast_to(sigma, v.shape)[mask]
    elif kind == "missing":
        mask = rng.random(v.shape) < level
        v[mask] = np.nan
        tmp = pd.DataFrame(v).ffill().bfill()
        v = tmp.fillna(pd.Series(mu)).to_numpy(float)
    d[sensors] = v
    return d


LEVELS = {"noise": [0.1, 0.25, 0.5, 1.0], "missing": [0.05, 0.10, 0.20, 0.40], "drift": [0.25, 0.5, 1.0, 2.0], "spikes": [0.02, 0.05, 0.10]}
rows = []
def evaluate(kind, level, rep, data):
    z_rej = 0
    # правило сервісу моделі: відхиляється двигун, у якому хоча б один показник вікна має |z| > MAX_ABS_Z
    for u in units:
        win = data[u].tail(WINDOW)
        z = np.abs((win[sensors].to_numpy(float) - loaded["rf"].scaler.mean) / loaded["rf"].scaler.std)
        z_rej += int((z > MAX_ABS_Z).any())
    for name, lm in loaded.items():
        pred = np.array([lm.predict_rows(data[u]) for u in units])
        rows.append({"kind": kind, "level": level, "repeat": rep, "model": name, "rejected_by_service": z_rej, "mean_pred_shift": float(np.mean(pred - y_true)),
                     **ml.metrics_row(y_true, pred)})

for name in ("clean",):
    evaluate("clean", 0.0, 0, by_unit)
    print("чисті дані: готово", flush=True)
for kind, levels in LEVELS.items():
    for level in levels:
        for rep in range(REPEATS):
            rng = np.random.default_rng(1000 * rep + int(level * 1000) + zlib.crc32(kind.encode()) % 997)
            data = {u: distort(by_unit[u], kind, level, rng) for u in units}
            evaluate(kind, level, rep + 1, data)
        sub = [r for r in rows if r["kind"] == kind and r["level"] == level]
        print(f"{kind:8s} {level:5}: " + ", ".join(f"{m} {np.mean([r['rmse'] for r in sub if r['model']==m]):.1f}" for m in loaded), flush=True)
write_json(out / "raw.json", {"meta": {"repeats": REPEATS, "levels": LEVELS, "max_abs_z": MAX_ABS_Z, "nTestEngines": len(units), "alarmThreshold": ml.ALARM_THRESHOLD, **environment_info()}, "rows": rows})
