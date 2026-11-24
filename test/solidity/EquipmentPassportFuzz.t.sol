// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {EquipmentPassport} from "../../contracts/EquipmentPassport.sol";

/// Фазинг-тести паспорта: Hardhat викликає кожну функцію з параметрами багато разів із випадковими значеннями.
contract EquipmentPassportFuzzTest is Test {
    EquipmentPassport passport;
    address admin = makeAddr("admin");
    address manufacturer = makeAddr("manufacturer");

    function setUp() public {
        passport = new EquipmentPassport(admin);
        // роль читаємо ДО vm.prank: prank діє лише на найближчий зовнішній виклик
        bytes32 role = passport.MANUFACTURER_ROLE();
        vm.prank(admin);
        passport.grantRole(role, manufacturer);
    }

    /// Для будь-яких двох хешів: випуск дає токен №1, власник — виробник, хеші збережено без змін.
    function testFuzz_MintStoresHashes(bytes32 serialHash, bytes32 docHash) public {
        vm.prank(manufacturer);
        uint256 tokenId = passport.mintPassport(serialHash, docHash, "cid");

        assertEq(tokenId, 1);
        assertEq(passport.ownerOf(tokenId), manufacturer);
        assertEq(passport.issuerOf(tokenId), manufacturer);
        (bytes32 storedSerial, bytes32 storedDoc) = passport.getPassport(tokenId);
        assertEq(storedSerial, serialHash);
        assertEq(storedDoc, docHash);
    }

    /// Для будь-якого серійного номера: другий випуск із тим самим хешем відхиляється.
    function testFuzz_DuplicateSerialReverts(bytes32 serialHash, bytes32 docHash1, bytes32 docHash2) public {
        vm.startPrank(manufacturer);
        passport.mintPassport(serialHash, docHash1, "cid-1");

        vm.expectRevert(abi.encodeWithSelector(EquipmentPassport.SerialAlreadyUsed.selector, serialHash));
        passport.mintPassport(serialHash, docHash2, "cid-2");
        vm.stopPrank();
    }

    /// Будь-який інший адрес без ролі виробника не може випустити паспорт.
    function testFuzz_NonManufacturerCannotMint(address caller, bytes32 serialHash) public {
        vm.assume(caller != manufacturer);
        bytes32 role = passport.MANUFACTURER_ROLE();

        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, caller, role));
        vm.prank(caller);
        passport.mintPassport(serialHash, bytes32(0), "cid");
    }
}