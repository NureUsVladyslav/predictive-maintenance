"""Експеримент 12. Порівняння двох версій моделі, зареєстрованих у ModelRegistry, на тих самих даних (додаткове завдання ЛР 4).

Версії: RF-100 — робоча модель із ЛР 3 (ml/artifacts/random_forest.joblib, навчена на всіх 100 двигунах);
        RF-50  — ті самі алгоритм і параметри, але навчання лише на 50 випадково вибраних двигунах (seed 42).
Гіпотеза: на тих самих 100 тестових двигунах RF-100 точніша за RF-50.
Що вимірюється: RMSE, MAE, NASA score, сигнал тривоги (прогноз <= 20), помилка за стадіями життя, час прогнозу, розмір файлу.
Повторів: якість — 10 000 парних bootstrap-перевибірок двигунів; час прогнозу — 5 проходів по 100 двигунах.
Критерій успіху: RMSE(RF-50) - RMSE(RF-100) > 0 і 95 % довірчий інтервал різниці не містить нуля.
Порядок: 1) підготувати файли версій; 2) зареєструвати відсутні версії в ланцюгу (exp12_register.ts);
  3) завантажити кожну модель, звіривши SHA-256 файлу з хешем із контракту; 4) перевірити, що змінений файл відхиляється;
  5) оцінити обидві версії.

Запуск з кореня проєкту:
  python lb4/scripts/exp12_model_versions.py --network sepolia     (потрібен .env із ключами та трохи Sepolia ETH)
  python lb4/scripts/exp12_model_versions.py --network localhost   (запущений вузол і виконаний npm run setup:local)
Файл моделі RF-50 створюється один раз; повторний запуск використовує його й нових транзакцій не надсилає.
"""
import argparse, json, os, subprocess, sys, tempfile, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "lb4" / "analysis"))

import numpy as np
from scipy import stats as st
from common_plot import md_table, plt
from lb4.lib import ml
from lb4.lib.common import environment_info, exp_dir, read_json, which, write_json
from ml.inference import load_model, save_sklearn_bundle
from ml.models import fit_rf

SUBSET_SEED = 42
SUBSET_SIZE = 50
REPEATS = int(os.environ.get("LB4_REPEATS", 5))
BOOT = int(os.environ.get("LB4_BOOT", 10000))
STAGES = [("<=30", -1.0, 30.0), ("30–100", 30.0, 100.0), (">100", 100.0, 1e9)]


