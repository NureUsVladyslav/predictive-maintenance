// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {EquipmentPassport} from "../../contracts/EquipmentPassport.sol";
import {MaintenanceOrders} from "../../contracts/MaintenanceOrders.sol";

/// «Обробник» (handler) для інваріант-тестів: Hardhat викликає його публічні функції у випадковому порядку
/// й із випадковими аргументами, а обробник перетворює їх на допустимі виклики контракту нарядів.
/// Виклики, які контракт відхиляє, просто відкидаються (за замовчуванням invariant.failOnRevert = false).
contract OrdersHandler is Test {
    EquipmentPassport public immutable passport;
    MaintenanceOrders public immutable orders;
    address public immutable oracle;
    uint256 public immutable tokenCount;

    address[] private _owners;
    address[] private _contractors;

    /// Найбільший номер наряду, який ми бачили (номери йдуть підряд: 1, 2, 3...).
    uint256 public maxOrderId;
    /// «Привидні» змінні (ghost variables): власний облік грошей, з яким інваріанти звіряють баланс контракту.
    uint256 public ghostFunded;
    uint256 public ghostWithdrawn;

    constructor(
        EquipmentPassport passport_,
        MaintenanceOrders orders_,
        address oracle_,
        uint256 tokenCount_,
        address[] memory owners_,
        address[] memory contractors_
    ) {
        passport = passport_;
        orders = orders_;
        oracle = oracle_;
        tokenCount = tokenCount_;
        _owners = owners_;
        _contractors = contractors_;
    }

    // ---------------------------------------------------------------------
    // Дії, які Hardhat викликає випадково
    // ---------------------------------------------------------------------

    function publish(uint256 tokenSeed, uint256 cycleStep, uint256 remaining) external {
        uint256 tokenId = bound(tokenSeed, 1, tokenCount);
        (, uint32 lastCycle,,,) = orders.latestPrediction(tokenId);
        // цикл завжди більший за попередній, залишок 0..100 (поріг наряду — 20, тож частина прогнозів створює наряд)
        uint32 cycle = lastCycle + uint32(bound(cycleStep, 1, 50));
        uint32 remainingCycles = uint32(bound(remaining, 0, 100));

        vm.prank(oracle);
        orders.publishPrediction(tokenId, cycle, remainingCycles, bytes32("model"), bytes32("input"), "cid");

        uint256 id = orders.latestOrderId(tokenId);
        if (id > maxOrderId) maxOrderId = id;
    }

    function fund(uint256 orderSeed) external {
        uint256 id = _pickOrder(orderSeed);
        if (id == 0) return;
        MaintenanceOrders.Order memory order = orders.getOrder(id);
        address tokenOwner = passport.ownerOf(order.tokenId);

        vm.deal(tokenOwner, order.cost);
        vm.prank(tokenOwner);
        orders.fundOrder{value: order.cost}(id);
        ghostFunded += order.cost; // дійде сюди лише якщо виклик не відхилено
    }

    function cancel(uint256 orderSeed) external {
        uint256 id = _pickOrder(orderSeed);
        if (id == 0) return;
        address tokenOwner = passport.ownerOf(orders.getOrder(id).tokenId);
        vm.prank(tokenOwner);
        orders.cancelOrder(id);
    }

    function accept(uint256 orderSeed, uint256 contractorSeed) external {
        uint256 id = _pickOrder(orderSeed);
        if (id == 0) return;
        vm.prank(_contractors[bound(contractorSeed, 0, _contractors.length - 1)]);
        orders.acceptOrder(id);
    }

    function done(uint256 orderSeed) external {
        uint256 id = _pickOrder(orderSeed);
        if (id == 0) return;
        address contractor = orders.getOrder(id).contractor;
        vm.prank(contractor);
        orders.markDone(id, bytes32("report"), "cid");
    }

    function confirm(uint256 orderSeed) external {
        uint256 id = _pickOrder(orderSeed);
        if (id == 0) return;
        address tokenOwner = passport.ownerOf(orders.getOrder(id).tokenId);
        vm.prank(tokenOwner);
        orders.confirmWork(id);
    }

    function claim(uint256 orderSeed) external {
        uint256 id = _pickOrder(orderSeed);
        if (id == 0) return;
        address contractor = orders.getOrder(id).contractor;
        vm.prank(contractor);
        orders.claimPayment(id);
    }

    function expire(uint256 orderSeed) external {
        uint256 id = _pickOrder(orderSeed);
        if (id == 0) return;
        orders.expireOrder(id);
    }

    function withdraw(uint256 actorSeed) external {
        uint256 total = _owners.length + _contractors.length;
        uint256 index = bound(actorSeed, 0, total - 1);
        address actor = index < _owners.length ? _owners[index] : _contractors[index - _owners.length];

        uint256 amount = orders.pendingWithdrawal(actor);
        vm.prank(actor);
        orders.withdraw();
        ghostWithdrawn += amount;
    }

    /// Час іде вперед: без цього строки фінансування й підтвердження ніколи б не минали.
    function passTime(uint256 secondsSeed) external {
        vm.warp(block.timestamp + bound(secondsSeed, 1, 10 days));
    }

    // ---------------------------------------------------------------------

    function _pickOrder(uint256 seed) private view returns (uint256) {
        if (maxOrderId == 0) return 0;
        return bound(seed, 1, maxOrderId);
    }
}