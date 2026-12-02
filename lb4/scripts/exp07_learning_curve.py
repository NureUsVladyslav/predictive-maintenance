"""Експеримент 7. Крива навчання: залежність якості від кількості навчальних двигунів (ЛР 4, не менше 5 повторів).

Гіпотеза: помилка на тесті спадає зі збільшенням вибірки й виходить на плато; різниця між навчальною та тестовою помилкою
  (розрив) показує, чи вистачає даних (великий розрив = модель ще виграє від нових даних).
Метод: з 100 навчальних двигунів випадково беремо n (n = 10, 20, 40, 60, 80, 100), масштабування й модель навчаються лише на них;
  оцінка на всіх 100 тестових двигунах. REPEATS (5) різних випадкових підвибірок на кожне n (для n = 100 різниться лише seed моделі).
  Baseline і RF — на всіх n; LSTM — на n = 20, 50, 100 (час навчання).
Запуск: python lb4/scripts/exp07_learning_curve.py   (LB4_REPEATS=5)
"""
import os, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import numpy as np
from lb4.lib import ml
from lb4.lib.common import environment_info, exp_dir, write_json

REPEATS = int(os.environ.get("LB4_REPEATS", 5))
SIZES = [10, 20, 40, 60, 80, 100]
LSTM_SIZES = [20, 50, 100]
out = exp_dir("exp07_learning_curve")
train, test, labels = ml.load_data()
units = np.array(sorted(train["unit"].unique()))
rows = []
for n in sorted(set(SIZES + LSTM_SIZES)):
    for rep in range(REPEATS):
        rng = np.random.default_rng(500 + rep)
        chosen = rng.permutation(units)[:n]
        sub = train[train["unit"].isin(chosen)]
        scaler = ml.Standardizer.fit(sub[ml.SENSORS].to_numpy(float))
        X, _ = ml.build_windows(sub, scaler); y = sub["rul_cap"].to_numpy(float)
        Xt, yt, _ = ml.test_set(test, labels, scaler)
        # навчальна помилка рахується на тих самих (обмежених до 125) мітках, що й навчання
        todo = []
        if n in SIZES:
            todo += [("baseline", None), ("rf", None)]
        if n in LSTM_SIZES:
            todo += [("lstm", None)]
        for name, _ in todo:
            t0 = time.perf_counter()
            if name == "baseline":
                m = ml.fit_baseline(X, y); pt, ptr = ml.predict_baseline(m, Xt), ml.predict_baseline(m, X)
            elif name == "rf":
                m = ml.fit_rf_seed(X, y, 42 + rep); pt, ptr = ml.predict_rf(m, Xt), ml.predict_rf(m, X)
            else:
                m, _ = ml.fit_lstm(X, y, ml.LSTM_PARAMS, fixed_epochs=ml.LSTM_EPOCHS, seed=42 + rep); pt, ptr = ml.predict_lstm(m, Xt), ml.predict_lstm(m, X)
            rows.append({"model": name, "n_engines": n, "repeat": rep + 1, "train_rmse": float(ml.rmse(y, ptr)), "test_rmse": float(ml.rmse(yt, pt)),
                         "seconds": time.perf_counter() - t0})
        print(f"n={n:3d} повтор {rep+1}: " + ", ".join(f"{r['model']} {r['test_rmse']:.1f}" for r in rows[-len(todo):]), flush=True)
write_json(out / "raw.json", {"meta": {"repeats": REPEATS, "sizes": SIZES, "lstmSizes": LSTM_SIZES, **environment_info()}, "rows": rows})
