"""Експеримент 3. Навантаження: сервіс моделі, API (з кешем і без), вузол ланцюга (читання).

Гіпотеза: вузьке місце — сервіс моделі (CPU-важкий /predict, особливо з поясненням), а не вузол ланцюга й не API з кешем;
  API з кешем (SUMMARY_TTL_MS=5000 за замовч.) мало залежить від них; без кешу (SUMMARY_TTL_MS=0) обмежений запитами до ланцюга й сервісу моделі.
Метод: замкнене навантаження — N паралельних «клієнтів», кожен посилає запит одразу після відповіді. Рівні N = 10, 50, 100, 200.
  На кожен рівень — LB4_REPEATS (за замовч. 5) коротких прогонів по LB4_SECONDS (за замовч. 3) секунд; між ними — пауза.
  Фіксуються: пропускна здатність (запитів/с), затримка p50/p95/p99, частка помилок, CPU процесів (psutil, вибірка 0.25 с).
Запуск (керує життєвим циклом системи сам): python lb4/scripts/exp03_load.py
"""
import asyncio, json, os, sys, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import httpx, numpy as np, psutil
from lb4.lib.common import environment_info, exp_dir, now_iso, write_json
from lb4.lib.stack import PORTS, Stack, url

LEVELS = [int(x) for x in os.environ.get("LB4_LEVELS", "10,50,100,200").split(",")]
REPEATS = int(os.environ.get("LB4_REPEATS", 5))
SECONDS = float(os.environ.get("LB4_SECONDS", 3))
UNIT = 34


async def run_level(client: httpx.AsyncClient, make_request, n: int, seconds: float, procs: dict):
    lat, errors, codes = [], 0, {}
    stop_at = time.perf_counter() + seconds
    cpu = {k: [] for k in procs}
    done = asyncio.Event()

    async def sampler():
        while not done.is_set():
            for k, ps in procs.items():
                try:
                    cpu[k].append(sum(p.cpu_percent(None) for p in ps))
                except psutil.Error:
                    pass
            await asyncio.sleep(0.25)

    async def worker():
        nonlocal errors
        while time.perf_counter() < stop_at:
            t0 = time.perf_counter()
            try:
                r = await make_request(client)
                dt = (time.perf_counter() - t0) * 1000
                codes[r.status_code] = codes.get(r.status_code, 0) + 1
                if r.status_code >= 400:
                    errors += 1
                else:
                    lat.append(dt)
            except Exception as e:  # таймаут, обрив з'єднання
                errors += 1
                codes[type(e).__name__] = codes.get(type(e).__name__, 0) + 1

    for ps in procs.values():
        for p in ps:
            p.cpu_percent(None)
    s = asyncio.create_task(sampler())
    t0 = time.perf_counter()
    await asyncio.gather(*[worker() for _ in range(n)])
    elapsed = time.perf_counter() - t0
    done.set(); await s
    a = np.array(lat) if lat else np.array([float("nan")])
    return {"concurrency": n, "seconds": elapsed, "ok": len(lat), "errors": errors, "codes": codes,
            "rps": len(lat) / elapsed, "p50": float(np.percentile(a, 50)), "p95": float(np.percentile(a, 95)), "p99": float(np.percentile(a, 99)),
            "cpuMeanPct": {k: (float(np.mean(v)) if v else None) for k, v in cpu.items()},
            "cpuMaxPct": {k: (float(np.max(v)) if v else None) for k, v in cpu.items()}}


async def main():
    out = exp_dir("exp03_load")
    only = os.environ.get("LB4_TARGETS")
    ttl = os.environ.get("LB4_API_TTL_MS")  # 0 = кеш API вимкнено (найгірший випадок)
    st = Stack(chain=True, model=True, simulator=True, oracle=True, api=True, api_env={"SUMMARY_TTL_MS": ttl} if ttl is not None else None)
    try:
        st.start(only=["chain"])
        st.setup(units=[UNIT])
        st.start(only=["model", "simulator", "oracle", "api"])
        procs = {k: [psutil.Process(pid) for pid in st.procs[k].pids()] for k in ("chain", "model", "simulator", "oracle", "api")}
        # дати оракулу опублікувати прогноз, щоб екран рішення мав дані
        async with httpx.AsyncClient(timeout=30) as c:
            for _ in range(60):
                r = await c.get(url("api") + "/api/passports")
                if r.status_code == 200 and r.json() and r.json()[0].get("prediction"):
                    break
                await asyncio.sleep(1)
            rd = (await c.get(url("sim") + f"/engines/{UNIT}/readings")).json()
        rows = rd if isinstance(rd, list) else rd.get("rows", rd.get("readings"))
        body_plain = {"engine_id": UNIT, "rows": rows, "explain": False}
        body_explain = {"engine_id": UNIT, "rows": rows, "explain": True}
        counter = [int(time.time() * 1000)]

        def fresh_url():
            counter[0] += 1
            return url("api") + f"/api/passports/1/decision?fresh={counter[0]}"

        targets = {
            "model_predict": lambda c: c.post(url("model") + "/predict", json=body_plain),
            "model_predict_explain": lambda c: c.post(url("model") + "/predict", json=body_explain),
            "api_decision_default": lambda c: c.get(url("api") + "/api/passports/1/decision"),
            "api_decision_fresh_flag": lambda c: c.get(fresh_url()),
            "chain_rpc_read": lambda c: c.post(url("chain"), json={"jsonrpc": "2.0", "id": 1, "method": "eth_blockNumber", "params": []}),
        }
        results = {}
        limits = lambda n: httpx.Limits(max_connections=n + 5, max_keepalive_connections=n + 5)
        for name, mk in targets.items():
            if only and name not in only.split(","):
                continue
            results[name] = []
            for n in LEVELS:
                async with httpx.AsyncClient(timeout=60, limits=limits(n)) as client:
                    await run_level(client, mk, min(n, 5), 0.5, {})  # прогрів
                    for rep in range(REPEATS):
                        r = await run_level(client, mk, n, SECONDS, procs)
                        r["repeat"] = rep + 1
                        results[name].append(r)
                        await asyncio.sleep(0.3)
                sub = [x for x in results[name] if x["concurrency"] == n]
                print(f"{name:24s} N={n:3d}: {np.median([x['rps'] for x in sub]):8.1f} req/s, p95 {np.median([x['p95'] for x in sub]):8.1f} мс, помилок {sum(x['errors'] for x in sub)}", flush=True)
        write_json(out / (os.environ.get("LB4_TAG") and f"raw_{os.environ['LB4_TAG']}.json" or "raw.json"), {"meta": {"apiTtlMs": ttl if ttl is not None else "5000 (за замовч.)", "levels": LEVELS, "repeats": REPEATS, "seconds": SECONDS, "finishedAt": now_iso(), **environment_info()}, "targets": results})

    finally:
        st.stop()


asyncio.run(main())
