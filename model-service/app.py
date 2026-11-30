"""Сервіс моделі (Python, FastAPI): за вікном показників повертає залишковий ресурс, версію моделі,
інтервал упевненості й головні чинники рішення.

Запуск із кореня репозиторію:
    python -m uvicorn app:app --app-dir model-service --port 8000
Документація API (OpenAPI): http://localhost:8000/docs
"""

import json
import os
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import numpy as np
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field, create_model

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))  # щоб імпортувати пакет ml (той самий код ознак, що й під час навчання)

from ml.config import RUL_CAP, SENSOR_LABELS, SENSORS, WINDOW  # noqa: E402
from ml.explain import OcclusionExplainer, RFExplainer  # noqa: E402
from ml.inference import load_model  # noqa: E402

MODEL_DIR = Path(os.environ.get("MODEL_DIR", ROOT / "ml" / "artifacts"))
MAX_ABS_Z = float(os.environ.get("MAX_ABS_Z", "8"))  # значення датчика далі 8 розкидів від навчального середнього вважається аномалією

# Один рядок показників: номер циклу й 14 датчиків
CycleRow = create_model("CycleRow", cycle=(int, Field(ge=1, description="Номер циклу")), **{s: (float, Field(description=SENSOR_LABELS[s])) for s in SENSORS})


class PredictRequest(BaseModel):
    engine_id: int = Field(ge=1, description="Номер агрегата (для журналу)")
    rows: list[CycleRow] = Field(min_length=1, max_length=1000, description="Показники за останні цикли, від старших до новіших")
    explain: bool = Field(default=True, description="Повертати головні чинники рішення")


class Factor(BaseModel):
    sensor: str
    label: str
    impact_cycles: float = Field(description="Внесок у прогноз, цикли: від'ємний скорочує ресурс, додатний збільшує")


class PredictResponse(BaseModel):
    engine_id: int
    cycle: int
    remaining_cycles: int
    remaining_cycles_raw: float
    uncertainty_cycles: float = Field(description="90 % прогнозів поза навчанням у цьому діапазоні помилялись не більше, ніж на стільки циклів")
    interval90: list[int]
    model_version: str = Field(description="SHA-256 файлу моделі, 0x + 64 символи")
    model_kind: str
    explanation_method: str | None = None
    factors: list[Factor] = []
    warnings: list[str] = []


state: dict = {}


def _load_state():
    production = json.loads((MODEL_DIR / "production.json").read_text(encoding="utf-8"))
    expected = os.environ.get("EXPECTED_MODEL_SHA256") or production["sha256"]
    loaded = load_model(MODEL_DIR / production["file"], expected_sha256=expected)  # з іншим хешем файл не відкривається
    calibration = json.loads((MODEL_DIR / "calibration.json").read_text(encoding="utf-8"))
    explainer = RFExplainer(loaded.model) if loaded.kind == "rf" else OcclusionExplainer(loaded.model) if loaded.kind == "lstm" else None
    state.update(model=loaded, production=production, calibration=calibration["bins"], explainer=explainer)


@asynccontextmanager
async def lifespan(app: FastAPI):
    _load_state()
    yield


app = FastAPI(title="Сервіс моделі: залишковий ресурс двигуна", version="1.0.0", lifespan=lifespan,
              description="Прогноз залишкового ресурсу (RUL) у циклах за показниками датчиків. Модель завантажується лише після звірки хешу файлу.")


def _uncertainty(pred: float) -> float:
    for b in state["calibration"]:
        if b["from"] <= pred < b["to"] + (1 if b["to"] >= RUL_CAP else 0):
            return b["q90"]
    return state["calibration"][-1]["q90"]


@app.get("/health", summary="Стан сервісу")
def health():
    m = state["model"]
    return {"status": "ok", "model_version": "0x" + m.sha256, "model_kind": m.kind}


@app.get("/model", summary="Опис діючої моделі")
def model_info():
    m, p = state["model"], state["production"]
    metrics_path = MODEL_DIR / "metrics.json"
    test = json.loads(metrics_path.read_text(encoding="utf-8"))["test"][p["name"]] if metrics_path.exists() else {}
    return {"model_version": "0x" + m.sha256, "model_kind": m.kind, "title": p["title"], "window_cycles": m.window, "sensors": m.sensors,
            "rul_cap": RUL_CAP, "test_rmse": test.get("rmse"), "test_score": test.get("score")}


@app.post("/predict", response_model=PredictResponse, summary="Прогноз залишкового ресурсу")
def predict(req: PredictRequest):
    import pandas as pd

    model = state["model"]
    rows = pd.DataFrame([r.model_dump() for r in req.rows]).sort_values("cycle").reset_index(drop=True)
    if rows["cycle"].duplicated().any():
        raise HTTPException(422, {"code": "duplicate_cycles", "message": "У вхідних даних є повторювані номери циклів"})
    if not np.isfinite(rows[SENSORS].to_numpy()).all():
        raise HTTPException(422, {"code": "not_finite", "message": "Показники датчиків містять нескінченні або порожні значення"})
    # явно аномальні дані модель не обробляє: далеко за межами навчального діапазону прогноз безглуздий
    z = np.abs(model.scaler.transform(rows[SENSORS].to_numpy(dtype=float)))
    bad = np.argwhere(z > MAX_ABS_Z)
    if len(bad):
        i, j = bad[0]
        raise HTTPException(422, {"code": "anomalous_input", "sensor": SENSORS[j], "cycle": int(rows.loc[i, "cycle"]),
                                  "message": f"Значення датчика {SENSORS[j]} на циклі {int(rows.loc[i, 'cycle'])} далеко за межами навчального діапазону ({z[i, j]:.0f} розкидів від середнього)"})

    window = model.window_from_rows(rows)
    raw = float(model.predict_windows(window)[0])
    q = _uncertainty(raw)
    result = {
        "engine_id": req.engine_id, "cycle": int(rows["cycle"].iloc[-1]), "remaining_cycles": int(round(raw)), "remaining_cycles_raw": raw,
        "uncertainty_cycles": q, "interval90": [max(0, int(round(raw - q))), int(round(raw + q))],
        "model_version": "0x" + model.sha256, "model_kind": model.kind, "warnings": [],
    }
    if len(rows) < WINDOW:
        result["warnings"].append(f"Передано {len(rows)} циклів із {WINDOW}: початок вікна доповнено першим рядком")
    if req.explain and state["explainer"] is not None:
        ex = state["explainer"].explain(window)
        result["explanation_method"] = ex["method"]
        result["factors"] = [{**f, "label": SENSOR_LABELS[f["sensor"]]} for f in ex["factors"]]
    return result