def prepare_rf50(directory: Path, train) -> dict:
    """Файли версії RF-50: модель (навчається лише якщо файлу ще немає), картка й маніфест даних."""
    units = np.array(sorted(train["unit"].unique()))
    chosen = sorted(int(u) for u in np.random.default_rng(SUBSET_SEED).permutation(units)[:SUBSET_SIZE])
    model_path = directory / "random_forest_50.joblib"
    card_path = directory / "MODEL_CARD.md"
    manifest_path = directory / "data_manifest.json"
    if not model_path.exists():
        print(f"Навчання RF-50 на {SUBSET_SIZE} двигунах…", flush=True)
        sub = train[train["unit"].isin(chosen)]
        scaler = ml.Standardizer.fit(sub[ml.SENSORS].to_numpy(float))
        X, _ = ml.build_windows(sub, scaler)
        model = fit_rf(X, sub["rul_cap"].to_numpy(float), ml.RF_PARAMS)
        save_sklearn_bundle(model_path, "rf", model, scaler, {"train_units": chosen})
        manifest = read_json(ml.ARTIFACTS / "data_manifest.json")
        manifest["train_units_used"] = chosen
        manifest_path.write_bytes((json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
        card = (
            "# Картка моделі: Random Forest, 50 двигунів (версія для порівняння, ЛР 4)\n\n"
            "Призначення: лише порівняння версій; у роботі системи не використовується.\n\n"
            f"Алгоритм і параметри: RandomForestRegressor, {ml.RF_PARAMS}, random_state 42.\n"
            f"Дані навчання: NASA C-MAPSS FD001, {SUBSET_SIZE} двигунів зі 100 (випадковий вибір, seed {SUBSET_SEED}): {chosen}.\n"
            "Нормалізація обчислена лише за цими двигунами.\n"
        )
        card_path.write_bytes(card.encode("utf-8"))
    missing = [p.name for p in (card_path, manifest_path) if not p.exists()]
    if missing:
        sys.exit(f"Є файл моделі, але немає {missing}. Видаліть каталог {directory} і запустіть ще раз.")
    return {"name": "RF-50", "model": model_path, "card": card_path, "manifest": manifest_path, "train_units": len(chosen)}


def register(network: str, run_dir: Path, versions: list[dict]) -> dict:
    rel = lambda p: Path(p).relative_to(ROOT).as_posix() if Path(p).is_relative_to(ROOT) else str(p)
    write_json(run_dir / "versions.json", [{"name": v["name"], "model": rel(v["model"]), "card": rel(v["card"]), "manifest": rel(v["manifest"])} for v in versions])
    chain_file = run_dir / "chain.json"
    chain_file.unlink(missing_ok=True)
    cmd = [which("npx"), "hardhat", "run", "lb4/scripts/exp12_register.ts", "--network", network]
    res = subprocess.run(cmd, cwd=ROOT, env={**os.environ, "EXP12_DIR": str(run_dir)})
    if res.returncode != 0 or not chain_file.exists():
        sys.exit("Ланцюгова частина не виконалась (повідомлення вище). Порівняння не проведено.")
    return read_json(chain_file)


def tamper_is_rejected(model_path: Path, expected: str) -> bool:
    """Змінює один байт у копії файлу моделі й перевіряє, що завантаження з хешем із контракту відхиляється."""
    data = bytearray(model_path.read_bytes())
    data[len(data) // 2] ^= 0x01
    with tempfile.TemporaryDirectory() as tmp:
        copy = Path(tmp) / model_path.name
        copy.write_bytes(bytes(data))
        try:
            load_model(copy, expected_sha256=expected)
        except ValueError:
            return True
    return False


def main():
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="replace")
    ap = argparse.ArgumentParser()
    ap.add_argument("--network", choices=["sepolia", "localhost"], required=True)
    args = ap.parse_args()

    base = exp_dir("exp12_model_versions")
    run_dir = exp_dir("exp12_model_versions", args.network)
    train, test, labels = ml.load_data()

    versions = [
        prepare_rf50(exp_dir("exp12_model_versions", "model_rf50"), train),
        {"name": "RF-100", "model": ml.ARTIFACTS / "random_forest.joblib", "card": ROOT / "ml" / "MODEL_CARD.md",
         "manifest": ml.ARTIFACTS / "data_manifest.json", "train_units": 100},
    ]
    chain = register(args.network, run_dir, versions)
    on_chain = {v["name"]: v for v in chain["versions"]}

    # Завантаження лише тих файлів, чий SHA-256 збігається з версією в контракті
    models, checks = {}, {}
    for v in versions:
        rec = on_chain[v["name"]]
        if rec["status"] != "Active" or rec["modelVersion"] not in chain["allVersions"]:
            sys.exit(f"{v['name']}: версія в ланцюгу не діюча ({rec['status']})")
        models[v["name"]] = load_model(v["model"], expected_sha256=rec["modelVersion"])
        checks[v["name"]] = {"file_matches_chain": True, "tampered_copy_rejected": tamper_is_rejected(v["model"], rec["modelVersion"]),
                             "card_hash_matches": rec["cardHashOnChain"] == rec["cardHashLocal"],
                             "data_hash_matches": rec["dataHashOnChain"] == rec["dataHashLocal"]}
        print(f"{v['name']}: хеш файлу збігається з контрактом; змінену копію відхилено: {checks[v['name']]['tampered_copy_rejected']}", flush=True)

    # Оцінка на тих самих тестових двигунах; прогноз по одному двигуну, як у роботі системи
    full_scaler = ml.Standardizer.fit(train[ml.SENSORS].to_numpy(float))
    _, y, meta = ml.test_set(test, labels, full_scaler)  # масштаб тут не впливає на мітки; кожна модель має власний
    rows_by_unit = [test[test["unit"] == u] for u in meta["unit"]]
    for m in models.values():
        m.predict_rows(rows_by_unit[0])  # прогрів перед вимірюванням часу
    preds = {name: [] for name in models}
    times = {name: [] for name in models}
    for rep in range(REPEATS):
        for name, m in models.items():
            current = []
            for rows in rows_by_unit:
                t0 = time.perf_counter()
                current.append(m.predict_rows(rows))
                times[name].append((time.perf_counter() - t0) * 1000)
            preds[name].append(np.array(current))
        print(f"прохід {rep + 1}/{REPEATS} виконано", flush=True)

    rng = np.random.default_rng(12345)
    idx = rng.integers(0, len(y), size=(BOOT, len(y)))
    boot_rmse = lambda p: np.sqrt(((p - y) ** 2)[idx].mean(1))
    results = {}
    for v in versions:
        name = v["name"]
        p = preds[name][0]
        stage = {}
        for label, lo, hi in STAGES:
            mask = (y > lo) & (y <= hi)
            stage[label] = {"n": int(mask.sum()), "rmse": float(ml.rmse(y[mask], p[mask])) if mask.any() else None}
        results[name] = {
            "train_engines": v["train_units"], "file_mb": v["model"].stat().st_size / 1e6,
            **ml.metrics_row(y, p),
            "rmse_ci95": [float(np.percentile(boot_rmse(p), q)) for q in (2.5, 97.5)],
            "by_stage": stage,
            "max_diff_between_repeats": float(max(np.abs(q - p).max() for q in preds[name])),
            "predict_ms": {"n": len(times[name]), "median": float(np.median(times[name])), "p95": float(np.percentile(times[name], 95))},
        }
    p_old, p_new = preds["RF-50"][0], preds["RF-100"][0]
    diff = boot_rmse(p_old) - boot_rmse(p_new)
    comparison = {
        "rmse_diff_50_minus_100": results["RF-50"]["rmse"] - results["RF-100"]["rmse"],
        "ci95": [float(np.percentile(diff, 2.5)), float(np.percentile(diff, 97.5))],
        "p_two_sided_boot": float(min(1.0, 2 * min((diff >= 0).mean(), (diff <= 0).mean()))),
        "wilcoxon_abs_err_p": float(st.wilcoxon(np.abs(p_old - y), np.abs(p_new - y)).pvalue),
        "engines_rf100_closer": int((np.abs(p_new - y) < np.abs(p_old - y)).sum()),
        "engines_rf50_closer": int((np.abs(p_old - y) < np.abs(p_new - y)).sum()),
    }
    comparison["hypothesis_confirmed"] = bool(comparison["rmse_diff_50_minus_100"] > 0 and comparison["ci95"][0] > 0)
    # Перевірка: RF-100 дає ті самі прогнози, що збережені в ЛР 3
    import pandas as pd
    ref = pd.read_csv(ml.ARTIFACTS / "predictions_test.csv").set_index("unit").loc[meta["unit"]]["pred_rf"].to_numpy()
    reproduction = {"rf100_max_abs_diff_vs_lr3_csv": float(np.abs(p_new - ref).max())}

    write_json(run_dir / "raw.json", {
        "meta": {"network": args.network, "repeats": REPEATS, "bootstrap": BOOT, "nTestEngines": len(y), "alarmThreshold": ml.ALARM_THRESHOLD, **environment_info()},
        "chain": chain, "checks": checks, "results": results, "comparison": comparison, "reproduction_check": reproduction,
        "predictions": [{"unit": int(u), "rul_true": float(t), "RF-50": float(a), "RF-100": float(b)} for u, t, a, b in zip(meta["unit"], y, p_old, p_new)],
    })
    write_summary(run_dir, chain, checks, results, comparison, reproduction)
    draw(run_dir, y, preds, results)
    print(f"\nГотово. Результати: {run_dir}")


def write_summary(run_dir, chain, checks, results, comparison, reproduction):
    names = ["RF-50", "RF-100"]
    recs = {v["name"]: v for v in chain["versions"]}
    yes = lambda b: "так" if b else "ні"
    md = f"# Експеримент 12: порівняння двох версій моделі з ModelRegistry ({chain['network']})\n\n"
    md += f"Контракт ModelRegistry: {chain['registry']} (chainId {chain['chainId']}). Усього версій у реєстрі: {len(chain['allVersions'])}.\n\n"
    md += md_table(["версія", "modelVersion (SHA-256 файлу)", "статус", "зареєстровано (UTC)", "транзакція", "газ"], [
        (n, recs[n]["modelVersion"], recs[n]["status"], recs[n]["registeredAt"],
         (recs[n]["registration"] or {}).get("txHash", "не отримано"), (recs[n]["registration"] or {}).get("gasUsed", "не отримано")) for n in names])
    md += "\n## Перевірки цілісності\n\n" + md_table(["версія", "файл збігається з ланцюгом", "змінену копію відхилено", "хеш картки збігається", "хеш даних збігається"], [
        (n, yes(checks[n]["file_matches_chain"]), yes(checks[n]["tampered_copy_rejected"]), yes(checks[n]["card_hash_matches"]), yes(checks[n]["data_hash_matches"])) for n in names])
    md += "\n## Якість на 100 тестових двигунах\n\n" + md_table(
        ["версія", "двигунів навчання", "RMSE", "95% ДІ RMSE", "MAE", "NASA score", "повнота тривоги", "точність тривоги", "файл, МБ", "прогноз, мс (медіана / p95)"], [
            (n, results[n]["train_engines"], f"{results[n]['rmse']:.2f}", f"[{results[n]['rmse_ci95'][0]:.2f}; {results[n]['rmse_ci95'][1]:.2f}]",
             f"{results[n]['mae']:.2f}", f"{results[n]['nasa_score']:.0f}",
             "-" if results[n]["alarm_recall"] is None else f"{results[n]['alarm_recall']:.2f}",
             "-" if results[n]["alarm_precision"] is None else f"{results[n]['alarm_precision']:.2f}",
             f"{results[n]['file_mb']:.1f}", f"{results[n]['predict_ms']['median']:.1f} / {results[n]['predict_ms']['p95']:.1f}") for n in names])
    md += "\n## Помилка за стадіями життя (RMSE, цикли)\n\n" + md_table(["справжній залишок, цикли", "двигунів", *names], [
        (label, results["RF-100"]["by_stage"][label]["n"], *[f"{results[n]['by_stage'][label]['rmse']:.2f}" for n in names]) for label, _, _ in STAGES])
    c = comparison
    md += (f"\nРізниця RMSE (RF-50 − RF-100): {c['rmse_diff_50_minus_100']:+.2f}; 95% ДІ [{c['ci95'][0]:+.2f}; {c['ci95'][1]:+.2f}]; "
           f"p bootstrap {c['p_two_sided_boot']:.4f}; p Вілкоксона {c['wilcoxon_abs_err_p']:.4f}.\n"
           f"RF-100 ближча до істини на {c['engines_rf100_closer']} двигунах, RF-50 — на {c['engines_rf50_closer']}.\n"
           f"Гіпотезу {'підтверджено' if c['hypothesis_confirmed'] else 'не підтверджено'}.\n"
           f"Відтворення прогнозів ЛР 3 версією RF-100: max |різниця| = {reproduction['rf100_max_abs_diff_vs_lr3_csv']:.1e}.\n")
    (run_dir / "summary.md").write_text(md, encoding="utf-8")
    print("\n" + md)


def draw(run_dir, y, preds, results):
    names = ["RF-50", "RF-100"]
    colors = {"RF-50": "tab:orange", "RF-100": "tab:blue"}
    plt.rcParams.update({"savefig.dpi": 200, "font.size": 9, "axes.titlesize": 9.5, "legend.fontsize": 8})
    fig = plt.figure(figsize=(7, 7), layout="constrained")
    grid = fig.add_gridspec(2, 2, height_ratios=[1, 1.35])
    left, right, bottom = fig.add_subplot(grid[0, 0]), fig.add_subplot(grid[0, 1]), fig.add_subplot(grid[1, :])
    for i, n in enumerate(names):
        r = results[n]
        err = [[r["rmse"] - r["rmse_ci95"][0]], [r["rmse_ci95"][1] - r["rmse"]]]
        left.bar(i, r["rmse"], color=colors[n], yerr=err, capsize=5)
        left.text(i + 0.07, r["rmse"] / 2, f"{r['rmse']:.2f}", ha="center", va="center", color="white")
    left.set_xticks([0, 1]); left.set_xticklabels(names)
    left.set(ylabel="RMSE, цикли", title="RMSE на тесті (95% ДІ)")
    w = 0.38
    for i, n in enumerate(names):
        right.bar(np.arange(len(STAGES)) + i * w, [results[n]["by_stage"][s[0]]["rmse"] for s in STAGES], w, label=n, color=colors[n])
    right.set_xticks(np.arange(len(STAGES)) + w / 2); right.set_xticklabels(["≤30", "30–100", ">100"])
    right.set(xlabel="справжній залишок, цикли", ylabel="RMSE, цикли", title="Помилка за стадіями життя")
    right.set_ylim(0, right.get_ylim()[1] * 1.22); right.legend(loc="upper center", ncol=2)
    for n in names:
        bottom.scatter(y, preds[n][0], s=14, alpha=0.7, label=n, color=colors[n])
    lim = [0, 150]
    bottom.plot(lim, lim, "k--", lw=1, label="прогноз = істина")
    bottom.axhline(ml.ALARM_THRESHOLD, color="r", ls=":", lw=1, label="поріг тривоги 20"); bottom.axvline(ml.ALARM_THRESHOLD, color="r", ls=":", lw=1)
    bottom.set(xlabel="справжній залишок, цикли", ylabel="прогноз, цикли", title="Прогнози двох версій на тих самих двигунах")
    bottom.legend()
    fig.savefig(run_dir / "fig_model_versions.png"); plt.close(fig)


if __name__ == "__main__":
    main()
