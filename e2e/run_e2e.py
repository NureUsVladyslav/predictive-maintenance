"""Автоматичний e2e-сценарій на локальній мережі Hardhat з підробленим гаманцем.

Головний сценарій: виробник створює гарантійну угоду → двигун «старіє» в імітаторі → оракул публікує прогноз
→ створюється наряд → власник платить → підрядник бере в роботу й здає звіт → власник підтверджує
→ двигун відмовляє → оракул фіксує відмову → гарантійна виплата. Негативні сценарії: підміна файлу вхідних даних
і неправильна мережа гаманця. Скріншоти й хеші транзакцій зберігаються в reports/e2e/.

Запуск (усе вже піднято: вузол, контракти, сервіси, веб):
    python e2e/run_e2e.py
Змінні: APP_URL, RPC_URL, OUT_DIR, CHROME_PATH (шлях до Chrome; за замовчуванням Chromium від Playwright).
"""

import json
import os
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

APP = os.environ.get("APP_URL", "http://localhost:5173")
RPC = os.environ.get("RPC_URL", "http://127.0.0.1:8545")
OUT = Path(os.environ.get("OUT_DIR", "reports/e2e"))
CHROME = os.environ.get("CHROME_PATH")

def _rpc(method: str, params=None):
    request = urllib.request.Request(RPC, data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or []}).encode(), headers={"content-type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read())["result"]


# Акаунти вузла Hardhat у порядку ЛР 2: 0 адміністратор, 1 виробник, 2 власник, 3 підрядник, 4 оракул
_accounts = _rpc("eth_accounts")
ACCOUNTS = {"manufacturer": _accounts[1], "owner": _accounts[2], "contractor": _accounts[3]}
TOKEN = 1  # паспорт №1 — двигун, на якому показуємо головний сценарій; номер двигуна береться з API
UNIT = 0

steps: list[dict] = []


def api(path: str, method: str = "GET", body: bytes | None = None):
    request = urllib.request.Request(APP + path, data=body, method=method, headers={"content-type": "application/json"} if body is not None else {})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read())


