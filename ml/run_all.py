"""Увесь ML-конвеєр однією командою.

    python -m ml.run_all          # повний запуск (кілька десятків хвилин залежно від комп'ютера)
    python -m ml.run_all --fast   # швидка перевірка, що все працює (кілька хвилин, результати в окремих каталогах)

Кроки: підготовка даних -> перехресна перевірка й підбір гіперпараметрів -> фінальне навчання ->
оцінювання на тестовій вибірці -> файли моделей і хеші -> SHAP -> графіки -> MLflow -> картка моделі.
"""

import argparse
import json
import platform
import shutil
import time

import numpy as np
import pandas as pd
import sklearn
import torch

from . import config, demo
from .config import ALARM_THRESHOLD, REQUIRED_RMSE_GAIN, SEED, SENSORS
from .data import load_processed, prepare
from .features import Standardizer, build_windows, last_windows
from .inference import file_sha256, load_model, save_lstm_bundle, save_sklearn_bundle
from .metrics import all_metrics, bootstrap_ci, mae, nasa_score, rmse
from .models import fit_baseline, fit_lstm, fit_rf, predict_baseline, predict_lstm, predict_rf
from .train import (
    GRID_LSTM, GRID_LSTM_FAST, GRID_RF, GRID_RF_FAST, LSTM_FIXED, LSTM_MAX_EPOCHS, LSTM_MAX_EPOCHS_FAST,
    RF_FIXED, RF_FIXED_FAST, expand, fit_baseline_fold, fit_rf_fold, make_folds, make_lstm_fold_fit,
    oof_meta, rf_learning_curve, run_cv,
)

MODEL_FILES = {"baseline": "baseline.joblib", "rf": "random_forest.joblib", "lstm": "lstm.pt"}
MODEL_TITLES = {"baseline": "Базовий метод (лінійна регресія)", "rf": "Random Forest", "lstm": "LSTM"}


def set_seeds():
    np.random.seed(SEED)
    torch.manual_seed(SEED)


