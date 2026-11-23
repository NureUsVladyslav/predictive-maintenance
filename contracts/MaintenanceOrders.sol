// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IEquipmentPassport} from "./interfaces/IEquipmentPassport.sol";

/// @title MaintenanceOrders — прогнози, наряди на обслуговування, ескроу й оплата підряднику
/// @notice Головна сутність системи — наряд (Order) — є скінченним автоматом (таблиця 5.7, FR-5…FR-9).
/// @dev Виплати працюють за схемою «зарахування й виведення» (withdraw), тому отримувач, який відхиляє платіж,
///      не блокує роботу контракту. Функції оракула приймають результат моделі, версію моделі та хеш вхідних даних.
contract MaintenanceOrders is AccessControl, Pausable, ReentrancyGuard {
    /// @notice Роль оракула: публікація прогнозів.
    bytes32 public constant ORACLE_ROLE = keccak256("ORACLE_ROLE");
    /// @notice Роль підрядника: прийняття нарядів.
    bytes32 public constant CONTRACTOR_ROLE = keccak256("CONTRACTOR_ROLE");
    /// @notice Технічна роль контракту WarrantyAgreement: позначення відмови.
    bytes32 public constant WARRANTY_ROLE = keccak256("WARRANTY_ROLE");

    /// @notice Стани наряду (таблиця 5.7). Закрито, Прострочено і Скасовано — кінцеві.
    enum OrderState {
        Created, // Створено
        Funded, // Профінансовано
        InProgress, // У роботі
        AwaitingConfirmation, // Очікує підтвердження
        Closed, // Закрито
        Expired, // Прострочено
        Cancelled // Скасовано
    }

    /// @notice Наряд на обслуговування.
    /// @dev Поля впорядковано так, щоб структура займала 3 слоти сховища замість 5:
    ///      слот 1 — tokenId, обидва строки й стан; слот 2 — вартість і підрядник; слот 3 — хеш звіту.
    struct Order {
        uint64 tokenId;
        uint64 fundingDeadline;
        uint64 confirmDeadline;
        OrderState state;
        uint96 cost;
        address contractor;
        bytes32 reportHash;
    }

    /// @notice Чинний прогноз агрегата.
    struct Prediction {
        bool exists;
        uint32 cycle;
        uint32 remainingCycles;
        bytes32 modelVersion;
        bytes32 inputHash;
    }

    /// @notice Контракт паспортів (власник токена, запис ремонту).
    IEquipmentPassport public immutable passport;

    /// @notice Залишковий ресурс (у циклах), за якого створюється наряд.
    uint32 public maintenanceThreshold = 20;
    /// @notice Строк фінансування наряду, секунд.
    uint64 public fundingPeriod = 3 days;
    /// @notice Строк підтвердження роботи власником, секунд.
    uint64 public confirmPeriod = 7 days;
    /// @dev Лічильник нарядів стоїть після строків і ділить з ними один слот (4 + 8 + 8 + 8 байтів).
    uint64 private _orderCount;
    /// @notice Вартість нового наряду, wei (не більша за найбільше значення uint96).
    uint256 public serviceCost;

    mapping(uint256 orderId => Order) private _orders;
    mapping(uint256 tokenId => uint256 orderId) private _latestOrder;
    mapping(uint256 tokenId => Prediction) private _predictions;
    mapping(uint256 tokenId => bool) private _failed;
    mapping(address account => uint256) private _pending;

    /// @notice Опубліковано прогноз (історія прогнозів зберігається в подіях).
    event PredictionPublished(
        uint256 indexed tokenId,
        uint32 cycle,
        uint32 remainingCycles,
        bytes32 modelVersion,
        bytes32 inputHash,
        string inputCid
    );
    /// @notice Створено наряд.
    event OrderCreated(uint256 indexed orderId, uint256 indexed tokenId, uint256 cost, uint64 fundingDeadline);
    /// @notice Наряд профінансовано.
    event OrderFunded(uint256 indexed orderId, address indexed payer, uint256 amount);
    /// @notice Наряд прострочено (не профінансовано в строк).
    event OrderExpired(uint256 indexed orderId, uint256 indexed tokenId);
    /// @notice Профінансований наряд скасовано власником.
    event OrderCancelled(uint256 indexed orderId, uint256 indexed tokenId, address indexed refundTo, uint256 amount);
    /// @notice Підрядник прийняв наряд.
    event OrderAccepted(uint256 indexed orderId, address indexed contractor);
    /// @notice Підрядник позначив роботу виконаною.
    event WorkReported(uint256 indexed orderId, bytes32 reportHash, string reportCid, uint64 confirmDeadline);
    /// @notice Наряд закрито, оплату зараховано підряднику.
    event OrderClosed(
        uint256 indexed orderId,
        uint256 indexed tokenId,
        address indexed contractor,
        uint256 amount,
        bool autoConfirmed
    );
    /// @notice Агрегат позначено як такий, що вийшов з ладу.
    event AggregateMarkedFailed(uint256 indexed tokenId);
    /// @notice Змінено параметри для нових нарядів.
    event ParametersChanged(
        uint32 maintenanceThreshold, uint64 fundingPeriod, uint64 confirmPeriod, uint256 serviceCost
    );
    /// @notice Отримувач забрав зараховану суму.
    event Withdrawn(address indexed account, uint256 amount);
    /// @notice Замінено адресу оракула.
    event OracleReplaced(address indexed oldOracle, address indexed newOracle);

    /// @notice Прогноз для агрегата, відмову якого вже зафіксовано, або повторна фіксація.
    error FailureAlreadyRecorded(uint256 tokenId);
    /// @notice Номер циклу не більший за номер циклу чинного прогнозу.
    error CycleNotIncreasing(uint256 tokenId, uint32 lastCycle, uint32 cycle);
    /// @notice Наряду з таким номером не існує.
    error OrderNotFound(uint256 orderId);
    /// @notice Виклик не від власника токена.
    error NotTokenOwner(address caller, uint256 tokenId);
    /// @notice Виклик не від підрядника наряду.
    error NotOrderContractor(address caller, uint256 orderId);
    /// @notice Операція неможлива в поточному стані наряду.
    error InvalidOrderState(uint256 orderId, OrderState current);
    /// @notice Внесена сума не дорівнює вартості наряду.
    error WrongAmount(uint256 sent, uint256 required);
    /// @notice Спроба профінансувати наряд після строку.
    error FundingDeadlinePassed(uint256 orderId, uint64 deadline);
    /// @notice Спроба прострочити наряд до кінця строку фінансування.
    error FundingDeadlineNotPassed(uint256 orderId, uint64 deadline);
    /// @notice Спроба отримати оплату до кінця строку підтвердження.
    error ConfirmDeadlineNotPassed(uint256 orderId, uint64 deadline);
    /// @notice Нульові або недопустимі значення параметрів.
    error InvalidParameters();
    /// @notice Зарахована сума відсутня.
    error NothingToWithdraw(address account);
    /// @notice Переказ при виведенні не вдався.
    error TransferFailed(address account, uint256 amount);
    /// @notice Недопустима заміна оракула (нульова адреса, та сама адреса або стара адреса не є оракулом).
    error InvalidOracleReplacement(address oldOracle, address newOracle);

    /// @param admin Адреса адміністратора системи (DEFAULT_ADMIN_ROLE).
    /// @param passport_ Адреса контракту EquipmentPassport.
    /// @param serviceCost_ Початкова вартість наряду, wei (більша за нуль).
    constructor(address admin, address passport_, uint256 serviceCost_) {
        if (admin == address(0) || passport_ == address(0) || serviceCost_ == 0 || serviceCost_ > type(uint96).max) {
            revert InvalidParameters();
        }
        passport = IEquipmentPassport(passport_);
        serviceCost = serviceCost_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    // ---------------------------------------------------------------------
    // Оракул
    // ---------------------------------------------------------------------

    /// @notice Публікує прогноз залишкового ресурсу; за потреби одразу створює наряд (FR-4, FR-5).
    /// @dev Тільки ORACLE_ROLE. Зберігає результат моделі, версію моделі та хеш вхідних даних, щоб згодом
    ///      можна було довести, яка версія моделі й на яких даних ухвалила рішення. CID вхідних даних — лише в подію.
    /// @param tokenId Номер паспорта агрегата.
    /// @param cycle Номер циклу, на якому зроблено прогноз (має зростати).
    /// @param remainingCycles Прогнозований залишковий ресурс у циклах.
    /// @param modelVersion Версія моделі (хеш файлу моделі).
    /// @param inputHash Хеш файлу вхідних даних.
    /// @param inputCid CID файлу вхідних даних в IPFS (лише в подію).
    function publishPrediction(
        uint256 tokenId,
        uint32 cycle,
        uint32 remainingCycles,
        bytes32 modelVersion,
        bytes32 inputHash,
        string calldata inputCid
    ) external onlyRole(ORACLE_ROLE) whenNotPaused {
        passport.ownerOf(tokenId); // реверт ERC721NonexistentToken, якщо паспорта немає
        if (_failed[tokenId]) revert FailureAlreadyRecorded(tokenId);

        Prediction storage last = _predictions[tokenId];
        if (last.exists && cycle <= last.cycle) revert CycleNotIncreasing(tokenId, last.cycle, cycle);

        _predictions[tokenId] = Prediction({
            exists: true,
            cycle: cycle,
            remainingCycles: remainingCycles,
            modelVersion: modelVersion,
            inputHash: inputHash
        });
        emit PredictionPublished(tokenId, cycle, remainingCycles, modelVersion, inputHash, inputCid);

        if (remainingCycles <= maintenanceThreshold && !_hasOpenOrder(tokenId)) {
            _createOrder(tokenId);
        }
    }

    /// @notice Позначає агрегат як такий, що вийшов з ладу; нові прогнози для нього відхиляються.
    /// @dev Тільки WARRANTY_ROLE (контракт WarrantyAgreement).
    /// @param tokenId Номер паспорта агрегата.
    function markFailed(uint256 tokenId) external onlyRole(WARRANTY_ROLE) whenNotPaused {
        if (_failed[tokenId]) revert FailureAlreadyRecorded(tokenId);
        _failed[tokenId] = true;
        emit AggregateMarkedFailed(tokenId);
    }

    // ---------------------------------------------------------------------
    // Власник токена
    // ---------------------------------------------------------------------

    /// @notice Вносить оплату на ескроу: «Створено» → «Профінансовано» (FR-6).
    /// @dev Тільки власник токена. Сума має дорівнювати вартості наряду, строк фінансування не мав минути.
    /// @param orderId Номер наряду.
    function fundOrder(uint256 orderId) external payable whenNotPaused {
        Order storage order = _getOrder(orderId);
        _requireTokenOwner(order.tokenId);
        if (order.state != OrderState.Created) revert InvalidOrderState(orderId, order.state);
        if (block.timestamp > order.fundingDeadline) revert FundingDeadlinePassed(orderId, order.fundingDeadline);
        if (msg.value != order.cost) revert WrongAmount(msg.value, order.cost);

        order.state = OrderState.Funded;
        emit OrderFunded(orderId, msg.sender, msg.value);
    }

    /// @notice Скасовує профінансований наряд до прийняття підрядником: «Профінансовано» → «Скасовано» (FR-6).
    /// @dev Тільки власник токена. Суму зараховано власнику для виведення.
    /// @param orderId Номер наряду.
    function cancelOrder(uint256 orderId) external whenNotPaused {
        Order storage order = _getOrder(orderId);
        _requireTokenOwner(order.tokenId);
        if (order.state != OrderState.Funded) revert InvalidOrderState(orderId, order.state);

        order.state = OrderState.Cancelled;
        uint256 amount = order.cost;
        _pending[msg.sender] += amount;
        emit OrderCancelled(orderId, order.tokenId, msg.sender, amount);
    }

    /// @notice Підтверджує виконання роботи: «Очікує підтвердження» → «Закрито» (FR-9).
    /// @dev Тільки власник токена. Зараховує оплату підряднику й додає запис про ремонт у паспорт.
    /// @param orderId Номер наряду.
    function confirmWork(uint256 orderId) external whenNotPaused {
        Order storage order = _getOrder(orderId);
        _requireTokenOwner(order.tokenId);
        if (order.state != OrderState.AwaitingConfirmation) revert InvalidOrderState(orderId, order.state);
        _close(orderId, order, false);
    }

    // ---------------------------------------------------------------------
    // Підрядник
    // ---------------------------------------------------------------------

    /// @notice Підрядник приймає профінансований наряд: «Профінансовано» → «У роботі» (FR-7).
    /// @dev Тільки CONTRACTOR_ROLE. Повторне прийняття неможливе, бо стан уже не «Профінансовано».
    /// @param orderId Номер наряду.
    function acceptOrder(uint256 orderId) external onlyRole(CONTRACTOR_ROLE) whenNotPaused {
        Order storage order = _getOrder(orderId);
        if (order.state != OrderState.Funded) revert InvalidOrderState(orderId, order.state);

        order.contractor = msg.sender;
        order.state = OrderState.InProgress;
        emit OrderAccepted(orderId, msg.sender);
    }

    /// @notice Підрядник позначає роботу виконаною: «У роботі» → «Очікує підтвердження» (FR-8).
    /// @dev Тільки підрядник цього наряду. Зберігає хеш звіту й встановлює строк підтвердження.
    /// @param orderId Номер наряду.
    /// @param reportHash Хеш звіту про ремонт.
    /// @param reportCid CID звіту в IPFS (лише в подію).
    function markDone(uint256 orderId, bytes32 reportHash, string calldata reportCid) external whenNotPaused {
        Order storage order = _getOrder(orderId);
        if (order.contractor != msg.sender) revert NotOrderContractor(msg.sender, orderId);
        if (order.state != OrderState.InProgress) revert InvalidOrderState(orderId, order.state);

        uint64 deadline = uint64(block.timestamp) + confirmPeriod;
        order.reportHash = reportHash;
        order.confirmDeadline = deadline;
        order.state = OrderState.AwaitingConfirmation;
        emit WorkReported(orderId, reportHash, reportCid, deadline);
    }

    /// @notice Підрядник сам отримує оплату, якщо власник не підтвердив роботу в строк (FR-9).
    /// @dev Тільки підрядник цього наряду; строк підтвердження має минути.
    /// @param orderId Номер наряду.
    function claimPayment(uint256 orderId) external whenNotPaused {
        Order storage order = _getOrder(orderId);
        if (order.contractor != msg.sender) revert NotOrderContractor(msg.sender, orderId);
        if (order.state != OrderState.AwaitingConfirmation) revert InvalidOrderState(orderId, order.state);
        if (block.timestamp <= order.confirmDeadline) revert ConfirmDeadlineNotPassed(orderId, order.confirmDeadline);
        _close(orderId, order, true);
    }

    // ---------------------------------------------------------------------
    // Будь-хто
    // ---------------------------------------------------------------------

    /// @notice Переводить не профінансований у строк наряд у стан «Прострочено» (FR-6).
    /// @dev Може викликати будь-хто, коли строк фінансування минув.
    /// @param orderId Номер наряду.
    function expireOrder(uint256 orderId) external whenNotPaused {
        Order storage order = _getOrder(orderId);
        if (order.state != OrderState.Created) revert InvalidOrderState(orderId, order.state);
        if (block.timestamp <= order.fundingDeadline) {
            revert FundingDeadlineNotPassed(orderId, order.fundingDeadline);
        }

        order.state = OrderState.Expired;
        emit OrderExpired(orderId, order.tokenId);
    }

    /// @notice Виводить зараховану суму викликачу.
    /// @dev Схема «зарахування й виведення»: баланс обнуляється до переказу; захист nonReentrant.
    ///      Працює і під час аварійної зупинки, щоб уже зараховані кошти не були заблоковані.
    function withdraw() external nonReentrant {
        uint256 amount = _pending[msg.sender];
        if (amount == 0) revert NothingToWithdraw(msg.sender);

        _pending[msg.sender] = 0;
        emit Withdrawn(msg.sender, amount);

        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed(msg.sender, amount);
    }

    // ---------------------------------------------------------------------
    // Адміністратор
    // ---------------------------------------------------------------------

    /// @notice Змінює параметри для нових нарядів.
    /// @dev Тільки адміністратор. Усі значення мають бути більшими за нуль.
    /// @param newMaintenanceThreshold Поріг залишкового ресурсу, циклів.
    /// @param newFundingPeriod Строк фінансування, секунд.
    /// @param newConfirmPeriod Строк підтвердження, секунд.
    /// @param newServiceCost Вартість наряду, wei (не більша за найбільше значення uint96).
    function setParameters(
        uint32 newMaintenanceThreshold,
        uint64 newFundingPeriod,
        uint64 newConfirmPeriod,
        uint256 newServiceCost
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (
            newMaintenanceThreshold == 0 || newFundingPeriod == 0 || newConfirmPeriod == 0 || newServiceCost == 0
                || newServiceCost > type(uint96).max
        ) {
            revert InvalidParameters();
        }
        maintenanceThreshold = newMaintenanceThreshold;
        fundingPeriod = newFundingPeriod;
        confirmPeriod = newConfirmPeriod;
        serviceCost = newServiceCost;
        emit ParametersChanged(newMaintenanceThreshold, newFundingPeriod, newConfirmPeriod, newServiceCost);
    }

    /// @notice Замінює адресу оракула однією транзакцією (наприклад, після компрометації ключа).
    /// @dev Тільки адміністратор. Працює й під час аварійної зупинки.
    /// @param oldOracle Поточна адреса оракула (має мати ORACLE_ROLE).
    /// @param newOracle Нова адреса оракула (не нульова й відмінна від старої).
    function replaceOracle(address oldOracle, address newOracle) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newOracle == address(0) || newOracle == oldOracle || !hasRole(ORACLE_ROLE, oldOracle)) {
            revert InvalidOracleReplacement(oldOracle, newOracle);
        }
        _revokeRole(ORACLE_ROLE, oldOracle);
        _grantRole(ORACLE_ROLE, newOracle);
        emit OracleReplaced(oldOracle, newOracle);
    }

    /// @notice Аварійна зупинка: блокує всі зміни стану, крім виведення коштів і адміністративних функцій.
    /// @dev Тільки адміністратор.
    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    /// @notice Знімає аварійну зупинку.
    /// @dev Тільки адміністратор.
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    // ---------------------------------------------------------------------
    // Читання
    // ---------------------------------------------------------------------

    /// @notice Чинний прогноз агрегата.
    /// @param tokenId Номер паспорта.
    /// @return exists Чи був опублікований хоча б один прогноз.
    /// @return cycle Номер циклу прогнозу.
    /// @return remainingCycles Прогнозований залишковий ресурс.
    /// @return modelVersion Версія моделі.
    /// @return inputHash Хеш вхідних даних.
    function latestPrediction(uint256 tokenId)
        external
        view
        returns (bool exists, uint32 cycle, uint32 remainingCycles, bytes32 modelVersion, bytes32 inputHash)
    {
        Prediction storage prediction = _predictions[tokenId];
        return (
            prediction.exists,
            prediction.cycle,
            prediction.remainingCycles,
            prediction.modelVersion,
            prediction.inputHash
        );
    }

    /// @notice Номер останнього наряду агрегата.
    /// @param tokenId Номер паспорта.
    /// @return Номер наряду, 0 якщо нарядів немає.
    function latestOrderId(uint256 tokenId) external view returns (uint256) {
        return _latestOrder[tokenId];
    }

    /// @notice Наряд за номером.
    /// @param orderId Номер наряду.
    /// @return Дані наряду.
    function getOrder(uint256 orderId) external view returns (Order memory) {
        return _getOrder(orderId);
    }

    /// @notice Чи проігнорував власник останній наряд (використовується правилом 2 таблиці 5.12).
    /// @param tokenId Номер паспорта.
    /// @return Істина, якщо останній наряд у стані «Прострочено» або «Скасовано», або залишився в стані
    ///         «Створено» після строку фінансування.
    function isLastOrderIgnored(uint256 tokenId) external view returns (bool) {
        uint256 orderId = _latestOrder[tokenId];
        if (orderId == 0) return false;
        Order storage order = _orders[orderId];
        if (order.state == OrderState.Expired || order.state == OrderState.Cancelled) return true;
        return order.state == OrderState.Created && block.timestamp > order.fundingDeadline;
    }

    /// @notice Чи позначено агрегат як такий, що вийшов з ладу.
    /// @param tokenId Номер паспорта.
    /// @return Істина, якщо відмову зафіксовано.
    function isFailed(uint256 tokenId) external view returns (bool) {
        return _failed[tokenId];
    }

    /// @notice Сума, зарахована до виведення.
    /// @param account Адреса отримувача.
    /// @return Сума в wei.
    function pendingWithdrawal(address account) external view returns (uint256) {
        return _pending[account];
    }

    // ---------------------------------------------------------------------
    // Внутрішні функції
    // ---------------------------------------------------------------------

    function _getOrder(uint256 orderId) private view returns (Order storage) {
        if (orderId == 0 || orderId > _orderCount) revert OrderNotFound(orderId);
        return _orders[orderId];
    }

    function _requireTokenOwner(uint256 tokenId) private view {
        if (passport.ownerOf(tokenId) != msg.sender) revert NotTokenOwner(msg.sender, tokenId);
    }

    /// @dev Наряд відкритий у станах «Створено», «Профінансовано», «У роботі», «Очікує підтвердження».
    ///      На агрегат припадає не більше одного відкритого наряду, тому достатньо перевірити останній.
    function _hasOpenOrder(uint256 tokenId) private view returns (bool) {
        uint256 orderId = _latestOrder[tokenId];
        if (orderId == 0) return false;
        return _orders[orderId].state < OrderState.Closed;
    }

    function _createOrder(uint256 tokenId) private {
        uint256 orderId = ++_orderCount;
        uint64 deadline = uint64(block.timestamp) + fundingPeriod;
        _orders[orderId] = Order({
            tokenId: SafeCast.toUint64(tokenId),
            fundingDeadline: deadline,
            confirmDeadline: 0,
            state: OrderState.Created,
            cost: SafeCast.toUint96(serviceCost), // значення гарантовано вміщується: перевіряється в конструкторі й setParameters
            contractor: address(0),
            reportHash: bytes32(0)
        });
        _latestOrder[tokenId] = orderId;
        emit OrderCreated(orderId, tokenId, serviceCost, deadline);
    }

    function _close(uint256 orderId, Order storage order, bool autoConfirmed) private {
        order.state = OrderState.Closed;
        uint256 amount = order.cost;
        address contractor = order.contractor;
        _pending[contractor] += amount;
        emit OrderClosed(orderId, order.tokenId, contractor, amount, autoConfirmed);
        passport.addRepairRecord(order.tokenId, orderId, order.reportHash);
    }
}
