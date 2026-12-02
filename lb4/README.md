# ЛР 4. Експериментальне оцінювання системи

Каталог `lb4/` додається в корінь проєкту (поруч із `contracts/`, `oracle/`, `ml/`). Файли проєкту не змінюються; результати пишуться тільки в `lb4/results/`.

## Структура

| шлях | вміст |
|---|---|
| `scripts/` | скрипти експериментів `exp01`–`exp11` (TypeScript для Hardhat і Python) |
| `analysis/` | побудова підсумків (`summary.json`/`summary.md`) і графіків із `raw.json`; `cost_model.py` (вартість); `nfr_table.py` (таблиця NFR → `docs/NFR.md`) |
| `lib/` | спільний код: керування процесами системи (`stack.py`), спільні функції (`common.py`), модель і метрики (`ml.py`) |
| `centralized/app.py` | централізований варіант сценарію (FastAPI + SQLite) для експерименту 8 |
| `run_all.py` | запуск усіх експериментів і аналізу |
| `results/` | створюється під час запуску: сирі виміри (`raw.json`), підсумки, графіки (`fig_*.png`) |

## Що потрібно

- Node 22, залежності проєкту (`npm install`), працюючий `npx hardhat`.
- Python 3.13 і пакети з `requirements.txt` проєкту та `lb4/requirements.txt` (`pip install -r requirements.txt -r lb4/requirements.txt`).
- Навчені артефакти моделі в `ml/artifacts/` (з ЛР 3) і дані C-MAPSS у `data/`.
- Вільні порти 8545 (вузол), 8000 (модель), 8100 (імітатор), 3000 (API); змінюються змінними `LB4_CHAIN_PORT`, `LB4_MODEL_PORT`, `LB4_SIM_PORT`, `LB4_API_PORT`.

## Запуск

З кореня проєкту:

```
python lb4/run_all.py --quick              # перевірка, що все працює (скорочені параметри; числа для звіту не брати)
python lb4/run_all.py --analysis-only        # лише підсумки й графіки з наявних raw.json, без запуску експериментів
python lb4/run_all.py                      # повний набір
python lb4/run_all.py --only exp03,exp05   # лише вибрані
python lb4/run_all.py --sepolia            # лише exp01 у Sepolia
python lb4/run_all.py --no-analysis        # без підсумків і графіків
```

Результати потрапляють у `lb4/results/`; інший каталог — змінна `LB4_RESULTS` (корисно для пробного запуску, щоб не перезаписати наявні результати).

Окремо один експеримент, наприклад:

```
python lb4/scripts/exp05_model_comparison.py
python lb4/analysis/analyze_exp05.py
```

Скрипти Hardhat запускаються через `run_all.py` або вручну (шлях і мережа вказані в заголовку кожного скрипта).

Параметри (змінні середовища): `LB4_OPS`, `LB4_RUNS`, `LB4_REPEATS`, `LB4_MAX_RECORDS`, `LB4_MAX_TOKENS` (exp01, 02, 04); `LB4_LEVELS`, `LB4_SECONDS`, `LB4_TARGETS`, `LB4_API_TTL_MS` (exp03); `LB4_SEEDS`, `LB4_BOOT` (exp05).

## Експерименти

| № | що вимірює | скрипт |
|---|---|---|
| 1 | затримка підтвердження транзакцій (локально і Sepolia) | `scripts/exp01_latency.ts` |
| 2 | газ залежно від розміру даних і кількості записів | `scripts/exp02_gas_scaling.ts` |
| 3 | навантаження на трьох і більше рівнях, вузьке місце | `scripts/exp03_load.py` |
| 4 | повний сценарій по компонентах | `scripts/exp04_e2e_breakdown.ts` |
| 5 | порівняння моделей, значущість | `scripts/exp05_model_comparison.py` |
| 6 | стійкість до спотворень | `scripts/exp06_robustness.py` |
| 7 | крива навчання | `scripts/exp07_learning_curve.py` |
| 8 | порівняння з централізованим рішенням | `scripts/exp08_centralized.py`, `centralized/app.py` |
| 9 | атаки на контракти | `scripts/exp09_attacks.ts` |
| 10 | атаки на сервіси й файли | `scripts/exp10_service_attacks.py` |
| 11 | відмови компонентів | `scripts/exp11_failures.py` |

Гіпотеза й методика кожного експерименту — у заголовку його скрипта. Вартість рахує `analysis/cost_model.py` за газом із експериментів 1–2.

## Sepolia

Експеримент 1 у Sepolia запускається окремо: `python lb4/run_all.py --sepolia` (експеримент 2 працює лише у вбудованій мережі Hardhat; газ у Sepolia береться з ЛР 2). Пауза між транзакціями береться з `TX_PAUSE_MS` у `.env`. Потрібні `.env` проєкту з ключами, Sepolia ETH на акаунтах і `deployments/sepolia.json`. Аналіз (підсумки, графіки, таблиця NFR, вартість) запускається автоматично в кінці; його можна повторити окремо скриптами з `analysis/`.

## Застереження

- Усі числа беруться зі згенерованих `results/*/summary.md`; параметри комп'ютера записуються в `meta` кожного `raw.json`.
- Розроблено й перевірено на Linux. На Windows запуск можливий (процеси керуються через `psutil`), але окремі кроки можуть потребувати уваги; журнали процесів лежать у `lb4/results/logs/`.
- Генератор навантаження в exp03 працює на тих самих ядрах, що й сервіси, тому абсолютні значення пропускної здатності занижені.
- У `cost_model.py` ціни газу L1 і курс ETH взято з ЛР 2 (знімки Etherscan), а не виміряно. Ціна газу L2 — припущення; плата за дані L1 для L2 не врахована.
- NFR-4 і NFR-5 у `nfr_table.py` беруться з `reports/slither-report.txt` (`npm run slither`) і `reports/coverage.txt` (`npm run coverage`); якщо файлів немає, у таблиці буде «не перевірено». Slither запускається після `npx hardhat build --no-tests` (без тестів Solidity і forge-std).
- Експерименти створюють файли в `offchain-storage/` проєкту (хеш-адресоване сховище). `run_all.py` після кожного експерименту видаляє лише нові файли (`StoreGuard`); при ручному запуску TypeScript-скриптів (exp01, exp04, stack-setup) вони лишаються, їх можна видалити (файли `local-<sha256>`, створені під час запуску).
