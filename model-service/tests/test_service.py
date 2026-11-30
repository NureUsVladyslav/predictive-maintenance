"""Тести сервісу моделі. Потрібні файли моделі в ml/artifacts (або MODEL_DIR): python -m ml.run_all

    python -m pytest model-service/tests
"""

import os
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROOT / "model-service"))
sys.path.insert(0, str(ROOT))

MODEL_DIR = Path(os.environ.get("MODEL_DIR", ROOT / "ml" / "artifacts"))
if not (MODEL_DIR / "production.json").exists():
    pytest.skip("немає файлів моделі: спочатку python -m ml.run_all", allow_module_level=True)
os.environ["MODEL_DIR"] = str(MODEL_DIR)

from app import app  # noqa: E402
from ml.config import SENSORS  # noqa: E402


def make_rows(n=40, value=None):
    base = {"s2": 642.5, "s3": 1590.0, "s4": 1408.0, "s7": 553.5, "s8": 2388.1, "s9": 9065.0, "s11": 47.4, "s12": 521.5,
            "s13": 2388.1, "s14": 8140.0, "s15": 8.42, "s17": 392.0, "s20": 39.0, "s21": 23.4}
    return [{"cycle": i + 1, **{s: base[s] * (value or 1.0) for s in SENSORS}} for i in range(n)]


@pytest.fixture(scope="module")
def client():
    with TestClient(app) as c:
        yield c


def test_health_returns_model_version(client):
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json()["model_version"].startswith("0x") and len(r.json()["model_version"]) == 66


def test_predict_returns_prediction_and_version(client):
    r = client.post("/predict", json={"engine_id": 1, "rows": make_rows()})
    assert r.status_code == 200, r.text
    body = r.json()
    assert 0 <= body["remaining_cycles"] <= 125
    assert body["interval90"][0] <= body["remaining_cycles"] <= body["interval90"][1] + 1
    assert body["model_version"] == client.get("/health").json()["model_version"]


def test_predict_is_deterministic(client):
    a = client.post("/predict", json={"engine_id": 1, "rows": make_rows()}).json()
    b = client.post("/predict", json={"engine_id": 1, "rows": make_rows()}).json()
    assert a["remaining_cycles_raw"] == b["remaining_cycles_raw"]


def test_predict_explains_top_factors(client):
    body = client.post("/predict", json={"engine_id": 1, "rows": make_rows()}).json()
    assert 1 <= len(body["factors"]) <= 5 and body["factors"][0]["sensor"] in SENSORS and body["factors"][0]["label"]


def test_short_history_gives_warning(client):
    body = client.post("/predict", json={"engine_id": 1, "rows": make_rows(5)}).json()
    assert body["warnings"]


def test_anomalous_input_is_rejected(client):
    rows = make_rows()
    rows[-1]["s4"] = 99999.0
    r = client.post("/predict", json={"engine_id": 1, "rows": rows})
    assert r.status_code == 422
    assert r.json()["detail"]["code"] == "anomalous_input" and r.json()["detail"]["sensor"] == "s4"


def test_missing_sensor_is_rejected(client):
    rows = make_rows()
    del rows[0]["s2"]
    assert client.post("/predict", json={"engine_id": 1, "rows": rows}).status_code == 422


def test_duplicate_cycles_are_rejected(client):
    rows = make_rows(3)
    rows[2]["cycle"] = 2
    assert client.post("/predict", json={"engine_id": 1, "rows": rows}).status_code == 422
