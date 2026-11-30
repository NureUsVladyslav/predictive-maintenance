"""Підбір двигунів для демонстрації (ЛР 3).

Сценарій показує повний цикл: тривога → наряд → ремонт → відмова → гарантія. Для цього потрібні двигуни,
які близькі до відмови й для яких діюча модель дає тривогу близько до правди, та один здоровий двигун для контрасту.
Підбір використовує мітки тестової вибірки, тому це ілюстрація роботи системи, а не оцінка якості моделі
(якість оцінюється метриками з ml/artifacts/metrics.json). Запуск: python -m ml.demo
"""

import json
import sys
from pathlib import Path

import pandas as pd

from . import config


def pick(art: Path) -> dict:
    production = json.loads((art / "production.json").read_text(encoding="utf-8"))
    table = pd.read_csv(art / "predictions_test.csv")
    table["pred"] = table[f"pred_{production['name']}"].round()
    table["error"] = (table["pred"] - table["rul_true"]).abs()

    alarm = table[(table["rul_true"] <= config.ALARM_THRESHOLD) & (table["pred"] <= config.ALARM_THRESHOLD)].sort_values(["error", "unit"])
    healthy = table[(table["rul_true"] >= 100) & (table["pred"] >= 100)].sort_values(["error", "unit"])
    chosen = list(alarm.head(2)["unit"]) + list(healthy.head(1)["unit"])
    if len(chosen) < 3:  # запасний варіант: найближчі до відмови двигуни
        chosen = list(table.sort_values("rul_true").head(3)["unit"])
    details = [
        {"unit": int(u), "last_cycle": int(r["cycle"]), "true_rul": int(r["rul_true"]), "predicted_rul": int(r["pred"])}
        for u in chosen
        for r in [table[table["unit"] == u].iloc[0]]
    ]
    return {
        "units": [int(u) for u in chosen],
        "details": details,
        "note": "Двигуни підібрані для демонстрації сценарію за мітками тестової вибірки; це не оцінка якості моделі.",
    }


def write(art: Path) -> dict:
    result = pick(art)
    (art / "demo_engines.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return result


if __name__ == "__main__":
    folder = Path(sys.argv[1]) if len(sys.argv) > 1 else config.ARTIFACTS
    print(json.dumps(write(folder), ensure_ascii=False, indent=2))
