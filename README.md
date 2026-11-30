# Цифровий паспорт обладнання з предиктивним обслуговуванням

Система поєднує блокчейн і машинне навчання. Кожен агрегат має цифровий паспорт у вигляді токена ERC-721, де зберігається історія ремонтів. Модель за показниками датчиків прогнозує залишковий ресурс (RUL) агрегата. Коли залишковий ресурс стає малим, контракт автоматично створює наряд на обслуговування й виплачує підряднику за виконану роботу. Якщо агрегат вийшов з ладу раніше за прогноз, контракт розраховує гарантійну виплату.

## Склад системи

Реалізовано:

- три смарт-контракти в мережі Ethereum Sepolia: `EquipmentPassport` (паспорт і історія ремонтів), `MaintenanceOrders` (прогнози, наряди й оплата), `WarrantyAgreement` (гарантійна угода й виплата);
- заглушка оракула, яка передає в контракти тестові результати моделі;
- позаланцюгове сховище файлів (каталог або вузол IPFS Kubo): у ланцюг потрапляють лише хеші;
- ноутбук первинного аналізу даних;
- реєстр версій моделі `ModelRegistry` (ЛР 3): хеш файлу моделі, хеш картки моделі, хеш даних навчання;
- конвеєр ML (ЛР 3): базовий метод (лінійна регресія), Random Forest і LSTM, навчена модель у `ml/artifacts/`;
- сервіс моделі й імітатор датчиків (Python), оракул (Node.js, ethers) замість заглушки;
- API (Node.js, OpenAPI) і вебінтерфейс (React) для власника, підрядника, виробника й аудитора.

## Структура репозиторію

| Шлях | Призначення |
|---|---|
| `01_eda_FD001.ipynb` | ноутбук первинного аналізу даних |
| `hardhat.config.ts`, `package.json`, `tsconfig.json` | налаштування Hardhat 3, залежності й скрипти npm |
| `contracts/` | смарт-контракти Solidity (`interfaces/`, `mocks/`) |
| `test/` | автотести контрактів |
| `scripts/` | розгортання, наповнення даними, головний сценарій, заглушка оракула, перевірка цілісності, газ, Slither |
| `deployments/` | адреси розгорнутих контрактів (`sepolia.json`) |
| `reports/` | покриття, вивід тестів, газ, діаграма газу, Slither, результат сценарію в Sepolia |
| `docs/` | `CHANGES.md` (зміни проти проєкту), `GAS.md`, `SECURITY.md` |
| `data/` | набір даних (у git не зберігається) |
| `figures/` | графіки первинного аналізу даних |
| `oracle/` | служба-оракул (Node.js) |
| `model-service/` | сервіс моделі (Python, FastAPI) |
| `simulator/` | імітатор датчиків (Python, FastAPI) |
| `ml/` | конвеєр даних і навчання моделей, картка моделі, навчена модель (`ml/artifacts/`) |
| `api/` | API з OpenAPI (Node.js, Fastify) |
| `web/` | вебінтерфейс (React, Vite) |
| `abi/` | ABI контрактів для оракула, API й інтерфейсу |
| `e2e/` | автоматичний наскрізний сценарій зі скріншотами |
| `docker/`, `docker-compose.yml` | образи служб і запуск системи однією командою |
| `audit/` | каталог для наступної роботи, поки порожній |
| `.env.example` | зразок файлу налаштувань |
| `.gitignore` | виключає `.env`, `node_modules/`, `data/`, `offchain-storage/` та службові файли |
| `requirements.txt` | залежності Python для ноутбука й конвеєра ML |

## Дані

Набір NASA C-MAPSS, підмножина FD001: https://data.nasa.gov/dataset/cmapss-jet-engine-simulated-data
Із завантаженого архіву потрібні файли `train_FD001.txt`, `test_FD001.txt` і `RUL_FD001.txt`; їх треба покласти в каталог `data/`.
У каталозі data.gov явна ліцензія набору не вказана, рівень доступу public.

## Запуск ноутбука аналізу даних

Потрібен Python 3.12 або новіший.

```
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python -m jupyterlab
```

У JupyterLab відкрити `01_eda_FD001.ipynb` і виконати Run → Restart Kernel and Run All Cells. Графіки зберігаються в `figures/`.

## Блокчейн-частина