def main(fast: bool = False):
    started = time.perf_counter()
    set_seeds()
    art = config.ARTIFACTS.parent / ("artifacts_fast" if fast else "artifacts")
    fig_dir = config.FIGURES.parent / ("ml_fast" if fast else "ml")
    art.mkdir(parents=True, exist_ok=True)
    fig_dir.mkdir(parents=True, exist_ok=True)
    log = print

    log("1/8 Підготовка даних")
    manifest = prepare()
    train, test, labels = load_processed()
    train = train.sort_values(["unit", "cycle"]).reset_index(drop=True)
    log(f"    {manifest['rows']['train']} навчальних рядків, {manifest['rows']['test']} тестових, двигунів у групах: {manifest['engines_per_fold']}")

    log("2/8 Перехресна перевірка й підбір гіперпараметрів (5 фолдів за двигунами)")
    fds = make_folds(train)
    rf_combos = expand(GRID_RF_FAST if fast else GRID_RF, RF_FIXED_FAST if fast else RF_FIXED)
    lstm_combos = expand(GRID_LSTM_FAST if fast else GRID_LSTM, LSTM_FIXED)
    max_epochs = LSTM_MAX_EPOCHS_FAST if fast else LSTM_MAX_EPOCHS

    cv = {}
    cv["baseline"] = run_cv("baseline", [{}], fds, fit_baseline_fold, predict_baseline, log)
    cv["rf"] = run_cv("rf", rf_combos, fds, fit_rf_fold, predict_rf, log)
    cv["lstm"] = run_cv("lstm", lstm_combos, fds, make_lstm_fold_fit(max_epochs), predict_lstm, log)

    best = {}
    for name, (combos_df, folds_df, oof, hists) in cv.items():
        ci = int(combos_df["cv_rmse_mean"].idxmin())
        best[name] = {"combo": ci, "row": combos_df.loc[ci].to_dict()}
    meta = oof_meta(fds)
    oof_table = meta.copy()
    for name in cv:
        oof_table[f"pred_{name}"] = cv[name][2][best[name]["combo"]]
    oof_table.to_csv(art / "oof_predictions.csv", index=False)

    rf_params = {k: (None if pd.isna(v) else v) for k, v in cv["rf"][0].loc[best["rf"]["combo"], list(RF_FIXED) + list(GRID_RF)].to_dict().items()}
    for k in ("n_estimators", "min_samples_leaf"):
        rf_params[k] = int(rf_params[k])
    if rf_params["max_depth"] is not None:
        rf_params["max_depth"] = int(rf_params["max_depth"])
    lstm_row = cv["lstm"][0].loc[best["lstm"]["combo"]]
    lstm_params = {"hidden": int(lstm_row["hidden"]), "lr": float(lstm_row["lr"]), "dropout": LSTM_FIXED["dropout"], "batch": LSTM_FIXED["batch"]}
    lstm_epochs = max(3, int(round(float(lstm_row["best_epoch_mean"]))))
    log(f"    найкращі параметри: RF {rf_params}; LSTM {lstm_params}, епох {lstm_epochs}")

    log("3/8 Крива навчання Random Forest за розміром вибірки")
    sizes = [10, 20, 40, 60, 80] if not fast else [20, 80]
    rf_curve = rf_learning_curve(fds, rf_params, sizes, log)

    log("4/8 Фінальне навчання на всіх 100 навчальних двигунах")
    scaler = Standardizer.fit(train[SENSORS].to_numpy(dtype=float))
    X_all, _ = build_windows(train, scaler)
    y_all = train["rul_cap"].to_numpy(dtype=float)
    train_seconds = {}
    t = time.perf_counter(); baseline = fit_baseline(X_all, y_all); train_seconds["baseline"] = time.perf_counter() - t
    t = time.perf_counter(); rf = fit_rf(X_all, y_all, rf_params); train_seconds["rf"] = time.perf_counter() - t
    t = time.perf_counter(); lstm, lstm_hist = fit_lstm(X_all, y_all, lstm_params, fixed_epochs=lstm_epochs); train_seconds["lstm"] = time.perf_counter() - t

    save_sklearn_bundle(art / MODEL_FILES["baseline"], "baseline", baseline, scaler)
    save_sklearn_bundle(art / MODEL_FILES["rf"], "rf", rf, scaler, {"params": rf_params})
    save_lstm_bundle(art / MODEL_FILES["lstm"], lstm, scaler, lstm_params, {"epochs": lstm_epochs})

    log("5/8 Оцінювання на тестовій вибірці (один прогноз на двигун, останній відомий цикл)")
    X_test, test_meta = last_windows(test, scaler)
    y_test = labels.set_index("unit").loc[test_meta["unit"], "rul"].to_numpy(dtype=float)
    results, test_pred = {}, {}
    for name, fname in MODEL_FILES.items():
        loaded = load_model(art / fname)
        pred = loaded.predict_windows(X_test)
        # перевірка «навчання = робота»: прогноз за сирими рядками двигуна збігається з пакетним
        single = np.array([loaded.predict_rows(test[test["unit"] == u]) for u in test_meta["unit"]])
        assert np.abs(single - pred).max() < 1e-3, f"{name}: розбіжність між пакетним і поодиноким прогнозом"
        t = time.perf_counter()
        for u in test_meta["unit"]:
            loaded.predict_rows(test[test["unit"] == u])
        predict_ms = (time.perf_counter() - t) / len(test_meta) * 1000
        m = all_metrics(y_test, pred)
        results[name] = {
            **m,
            "rmse_ci": bootstrap_ci(y_test, pred, rmse), "mae_ci": bootstrap_ci(y_test, pred, mae), "score_ci": bootstrap_ci(y_test, pred, nasa_score),
            "train_seconds": train_seconds[name], "predict_ms": predict_ms,
            "size_bytes": (art / fname).stat().st_size, "file": fname, "sha256": loaded.sha256,
        }
        test_pred[name] = pred
        log(f"    {MODEL_TITLES[name]}: RMSE {m['rmse']:.2f}, Score {m['score']:.0f}, MAE {m['mae']:.2f}")
    test_table = test_meta.copy()
    test_table["rul_true"] = y_test
    for name in MODEL_FILES:
        test_table[f"pred_{name}"] = test_pred[name]
    test_table.to_csv(art / "predictions_test.csv", index=False)

    # Яку модель віддавати оракулу: найкращу за перехресною перевіркою (не за тестом) серед двох основних
    production = min(("rf", "lstm"), key=lambda n: best[n]["row"]["cv_rmse_mean"])
    base_rmse, base_score = results["baseline"]["rmse"], results["baseline"]["score"]
    criteria = {
        name: {
            "rmse_gain": 1 - results[name]["rmse"] / base_rmse,
            "rmse_gain_ok": (1 - results[name]["rmse"] / base_rmse) >= REQUIRED_RMSE_GAIN,
            "score_not_worse": results[name]["score"] <= base_score,
        }
        for name in ("rf", "lstm")
    }
    production_info = {"name": production, "title": MODEL_TITLES[production], "file": MODEL_FILES[production], "sha256": results[production]["sha256"],
                       "selected_by": "найнижчий середній RMSE у перехресній перевірці"}
    with open(art / "production.json", "w", encoding="utf-8") as f:
        json.dump(production_info, f, ensure_ascii=False, indent=2)

    # «Упевненість» рішення: 90 % абсолютних помилок прогнозів поза навчанням у кожному діапазоні прогнозу
    oof_pred = oof_table[f"pred_{production}"]
    abs_err = (oof_pred - oof_table["rul"]).abs()
    edges = [0, 20, 50, 80, 110, 126]
    calibration = []
    for lo, hi in zip(edges[:-1], edges[1:]):
        mask = (oof_pred >= lo) & (oof_pred < hi)
        calibration.append({"from": lo, "to": min(hi, 125), "q90": float(abs_err[mask].quantile(0.9)), "n": int(mask.sum())})
    with open(art / "calibration.json", "w", encoding="utf-8") as f:
        json.dump({"model": production, "level": 0.9, "bins": calibration}, f, ensure_ascii=False, indent=2)

    shutil.copyfile(config.DATA_PROCESSED / "manifest.json", art / "data_manifest.json")  # хеш цього файлу реєструється разом із моделлю
    demo.write(art)  # двигуни для демонстраційного сценарію (потрібні production.json і predictions_test.csv)

    log("6/8 Таблиці")
    for name in ("rf", "lstm"):
        cv[name][0].to_csv(art / f"hyperparams_{name}.csv", index=False)
    pd.concat([cv[n][1] for n in cv]).to_csv(art / "cv_folds.csv", index=False)
    rf_curve.to_csv(art / "rf_learning_curve.csv", index=False)
    comparison = pd.DataFrame([
        {
            "model": MODEL_TITLES[n], "cv_rmse_mean": best[n]["row"]["cv_rmse_mean"], "cv_rmse_std": best[n]["row"]["cv_rmse_std"],
            "test_rmse": results[n]["rmse"], "test_rmse_ci_low": results[n]["rmse_ci"][0], "test_rmse_ci_high": results[n]["rmse_ci"][1],
            "test_mae": results[n]["mae"], "test_score": results[n]["score"], "test_r2": results[n]["r2"],
            "train_seconds": results[n]["train_seconds"], "predict_ms": results[n]["predict_ms"], "size_kb": results[n]["size_bytes"] / 1024,
        } for n in MODEL_FILES
    ])
    comparison.to_csv(art / "comparison.csv", index=False)
    histories = {str(ci): [{k: v for k, v in h.items()} for h in hs] for ci, hs in cv["lstm"][3].items()}
    with open(art / "lstm_history.json", "w", encoding="utf-8") as f:
        json.dump({"best_combo": best["lstm"]["combo"], "histories": histories, "final_epochs": lstm_epochs}, f)

    context = dict(
        fast=fast, art=art, fig_dir=fig_dir, manifest=manifest, cv=cv, best=best, rf_params=rf_params, lstm_params=lstm_params,
        lstm_epochs=lstm_epochs, rf_curve=rf_curve, results=results, test_table=test_table, oof_table=oof_table, production=production_info,
        criteria=criteria, comparison=comparison, models={"baseline": baseline, "rf": rf, "lstm": lstm}, scaler=scaler, train=train, X_all=X_all, X_test=X_test,
        titles=MODEL_TITLES,
    )

    log("7/8 SHAP і графіки")
    from .explain import compute_rf_shap
    from .plots import make_all
    context["shap"] = compute_rf_shap(rf, X_all, fast=fast)
    make_all(context)

    log("8/8 MLflow і картка моделі")
    from .model_card import write_model_card
    from .tracking import log_to_mlflow
    metrics_json = {
        "seed": SEED, "fast": fast, "grid_rf": rf_combos, "grid_lstm": lstm_combos, "best_rf": rf_params, "best_lstm": lstm_params, "lstm_final_epochs": lstm_epochs,
        "cv": {n: {k: v for k, v in best[n]["row"].items() if k.startswith("cv_") or k in ("fit_seconds_mean",)} for n in best},
        "test": {n: results[n] for n in results}, "criteria_nfr3": criteria, "production": production_info,
        "data_manifest": {"raw": manifest["raw_files"], "processed": manifest["processed_files"]},
        "versions": {"python": platform.python_version(), "scikit-learn": sklearn.__version__, "torch": torch.__version__, "numpy": np.__version__, "pandas": pd.__version__},
        "total_seconds": time.perf_counter() - started,
    }
    with open(art / "metrics.json", "w", encoding="utf-8") as f:
        json.dump(metrics_json, f, ensure_ascii=False, indent=2, default=lambda o: o.item() if hasattr(o, "item") else str(o))
    write_model_card(context, metrics_json)
    log_to_mlflow(context, metrics_json)
    log(f"Готово за {(time.perf_counter() - started) / 60:.1f} хв. Модель для оракула: {production_info['title']}, sha256 {production_info['sha256']}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--fast", action="store_true", help="швидка перевірка: менші сітки, менше епох")
    main(fast=parser.parse_args().fast)