def wait_for(predicate, what: str, timeout: float = 90, every: float = 1.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(every)
    raise TimeoutError(f"Не дочекались: {what}")


def shot(page: Page, name: str):
    OUT.mkdir(parents=True, exist_ok=True)
    page.wait_for_timeout(400)
    page.screenshot(path=str(OUT / f"{name}.png"), full_page=True)


def open_page(browser, role: str | None, chain_id: str | None = None):
    context = browser.new_context(viewport={"width": 1280, "height": 900}, locale="uk-UA")
    if role:
        context.add_init_script(f"window.__E2E__ = {json.dumps({'rpc': RPC, 'account': ACCOUNTS[role].lower(), 'chainId': chain_id})};")
        context.add_init_script(path=str(Path(__file__).with_name("wallet_mock.js")))
    page = context.new_page()
    page.goto(APP)
    page.wait_for_selector("text=Паспорт обладнання")
    if role:
        page.get_by_test_id("connect").click()
        page.wait_for_selector("[data-testid=address]")
    return page


def last_tx(page: Page, label: str) -> dict:
    """Чекає підтвердження транзакції й записує її хеш."""
    page.wait_for_selector("[data-testid=tx-confirmed]", timeout=60000)
    item = page.locator("[data-testid=tx-confirmed]").first
    tx_hash = item.locator(".hash").first.get_attribute("title")
    record = {"step": label, "txHash": tx_hash}
    steps.append(record)
    print(f"  ✓ {label}: {tx_hash}")
    return record


def passport():
    return next(p for p in api("/api/passports") if p["tokenId"] == TOKEN)


def main():
    with sync_playwright() as pw:
        launch = {"headless": True, "args": ["--no-sandbox"]}
        if CHROME:
            launch["executable_path"] = CHROME
        browser = pw.chromium.launch(**launch)
        global UNIT
        UNIT = next(p for p in api("/api/passports") if p["tokenId"] == TOKEN)["unit"]
        api(f"/api/simulator/{UNIT}/reset", "POST", b"{}")
        wait_for(lambda: passport()["prediction"], "перший прогноз оракула", 60)

        print("1. Огляд і рішення (без гаманця)")
        page = open_page(browser, None)
        page.get_by_test_id(f"passport-{TOKEN}").click()
        page.wait_for_selector("[data-testid=remaining]")
        page.wait_for_selector("text=Що вплинуло на рішення")
        shot(page, "01-overview-decision")

        print("2. Аудит і перевірка цілісності")
        page.get_by_test_id("tab-audit").click()
        page.get_by_test_id("verify").click()
        page.wait_for_selector("[data-testid=verify-result]")
        assert page.locator("[data-testid^=check-][data-ok=false]").count() == 0, "перевірка цілісності не пройдена"
        shot(page, "02-audit-integrity-ok")
        page.context.close()

        print("3. Виробник створює гарантійну угоду")
        page = open_page(browser, "manufacturer")
        page.get_by_test_id("tab-manufacturer").click()
        page.get_by_test_id("create-agreement").first.click()
        last_tx(page, "Виробник: createAgreement (депозит)")
        shot(page, "03-manufacturer-agreement")
        page.context.close()

        print("4. Двигун старіє, оракул публікує прогнози, створюється наряд")
        demo = open_page(browser, None)
        demo.get_by_test_id("tab-demo").click()
        demo.get_by_test_id(f"adv10-{UNIT}").click()  # одна дія через інтерфейс, решта — тим самим запитом API
        while True:  # до кінця відомих даних двигуна; оракул публікує прогноз на кожному кроці
            engine = next(e for e in api("/api/simulator/engines") if e["unit"] == UNIT)
            if engine["at_end"]:
                break
            api(f"/api/simulator/{UNIT}/advance", "POST", json.dumps({"cycles": 10}).encode())
            time.sleep(2.5)
        wait_for(lambda: passport()["order"], "наряд після прогнозу нижче порогу", 90)
        p = passport()
        print(f"  прогноз {p['prediction']['remainingCycles']} циклів на циклі {p['prediction']['cycle']}, наряд №{p['order']['id']}")
        demo.get_by_test_id("oracle-journal").scroll_into_view_if_needed()
        shot(demo, "04-oracle-journal")
        demo.context.close()

        print("5. Власник оплачує наряд")
        page = open_page(browser, "owner")
        page.get_by_test_id("tab-overview").click()
        page.get_by_test_id(f"passport-{TOKEN}").click()
        page.wait_for_selector("text=потрібне обслуговування")
        shot(page, "05-decision-service-needed")
        page.get_by_test_id("tab-owner").click()
        page.get_by_test_id("fund").click()
        last_tx(page, "Власник: fundOrder")
        shot(page, "06-owner-funded")
        page.context.close()

        print("6. Підрядник виконує наряд")
        page = open_page(browser, "contractor")
        page.get_by_test_id("tab-contractor").click()
        page.get_by_test_id("accept").first.click()
        last_tx(page, "Підрядник: acceptOrder")
        page.get_by_test_id("report-file").first.set_input_files({"name": "report.txt", "mimeType": "text/plain", "buffer": "Замінено лопатки компресора, балансування виконано".encode()})
        page.get_by_test_id("done").first.click()
        page.wait_for_selector("[data-testid=tx-confirmed]:has-text('виконаним')", timeout=60000)
        steps.append({"step": "Підрядник: markDone", "txHash": page.locator("[data-testid=tx-confirmed]:has-text('виконаним') .hash").first.get_attribute("title")})
        print(f"  ✓ Підрядник: markDone: {steps[-1]['txHash']}")
        shot(page, "07-contractor-done")
        page.context.close()

        print("7. Власник підтверджує виконання, підрядник виводить оплату")
        page = open_page(browser, "owner")
        page.get_by_test_id("tab-owner").click()
        page.get_by_test_id("confirm").first.click()
        last_tx(page, "Власник: confirmWork")
        wait_for(lambda: passport()["order"]["state"] == "Closed", "наряд закрито", 20)
        shot(page, "08-owner-confirmed")
        page.context.close()
        page = open_page(browser, "contractor")
        page.get_by_test_id("tab-contractor").click()
        page.get_by_test_id("withdraw-orders").click()
        last_tx(page, "Підрядник: withdraw (оплата наряду)")
        shot(page, "09-contractor-withdrawn")
        page.context.close()

        print("8. Двигун відмовляє, оракул фіксує відмову, гарантія")
        api(f"/api/simulator/{UNIT}/fail", "POST", b"{}")
        wait_for(lambda: passport()["failure"]["recorded"], "фіксація відмови оракулом", 60)
        p = passport()
        print(f"  відмова на циклі {p['failure']['cycle']}, гарантія: {p['agreement']['status']}")
        page = open_page(browser, "owner")
        page.get_by_test_id(f"passport-{TOKEN}").click()
        page.wait_for_selector("text=відмову зафіксовано")
        shot(page, "10-failure-warranty")
        if p["agreement"]["status"] == "Paid":
            page.get_by_test_id("tab-owner").click()
            page.get_by_test_id("withdraw-warranty").click()
            last_tx(page, "Власник: withdraw (гарантійна виплата)")
            shot(page, "11-owner-warranty-withdrawn")
        page.context.close()

        print("9. Негативний сценарій А: підміна файлу вхідних даних")
        events = api(f"/api/passports/{TOKEN}/predictions")
        latest = events[-1]
        with urllib.request.urlopen(APP + f"/api/files/{latest['inputCid']}") as response:
            original = response.read()
        forged = bytearray(original)
        forged[-3] ^= 0x01  # змінено один біт
        page = open_page(browser, None)
        page.get_by_test_id("tab-audit").click()
        page.get_by_test_id("check-file").set_input_files({"name": "input-forged.json", "mimeType": "application/json", "buffer": bytes(forged)})
        page.wait_for_selector("[data-testid=file-check]")
        assert page.get_by_test_id("file-check").get_attribute("data-ok") == "false", "підміну не виявлено"
        shot(page, "12-negative-tampered-file")
        page.get_by_test_id("check-file").set_input_files({"name": "input-original.json", "mimeType": "application/json", "buffer": original})
        page.wait_for_function("document.querySelector('[data-testid=file-check]')?.dataset.ok === 'true'")
        shot(page, "13-genuine-file-ok")
        page.context.close()

        print("10. Негативний сценарій Б: гаманець у неправильній мережі")
        page = open_page(browser, "owner", chain_id="0x1")
        page.wait_for_selector("[data-testid=wrong-network]")
        shot(page, "14-negative-wrong-network")
        page.get_by_test_id("switch-network").click()
        page.wait_for_selector("[data-testid=wrong-network]", state="detached")
        page.context.close()

        browser.close()

    journal = api("/api/oracle/journal?limit=100")
    oracle_txs = [{"step": f"Оракул: {'відмова' if j['kind'] == 'failure' else 'прогноз'} №{j['tokenId']} цикл {j['cycle']}", "txHash": j.get("txHash")} for j in reversed(journal) if j["status"] == "confirmed" and j.get("txHash")]
    (OUT / "e2e-result.json").write_text(json.dumps({"userTransactions": steps, "oracleTransactions": oracle_txs}, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nГотово. Скріншоти й хеші транзакцій: {OUT}")


if __name__ == "__main__":
    main()
