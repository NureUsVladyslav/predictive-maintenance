"""Тести імітатора датчиків (потрібні data/processed/*.csv: python -m ml.data).

    python -m pytest simulator/tests
"""

import os
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent.parent
if not (ROOT / "data" / "processed" / "test.csv").exists():
    pytest.skip("немає data/processed: спочатку python -m ml.data", allow_module_level=True)
sys.path.insert(0, str(ROOT / "simulator"))


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SIMULATOR_STATE", str(tmp_path / "state.json"))
    import importlib

    import app as sim

    importlib.reload(sim)
    with TestClient(sim.app) as c:
        yield c


def test_engine_starts_before_the_end(client):
    e = client.get("/engines/41").json()
    assert e["last_known_cycle"] == 123 and e["current_cycle"] == 73 and e["failure_cycle"] == 141 and not e["at_end"]


def test_readings_stop_at_current_cycle(client):
    body = client.get("/engines/41/readings?window=30").json()
    assert body["rows"][-1]["cycle"] == 73 and len(body["rows"]) == 30


def test_advance_moves_forward_and_stops_at_last_known_cycle(client):
    assert client.post("/engines/41/advance", json={"cycles": 10}).json()["current_cycle"] == 83
    assert client.post("/engines/41/advance", json={"cycles": 500}).json()["current_cycle"] == 123
    assert client.get("/engines/41").json()["at_end"] is True


def test_reset_returns_to_start(client):
    client.post("/engines/41/advance", json={"cycles": 20})
    assert client.post("/engines/41/reset").json()["current_cycle"] == 73


def test_unknown_engine_is_404(client):
    assert client.get("/engines/999").status_code == 404


def test_fail_marks_engine_failed_and_blocks_advance(client):
    e = client.post("/engines/41/fail").json()
    assert e["failed"] is True and e["failure_cycle"] == 141
    assert client.post("/engines/41/advance", json={"cycles": 1}).status_code == 409
    assert client.post("/engines/41/reset").json()["failed"] is False
