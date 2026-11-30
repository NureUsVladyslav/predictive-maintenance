// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @title ModelRegistry — реєстр версій ML-моделей (ЛР 3, крок 5)
/// @notice Версія моделі — SHA-256 файлу моделі (bytes32). Реєстр зберігає, хто й коли зареєстрував версію, хеш картки
///         моделі та хеш маніфесту даних навчання, а також статус: діюча чи виведена з ужитку.
/// @dev Контракт стоїть окремо від контрактів ЛР 2 і не змінює їх. Реєстрацію версії перевіряє оракул перед
///      публікацією прогнозу, а аудит показує статус версії кожного прогнозу. CID файлів потрапляє лише в подію.
contract ModelRegistry is AccessControl, Pausable {
    /// @notice Роль, що реєструє й виводить з ужитку версії моделей.
    bytes32 public constant MODEL_ADMIN_ROLE = keccak256("MODEL_ADMIN_ROLE");

    /// @notice Статус версії моделі.
    enum ModelStatus {
        None, // не зареєстрована
        Active, // діюча
        Deprecated // виведена з ужитку
    }

    /// @notice Дані версії моделі в ланцюгу.
    struct Model {
        ModelStatus status;
        uint64 registeredAt;
        address registrar;
        bytes32 cardHash;
        bytes32 dataHash;
    }

    mapping(bytes32 modelVersion => Model) private _models;
    bytes32[] private _versions;

    /// @notice Зареєстровано версію моделі.
    event ModelRegistered(
        bytes32 indexed modelVersion,
        address indexed registrar,
        bytes32 cardHash,
        bytes32 dataHash,
        string modelCid,
        string cardCid
    );
    /// @notice Версію моделі виведено з ужитку.
    event ModelDeprecated(bytes32 indexed modelVersion, address indexed by);

    /// @notice Нульовий хеш версії моделі.
    error InvalidModelVersion();
    /// @notice Версію вже зареєстровано.
    error ModelAlreadyRegistered(bytes32 modelVersion);
    /// @notice Версія не є діючою (не існує або вже виведена з ужитку).
    error ModelNotActive(bytes32 modelVersion, ModelStatus status);

    /// @param admin Адміністратор: отримує DEFAULT_ADMIN_ROLE (пауза, ролі) і MODEL_ADMIN_ROLE.
    constructor(address admin) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(MODEL_ADMIN_ROLE, admin);
    }

    /// @notice Реєструє нову версію моделі.
    /// @param modelVersion SHA-256 файлу моделі.
    /// @param cardHash SHA-256 картки моделі.
    /// @param dataHash SHA-256 маніфесту даних, на яких навчено модель.
    /// @param modelCid Ідентифікатор файлу моделі у сховищі (лише в подію).
    /// @param cardCid Ідентифікатор картки моделі у сховищі (лише в подію).
    function registerModel(
        bytes32 modelVersion,
        bytes32 cardHash,
        bytes32 dataHash,
        string calldata modelCid,
        string calldata cardCid
    ) external onlyRole(MODEL_ADMIN_ROLE) whenNotPaused {
        if (modelVersion == bytes32(0)) revert InvalidModelVersion();
        if (_models[modelVersion].status != ModelStatus.None) revert ModelAlreadyRegistered(modelVersion);
        _models[modelVersion] = Model({
            status: ModelStatus.Active,
            registeredAt: uint64(block.timestamp),
            registrar: msg.sender,
            cardHash: cardHash,
            dataHash: dataHash
        });
        _versions.push(modelVersion);
        emit ModelRegistered(modelVersion, msg.sender, cardHash, dataHash, modelCid, cardCid);
    }

    /// @notice Виводить діючу версію з ужитку (запис залишається в реєстрі для аудиту).
    function deprecateModel(bytes32 modelVersion) external onlyRole(MODEL_ADMIN_ROLE) whenNotPaused {
        ModelStatus status = _models[modelVersion].status;
        if (status != ModelStatus.Active) revert ModelNotActive(modelVersion, status);
        _models[modelVersion].status = ModelStatus.Deprecated;
        emit ModelDeprecated(modelVersion, msg.sender);
    }

    /// @notice Зупиняє реєстрацію й виведення з ужитку. Лише адміністратор.
    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    /// @notice Відновлює роботу. Лише адміністратор.
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /// @notice Чи версія зареєстрована й діюча.
    function isActive(bytes32 modelVersion) external view returns (bool) {
        return _models[modelVersion].status == ModelStatus.Active;
    }

    /// @notice Дані версії; для незареєстрованої status = None.
    function getModel(bytes32 modelVersion)
        external
        view
        returns (ModelStatus status, uint64 registeredAt, address registrar, bytes32 cardHash, bytes32 dataHash)
    {
        Model storage m = _models[modelVersion];
        return (m.status, m.registeredAt, m.registrar, m.cardHash, m.dataHash);
    }

    /// @notice Усі зареєстровані версії в порядку реєстрації.
    function versions() external view returns (bytes32[] memory) {
        return _versions;
    }
}
