// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

/// @title Інтерфейс контракту MaintenanceOrders
/// @notice Те, що потрібно контракту WarrantyAgreement від контракту нарядів.
interface IMaintenanceOrders {
    /// @notice Чинний (останній прийнятий) прогноз агрегата.
    /// @param tokenId Номер паспорта агрегата.
    /// @return exists Чи був опублікований хоча б один прогноз.
    /// @return cycle Номер циклу, на якому зроблено прогноз.
    /// @return remainingCycles Прогнозований залишковий ресурс у циклах.
    /// @return modelVersion Версія моделі (хеш файлу моделі).
    /// @return inputHash Хеш файлу вхідних даних прогнозу.
    function latestPrediction(uint256 tokenId)
        external
        view
        returns (bool exists, uint32 cycle, uint32 remainingCycles, bytes32 modelVersion, bytes32 inputHash);

    /// @notice Чи проігнорував власник останній наряд агрегата.
    /// @param tokenId Номер паспорта агрегата.
    /// @return Істина, якщо останній наряд прострочений, скасований або не профінансований у строк.
    function isLastOrderIgnored(uint256 tokenId) external view returns (bool);

    /// @notice Позначає агрегат як такий, що вийшов з ладу; нові прогнози для нього відхиляються.
    /// @param tokenId Номер паспорта агрегата.
    function markFailed(uint256 tokenId) external;
}
