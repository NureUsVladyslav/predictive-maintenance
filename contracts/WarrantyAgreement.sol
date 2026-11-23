// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IEquipmentPassport} from "./interfaces/IEquipmentPassport.sol";
import {IMaintenanceOrders} from "./interfaces/IMaintenanceOrders.sol";

/// @title WarrantyAgreement — гарантійні угоди, депозит виробника, фіксація відмови й виплата
/// @notice Виплата визначається за правилами таблиці 5.12 під час фіксації відмови (FR-10, FR-11, FR-12).
/// @dev Виплати працюють за схемою «зарахування й виведення» (withdraw).
contract WarrantyAgreement is AccessControl, Pausable, ReentrancyGuard {
    /// @notice Роль виробника: створення гарантійної угоди.
    bytes32 public constant MANUFACTURER_ROLE = keccak256("MANUFACTURER_ROLE");
    /// @notice Роль оракула: фіксація відмови.
    bytes32 public constant ORACLE_ROLE = keccak256("ORACLE_ROLE");

    /// @notice Статус угоди: немає, активна, виплачена, закрита без виплати.
    enum AgreementStatus {
        None,
        Active,
        Paid,
        ClosedNoPayout
    }

    /// @notice Причина результату перевірки гарантії (таблиця 5.12).
    enum ClaimReason {
        NoPrediction,
        OwnerIgnoredMaintenance,
        ModelMismatch,
        EarlierThanPrediction,
        WithinTolerance
    }

    /// @notice Гарантійна угода.
    /// @dev Поля впорядковано так, щоб структура займала 3 слоти сховища замість 5:
    ///      слот 1 — виробник, допуск і статус; слот 2 — сума виплати; слот 3 — версія моделі.
    struct Agreement {
        address manufacturer;
        uint32 toleranceCycles;
        AgreementStatus status;
        uint256 payoutAmount;
        bytes32 modelVersion;
    }

    /// @notice Контракт паспортів (власник токена, виробник-випускач).
    IEquipmentPassport public immutable passport;
    /// @notice Контракт нарядів (чинний прогноз, стан останнього наряду, позначення відмови).
    IMaintenanceOrders public immutable orders;

    mapping(uint256 tokenId => Agreement) private _agreements;
    mapping(uint256 tokenId => bool) private _failureRecorded;
    mapping(uint256 tokenId => uint32) private _failureCycle;
    mapping(address account => uint256) private _pending;

    /// @notice Створено й активовано гарантійну угоду.
    event AgreementCreated(
        uint256 indexed tokenId,
        address indexed manufacturer,
        uint256 payoutAmount,
        uint32 toleranceCycles,
        bytes32 modelVersion
    );
    /// @notice Зафіксовано відмову агрегата.
    event FailureRecorded(uint256 indexed tokenId, uint32 failureCycle);
    /// @notice Гарантійну виплату зараховано власнику.
    event ClaimPaid(uint256 indexed tokenId, address indexed beneficiary, uint256 amount, ClaimReason reason);
    /// @notice Виплати немає, депозит зараховано виробнику.
    event ClaimRejected(uint256 indexed tokenId, address indexed manufacturer, uint256 amount, ClaimReason reason);
    /// @notice Отримувач забрав зараховану суму.
    event Withdrawn(address indexed account, uint256 amount);
    /// @notice Замінено адресу оракула.
    event OracleReplaced(address indexed oldOracle, address indexed newOracle);

    /// @notice Для агрегата вже є угода.
    error AgreementAlreadyExists(uint256 tokenId);
    /// @notice Угоду створює не виробник-випускач паспорта.
    error NotPassportIssuer(address caller, uint256 tokenId);
    /// @notice Депозит не дорівнює сумі виплати.
    error WrongDeposit(uint256 sent, uint256 required);
    /// @notice Нульова сума виплати.
    error InvalidParameters();
    /// @notice Відмову агрегата вже зафіксовано.
    error FailureAlreadyRecorded(uint256 tokenId);
    /// @notice Номер циклу відмови менший за номер циклу чинного прогнозу.
    error FailureBeforeLastPrediction(uint256 tokenId, uint32 lastCycle, uint32 failureCycle);
    /// @notice Зарахована сума відсутня.
    error NothingToWithdraw(address account);
    /// @notice Переказ при виведенні не вдався.
    error TransferFailed(address account, uint256 amount);
    /// @notice Недопустима заміна оракула (нульова адреса, та сама адреса або стара адреса не є оракулом).
    error InvalidOracleReplacement(address oldOracle, address newOracle);

    /// @param admin Адреса адміністратора системи (DEFAULT_ADMIN_ROLE).
    /// @param passport_ Адреса контракту EquipmentPassport.
    /// @param orders_ Адреса контракту MaintenanceOrders.
    constructor(address admin, address passport_, address orders_) {
        if (admin == address(0) || passport_ == address(0) || orders_ == address(0)) revert InvalidParameters();
        passport = IEquipmentPassport(passport_);
        orders = IMaintenanceOrders(orders_);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    /// @notice Створює й активує гарантійну угоду з депозитом (FR-10).
    /// @dev Тільки MANUFACTURER_ROLE і лише виробник, що випустив паспорт. Депозит має дорівнювати сумі виплати.
    ///      Після створення суму, допуск і хеш версії моделі змінити неможливо.
    /// @param tokenId Номер паспорта агрегата.
    /// @param payoutAmount Сума гарантійної виплати, wei (більша за нуль).
    /// @param toleranceCycles Допуск у циклах.
    /// @param modelVersion Хеш версії моделі, що має робити прогнози.
    function createAgreement(uint256 tokenId, uint256 payoutAmount, uint32 toleranceCycles, bytes32 modelVersion)
        external
        payable
        onlyRole(MANUFACTURER_ROLE)
        whenNotPaused
    {
        if (passport.issuerOf(tokenId) != msg.sender) revert NotPassportIssuer(msg.sender, tokenId);
        if (_agreements[tokenId].status != AgreementStatus.None) revert AgreementAlreadyExists(tokenId);
        if (_failureRecorded[tokenId]) revert FailureAlreadyRecorded(tokenId);
        if (payoutAmount == 0) revert InvalidParameters();
        if (msg.value != payoutAmount) revert WrongDeposit(msg.value, payoutAmount);

        _agreements[tokenId] = Agreement({
            manufacturer: msg.sender,
            payoutAmount: payoutAmount,
            toleranceCycles: toleranceCycles,
            modelVersion: modelVersion,
            status: AgreementStatus.Active
        });
        emit AgreementCreated(tokenId, msg.sender, payoutAmount, toleranceCycles, modelVersion);
    }

    /// @notice Фіксує відмову агрегата й, якщо є активна угода, визначає гарантійну виплату (FR-11, FR-12).
    /// @dev Тільки ORACLE_ROLE. Відмову можна зафіксувати один раз; цикл відмови не менший за цикл чинного прогнозу.
    ///      Наприкінці викликає markFailed у MaintenanceOrders, після чого нові прогнози для агрегата відхиляються.
    /// @param tokenId Номер паспорта агрегата.
    /// @param failureCycle Номер циклу, на якому настала відмова.
    function recordFailure(uint256 tokenId, uint32 failureCycle) external onlyRole(ORACLE_ROLE) whenNotPaused {
        address tokenOwner = passport.ownerOf(tokenId); // реверт ERC721NonexistentToken, якщо паспорта немає
        if (_failureRecorded[tokenId]) revert FailureAlreadyRecorded(tokenId);

        // чинний прогноз читається один раз і передається в _evaluateClaim (без другого зовнішнього виклику)
        (bool exists, uint32 lastCycle, uint32 remainingCycles, bytes32 predictionModel,) =
            orders.latestPrediction(tokenId);
        if (exists && failureCycle < lastCycle) revert FailureBeforeLastPrediction(tokenId, lastCycle, failureCycle);

        _failureRecorded[tokenId] = true;
        _failureCycle[tokenId] = failureCycle;
        emit FailureRecorded(tokenId, failureCycle);

        Agreement storage agreement = _agreements[tokenId];
        if (agreement.status == AgreementStatus.Active) {
            (bool paid, ClaimReason reason) = _evaluateClaim(
                tokenId, agreement, failureCycle, exists, uint256(lastCycle) + remainingCycles, predictionModel
            );
            uint256 amount = agreement.payoutAmount;
            if (paid) {
                agreement.status = AgreementStatus.Paid;
                _pending[tokenOwner] += amount;
                emit ClaimPaid(tokenId, tokenOwner, amount, reason);
            } else {
                agreement.status = AgreementStatus.ClosedNoPayout;
                _pending[agreement.manufacturer] += amount;
                emit ClaimRejected(tokenId, agreement.manufacturer, amount, reason);
            }
        }

        // зовнішній виклик — останнім, після всіх змін стану (порядок «перевірки — ефекти — взаємодія»)
        orders.markFailed(tokenId);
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

    /// @notice Аварійна зупинка: блокує створення угод і фіксацію відмов, крім виведення коштів.
    /// @dev Тільки адміністратор.
    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    /// @notice Знімає аварійну зупинку.
    /// @dev Тільки адміністратор.
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /// @notice Гарантійна угода агрегата.
    /// @param tokenId Номер паспорта.
    /// @return Угода (статус None, якщо угоди немає).
    function getAgreement(uint256 tokenId) external view returns (Agreement memory) {
        return _agreements[tokenId];
    }

    /// @notice Відмова агрегата.
    /// @param tokenId Номер паспорта.
    /// @return recorded Чи зафіксовано відмову.
    /// @return cycle Номер циклу відмови.
    function failureOf(uint256 tokenId) external view returns (bool recorded, uint32 cycle) {
        return (_failureRecorded[tokenId], _failureCycle[tokenId]);
    }

    /// @notice Сума, зарахована до виведення.
    /// @param account Адреса отримувача.
    /// @return Сума в wei.
    function pendingWithdrawal(address account) external view returns (uint256) {
        return _pending[account];
    }

    /// @dev Правила таблиці 5.12 (вхідні дані прогнозу передає recordFailure); перевіряються в наведеному порядку, перша, що спрацювала, визначає результат.
    ///      Порівняння «цикл відмови < прогнозований цикл відмови − допуск» записано як
    ///      «цикл відмови + допуск < прогнозований цикл відмови», щоб уникнути від'ємного результату віднімання.
    function _evaluateClaim(
        uint256 tokenId,
        Agreement storage agreement,
        uint32 failureCycle,
        bool predictionExists,
        uint256 predictedFailureCycle,
        bytes32 predictionModel
    ) private view returns (bool paid, ClaimReason reason) {
        if (!predictionExists) return (false, ClaimReason.NoPrediction);
        if (orders.isLastOrderIgnored(tokenId)) return (false, ClaimReason.OwnerIgnoredMaintenance);
        if (predictionModel != agreement.modelVersion) return (true, ClaimReason.ModelMismatch);
        if (uint256(failureCycle) + agreement.toleranceCycles < predictedFailureCycle) {
            return (true, ClaimReason.EarlierThanPrediction);
        }
        return (false, ClaimReason.WithinTolerance);
    }
}