Цифровий паспорт обладнання (ERC-721), наряди на обслуговування з ескроу-оплатою та гарантійна угода виробника. Результати моделі (прогноз залишкового ресурсу, версія моделі, хеш вхідних даних) надсилає в контракти оракул. Файли (звіти, документація, вхідні дані прогнозів) зберігаються поза ланцюгом, у ланцюг потрапляють лише їхні SHA-256 хеші; персональних даних у ланцюгу немає.

### Інструменти

| Складник | Версія |
|---|---|
| Hardhat | 3.21.2 |
| Solidity | 0.8.38 (оптимізатор: 200 запусків) |
| OpenZeppelin Contracts | 5.6.1 |
| ethers | 6.17.0 |
| TypeScript | ~6.0.3 |
| Node.js | 22.13.0 або новіша |

### Контракти

| Контракт | Призначення |
|---|---|
| `EquipmentPassport` | Паспорт агрегата (ERC-721) і журнал ремонтів. Випуск — роль виробника, запис ремонту — лише контракт нарядів |
| `MaintenanceOrders` | Наряди: автоматичне створення за прогнозом оракула, фінансування власником, виконання підрядником, підтвердження, оплата (pull-платежі). Зберігає прогнози оракула |
| `WarrantyAgreement` | Гарантійна угода виробника: депозит, фіксація відмови оракулом, виплата власнику або повернення депозиту виробнику |
| `contracts/mocks/TestReceiver.sol` | Допоміжний контракт лише для тестів (повторний вхід). Не розгортається |

Ролі: адміністратор, виробник (`MANUFACTURER_ROLE`), підрядник (`CONTRACTOR_ROLE`), оракул (`ORACLE_ROLE`) і дві технічні ролі контрактів (`ORDERS_ROLE`, `WARRANTY_ROLE`). Аварійна зупинка (`pause` / `unpause`) і заміна оракула (`replaceOracle`) доступні лише адміністратору.

Зміни проти проєкту з ЛР 1 перелічено в `docs/CHANGES.md`.

### Встановлення

```bash
npm install
npm run compile
```

### Тести й покриття

```bash
npm test                 # усі тести
npm run coverage         # тести з вимірюванням покриття
npm run typecheck        # перевірка типів TypeScript
npm run test:fuzz        # Solidity-тести (hardhat test solidity)
```

Усього 155 тестів `npm test`: `EquipmentPassport` (17), `MaintenanceOrders` (63), `WarrantyAgreement` (33), безпека (6), інтеграційні (11), позаланцюгове сховище (13), `ModelRegistry` (12, ЛР 3). Покриття виміряно командою `npm run coverage` на всіх 155 тестах, включно з `ModelRegistry`.

Покриття (`reports/coverage.txt`): рядки 100 %, оператори 100 %. Вбудований вимір покриття Hardhat 3 показує лише рядки й оператори; покриття гілок цим інструментом не вимірюється. Для гілок виконано перевірку мутаціями: у контракти по черзі вносили 12 змін логіки та 21 зміну перевірок доступу, після додавання тестів тести падають у кожному випадку.

### Скрипти

Локальна мережа (два термінали):

```bash
npx hardhat node                  # термінал 1
npm run deploy:local              # розгортання трьох контрактів, ролі технічних контрактів
npm run seed:local                # ролі учасників + три паспорти власника
npm run scenario:local            # головний сценарій; підсумок у reports/scenario-localhost.json
TOKEN_ID=1 npm run oracle-stub:local
npm run verify-integrity
```

Без `--network` скрипти працюють у вбудованій мережі Hardhat і самі розгортають контракти на час роботи. У PowerShell змінну задають так: `$env:TOKEN_ID="1"; npm run oracle-stub:local`.

| Скрипт | Призначення |
|---|---|
| `scripts/deploy.ts` | Розгортання контрактів, видача `ORDERS_ROLE` і `WARRANTY_ROLE`, запис адрес у `deployments/<мережа>.json` |
| `scripts/fund.ts` | Розподіл тестового ETH з акаунта адміністратора виробнику, власнику, підряднику й оракулу (Sepolia) |
| `scripts/seed.ts` | Початкові дані: ролі виробника, підрядника й оракула, три паспорти, передані власнику |
| `scripts/scenario.ts` | Головний сценарій: паспорт → угода → прогнози → наряд → оплата → відмова → гарантійна виплата; таблиця газу по кроках і перевірка цілісності файлів |
| `scripts/oracle-stub.ts` | Заглушка оракула: надсилає в розгорнуті контракти тестові прогнози й (за потреби) відмову |
| `scripts/verify-integrity.ts` | Перевірка файлів зі сховища за хешами з ланцюга: справжній файл проходить, підмінений — ні |
| `scripts/gas-report.ts` | Газ усіх функцій, що змінюють стан, і вартість сценарію (лише вбудована мережа) |
| `scripts/gas-chart.py` | Діаграма газу «до» і «після» |
| `scripts/run-slither.py` | Запуск Slither для Hardhat 3 |

