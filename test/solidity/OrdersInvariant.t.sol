// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {EquipmentPassport} from "../../contracts/EquipmentPassport.sol";
import {MaintenanceOrders} from "../../contracts/MaintenanceOrders.sol";
import {OrdersHandler} from "./OrdersHandler.sol";

/// Інваріант-тести контракту нарядів: після кожного випадкового виклику обробника
/// всі функції invariant_* мають виконуватися.
contract OrdersInvariantTest is Test {
    uint256 constant TOKENS = 3;
    uint256 constant SERVICE_COST = 0.01 ether;

    EquipmentPassport passport;
    MaintenanceOrders orders;
    OrdersHandler handler;

    address admin = makeAddr("admin");
    address manufacturer = makeAddr("manufacturer");
    address oracle = makeAddr("oracle");
    address ownerA = makeAddr("ownerA");
    address ownerB = makeAddr("ownerB");
    address contractorA = makeAddr("contractorA");
    address contractorB = makeAddr("contractorB");

    address[] actors; // усі, хто може отримати гроші: власники й підрядники

    function setUp() public {
        passport = new EquipmentPassport(admin);
        orders = new MaintenanceOrders(admin, address(passport), SERVICE_COST);

        // ролі читаємо до prank: prank діє лише на найближчий зовнішній виклик
        bytes32 manufacturerRole = passport.MANUFACTURER_ROLE();
        bytes32 ordersRole = passport.ORDERS_ROLE();
        bytes32 oracleRole = orders.ORACLE_ROLE();
        bytes32 contractorRole = orders.CONTRACTOR_ROLE();
        vm.startPrank(admin);
        passport.grantRole(manufacturerRole, manufacturer);
        passport.grantRole(ordersRole, address(orders));
        orders.grantRole(oracleRole, oracle);
        orders.grantRole(contractorRole, contractorA);
        orders.grantRole(contractorRole, contractorB);
        vm.stopPrank();

        // три паспорти: №1 і №2 належать ownerA, №3 — ownerB
        vm.startPrank(manufacturer);
        for (uint256 i = 1; i <= TOKENS; i++) {
            passport.mintPassport(keccak256(abi.encode("serial", i)), bytes32(i), "cid");
            passport.transferFrom(manufacturer, i == 3 ? ownerB : ownerA, i);
        }
        vm.stopPrank();

        actors.push(ownerA);
        actors.push(ownerB);
        actors.push(contractorA);
        actors.push(contractorB);

        address[] memory owners = new address[](2);
        owners[0] = ownerA;
        owners[1] = ownerB;
        address[] memory contractors = new address[](2);
        contractors[0] = contractorA;
        contractors[1] = contractorB;
        handler = new OrdersHandler(passport, orders, oracle, TOKENS, owners, contractors);

        // викликати випадково дозволяємо лише обробник, а не контракт напряму
        targetContract(address(handler));
    }

    /// Інваріант 1 (збереження грошей): баланс контракту = усе внесене мінус усе виведене.
    /// Гроші не з'являються з повітря й не зникають.
    function invariant_BalanceEqualsFundedMinusWithdrawn() public view {
        assertEq(address(orders).balance, handler.ghostFunded() - handler.ghostWithdrawn());
    }

    /// Інваріант 2 (облік ескроу): баланс контракту = зараховане до виведення + гроші в наряді,
    /// який профінансовано, але ще не закрито й не скасовано. Нічого не «застрягає» і не подвоюється.
    function invariant_BalanceEqualsPendingPlusEscrow() public view {
        uint256 expected;
        for (uint256 i = 0; i < actors.length; i++) {
            expected += orders.pendingWithdrawal(actors[i]);
        }
        for (uint256 id = 1; id <= handler.maxOrderId(); id++) {
            MaintenanceOrders.Order memory order = orders.getOrder(id);
            if (
                order.state == MaintenanceOrders.OrderState.Funded
                    || order.state == MaintenanceOrders.OrderState.InProgress
                    || order.state == MaintenanceOrders.OrderState.AwaitingConfirmation
            ) {
                expected += order.cost;
            }
        }
        assertEq(address(orders).balance, expected);
    }

    /// Інваріант 3 (один відкритий наряд): на агрегат припадає не більше одного відкритого наряду.
    function invariant_AtMostOneOpenOrderPerToken() public view {
        uint256[] memory open = new uint256[](TOKENS + 1);
        for (uint256 id = 1; id <= handler.maxOrderId(); id++) {
            MaintenanceOrders.Order memory order = orders.getOrder(id);
            if (order.state < MaintenanceOrders.OrderState.Closed) {
                open[order.tokenId]++;
            }
        }
        for (uint256 t = 1; t <= TOKENS; t++) {
            assertLe(open[t], 1);
        }
    }
}   