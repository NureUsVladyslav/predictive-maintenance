"""Спільні функції для скриптів ЛР 4: шляхи, читання й запис результатів, опис середовища.

Папка lb4 лежить у корені репозиторію (поруч із contracts/, ml/, oracle/ …). Усі скрипти запускаються
з кореня репозиторію, тому шляхи рахуються від розташування цього файлу, а не від поточного каталогу.
"""

from __future__ import annotations

import json
import os
import platform
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]  # корінь репозиторію (там hardhat.config.ts і пакет ml)
LB4 = ROOT / "lb4"
RESULTS = Path(os.environ.get("LB4_RESULTS", LB4 / "results"))
RUNTIME = RESULTS / "runtime"  # файли часу виконання (журнал оракула, паспорти, розгортання) — окремо від основного проєкту
LOGS = RESULTS / "logs"

if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))  # щоб скрипти могли імпортувати пакет ml і lb4.lib

SEED = 42


def exp_dir(name: str, *sub: str) -> Path:
    """Каталог результатів експерименту: lb4/results/<name>/…"""
    path = RESULTS.joinpath(name, *sub)
    path.mkdir(parents=True, exist_ok=True)
    return path


def write_json(path: Path, obj) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2, default=_json_default) + "\n", encoding="utf-8")
    return path


def read_json(path: Path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def _json_default(o):
    if hasattr(o, "item"):
        return o.item()
    if hasattr(o, "tolist"):
        return o.tolist()
    return str(o)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def which(name: str) -> str:
    """Шлях до виконуваного файлу (на Windows npx — це npx.cmd)."""
    found = shutil.which(name)
    if not found:
        raise FileNotFoundError(f"Не знайдено «{name}» у PATH")
    return found


def _version(cmd: list[str]) -> str | None:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=20).stdout.strip() or None
    except Exception:
        return None


def environment_info() -> dict:
    """Де саме отримано результати: без цього числа часу не можна порівнювати (процесор, кількість ядер, версії)."""
    info = {
        "collected_at": now_iso(),
        "os": platform.platform(),
        "python": platform.python_version(),
        "cpu_count": os.cpu_count(),
        "node": _version([which("node"), "--version"]) if shutil.which("node") else None,
    }
    try:
        import psutil

        info["ram_gb"] = round(psutil.virtual_memory().total / 1024**3, 1)
    except Exception:
        info["ram_gb"] = None
    for mod in ("numpy", "pandas", "sklearn", "scipy", "torch", "matplotlib", "fastapi", "httpx"):
        try:
            info[mod] = __import__(mod).__version__
        except Exception:
            info[mod] = None
    return info


class Timer:
    """with Timer() as t: …; t.ms — скільки мілісекунд минуло."""

    def __enter__(self):
        self.t0 = time.perf_counter()
        return self

    def __exit__(self, *exc):
        self.ms = (time.perf_counter() - self.t0) * 1000
        return False


class StoreGuard:
    """Запам'ятовує вміст offchain-storage/ і після роботи видаляє файли, створені експериментами,
    щоб не засмічувати каталог основного проєкту (файли мають імена local-<sha256>, це сховище з адресацією за вмістом)."""

    def __init__(self, directory: Path | None = None):
        self.dir = Path(directory) if directory else ROOT / "offchain-storage"
        self.before: set[str] = set()

    def __enter__(self):
        self.before = {p.name for p in self.dir.glob("*")} if self.dir.exists() else set()
        return self

    def __exit__(self, *exc):
        if self.dir.exists():
            for p in self.dir.glob("*"):
                if p.name not in self.before and p.is_file():
                    p.unlink()
            if not self.before and not any(self.dir.iterdir()):
                self.dir.rmdir()
        return False
