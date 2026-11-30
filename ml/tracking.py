"""Облік експериментів у MLflow (додаткове завдання).

Кожна комбінація гіперпараметрів із перехресної перевірки й кожна фінальна модель записуються як окремий запуск
з параметрами, метриками, файлом моделі й хешем. Перегляд:

    mlflow ui --backend-store-uri sqlite:///ml/mlflow.db
"""

import os

os.environ.setdefault("MLFLOW_DISABLE_AGENT_HINT", "1")

import mlflow  # noqa: E402
import pandas as pd  # noqa: E402

EXPERIMENT = "lr3-predictive-maintenance"
SAFE_STAGE_KEYS = {"rmse_RUL ≤ 30": "rmse_stage_le30", "rmse_30 < RUL ≤ 100": "rmse_stage_30_100", "rmse_RUL > 100": "rmse_stage_gt100"}


def _clean(params: dict) -> dict:
    return {k: ("None" if (v is None or (isinstance(v, float) and pd.isna(v))) else v) for k, v in params.items()}


def log_to_mlflow(ctx: dict, metrics_json: dict) -> None:
    art = ctx["art"]
    suffix = "_fast" if ctx["fast"] else ""
    db = art.parent / f"mlflow{suffix}.db"
    runs_dir = art.parent / f"mlruns{suffix}"
    mlflow.set_tracking_uri(f"sqlite:///{db.as_posix()}")
    if mlflow.get_experiment_by_name(EXPERIMENT) is None:
        mlflow.create_experiment(EXPERIMENT, artifact_location=runs_dir.resolve().as_uri())
    mlflow.set_experiment(EXPERIMENT)

    grid_keys = {"baseline": [], "rf": ["n_estimators", "max_depth", "min_samples_leaf", "max_features"], "lstm": ["hidden", "lr", "dropout", "batch"]}
    # 1. Усі комбінації гіперпараметрів із перехресної перевірки
    for model, (combos_df, _, _, _) in ctx["cv"].items():
        for _, row in combos_df.iterrows():
            with mlflow.start_run(run_name=f"cv-{model}-{int(row['combo'])}"):
                mlflow.set_tags({"stage": "cross_validation", "model": model})
                mlflow.log_params(_clean({k: row[k] for k in grid_keys[model] if k in row.index}))
                mlflow.log_metrics({k: float(row[k]) for k in ("cv_rmse_mean", "cv_rmse_std", "cv_score_mean", "cv_mae_mean", "cv_r2_mean", "fit_seconds_mean") if pd.notna(row[k])})

    # 2. Фінальні моделі: тестові метрики, файл моделі, хеш
    for model, res in metrics_json["test"].items():
        with mlflow.start_run(run_name=f"final-{model}"):
            mlflow.set_tags({"stage": "final", "model": model, "model_sha256": res["sha256"], "production": str(ctx["production"]["name"] == model)})
            params = {"baseline": {}, "rf": ctx["rf_params"], "lstm": {**ctx["lstm_params"], "epochs": ctx["lstm_epochs"]}}[model]
            mlflow.log_params(_clean(params))
            metrics = {k: float(v) for k, v in res.items() if isinstance(v, (int, float)) and not isinstance(v, bool)}
            metrics.update({SAFE_STAGE_KEYS[k]: float(v) for k, v in res.items() if k in SAFE_STAGE_KEYS})
            metrics = {k: v for k, v in metrics.items() if "≤" not in k and "<" not in k and ">" not in k}
            mlflow.log_metrics(metrics)
            mlflow.log_artifact(str(art / res["file"]))

    # 3. Підсумковий запуск: таблиці й графіки
    with mlflow.start_run(run_name="summary"):
        mlflow.set_tag("stage", "summary")
        mlflow.log_param("seed", metrics_json["seed"])
        mlflow.log_artifacts(str(art), artifact_path="tables")
        mlflow.log_artifacts(str(ctx["fig_dir"]), artifact_path="figures")
