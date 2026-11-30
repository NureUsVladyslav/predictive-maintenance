"""Тести ML-конвейера: розбиття без витоку, вікна, метрики, перевірка хешу моделі.

    python -m pytest ml/tests
"""

import numpy as np
import pandas as pd
import pytest

from ml.config import DATA_RAW, N_FOLDS, SENSORS, WINDOW
from ml.features import Standardizer, engine_windows, window_features
from ml.inference import load_model, save_sklearn_bundle
from ml.metrics import nasa_score, rmse, stage_rmse
from ml.models import fit_baseline

HAS_DATA = all((DATA_RAW / n).exists() for n in ("train_FD001.txt", "test_FD001.txt", "RUL_FD001.txt"))


@pytest.mark.skipif(not HAS_DATA, reason="немає файлів FD001 у data/")
def test_folds_split_by_engine_without_leak():
    from ml.data import load_processed, prepare
    from ml.train import make_folds

    prepare()
    train, _, _ = load_processed()
    # кожен двигун рівно в одній групі
    assert (train.groupby("unit")["fold"].nunique() == 1).all()
    folds = make_folds(train)
    assert len(folds) == N_FOLDS
    for fd in folds:
        val_units = set(fd.meta["unit"])
        train_units = set(fd.unit_tr)
        assert val_units.isdisjoint(train_units)


@pytest.mark.skipif(not HAS_DATA, reason="немає файлів FD001 у data/")
def test_data_pipeline_is_reproducible():
    from ml.data import prepare

    first = prepare()["processed_files"]
    second = prepare()["processed_files"]
    assert first == second


def test_windows_do_not_cross_engine_boundaries():
    # два «двигуни» з різними значеннями: вікно першого циклу другого двигуна не повинне містити значень першого
    engine_a = np.full((5, 3), 1.0)
    engine_b = np.full((5, 3), 2.0)
    win_b = engine_windows(engine_b, window=4)
    assert win_b.shape == (5, 4, 3)
    assert (win_b[0] == 2.0).all()  # на початку життя перший рядок повторюється
    assert not np.isin(1.0, win_b)
    assert engine_windows(engine_a, window=4).shape == (5, 4, 3)


def test_window_features_shape_and_slope():
    # лінійно зростаючий датчик: нахил = 1 за цикл, розкид відомий, останнє значення = 29
    n, w, f = 2, WINDOW, len(SENSORS)
    windows = np.tile(np.arange(w, dtype=float)[None, :, None], (n, 1, f))
    feats = window_features(windows).reshape(n, f, 4)
    assert feats.shape == (n, f, 4)
    assert np.allclose(feats[:, :, 0], w - 1)          # last
    assert np.allclose(feats[:, :, 3], 1.0)            # slope


def test_standardizer_uses_only_fitted_data():
    train = np.array([[0.0], [2.0]])
    scaler = Standardizer.fit(train)
    other = scaler.transform(np.array([[1000.0]]))      # нові дані параметрів не змінюють
    assert np.allclose(scaler.mean, 1.0) and np.allclose(scaler.std, 1.0)
    assert other[0, 0] == 999.0


def test_score_is_asymmetric_as_in_lr1():
    # ЛР 1: помилка +10 циклів (прогноз пізніший) дає штраф 1,72, помилка -10 дає 1,16
    assert nasa_score([50], [60]) == pytest.approx(1.718, abs=0.001)
    assert nasa_score([50], [40]) == pytest.approx(1.158, abs=0.001)
    assert nasa_score([50], [60]) > nasa_score([50], [40])


def test_stage_rmse_splits_by_true_rul():
    y_true = np.array([10, 20, 50, 80, 150])
    y_pred = np.array([10, 20, 60, 80, 140])
    stages = stage_rmse(y_true, y_pred)
    assert stages["RUL ≤ 30"] == 0
    assert stages["30 < RUL ≤ 100"] == pytest.approx(rmse([50, 80], [60, 80]))
    assert stages["RUL > 100"] == 10


def test_model_with_wrong_hash_is_not_loaded(tmp_path):
    rng = np.random.default_rng(0)
    windows = rng.normal(size=(50, WINDOW, len(SENSORS)))
    model = fit_baseline(windows, rng.uniform(0, 125, 50))
    path = tmp_path / "baseline.joblib"
    save_sklearn_bundle(path, "baseline", model, Standardizer.fit(rng.normal(size=(10, len(SENSORS)))))
    loaded = load_model(path)                              # без очікуваного хешу відкривається
    assert len(loaded.sha256) == 64
    assert load_model(path, expected_sha256="0x" + loaded.sha256).sha256 == loaded.sha256
    with pytest.raises(ValueError):
        load_model(path, expected_sha256="0x" + "00" * 32)  # хеш не збігається: файл не відкривається


def test_predict_rows_matches_batch_window():
    rng = np.random.default_rng(1)
    rows = pd.DataFrame(rng.normal(size=(40, len(SENSORS))), columns=SENSORS)
    rows.insert(0, "cycle", np.arange(1, 41))
    scaler = Standardizer.fit(rows[SENSORS].to_numpy())
    windows = engine_windows(scaler.transform(rows[SENSORS].to_numpy()), WINDOW)
    model = fit_baseline(windows, rng.uniform(0, 125, len(windows)))
    from ml.inference import LoadedModel
    from pathlib import Path
    loaded = LoadedModel("baseline", model, scaler, WINDOW, SENSORS, "x", Path("x"))
    assert loaded.predict_rows(rows) == pytest.approx(float(loaded.predict_windows(windows[-1:])[0]))