Параметри заглушки оракула: `TOKEN_ID` — номер паспорта (обов'язково в реальній мережі), `PREDICTIONS` — пари «цикл:залишковий ресурс» (за замовчуванням `50:70,100:35,130:18`), `FAILURE_CYCLE` — цикл відмови (необов'язково).

Параметри демонстраційних даних (необов'язкові змінні середовища): `SERVICE_COST_ETH` (за замовчуванням 0.001), `PAYOUT_ETH` (0.002), `TOLERANCE_CYCLES` (10).

### Позаланцюгове сховище

У контракт записується SHA-256 хеш файлу (`bytes32`), ідентифікатор файлу потрапляє лише в подію. Є два режими:

- за замовчуванням файли зберігаються в каталозі `offchain-storage/` (у git не потрапляє), ідентифікатор має вигляд `local-<sha256>`;
- якщо задано `IPFS_API_URL`, файли зберігаються у вузлі IPFS (Kubo) через його HTTP RPC API, ідентифікатором є CID.

Запуск із вузлом Kubo (перевірено на версії 0.43.1):

```bash
ipfs init                # один раз
ipfs daemon              # окремий термінал; API слухає 127.0.0.1:5001
```

```powershell
$env:IPFS_API_URL = "http://127.0.0.1:5001"     # лише для поточного сеансу PowerShell
npm run verify-integrity
```

Файл можна переглянути через шлюз вузла: `http://127.0.0.1:8080/ipfs/<CID>`. Змінну `IPFS_API_URL` не записують у `.env`: файли сценарію Sepolia лежать у локальному каталозі, і `verify-integrity:sepolia` не знайшов би їх в IPFS.

### Sepolia

Контракти розгорнуто в публічній тестовій мережі Ethereum Sepolia (chain ID 11155111), вихідний код контрактів ЛР 2 верифіковано на Etherscan.

| Контракт | Адреса | Etherscan |
|---|---|---|
| `EquipmentPassport` | `0x28955401d787C6bB8057eB44b238F9C866C5619d` | [код](https://sepolia.etherscan.io/address/0x28955401d787C6bB8057eB44b238F9C866C5619d#code) |
| `MaintenanceOrders` | `0x9ed6460558a6fAfE1072265e4485E25d6AA4C504` | [код](https://sepolia.etherscan.io/address/0x9ed6460558a6fAfE1072265e4485E25d6AA4C504#code) |
| `WarrantyAgreement` | `0xd1a900f567d026a150df9E650991352A9085c0f8` | [код](https://sepolia.etherscan.io/address/0xd1a900f567d026a150df9E650991352A9085c0f8#code) |
| `ModelRegistry` (ЛР 3) | `0x4969606090B24D73597fEb958226D5F9FDdb3fc7` | [адреса](https://sepolia.etherscan.io/address/0x4969606090B24D73597fEb958226D5F9FDdb3fc7) |

Адреса адміністратора (розгортання): `0xA1B3DF43FA77b396a1eb266C33513602D02591DB`. Адреси та блоки розгортання збережено в `deployments/sepolia.json`, результат головного сценарію — у `reports/scenario-sepolia.json`.

**Налаштування.** У `.env` (зразок — `.env.example`) заповнити `SEPOLIA_RPC_URL` (наприклад, публічний `https://ethereum-sepolia-rpc.publicnode.com`), п'ять приватних ключів (`ADMIN_PRIVATE_KEY`, `MANUFACTURER_PRIVATE_KEY`, `OWNER_PRIVATE_KEY`, `CONTRACTOR_PRIVATE_KEY`, `ORACLE_PRIVATE_KEY`) і `ETHERSCAN_API_KEY`. Тестовий ETH спочатку отримують на акаунт адміністратора, решту акаунтів поповнює скрипт `fund.ts`:

```bash
npx hardhat run scripts/fund.ts --network sepolia   # по 0.01 ETH виробнику, власнику, підряднику й оракулу (змінна FUND_ETH)
```

Публічні RPC-вузли стоять за балансувальником і інколи відстають на блок, тому для запуску сценаріїв у `.env` задають `TX_PAUSE_MS=8000` (пауза після кожної транзакції) і `SEPOLIA_GAS_LIMIT=1500000` (фіксований ліміт газу замість оцінки вузлом). Під час розгортання контрактів `SEPOLIA_GAS_LIMIT` задавати не можна: constructor `MaintenanceOrders` витрачає понад 2 млн газу. Спочатку розгортають, потім додають цю змінну.

**Запуск.**

```bash
npm run deploy:sepolia                       # без SEPOLIA_GAS_LIMIT
npm run seed:sepolia
npm run scenario:sepolia
TOKEN_ID=<номер паспорта> npm run oracle-stub:sepolia
npm run verify-integrity:sepolia
```

У PowerShell: `$env:TOKEN_ID="4"; npm run oracle-stub:sepolia`.

**Верифікація коду на Etherscan.** Прапорець `--build-profile default` обов'язковий: за замовчуванням `verify` бере профіль `production`, а в проєкті налаштовано лише `default`. Аргументи конструкторів: `EquipmentPassport` — адреса адміністратора; `MaintenanceOrders` — адреса адміністратора, адреса `EquipmentPassport`, вартість наряду в wei (`serviceCost` у `deployments/sepolia.json`); `WarrantyAgreement` — адреса адміністратора, адреса `EquipmentPassport`, адреса `MaintenanceOrders`:

```bash
npx hardhat verify etherscan --network sepolia --build-profile default <EquipmentPassport> <адміністратор>
npx hardhat verify etherscan --network sepolia --build-profile default <MaintenanceOrders> <адміністратор> <EquipmentPassport> <вартість наряду, wei>
npx hardhat verify etherscan --network sepolia --build-profile default <WarrantyAgreement> <адміністратор> <EquipmentPassport> <MaintenanceOrders>
```

### Газ і статичний аналіз

Результати — у `docs/GAS.md` і `docs/SECURITY.md`. Повторити:

```bash
GAS_LABEL=after npm run gas          # виміри газу; файли в reports/
npm run gas:chart                    # діаграма reports/gas-chart.png

pip install slither-analyzer solc-select
solc-select install 0.8.38 && solc-select use 0.8.38
npm run compile
npm run slither                      # reports/slither-report.txt, reports/slither-raw.json
```

## Моделі, оракул і інтерфейс (ЛР 3)

Ця частина додає до блокчейн-частини навчену модель, оракул, який передає її прогнози в контракти, API й вебінтерфейс. Контракти ЛР 2 не змінювались; усе, що змінилося, і причини — у `docs/CHANGES.md` (розділ «Що змінилося порівняно з ЛР 2 і чому»).

```mermaid
flowchart LR
  SIM["Імітатор датчиків<br/>Python :8100"] --> ORC["Оракул<br/>Node.js"]
  ORC --> MS["Сервіс моделі<br/>Python :8000"]
  ORC --> CH[("Контракти<br/>Hardhat або Sepolia")]
  ORC --> FS[("Сховище файлів<br/>IPFS або каталог")]
  API["API<br/>Node.js :3000"] --> CH
  API --> FS
  API --> MS
  API --> SIM
  WEB["Вебінтерфейс<br/>:8080"] --> API
  WEB -. "підпис транзакцій" .-> W["MetaMask"] --> CH
```

### Швидкий запуск (Docker)

Потрібні Docker, Python 3.12 або новіший і файли `train_FD001.txt`, `test_FD001.txt`, `RUL_FD001.txt` у `data/`. Дані й модель готуються на хості один раз, далі все піднімається однією командою (PowerShell):

```
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python -m ml.data          # перевірка даних і розбиття на фолди, ~1 хв
python -m ml.run_all       # навчання, графіки, картка моделі; десятки хвилин на CPU
docker compose --env-file docker/local.env --profile local up --build
```

Вебінтерфейс: http://localhost:8080, документація API (OpenAPI): http://localhost:3000/docs. Профіль `local` додає локальний вузол Hardhat і розгортання контрактів; без нього (`docker compose up --build`) служби підключаються до мережі з файлу `.env` (див. «Sepolia» нижче). Зупинити: `docker compose --profile local down`.

У MetaMask додати мережу: RPC `http://127.0.0.1:8545`, chain ID `31337`. Ключі тестових акаунтів Hardhat друкує контейнер вузла (`docker compose logs chain`): акаунт №1 — виробник, №2 — власник, №3 — підрядник. Ці ключі публічні й годяться лише для локальної мережі.

### Запуск без Docker

Окремі термінали, з кореня репозиторію (`pip install -r requirements.txt` і `npm install` виконано, `python -m ml.run_all` виконано):

```
npx hardhat node
npm run deploy:local
npm run setup:local        # ModelRegistry, реєстрація моделі, паспорти демонстраційних двигунів
python -m uvicorn app:app --app-dir model-service --port 8000
python -m uvicorn app:app --app-dir simulator --port 8100
$env:ORACLE_PRIVATE_KEY="<ключ акаунта №4>"; npm run oracle
npm --prefix api install; npm run api
cd web; npm install; npm run dev     # http://localhost:5173
```

### Конвеєр ML

| Команда | Що робить |
|---|---|
| `python -m ml.data` | Перевіряє дані, рахує RUL, розбиває двигуни на 5 груп; записує `data/processed/` і `manifest.json` із SHA-256 файлів |
| `python -m ml.run_all` | Перехресна перевірка й підбір гіперпараметрів, навчання базового методу, Random Forest і LSTM, оцінка на тесті, 12 графіків у `figures/ml/`, облік експериментів у MLflow, картка моделі `ml/MODEL_CARD.md`, дані для оракула в `ml/artifacts/` |
| `python -m ml.run_all --fast` | Те саме на зменшеній сітці (для перевірки конвеєра; результати йдуть у `ml/artifacts_fast/`, не у виробничі файли) |
| `python -m ml.demo` | Підбирає двигуни для демонстрації (`ml/artifacts/demo_engines.json`) |
| `mlflow ui --backend-store-uri sqlite:///ml/mlflow.db` | Перегляд експериментів: 27 запусків (одна комбінація гіперпараметрів з метриками, усередненими по п'яти фолдах, — один запуск; фінальні моделі з тегом `model_sha256`; підсумковий запуск `summary`) |

Розбиття, метрики й вибір моделі описано в `docs/ML.md`, остаточні числа й обмеження — у `ml/MODEL_CARD.md` (створюється запуском, вручну не редагується).

### Служби

| Служба | Команда | Призначення |
|---|---|---|
| Сервіс моделі | `python -m uvicorn app:app --app-dir model-service --port 8000` | `POST /predict`: залишковий ресурс, інтервал, версія моделі, чинники; `GET /model`, `GET /health`; документація на `/docs` |
| Імітатор | `python -m uvicorn app:app --app-dir simulator --port 8100` | Подає показники двигунів із тестової вибірки цикл за циклом; `POST /engines/{n}/advance`, `/fail`, `/reset` |
| Оракул | `npm run oracle` (`npm run oracle:once` — один прохід) | Забирає показники, питає модель, публікує прогноз у `MaintenanceOrders`, фіксує відмову у `WarrantyAgreement`; журнал `data/runtime/oracle-journal.jsonl` |
| API | `npm run api` | Читання стану, екран рішення, аудит, перевірка цілісності; OpenAPI на `/docs` |
| Вебінтерфейс | `cd web && npm run dev` | Екрани ролей: власник, підрядник, виробник, аудитор; демонстраційна панель |

Змінні оракула: `ORACLE_PRIVATE_KEY` (обов'язково, лише з середовища), `RPC_URL`, `NETWORK`, `MODEL_SERVICE_URL`, `SIMULATOR_URL`, `POLL_INTERVAL_MS`, `MAX_RETRIES`, `JOURNAL_FILE`, `PASSPORTS_FILE`.

#### Додавання двигуна з інтерфейсу

На екрані виробника є картка «Додати двигун». Виробник вибирає вільний двигун із набору даних імітатора (FD001, тестова вибірка, 100 двигунів), вказує адресу власника й двічі підписує транзакцію в гаманці: випуск паспорта (`mintPassport`) і передача власнику (`transferFrom`). Між ними сайт викликає `POST /api/passports`: API перевіряє, що токен є в ланцюгу, що хеш серійного номера збігається із записаним у паспорті, що в серійному номері (`ENG-FD001-<номер двигуна>-<код>`) той самий двигун і що двигун ще не має паспорта, після чого записує зв'язку «токен → двигун» у `data/runtime/passports.json`. Оракул перечитує цей файл на кожному проході, тому перезапуск служб не потрібен. Якщо процес зупинився посередині (відхилено підпис, збій мережі), кнопка стає «Продовжити» й виконує лише кроки, що лишились.

Зв'язка «токен → двигун» лежить поза ланцюгом (у ланцюгу є лише хеш серійного номера), тому підробити її не можна, але й відновити з ланцюга одним лише токеном не вдасться: потрібен файл або серійний номер у документації паспорта.

### Тести ЛР 3

| Набір | Команда | Тестів |
|---|---|---:|
| Контракти, у т.ч. `ModelRegistry` | `npm test` | 155 |
| Конвеєр ML (розбиття без витоку, відтворюваність, ознаки, метрики, перевірка хешу моделі) | `python -m pytest ml/tests` | 9 |
| Сервіс моделі | `python -m pytest model-service/tests` | 8 |
| Імітатор | `python -m pytest simulator/tests` | 6 |
| Оракул (повтори, ідемпотентність, відновлення після збою, відмова) | `npm run test:oracle` | 21 |
| API (у т.ч. читання журналу частинами, кеш підсумків, рішення й історії прогнозів, реєстрація нового паспорта, список доданих паспортів) | `npm run test:api` | 60 |

Наскрізний сценарій у браузері (локальна мережа, підроблений гаманець замість MetaMask): `pip install playwright && playwright install chromium`, підняти систему, `python e2e/run_e2e.py`. Скріншоти й хеші транзакцій записуються в `reports/e2e/`. Сценарій: гарантія → «старіння» двигуна → прогноз оракула → наряд → оплата → виконання → відмова → гарантійна перевірка; негативні: підміна файлу вхідних даних, гаманець у неправильній мережі.

### Sepolia

Контракти ЛР 2 уже розгорнуто (розділ «Sepolia» вище). Додати до них реєстр моделі й паспорти демонстраційних двигунів, потім запустити служби проти Sepolia:

```
npm run setup:sepolia
```

У `.env` додати:

```
NETWORK=sepolia
RPC_URL=https://ethereum-sepolia-rpc.publicnode.com
LOGS_RPC_URL=https://sepolia.infura.io/v3/<ключ Infura>
PUBLIC_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com
```

Ключ оракула береться зі змінної `ORACLE_PRIVATE_KEY` (див. вище). Призначення адрес:

- `RPC_URL` — основний вузол: поточний стан контрактів, транзакції оракула. Достатньо публічного.
- `LOGS_RPC_URL` — вузол із повною історією журналів подій. Публічні вузли Sepolia старі журнали не віддають (помилка `pruned history unavailable`), а екран аудиту й посилання на файли читають саме журнал. Безкоштовний Infura обмежує один запит `eth_getLogs` десятьма тисячами блоків, тому API читає журнал частинами по 9000 блоків і запам'ятовує прочитане. Якщо змінну не задано, журнали читаються через `RPC_URL`. Ключ Infura лишається на сервері, у браузер він не потрапляє.
- `PUBLIC_RPC_URL` — адреса, яку сайт передає в MetaMask для додавання мережі; ключів у ній бути не повинно.

Події шукаються від блоку розгортання `ModelRegistry`; інший початковий блок можна задати змінною `EVENTS_FROM_BLOCK`.

Запуск без профілю `local`:

```
docker compose --env-file .env up --build
```

Після запуску API кілька секунд читає журнали з ланцюга й пише в лог `кеш прогріто`; сайт варто відкривати після цього рядка. Якщо після перезбирання `api` сайт показує помилку 502, перезапустити його: `docker compose --env-file .env restart web`.

### Додаткові завдання

- Глибока модель із порівнянням проти класичних методів: LSTM порівняно з Random Forest і лінійним базовим методом на однакових фолдах і тестовій вибірці (результати — `ml/MODEL_CARD.md`, `ml/artifacts/metrics.json`).
- Пояснення кожного рішення: для Random Forest — значення SHAP (`TreeExplainer`), згруповані за датчиками, показуються на екрані рішення. Для LSTM SHAP не застосовується: використовується заміна датчика на середнє («оклюзія»), у відповіді вона позначена як окремий метод.

### Обмеження

Перелік відомих обмежень (реєстр моделей перевіряє оракул, а не контракт; оракул — єдина точка відмови; «упевненість» — емпіричний інтервал, а не ймовірність; демонстраційні двигуни підібрано за мітками тесту) — у `docs/CHANGES.md`, таблиця 3.1.

## Налаштування

Скопіювати `.env.example` у `.env` і заповнити значення. Файл `.env` у репозиторій не потрапляє. Для тестів і локальної мережі `.env` не потрібен, значення потрібні лише для Sepolia.
