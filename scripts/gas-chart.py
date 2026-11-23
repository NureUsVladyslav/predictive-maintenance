"""Стовпчаста діаграма газу «до» і «після» оптимізації (ЛР 2, крок 7).

Читає reports/gas-before.json і reports/gas-after.json (створює scripts/gas-report.ts)
і зберігає reports/gas-chart.png. Показано лише ті функції, газ яких змінився.
Запуск: python3 scripts/gas-chart.py
"""
import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt

ROOT = Path(__file__).resolve().parent.parent
before = json.loads((ROOT / "reports" / "gas-before.json").read_text())["rows"]
after = json.loads((ROOT / "reports" / "gas-after.json").read_text())["rows"]

BEFORE_COLOR = "#2a78d6"
AFTER_COLOR = "#eb6834"
SURFACE = "#fcfcfb"
INK = "#0b0b0b"
INK_2 = "#52514e"

items = []
for b, a in zip(before, after):
    assert (b["contract"], b["function"], b["scenario"]) == (a["contract"], a["function"], a["scenario"])
    if b["function"] != "розгортання" and b["gas"] != a["gas"]:
        items.append((f'{b["contract"]}.{b["function"]}\n({b["scenario"]})', b["gas"], a["gas"]))

items.sort(key=lambda item: item[1])  # найдорожчі — угорі
labels = [i[0] for i in items]
gas_before = [i[1] for i in items]
gas_after = [i[2] for i in items]

fig, ax = plt.subplots(figsize=(11, 0.62 * len(items) + 1.8), facecolor=SURFACE)
ax.set_facecolor(SURFACE)
height = 0.38
ys = range(len(items))
ax.barh([y + height / 2 for y in ys], gas_before, height - 0.04, color=BEFORE_COLOR, label="До оптимізації")
ax.barh([y - height / 2 for y in ys], gas_after, height - 0.04, color=AFTER_COLOR, label="Після оптимізації")

for y, b, a in zip(ys, gas_before, gas_after):
    ax.text(b + 2000, y + height / 2, f"{b:,}".replace(",", " "), va="center", fontsize=8, color=INK_2)
    ax.text(a + 2000, y - height / 2, f"{a:,}".replace(",", " "), va="center", fontsize=8, color=INK_2)

ax.set_yticks(list(ys))
ax.set_yticklabels(labels, fontsize=8, color=INK)
ax.set_xlabel("Газ (gas used), одиниць", color=INK_2)
ax.set_xlim(0, max(gas_before) * 1.12)
ax.xaxis.set_major_formatter(matplotlib.ticker.FuncFormatter(lambda v, _: f"{int(v):,}".replace(",", " ")))
ax.tick_params(axis="x", colors=INK_2, labelsize=8)
ax.grid(axis="x", color="#e4e3df", linewidth=0.8)
ax.set_axisbelow(True)
for side in ("top", "right", "left"):
    ax.spines[side].set_visible(False)
ax.spines["bottom"].set_color("#c9c8c2")
ax.set_title("Газ функцій, що змінилися після оптимізації", loc="left", color=INK, fontsize=12, pad=26)
ax.legend(loc="lower right", frameon=False, fontsize=9)

fig.tight_layout()
out = ROOT / "reports" / "gas-chart.png"
fig.savefig(out, dpi=160, facecolor=SURFACE)
print(f"Збережено {out.relative_to(ROOT)}")
