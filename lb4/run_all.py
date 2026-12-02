"""Запуск усіх експериментів ЛР 4 і побудова підсумків та графіків.

Запуск з кореня проєкту:
  python lb4/run_all.py                 повний набір (години: найдовші — exp05, exp06, exp07)
  python lb4/run_all.py --quick         скорочені параметри — лише перевірка, що все працює (числа для звіту не брати)
  python lb4/run_all.py --only exp03,exp05
  python lb4/run_all.py --sepolia       лише exp01 у Sepolia (потрібні .env із ключами, Sepolia ETH і TX_PAUSE_MS у .env)
  python lb4/run_all.py --no-analysis   без побудови підсумків
  python lb4/run_all.py --analysis-only лише підсумки й графіки з наявних raw.json (без запуску експериментів)

Каталог результатів можна змінити змінною LB4_RESULTS (за замовчуванням lb4/results).
Кожен експеримент пише raw.json у свій підкаталог; підсумки й графіки будують lb4/analysis/*.py.
"""
import argparse, os, subprocess, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from lb4.lib.common import StoreGuard  # noqa: E402
from lb4.lib.stack import Stack  # noqa: E402

QUICK_ENV = {
    "LB4_OPS": "5", "LB4_RUNS": "2", "LB4_REPEATS": "2", "LB4_MAX_RECORDS": "10", "LB4_MAX_TOKENS": "20",
    "LB4_LEVELS": "5,10", "LB4_SECONDS": "1", "LB4_SEEDS": "42,43", "LB4_BOOT": "500",
}


def py(script: str, env: dict):
    """Запускає Python-експеримент (він сам піднімає потрібні процеси)."""
    res = subprocess.run([sys.executable, str(ROOT / "lb4" / script)], cwd=ROOT, env={**os.environ, **env})
    if res.returncode != 0:
        raise RuntimeError(f"{script} завершився з кодом {res.returncode}")


def hh(script: str, network: str, env: dict, services=False):
    """Скрипт Hardhat. network='' — вбудована мережа з правилами за замовчуванням; 'localhost' — окремий вузол."""
    if network == "localhost":
        st = Stack(chain=True, model=services, simulator=services, api=services)
        try:
            st.start(only=["chain"])
            st.setup(units=[])
            if services:
                st.start(only=["model", "simulator", "api"])
            st.hardhat(script, env, network="localhost")
        finally:
            st.stop()
    else:
        # без файлу розгортання: вбудована мережа розгортає контракти сама, Sepolia бере deployments/sepolia.json
        Stack(chain=False).hardhat(script, {**env, "DEPLOYMENT_FILE": ""}, network=network)


def build(args):
    s = args.sepolia
    steps = {
        # --sepolia: лише крок exp01 у Sepolia (локальний і Amsterdam не перезаписуються); exp02 у Sepolia не запускається
        "exp01": [lambda e: hh("lb4/scripts/exp01_latency.ts", "sepolia", e)] if s else
                 [lambda e: hh("lb4/scripts/exp01_latency.ts", "localhost", e),
                  lambda e: hh("lb4/scripts/exp01_latency.ts", "amsterdam", e)],
        "exp02": [lambda e: hh("lb4/scripts/exp02_gas_scaling.ts", "", e),
                  lambda e: hh("lb4/scripts/exp02_gas_scaling.ts", "amsterdam", e)],
        "exp03": [lambda e: py("scripts/exp03_load.py", e)],
        "exp04": [lambda e: hh("lb4/scripts/exp04_e2e_breakdown.ts", "localhost", e, services=True)],
        "exp05": [lambda e: py("scripts/exp05_model_comparison.py", e)],
        "exp06": [lambda e: py("scripts/exp06_robustness.py", e)],
        "exp07": [lambda e: py("scripts/exp07_learning_curve.py", e)],
        "exp08": [lambda e: py("scripts/exp08_centralized.py", e)],
        "exp09": [lambda e: hh("lb4/scripts/exp09_attacks.ts", "", e)],
        "exp10": [lambda e: py("scripts/exp10_service_attacks.py", e)],
        "exp11": [lambda e: py("scripts/exp11_failures.py", e)],
    }
    return steps


ANALYSIS = ["analyze_exp01", "analyze_exp02", "analyze_exp03", "analyze_exp04", "analyze_exp05",
            "analyze_exp06_07", "analyze_exp08", "cost_model", "nfr_table"]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--quick", action="store_true")
    ap.add_argument("--only", default="")
    ap.add_argument("--sepolia", action="store_true")
    ap.add_argument("--no-analysis", action="store_true")
    ap.add_argument("--analysis-only", action="store_true")
    args = ap.parse_args()
    env = dict(QUICK_ENV) if args.quick else {}
    steps = build(args)
    chosen = [] if args.analysis_only else (["exp01"] if args.sepolia else ([x for x in args.only.split(",") if x] or list(steps)))
    unknown = [x for x in chosen if x not in steps]
    if unknown:
        sys.exit(f"Невідомі експерименти: {unknown}; доступні: {list(steps)}")
    failed = []
    for name in chosen:
        t0 = time.time()
        print(f"\n=== {name} ===", flush=True)
        try:
            with StoreGuard():  # видаляє файли, створені експериментом у offchain-storage/
                for fn in steps[name]:
                    fn(env)
            print(f"{name}: готово за {time.time() - t0:.0f} с", flush=True)
        except Exception as ex:  # один збій не зупиняє інші експерименти
            failed.append(name)
            print(f"{name}: ПОМИЛКА: {ex}", flush=True)
    if not args.no_analysis:
        for mod in ANALYSIS:
            print(f"\n=== {mod} ===", flush=True)
            res = subprocess.run([sys.executable, str(ROOT / "lb4" / "analysis" / f"{mod}.py")], cwd=ROOT, env={**os.environ, **env})
            if res.returncode != 0:
                failed.append(mod)
    print("\nПомилки:", failed if failed else "немає")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
