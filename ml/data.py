"""Конвеєр підготовки даних: одна команда, щоразу той самий результат.

    python -m ml.data

Що робить (кроки обґрунтовано в ЛР 1, розділ 6):
 1. читає три сирі файли NASA C-MAPSS FD001;
 2. перевіряє дані: розмір, пропуски, цикли підряд;
 3. рахує RUL для кожного рядка навчальної вибірки й обмежує його значенням 125 для навчання;
 4. залишає 14 інформативних датчиків (константні ознаки, s6, op1, op2 вилучено);
 5. ділить 100 навчальних двигунів на 5 груп (GroupKFold): усі рядки двигуна потрапляють в одну групу;
 6. готує тестову вибірку й справжній RUL після останнього відомого циклу;
 7. записує результат у data/processed/ і хеші всіх файлів у manifest.json.
"""

import hashlib
import json
import platform

import numpy as np
import pandas as pd
import sklearn
from sklearn.model_selection import GroupKFold

from .config import COLUMNS, DATA_PROCESSED, DATA_RAW, N_FOLDS, RUL_CAP, SEED, SENSORS, WINDOW

RAW_FILES = ["train_FD001.txt", "test_FD001.txt", "RUL_FD001.txt"]


def sha256_file(path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def read_raw(name: str) -> pd.DataFrame:
    path = DATA_RAW / name
    if not path.exists():
        raise FileNotFoundError(f"Немає файлу {path}. Покладіть train_FD001.txt, test_FD001.txt і RUL_FD001.txt у каталог data/.")
    # у файлах пробіли як роздільник, а в кінці рядка зайвий пробіл
    return pd.read_csv(path, sep=r"\s+", header=None)


def validate(df: pd.DataFrame, expected_units: int, name: str) -> None:
    """Перевірки, без яких далі працювати не можна: інакше конвеєр зупиняється з поясненням."""
    assert df.shape[1] == len(COLUMNS), f"{name}: очікувалось {len(COLUMNS)} стовпців, є {df.shape[1]}"
    assert not df.isna().any().any(), f"{name}: є пропуски"
    assert df["unit"].nunique() == expected_units, f"{name}: очікувалось {expected_units} двигунів"
    for unit, g in df.groupby("unit"):
        cycles = g["cycle"].to_numpy()
        assert (cycles == np.arange(1, len(cycles) + 1)).all(), f"{name}: двигун {unit}: цикли не йдуть підряд з 1"
    assert not df.duplicated(["unit", "cycle"]).any(), f"{name}: є дублікати (двигун, цикл)"


def prepare() -> dict:
    DATA_PROCESSED.mkdir(parents=True, exist_ok=True)

    train = read_raw("train_FD001.txt")
    train.columns = COLUMNS
    test = read_raw("test_FD001.txt")
    test.columns = COLUMNS
    rul_test = read_raw("RUL_FD001.txt")

    validate(train, 100, "train_FD001")
    validate(test, 100, "test_FD001")
    assert rul_test.shape == (100, 1), "RUL_FD001: очікувалось 100 значень"

    # RUL = скільки циклів лишилось до відмови; у навчальній вибірці двигун працює до відмови
    last_cycle = train.groupby("unit")["cycle"].transform("max")
    train["rul"] = last_cycle - train["cycle"]
    train["rul_cap"] = train["rul"].clip(upper=RUL_CAP)

    # Групи для перехресної перевірки: ділимо ДВИГУНИ, а не рядки
    units = np.sort(train["unit"].unique())
    gkf = GroupKFold(n_splits=N_FOLDS, shuffle=True, random_state=SEED)
    fold_of_unit = {}
    for fold, (_, val_idx) in enumerate(gkf.split(units, groups=units)):
        for u in units[val_idx]:
            fold_of_unit[int(u)] = fold
    train["fold"] = train["unit"].map(fold_of_unit)
    assert train["fold"].notna().all()
    # перевірка відсутності витоку: кожен двигун рівно в одній групі
    assert (train.groupby("unit")["fold"].nunique() == 1).all()

    # Справжній RUL після останнього відомого циклу тестового двигуна (файл RUL_FD001: n-й рядок = двигун n)
    test_labels = pd.DataFrame({"unit": np.arange(1, 101), "rul": rul_test[0].to_numpy()})

    keep_train = ["unit", "cycle"] + SENSORS + ["rul", "rul_cap", "fold"]
    keep_test = ["unit", "cycle"] + SENSORS
    train[keep_train].to_csv(DATA_PROCESSED / "train.csv", index=False)
    test[keep_test].to_csv(DATA_PROCESSED / "test.csv", index=False)
    test_labels.to_csv(DATA_PROCESSED / "test_labels.csv", index=False)

    manifest = {
        "dataset": "NASA C-MAPSS, FD001",
        "raw_files": {n: {"sha256": sha256_file(DATA_RAW / n), "bytes": (DATA_RAW / n).stat().st_size} for n in RAW_FILES},
        "processed_files": {
            n: {"sha256": sha256_file(DATA_PROCESSED / n)} for n in ["train.csv", "test.csv", "test_labels.csv"]
        },
        "rows": {"train": int(len(train)), "test": int(len(test))},
        "engines": {"train": 100, "test": 100},
        "sensors": SENSORS,
        "params": {"seed": SEED, "rul_cap": RUL_CAP, "window": WINDOW, "n_folds": N_FOLDS},
        "engines_per_fold": {str(k): int(v) for k, v in train.groupby("fold")["unit"].nunique().items()},
        "versions": {"python": platform.python_version(), "pandas": pd.__version__, "numpy": np.__version__, "scikit-learn": sklearn.__version__},
    }
    with open(DATA_PROCESSED / "manifest.json", "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    return manifest


def load_processed():
    """Читає результат prepare(): навчальна таблиця, тестова таблиця, справжній RUL тесту."""
    train = pd.read_csv(DATA_PROCESSED / "train.csv")
    test = pd.read_csv(DATA_PROCESSED / "test.csv")
    labels = pd.read_csv(DATA_PROCESSED / "test_labels.csv")
    return train, test, labels


if __name__ == "__main__":
    m = prepare()
    print(f"Навчальних рядків: {m['rows']['train']}, тестових: {m['rows']['test']}")
    print(f"Двигунів у групах: {m['engines_per_fold']}")
    for name, info in m["processed_files"].items():
        print(f"{name}: sha256 {info['sha256'][:16]}…")
    print("Готово: data/processed/")
