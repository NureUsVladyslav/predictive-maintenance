"""Експеримент 5. Порівняння моделей із базовим методом і перевірка статистичної значущості (NFR-3).

Гіпотеза: Random Forest і LSTM кращі за лінійну регресію не лише на одному запуску, а й при різних seed навчання,
  причому RMSE нижчий щонайменше на 10 % (критерій успіху ЛР 1, NFR-3); різниця між RF і LSTM статистично не доведена.
Метод: 1) відтворити прогнози із збережених файлів моделей і звірити з ml/artifacts/predictions_test.csv (перевірка, що середовище
  дає ті самі числа); 2) перенавчити RF і LSTM на всіх 100 навчальних двигунах для SEEDS різних seed (параметри з ЛР 3);
  3) для кожного запуску — RMSE, MAE, NASA-score, повнота й точність сигналу тривоги (прогноз ≤ 20); 4) парний bootstrap за двигунами
  (10 000 перевибірок) для різниці RMSE і тест Вілкоксона на модулях помилок; 5) долю виграшу відносно базового методу.
Запуск: python lb4/scripts/exp05_model_comparison.py   (LB4_SEEDS=42,43,44,45,46; LB4_BOOT=10000)
"""
import json, os, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import numpy as np, pandas as pd
from scipy import stats as st
from lb4.lib import ml
from lb4.lib.common import environment_info, exp_dir, write_json
from ml.inference import load_model

SEEDS = [int(x) for x in os.environ.get("LB4_SEEDS", "42,43,44,45,46").split(",")]
BOOT = int(os.environ.get("LB4_BOOT", 10000))
out = exp_dir("exp05_model_comparison")
train, test, labels = ml.load_data()
scaler = ml.Standardizer.fit(train[ml.SENSORS].to_numpy(float))
Xall, _ = ml.build_windows(train, scaler)
yall = train["rul_cap"].to_numpy(float)
Xt, yt, meta = ml.test_set(test, labels, scaler)

# 1. Відтворення збережених моделей
ref = pd.read_csv(ml.ARTIFACTS / "predictions_test.csv").set_index("unit").loc[meta["unit"]]
repro = {}
for key, fname, col in [("baseline", "baseline.joblib", "pred_baseline"), ("rf", "random_forest.joblib", "pred_rf"), ("lstm", "lstm.pt", "pred_lstm")]:
    lm = load_model(ml.ARTIFACTS / fname)
    pred = np.array([lm.predict_rows(test[test["unit"] == u]) for u in meta["unit"]])
    repro[key] = {"max_abs_diff_vs_csv": float(np.abs(pred - ref[col].to_numpy()).max()), "rmse": float(ml.rmse(yt, pred)), "sha256": lm.sha256}
    print(f"відтворення {key}: max|Δ| = {repro[key]['max_abs_diff_vs_csv']:.2e}, RMSE {repro[key]['rmse']:.3f}", flush=True)

# 2-3. Перенавчання на різних seed
runs, preds = [], {"baseline": {}, "rf": {}, "lstm": {}}
base = ml.fit_baseline(Xall, yall)
p_base = ml.predict_baseline(base, Xt)
for seed in SEEDS:
    t0 = time.perf_counter(); rf = ml.fit_rf_seed(Xall, yall, seed); t_rf = time.perf_counter() - t0
    p_rf = ml.predict_rf(rf, Xt)
    t0 = time.perf_counter(); lstm, _ = ml.fit_lstm(Xall, yall, ml.LSTM_PARAMS, fixed_epochs=ml.LSTM_EPOCHS, seed=seed); t_lstm = time.perf_counter() - t0
    p_lstm = ml.predict_lstm(lstm, Xt)
    for name, p, tt in [("baseline", p_base, 0.0), ("rf", p_rf, t_rf), ("lstm", p_lstm, t_lstm)]:
        preds[name][seed] = p
        runs.append({"model": name, "seed": seed, "train_seconds": tt, **ml.metrics_row(yt, p)})
    print(f"seed {seed}: RMSE baseline {ml.rmse(yt,p_base):.2f}, RF {ml.rmse(yt,p_rf):.2f}, LSTM {ml.rmse(yt,p_lstm):.2f}", flush=True)

# 4. Значущість: парний bootstrap за двигунами; прогнози береться за seed 42-го запуску й усереднення за seed (ансамбль не використовуємо)
rng = np.random.default_rng(12345)
n = len(yt)
idx = rng.integers(0, n, size=(BOOT, n))
def boot_diff(pa, pb):
    ea, eb = (pa - yt) ** 2, (pb - yt) ** 2
    d = np.sqrt(ea[idx].mean(1)) - np.sqrt(eb[idx].mean(1))
    return {"mean_diff_rmse": float(np.sqrt(ea.mean()) - np.sqrt(eb.mean())), "ci95": [float(np.percentile(d, 2.5)), float(np.percentile(d, 97.5))],
            "p_two_sided_boot": float(min(1.0, 2 * min((d >= 0).mean(), (d <= 0).mean()))),
            "wilcoxon_abs_err_p": float(st.wilcoxon(np.abs(pa - yt), np.abs(pb - yt)).pvalue)}
tests = {}
for seed in SEEDS:
    tests[str(seed)] = {"rf_vs_baseline": boot_diff(preds["rf"][seed], p_base), "lstm_vs_baseline": boot_diff(preds["lstm"][seed], p_base),
                        "rf_vs_lstm": boot_diff(preds["rf"][seed], preds["lstm"][seed])}
df = pd.DataFrame(runs)
agg = df.groupby("model")[["rmse", "mae", "nasa_score", "alarm_recall", "alarm_precision", "train_seconds"]].agg(["mean", "std", "min", "max"])
base_rmse = float(df[df.model == "baseline"]["rmse"].iloc[0])
gains = {m: float(1 - df[df.model == m]["rmse"].mean() / base_rmse) for m in ("rf", "lstm")}
out_pred = pd.DataFrame({"unit": meta["unit"], "rul_true": yt, "pred_baseline": p_base, **{f"pred_rf_seed{s}": preds["rf"][s] for s in SEEDS}, **{f"pred_lstm_seed{s}": preds["lstm"][s] for s in SEEDS}})
out_pred.to_csv(out / "predictions_by_seed.csv", index=False)
write_json(out / "raw.json", {"meta": {"seeds": SEEDS, "bootstrap": BOOT, "nTestEngines": n, "alarmThreshold": ml.ALARM_THRESHOLD, **environment_info()},
                              "reproduction_check": repro, "runs": runs, "tests": tests, "gain_vs_baseline": gains, "nfr3_required_gain": 0.10})
print(agg.round(3).to_string()); print("виграш за RMSE проти базового:", gains)
