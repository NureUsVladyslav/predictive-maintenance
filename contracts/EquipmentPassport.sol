// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721Pausable} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721Pausable.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title EquipmentPassport — цифровий паспорт агрегата (ERC-721)
/// @notice Випуск і передача паспорта та незмінна історія ремонтів (FR-1, FR-2, FR-3).
/// @dev Паспорт зберігає лише хеші (по 32 байти); файли та CID лежать поза ланцюгом, CID потрапляє тільки в подію (NFR-7).
contract EquipmentPassport is ERC721, ERC721Pausable, AccessControl {
    /// @notice Роль виробника: випуск паспорта.
    bytes32 public constant MANUFACTURER_ROLE = keccak256("MANUFACTURER_ROLE");
    /// @notice Технічна роль контракту MaintenanceOrders: запис ремонту в паспорт.
    bytes32 public constant ORDERS_ROLE = keccak256("ORDERS_ROLE");

    /// @notice Дані паспорта, що зберігаються в ланцюгу.
    struct Passport {
        bytes32 serialHash;
        bytes32 docHash;
        address issuer;
    }

    /// @notice Запис в історії ремонтів.
    struct RepairRecord {
        uint256 orderId;
        bytes32 reportHash;
        uint64 timestamp;
    }

    uint256 private _lastTokenId;
    mapping(uint256 tokenId => Passport) private _passports;
    mapping(bytes32 serialHash => bool) private _serialUsed;
    mapping(uint256 tokenId => RepairRecord[]) private _repairs;

    /// @notice Випущено новий паспорт.
    event PassportMinted(
        uint256 indexed tokenId, bytes32 indexed serialHash, bytes32 docHash, string docCid, address manufacturer
    );
    /// @notice Додано запис про ремонт.
    event RepairRecorded(uint256 indexed tokenId, uint256 indexed orderId, bytes32 reportHash, uint64 timestamp);

    /// @notice Повторний випуск із тим самим серійним номером.
    error SerialAlreadyUsed(bytes32 serialHash);

    /// @param admin Адреса адміністратора системи (DEFAULT_ADMIN_ROLE).
    constructor(address admin) ERC721("Equipment Passport", "EPASS") {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    /// @notice Випускає токен-паспорт викликачу (FR-1).
    /// @dev Тільки для ролі MANUFACTURER_ROLE. Серійний номер зберігається як хеш; повторний хеш відхиляється.
    /// @param serialHash Хеш серійного номера агрегата.
    /// @param docHash Хеш технічної документації.
    /// @param docCid CID документації в IPFS (потрапляє лише в подію).
    /// @return tokenId Номер нового паспорта (нумерація з 1).
    function mintPassport(bytes32 serialHash, bytes32 docHash, string calldata docCid)
        external
        onlyRole(MANUFACTURER_ROLE)
        whenNotPaused
        returns (uint256 tokenId)
    {
        if (_serialUsed[serialHash]) revert SerialAlreadyUsed(serialHash);
        _serialUsed[serialHash] = true;

        tokenId = ++_lastTokenId;
        _passports[tokenId] = Passport({serialHash: serialHash, docHash: docHash, issuer: msg.sender});
        _mint(msg.sender, tokenId);

        emit PassportMinted(tokenId, serialHash, docHash, docCid, msg.sender);
    }

    /// @notice Додає запис про ремонт у кінець історії (FR-3, FR-9).
    /// @dev Тільки для ролі ORDERS_ROLE (контракт MaintenanceOrders). Час запису береться з блока.
    /// @param tokenId Номер паспорта.
    /// @param orderId Номер наряду.
    /// @param reportHash Хеш звіту про ремонт.
    function addRepairRecord(uint256 tokenId, uint256 orderId, bytes32 reportHash)
        external
        onlyRole(ORDERS_ROLE)
        whenNotPaused
    {
        _requireOwned(tokenId);
        uint64 timestamp = uint64(block.timestamp);
        _repairs[tokenId].push(RepairRecord({orderId: orderId, reportHash: reportHash, timestamp: timestamp}));
        emit RepairRecorded(tokenId, orderId, reportHash, timestamp);
    }

    /// @notice Аварійна зупинка: блокує випуск, передачу та запис ремонту.
    /// @dev Тільки адміністратор.
    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    /// @notice Знімає аварійну зупинку.
    /// @dev Тільки адміністратор.
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /// @notice Уся історія ремонтів у хронологічному порядку (FR-3).
    /// @param tokenId Номер паспорта.
    /// @return Масив записів про ремонт.
    function getRepairs(uint256 tokenId) external view returns (RepairRecord[] memory) {
        return _repairs[tokenId];
    }

    /// @notice Кількість записів в історії ремонтів.
    /// @param tokenId Номер паспорта.
    /// @return Кількість записів.
    function repairCount(uint256 tokenId) external view returns (uint256) {
        return _repairs[tokenId].length;
    }

    /// @notice Один запис з історії ремонтів.
    /// @param tokenId Номер паспорта.
    /// @param index Порядковий номер запису з нуля.
    /// @return Запис про ремонт.
    function getRepair(uint256 tokenId, uint256 index) external view returns (RepairRecord memory) {
        return _repairs[tokenId][index];
    }

    /// @notice Хеші паспорта.
    /// @param tokenId Номер паспорта.
    /// @return serialHash Хеш серійного номера.
    /// @return docHash Хеш технічної документації.
    function getPassport(uint256 tokenId) external view returns (bytes32 serialHash, bytes32 docHash) {
        _requireOwned(tokenId);
        Passport storage passport = _passports[tokenId];
        return (passport.serialHash, passport.docHash);
    }

    /// @notice Виробник, що випустив паспорт.
    /// @param tokenId Номер паспорта.
    /// @return Адреса виробника-випускача.
    function issuerOf(uint256 tokenId) external view returns (address) {
        _requireOwned(tokenId);
        return _passports[tokenId].issuer;
    }

    /// @inheritdoc ERC721
    function supportsInterface(bytes4 interfaceId) public view override(ERC721, AccessControl) returns (bool) {
        return super.supportsInterface(interfaceId);
    }

    function _update(address to, uint256 tokenId, address auth)
        internal
        override(ERC721, ERC721Pausable)
        returns (address)
    {
        return super._update(to, tokenId, auth);
    }
}
