// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";

/// @title Інтерфейс контракту EquipmentPassport
/// @notice Те, що потрібно іншим контрактам системи від цифрового паспорта (власник токена, виробник-випускач, запис ремонту).
interface IEquipmentPassport is IERC721 {
    /// @notice Адреса виробника, що випустив паспорт.
    /// @param tokenId Номер паспорта.
    /// @return Адреса виробника-випускача.
    function issuerOf(uint256 tokenId) external view returns (address);

    /// @notice Додає запис про ремонт у кінець історії паспорта.
    /// @param tokenId Номер паспорта.
    /// @param orderId Номер наряду, за яким виконано ремонт.
    /// @param reportHash Хеш звіту про ремонт.
    function addRepairRecord(uint256 tokenId, uint256 orderId, bytes32 reportHash) external;
}
