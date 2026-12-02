"""Спільні налаштування графіків ЛР 4 (підписи українською, без заливки таблиць)."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

# Ширина рисунків 7 дюймів ≈ ширині тексту сторінки A4, тому після вставлення у звіт шрифт лишається читабельним
plt.rcParams.update({"figure.dpi": 130, "savefig.dpi": 200, "axes.grid": True, "grid.alpha": 0.3, "font.size": 9,
                     "axes.titlesize": 9.5, "legend.fontsize": 8, "axes.spines.top": False, "axes.spines.right": False})


def pct(a, q):
    return float(np.percentile(np.asarray(a, dtype=float), q))


def stats(a):
    a = np.asarray(a, dtype=float)
    return {"n": int(a.size), "mean": float(a.mean()), "std": float(a.std(ddof=1)) if a.size > 1 else 0.0,
            "min": float(a.min()), "median": float(np.median(a)), "p95": pct(a, 95), "max": float(a.max())}


def linfit(x, y):
    x = np.asarray(x, dtype=float); y = np.asarray(y, dtype=float)
    if len(set(x.tolist())) < 2:
        return {"slope": 0.0, "intercept": float(y.mean()), "r2": None}
    k, b = np.polyfit(x, y, 1)
    ss_res = float(((y - (k * x + b)) ** 2).sum()); ss_tot = float(((y - y.mean()) ** 2).sum())
    return {"slope": float(k), "intercept": float(b), "r2": (1 - ss_res / ss_tot) if ss_tot > 0 else None}


def md_table(headers, rows):
    out = ["| " + " | ".join(headers) + " |", "|" + "|".join("---" for _ in headers) + "|"]
    out += ["| " + " | ".join(str(c) for c in r) + " |" for r in rows]
    return "\n".join(out) + "\n"
