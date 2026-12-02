"""Запуск Slither для Hardhat 3 (ЛР 2, крок 6).

Slither (crytic-compile) не вміє напряму читати артефакти Hardhat 3, тому використовується його режим
solc-json: вхідний JSON компілятора береремо з artifacts/build-info (його створює `npx hardhat build`),
а Slither запускає звичайний solc тієї самої версії (0.8.38).

Підготовка:  pip install slither-analyzer solc-select ; solc-select install 0.8.38 ; solc-select use 0.8.38
             npm run compile
Запуск:      python3 scripts/run-slither.py            (шлях до solc можна задати змінною SOLC)
Результат:   reports/slither-report.txt (висновки лише по contracts/) і reports/slither-raw.json (повний вивід)
"""
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOLC = os.environ.get("SOLC", "solc")
REMAP = "@openzeppelin/contracts/=npm/@openzeppelin/contracts@5.6.1/"

infos = [f for f in glob.glob(str(ROOT / "artifacts" / "build-info" / "*.json")) if not f.endswith(".output.json")]
if len(infos) != 1:
    sys.exit(f"Очікувався один файл build-info, знайдено {len(infos)}. Виконайте: npm run compile (після rm -rf artifacts cache).")

build = json.loads(Path(infos[0]).read_text())
source_input = build["input"]
# Hardhat додає до імен власних файлів префікс «project/»; у робочому каталозі Slither його немає
source_input["sources"] = {
    (name[len("project/"):] if name.startswith("project/") else name): value
    for name, value in source_input["sources"].items()
}
source_input["settings"]["outputSelection"] = {
    "*": {"*": ["abi", "evm.bytecode", "evm.deployedBytecode", "evm.methodIdentifiers", "metadata"], "": ["ast"]}
}

work = Path(tempfile.mkdtemp(prefix="slither-ws-"))
try:
    (work / "npm" / "@openzeppelin").mkdir(parents=True)
    # копіювання замість символічних посилань: у Windows посилання потребують прав адміністратора (WinError 1314)
    shutil.copytree(ROOT / "contracts", work / "contracts")
    shutil.copytree(ROOT / "node_modules" / "@openzeppelin" / "contracts", work / "npm" / "@openzeppelin" / "contracts@5.6.1")
    (work / "input.json").write_text(json.dumps(source_input))
    raw = work / "slither-raw.json"
    run = subprocess.run(
        ["slither", "input.json", "--compile-force-framework", "solc-json", "--solc", SOLC,
         "--solc-remaps", REMAP, "--json", str(raw)],
        cwd=work, capture_output=True, text=True,
    )
    if not raw.exists():
        sys.exit(f"Slither не створив результат:\n{run.stdout}\n{run.stderr}")
    result = json.loads(raw.read_text())
    (ROOT / "reports").mkdir(exist_ok=True)
    shutil.copy(raw, ROOT / "reports" / "slither-raw.json")
finally:
    shutil.rmtree(work, ignore_errors=True)

findings = []
for detector in result["results"].get("detectors", []):
    files = {e.get("source_mapping", {}).get("filename_relative", "") for e in detector["elements"]}
    own = sorted(f for f in files if f.startswith("contracts/") and not f.startswith("contracts/mocks/"))
    if own:
        findings.append((detector, own))

order = {"High": 0, "Medium": 1, "Low": 2, "Informational": 3, "Optimization": 4}
findings.sort(key=lambda item: (order.get(item[0]["impact"], 9), item[0]["check"]))

lines = [
    "Slither: висновки лише по власних контрактах (contracts/); залежності OpenZeppelin і тестовий контракт contracts/mocks/ не показано.",
    f"Усього висновків у власних контрактах: {len(findings)}; у всіх файлах (разом із OpenZeppelin): {len(result['results'].get('detectors', []))}.",
    "",
]
for detector, own in findings:
    lines.append(f"[{detector['impact']} / {detector['confidence']}] {detector['check']}  ({', '.join(own)})")
    lines.extend("    " + part for part in detector["description"].strip().splitlines())
    lines.append("")
counts = {}
for detector, _ in findings:
    counts[detector["impact"]] = counts.get(detector["impact"], 0) + 1
lines.append("Підсумок за рівнем: " + ", ".join(f"{k}: {v}" for k, v in sorted(counts.items(), key=lambda kv: order.get(kv[0], 9))))
report = "\n".join(lines) + "\n"
(ROOT / "reports" / "slither-report.txt").write_text(report)
print(report)
