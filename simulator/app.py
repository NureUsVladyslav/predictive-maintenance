"""Імітатор датчиків (Python, FastAPI): подає показники двигуна цикл за циклом.

Дані беруться з тестової вибірки FD001 (data/processed/test.csv, її готує python -m ml.data), яку модель під час
навчання не бачила. Кожен двигун має «поточний цикл»: показники подаються лише до нього, а POST .../advance
просуває двигун уперед. Тестові двигуни обриваються до відмови, а справжній залишок ресурсу після останнього
відомого циклу є у файлі RUL_FD001.txt, тому цикл відмови = останній відомий цикл + RUL.

Запуск із кореня репозиторію:
    python -m uvicorn app:app --app-dir simulator --port 8100
"""

import json
import os
import sys
from pathlib import Path
from threading import Lock

import pandas as pd
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from ml.config import SENSORS, WINDOW  # noqa: E402

DATA_DIR = Path(os.environ.get("DATA_DIR", ROOT / "data" / "processed"))
STATE_FILE = Path(os.environ.get("SIMULATOR_STATE", ROOT / "data" / "runtime" / "simulator_state.json"))
START_BEFORE_END = int(os.environ.get("START_BEFORE_END", "50"))  # з якого циклу починається демонстрація: останній відомий - 50

app = FastAPI(title="Імітатор датчиків", version="1.0.0", description="Подає показники двигунів FD001 цикл за циклом.")
_lock = Lock()
_data: dict = {}


def _load():
    if _data:
        return
    test = pd.read_csv(DATA_DIR / "test.csv")
    labels = pd.read_csv(DATA_DIR / "test_labels.csv").set_index("unit")["rul"]
    _data["rows"] = {int(u): g.sort_values("cycle").reset_index(drop=True) for u, g in test.groupby("unit")}
    _data["rul"] = {int(u): int(v) for u, v in labels.items()}
    _data["state"] = json.loads(STATE_FILE.read_text()) if STATE_FILE.exists() else {}


def _save():
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(_data["state"]))


def _engine(unit: int) -> dict:
    _load()
    if unit not in _data["rows"]:
        raise HTTPException(404, {"code": "unknown_engine", "message": f"Двигуна {unit} немає в тестовій вибірці (1-100)"})
    rows = _data["rows"][unit]
    last = int(rows["cycle"].iloc[-1])
    start = max(WINDOW, last - START_BEFORE_END)
    st = _data["state"].get(str(unit), {})
    current = int(st.get("cycle", start))
    return {"unit": unit, "start_cycle": start, "current_cycle": current, "last_known_cycle": last,
            "failure_cycle": last + _data["rul"][unit], "at_end": current >= last, "failed": bool(st.get("failed", False))}


class Reading(BaseModel):
    cycle: int
    values: dict[str, float]


class AdvanceRequest(BaseModel):
    cycles: int = Field(default=10, ge=1, le=500, description="На скільки циклів просунути двигун")


@app.get("/health")
def health():
    _load()
    return {"status": "ok", "engines": len(_data["rows"])}


@app.get("/engines", summary="Усі двигуни й їхній поточний цикл")
def engines():
    _load()
    return [_engine(u) for u in sorted(_data["rows"])]


@app.get("/engines/{unit}", summary="Стан одного двигуна")
def engine(unit: int):
    return _engine(unit)


@app.get("/engines/{unit}/readings", summary="Показники за останні цикли до поточного")
def readings(unit: int, window: int = WINDOW):
    info = _engine(unit)
    rows = _data["rows"][unit]
    part = rows[rows["cycle"] <= info["current_cycle"]].tail(max(1, min(window, 1000)))
    return {**info, "rows": [{"cycle": int(r["cycle"]), **{s: float(r[s]) for s in SENSORS}} for _, r in part.iterrows()]}


@app.post("/engines/{unit}/advance", summary="Просунути двигун на кілька циклів")
def advance(unit: int, body: AdvanceRequest):
    with _lock:
        info = _engine(unit)
        if info["failed"]:
            raise HTTPException(409, {"code": "engine_failed", "message": "Двигун уже відмовив, просувати його нікуди"})
        _data["state"][str(unit)] = {"cycle": min(info["current_cycle"] + body.cycles, info["last_known_cycle"]), "failed": False}
        _save()
    return _engine(unit)


@app.post("/engines/{unit}/fail", summary="Імітувати відмову двигуна")
def fail(unit: int):
    """Двигун відмовляє на циклі failure_cycle (останній відомий цикл + справжній залишок із RUL_FD001).

    Оракул бачить прапорець failed і фіксує відмову в контракті гарантії."""
    with _lock:
        info = _engine(unit)
        _data["state"][str(unit)] = {"cycle": info["current_cycle"], "failed": True}
        _save()
    return _engine(unit)


@app.post("/engines/{unit}/reset", summary="Повернути двигун на початок демонстрації")
def reset(unit: int):
    with _lock:
        _engine(unit)
        _data["state"].pop(str(unit), None)
        _save()
    return _engine(unit)
