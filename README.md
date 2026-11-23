# Цифровий паспорт обладнання з предиктивним обслуговуванням

Система поєднує блокчейн і машинне навчання. Кожен агрегат має цифровий паспорт у вигляді токена ERC-721, де зберігається історія ремонтів. Модель за показниками датчиків прогнозує залишковий ресурс (RUL) агрегата. Коли залишковий ресурс стає малим, контракт автоматично створює наряд на обслуговування й виплачує підряднику за виконану роботу. Якщо агрегат вийшов з ладу раніше за прогноз, контракт розраховує гарантійну виплату.

## Склад системи

Реалізовано:

- три смарт-контракти в мережі Ethereum Sepolia: `EquipmentPassport` (паспорт і історія ремонтів), `MaintenanceOrders` (прогнози, наряди й оплата), `WarrantyAgreement` (гарантійна угода й виплата);
- заглушка оракула, яка передає в контракти тестові результати моделі;
- позаланцюгове сховище файлів (каталог або вузол IPFS Kubo): у ланцюг потрапляють лише хеші;
- ноутбук первинного аналізу даних.

Заплановано: сервіс-оракул (Node.js, ethers), сервіс моделі та імітатор датчиків (Python), вебінтерфейс власника, скрипт аудитора. Моделі: базовий метод (лінійний тренд зносу), Random Forest і LSTM.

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
| `oracle/`, `model-service/`, `simulator/`, `ml/`, `web/`, `audit/` | каталоги для наступних робіт, поки порожні |
| `.env.example` | зразок файлу налаштувань |
| `.gitignore` | виключає `.env`, `node_modules/`, `data/`, `offchain-storage/` та службові файли |
| `requirements.txt` | залежності Python для ноутбука |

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
```

Усього 143 тести: `EquipmentPassport` (17), `MaintenanceOrders` (63), `WarrantyAgreement` (33), безпека (6), інтеграційні (11), позаланцюгове сховище (13).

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

Контракти розгорнуто в публічній тестовій мережі Ethereum Sepolia (chain ID 11155111), вихідний код верифіковано на Etherscan.

| Контракт | Адреса | Etherscan |
|---|---|---|
| `EquipmentPassport` | `0x28955401d787C6bB8057eB44b238F9C866C5619d` | [код](https://sepolia.etherscan.io/address/0x28955401d787C6bB8057eB44b238F9C866C5619d#code) |
| `MaintenanceOrders` | `0x9ed6460558a6fAfE1072265e4485E25d6AA4C504` | [код](https://sepolia.etherscan.io/address/0x9ed6460558a6fAfE1072265e4485E25d6AA4C504#code) |
| `WarrantyAgreement` | `0xd1a900f567d026a150df9E650991352A9085c0f8` | [код](https://sepolia.etherscan.io/address/0xd1a900f567d026a150df9E650991352A9085c0f8#code) |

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

## Налаштування

Скопіювати `.env.example` у `.env` і заповнити значення. Файл `.env` у репозиторій не потрапляє. Для тестів і локальної мережі `.env` не потрібен, значення потрібні лише для Sepolia.
