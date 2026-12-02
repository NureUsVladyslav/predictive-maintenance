"""Запуск і зупинка системи для експериментів: локальний вузол Hardhat, сервіс моделі, імітатор, оракул, API.

Усе працює без Docker, окремими процесами; журнали кожного процесу лежать у lb4/results/logs/.
Файли часу виконання (адреси контрактів, журнал оракула, паспорти, стан імітатора) пишуться в
lb4/results/runtime/, тому основні файли проєкту (deployments/localhost.json, data/runtime/) не чіпаються.

Приклад:
    with Stack(oracle=True, api=True) as s:
        s.setup(units=[34, 35, 33])
        ...
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from .common import LOGS, ROOT, RUNTIME, which

# Приватний ключ акаунта №4 вбудованої мережі Hardhat (оракул). Ключ публічний і годиться лише для локальної мережі:
# той самий ключ лежить у docker/local.env.
HARDHAT_ORACLE_KEY = "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a"

PORTS = {
    "chain": int(os.environ.get("LB4_CHAIN_PORT", 8545)),
    "model": int(os.environ.get("LB4_MODEL_PORT", 8000)),
    "sim": int(os.environ.get("LB4_SIM_PORT", 8100)),
    "api": int(os.environ.get("LB4_API_PORT", 3000)),
}


def url(name: str) -> str:
    return f"http://127.0.0.1:{PORTS[name]}"


def http_ok(target: str, timeout: float = 2.0) -> bool:
    try:
        with urllib.request.urlopen(target, timeout=timeout) as r:
            return 200 <= r.status < 300
    except Exception:
        return False


def rpc_ok(rpc_url: str, timeout: float = 2.0) -> bool:
    try:
        req = urllib.request.Request(rpc_url, data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []}).encode(), headers={"content-type": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return "result" in json.loads(r.read())
    except Exception:
        return False


def wait_until(check, what: str, timeout: float = 120.0, every: float = 0.5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if check():
            return
        time.sleep(every)
    raise TimeoutError(f"Не дочекались: {what} (понад {timeout:.0f} с)")


class Proc:
    """Один фоновий процес із журналом. stop() зупиняє весь процес разом із дочірніми (npx породжує node)."""

    def __init__(self, name: str, cmd: list[str], env: dict[str, str], ready):
        self.name, self.cmd, self.env, self.ready = name, cmd, env, ready
        self.popen: subprocess.Popen | None = None
        self.log_path = LOGS / f"{name}.log"

    def start(self, timeout: float = 120.0):
        LOGS.mkdir(parents=True, exist_ok=True)
        log = open(self.log_path, "ab")
        log.write(f"\n===== запуск {time.strftime('%Y-%m-%d %H:%M:%S')} =====\n".encode())
        log.flush()
        kwargs = {"creationflags": 0x00000200} if os.name == "nt" else {"start_new_session": True}  # окрема група процесів
        self.popen = subprocess.Popen(self.cmd, cwd=ROOT, env={**os.environ, **self.env}, stdout=log, stderr=subprocess.STDOUT, **kwargs)
        wait_until(lambda: self.popen.poll() is not None or self.ready(), f"запуск «{self.name}»", timeout)
        if self.popen.poll() is not None:
            raise RuntimeError(f"Процес «{self.name}» завершився одразу; дивіться {self.log_path}")

    def alive(self) -> bool:
        return self.popen is not None and self.popen.poll() is None

    def stop(self):
        if not self.popen or self.popen.poll() is not None:
            return
        import psutil

        try:
            parent = psutil.Process(self.popen.pid)
            procs = parent.children(recursive=True) + [parent]
        except psutil.NoSuchProcess:
            return
        for p in procs:
            try:
                p.terminate()
            except psutil.NoSuchProcess:
                pass
        _, alive = psutil.wait_procs(procs, timeout=8)
        for p in alive:
            try:
                p.kill()
            except psutil.NoSuchProcess:
                pass

    def pids(self) -> list[int]:
        """Номери процесів (разом із дочірніми) — для вимірювання навантаження на процесор."""
        if not self.alive():
            return []
        import psutil

        try:
            parent = psutil.Process(self.popen.pid)
            return [parent.pid] + [c.pid for c in parent.children(recursive=True)]
        except psutil.NoSuchProcess:
            return []


class Stack:
    """Набір служб системи. Увімкнені служби запускаються в порядку залежностей."""

    def __init__(self, chain=True, model=False, simulator=False, oracle=False, api=False, oracle_env: dict | None = None, api_env: dict | None = None, model_env: dict | None = None):
        self.want = {"chain": chain, "model": model, "simulator": simulator, "oracle": oracle, "api": api}
        self.procs: dict[str, Proc] = {}
        RUNTIME.mkdir(parents=True, exist_ok=True)
        self.deployment_file = RUNTIME / "deployment.json"
        self.common_env = {
            "DEPLOYMENT_FILE": str(self.deployment_file),
            "JOURNAL_FILE": str(RUNTIME / "oracle-journal.jsonl"),
            "PASSPORTS_FILE": str(RUNTIME / "passports.json"),
            "SIMULATOR_STATE": str(RUNTIME / "simulator_state.json"),
            "RPC_URL": url("chain"),
            "MODEL_SERVICE_URL": url("model"),
            "SIMULATOR_URL": url("sim"),
            "NETWORK": "localhost",
            "LOCAL_RPC_URL": url("chain"),
            "PYTHONUNBUFFERED": "1",
        }
        self.oracle_env = oracle_env or {}
        self.api_env = api_env or {}
        self.model_env = model_env or {}

    def log_has(self, name: str, text: str) -> bool:
        """Чи з'явився рядок у журналі процесу після його останнього запуску."""
        path = LOGS / f"{name}.log"
        if not path.exists():
            return False
        data = path.read_text(encoding="utf-8", errors="replace")
        return text in data.rsplit("===== запуск", 1)[-1]

    # --- описи процесів ---
    def _define(self):
        py = sys.executable
        self.procs["chain"] = Proc("chain", [which("npx"), "hardhat", "node", "--port", str(PORTS["chain"])], self.common_env, lambda: rpc_ok(url("chain")))
        self.procs["model"] = Proc("model", [py, "-m", "uvicorn", "app:app", "--app-dir", "model-service", "--port", str(PORTS["model"]), "--log-level", "warning"], {**self.common_env, **self.model_env}, lambda: http_ok(url("model") + "/health"))
        self.procs["simulator"] = Proc("simulator", [py, "-m", "uvicorn", "app:app", "--app-dir", "simulator", "--port", str(PORTS["sim"]), "--log-level", "warning"], self.common_env, lambda: http_ok(url("sim") + "/health"))
        self.procs["oracle"] = Proc("oracle", [which("node"), "oracle/src/main.ts"], {**self.common_env, "ORACLE_PRIVATE_KEY": HARDHAT_ORACLE_KEY, "POLL_INTERVAL_MS": "1000", **self.oracle_env}, lambda: self.log_has("oracle", "[оракул] акаунт"))
        self.procs["api"] = Proc("api", [which("node"), "api/src/server.ts"], {**self.common_env, "API_PORT": str(PORTS["api"]), "API_HOST": "127.0.0.1", **self.api_env}, lambda: http_ok(url("api") + "/health"))

    ORDER = ["chain", "model", "simulator", "oracle", "api"]

    def start(self, only: list[str] | None = None):
        """Запускає увімкнені служби (або лише перелічені в only) у порядку залежностей.
        Оракул і API потребують файлу розгортання, тому їх запускають після setup()."""
        if not self.procs:
            self._define()
        for name in self.ORDER:
            if (only is None and not self.want[name]) or (only is not None and name not in only):
                continue
            self.start_one(name)
        return self

    PORT_OF = {"chain": "chain", "model": "model", "simulator": "sim", "api": "api"}

    @staticmethod
    def _port_owner(port: int) -> str | None:
        """Якщо на порту хтось слухає — повертає опис (процес і PID, коли вдалося визначити), інакше None."""
        import socket

        busy = False
        for host in ("127.0.0.1", "::1"):
            try:
                with socket.create_connection((host, port), timeout=0.5):
                    busy = True
                    break
            except OSError:
                pass
        if not busy:
            return None
        try:
            import psutil

            for c in psutil.net_connections(kind="tcp"):
                if c.status == "LISTEN" and c.laddr and c.laddr.port == port and c.pid:
                    return f"процес {psutil.Process(c.pid).name()} (PID {c.pid})"
        except Exception:
            pass
        return "невідомий процес"

    def start_one(self, name: str):
        if not self.procs:
            self._define()
        if name in self.PORT_OF:
            port = PORTS[self.PORT_OF[name]]
            owner = self._port_owner(port)
            if owner:
                raise RuntimeError(f"Порт {port} для «{name}» уже зайнятий: {owner}. Зупиніть його (інший запуск, docker compose, npm run ...) і повторіть. "
                                   f"Інакше експеримент працював би з чужим сервісом.")
        if name in ("oracle", "api") and not self.deployment_file.exists():
            raise RuntimeError("Спочатку виконайте Stack.setup(): немає файлу розгортання")
        self.procs[name].start(timeout=180 if name in ("model", "api") else 120)

    def stop_one(self, name: str):
        if name in self.procs:
            self.procs[name].stop()

    def stop(self):
        for name in ["api", "oracle", "simulator", "model", "chain"]:
            if name in self.procs:
                self.procs[name].stop()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.stop()
        return False

    # --- розгортання контрактів і початкові дані ---
    def hardhat(self, script: str, env: dict | None = None, network: str = "localhost", timeout: float = 3600, check=True) -> subprocess.CompletedProcess:
        """Запускає скрипт Hardhat: npx hardhat run <script> --network <network>."""
        LOGS.mkdir(parents=True, exist_ok=True)
        name = Path(script).stem
        # Пауза між транзакціями (TX_PAUSE_MS) потрібна лише публічним RPC. Локально її вимикаємо: інакше значення з .env
        # (його читає сам Hardhat, не Python) спотворило б виміри. У Sepolia змінну не чіпаємо, щоб подіяло значення з .env або з оболонки.
        e = {**os.environ, **self.common_env}
        if network != "sepolia":
            # публічний ключ Hardhat підставляємо лише для локальних мереж; у Sepolia діє ORACLE_PRIVATE_KEY користувача з .env
            e["ORACLE_PRIVATE_KEY"] = HARDHAT_ORACLE_KEY
            e["TX_PAUSE_MS"] = "0"
        e.update(env or {})
        cmd = [which("npx"), "hardhat", "run", script] + (["--network", network] if network else [])
        if network == "sepolia":
            return self._hardhat_live(cmd, e, name, script, check)
        res = subprocess.run(cmd, cwd=ROOT, env=e, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
        with open(LOGS / f"{name}.log", "a", encoding="utf-8") as f:
            f.write(f"\n===== {time.strftime('%Y-%m-%d %H:%M:%S')} {' '.join(cmd)} (код {res.returncode}) =====\n{res.stdout}\n{res.stderr}\n")
        if check and res.returncode != 0:
            text = (res.stdout or "") + "\n" + (res.stderr or "")
            # причина — у першому рядку з «Error» (хвіст трасування її не містить), тому виводимо її окремо
            import re
            first = next((ln.strip() for ln in text.splitlines() if re.match(r"\s*\w*Error\b.*:", ln)), "") or next((ln.strip() for ln in text.splitlines() if ln.strip()), "")
            raise RuntimeError(f"{script} завершився з кодом {res.returncode}. Причина: {first}\nПовний журнал: {LOGS / (name + '.log')}\n{text[-1200:]}")
        return res

    def _hardhat_live(self, cmd: list, env: dict, name: str, script: str, check: bool, timeout: float = 4 * 3600) -> subprocess.CompletedProcess:
        """Скрипт у Sepolia: вивід іде в консоль і в журнал по рядку (довгий прогін — видно прогрес); ліміт часу 4 години."""
        import threading
        import psutil
        popen = subprocess.Popen(cmd, cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace", bufsize=1)
        timed_out = []

        def kill_tree():
            timed_out.append(True)
            try:
                parent = psutil.Process(popen.pid)
                for ch in parent.children(recursive=True):
                    ch.kill()
                parent.kill()
            except psutil.NoSuchProcess:
                pass
        watchdog = threading.Timer(timeout, kill_tree)
        watchdog.start()
        lines = []
        try:
            with open(LOGS / f"{name}.log", "a", encoding="utf-8") as f:
                f.write(f"\n===== {time.strftime('%Y-%m-%d %H:%M:%S')} {' '.join(cmd)} =====\n")
                for line in popen.stdout:
                    lines.append(line)
                    f.write(line); f.flush()
                    print(line, end="", flush=True)
            code = popen.wait()
        finally:
            watchdog.cancel()
            if popen.poll() is None:
                kill_tree()
        text = "".join(lines)
        if timed_out:
            raise RuntimeError(f"{script}: перевищено ліміт часу {timeout / 3600:.0f} год, процес зупинено")
        res = subprocess.CompletedProcess(cmd, code, stdout=text, stderr="")
        if check and code != 0:
            import re
            first = next((ln.strip() for ln in text.splitlines() if re.match(r"\s*\w*Error\b.*:", ln)), "")
            raise RuntimeError(f"{script} завершився з кодом {code}. Причина: {first}\nПовний журнал: {LOGS / (name + '.log')}")
        return res

    def setup(self, units: list[int], mint_passports: bool = True):
        """Розгортає контракти на свіжому вузлі, реєструє модель і випускає паспорти для вказаних двигунів."""
        for f in (self.deployment_file, RUNTIME / "oracle-journal.jsonl", RUNTIME / "passports.json", RUNTIME / "simulator_state.json"):
            if f.exists():
                f.unlink()
        return self.hardhat("lb4/scripts/stack-setup.ts", {"LB4_UNITS": ",".join(map(str, units)), "LB4_MINT": "1" if mint_passports else "0"})

    def deployment(self) -> dict:
        return json.loads(self.deployment_file.read_text(encoding="utf-8"))
