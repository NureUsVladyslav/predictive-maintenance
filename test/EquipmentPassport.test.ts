import { expect } from "chai";
import {
  DOC_CID,
  DOC_HASH,
  REPORT_HASH,
  SERIAL_1,
  SERIAL_2,
  deployFixture,
  mintedFixture,
  networkHelpers,
} from "./helpers/setup.ts";

describe("EquipmentPassport", function () {
  describe("випуск паспорта (FR-1)", function () {
    it("виробник випускає паспорт: токен, хеші й виробник-випускач зберігаються, подається PassportMinted", async function () {
      const { passport, manufacturer } = await networkHelpers.loadFixture(deployFixture);

      await expect(passport.connect(manufacturer).mintPassport(SERIAL_1, DOC_HASH, DOC_CID))
        .to.emit(passport, "PassportMinted")
        .withArgs(1n, SERIAL_1, DOC_HASH, DOC_CID, manufacturer.address);

      expect(await passport.ownerOf(1n)).to.equal(manufacturer.address);
      expect(await passport.issuerOf(1n)).to.equal(manufacturer.address);
      const [serialHash, docHash] = await passport.getPassport(1n);
      expect(serialHash).to.equal(SERIAL_1);
      expect(docHash).to.equal(DOC_HASH);
    });

    it("нумерація токенів починається з 1 і зростає на одиницю", async function () {
      const { passport, manufacturer } = await networkHelpers.loadFixture(deployFixture);
      await passport.connect(manufacturer).mintPassport(SERIAL_1, DOC_HASH, DOC_CID);
      await passport.connect(manufacturer).mintPassport(SERIAL_2, DOC_HASH, DOC_CID);
      expect(await passport.ownerOf(1n)).to.equal(manufacturer.address);
      expect(await passport.ownerOf(2n)).to.equal(manufacturer.address);
      expect(await passport.balanceOf(manufacturer.address)).to.equal(2n);
    });

    it("повторний випуск із тим самим серійним номером відхиляється", async function () {
      const { passport, manufacturer } = await networkHelpers.loadFixture(deployFixture);
      await passport.connect(manufacturer).mintPassport(SERIAL_1, DOC_HASH, DOC_CID);
      await expect(passport.connect(manufacturer).mintPassport(SERIAL_1, DOC_HASH, DOC_CID))
        .to.be.revertedWithCustomError(passport, "SerialAlreadyUsed")
        .withArgs(SERIAL_1);
    });

    it("випуск без ролі виробника відхиляється", async function () {
      const { passport, other } = await networkHelpers.loadFixture(deployFixture);
      await expect(passport.connect(other).mintPassport(SERIAL_1, DOC_HASH, DOC_CID))
        .to.be.revertedWithCustomError(passport, "AccessControlUnauthorizedAccount")
        .withArgs(other.address, await passport.MANUFACTURER_ROLE());
    });

    it("читання даних неіснуючого паспорта відхиляється", async function () {
      const { passport } = await networkHelpers.loadFixture(deployFixture);
      await expect(passport.getPassport(99n))
        .to.be.revertedWithCustomError(passport, "ERC721NonexistentToken")
        .withArgs(99n);
      await expect(passport.issuerOf(99n))
        .to.be.revertedWithCustomError(passport, "ERC721NonexistentToken")
        .withArgs(99n);
    });
  });

  describe("передача паспорта (FR-2)", function () {
    it("власник токена передає паспорт, подається Transfer", async function () {
      const { passport, manufacturer, owner } = await networkHelpers.loadFixture(deployFixture);
      await passport.connect(manufacturer).mintPassport(SERIAL_1, DOC_HASH, DOC_CID);
      await expect(passport.connect(manufacturer).transferFrom(manufacturer.address, owner.address, 1n))
        .to.emit(passport, "Transfer")
        .withArgs(manufacturer.address, owner.address, 1n);
      expect(await passport.ownerOf(1n)).to.equal(owner.address);
      // виробник-випускач після передачі не змінюється
      expect(await passport.issuerOf(1n)).to.equal(manufacturer.address);
    });

    it("історія ремонтів не змінюється після передачі", async function () {
      const { passport, owner, other } = await networkHelpers.loadFixture(mintedFixture);
      // у цьому тесті адреса other виступає технічним контрактом нарядів
      await passport.grantRole(await passport.ORDERS_ROLE(), other.address);
      await passport.connect(other).addRepairRecord(1n, 7n, REPORT_HASH);

      await passport.connect(owner).transferFrom(owner.address, other.address, 1n);

      expect(await passport.repairCount(1n)).to.equal(1n);
      const record = await passport.getRepair(1n, 0n);
      expect(record.orderId).to.equal(7n);
      expect(record.reportHash).to.equal(REPORT_HASH);
    });

    it("передача чужим акаунтом без дозволу відхиляється", async function () {
      const { passport, owner, other } = await networkHelpers.loadFixture(mintedFixture);
      await expect(passport.connect(other).transferFrom(owner.address, other.address, 1n))
        .to.be.revertedWithCustomError(passport, "ERC721InsufficientApproval")
        .withArgs(other.address, 1n);
    });

    it("адреса, якій власник надав дозвіл (approve), може передати паспорт", async function () {
      const { passport, owner, other, contractor } = await networkHelpers.loadFixture(mintedFixture);
      await passport.connect(owner).approve(other.address, 1n);
      expect(await passport.getApproved(1n)).to.equal(other.address);
      await passport.connect(other).transferFrom(owner.address, contractor.address, 1n);
      expect(await passport.ownerOf(1n)).to.equal(contractor.address);
    });

    it("safeTransferFrom на контракт без підтримки ERC-721 відхиляється", async function () {
      const { passport, orders, owner } = await networkHelpers.loadFixture(mintedFixture);
      const target = await orders.getAddress();
      await expect(
        passport.connect(owner)["safeTransferFrom(address,address,uint256)"](owner.address, target, 1n),
      )
        .to.be.revertedWithCustomError(passport, "ERC721InvalidReceiver")
        .withArgs(target);
    });
  });

  describe("історія ремонтів (FR-3)", function () {
    it("запис додає лише технічна роль ORDERS_ROLE", async function () {
      const { passport, other } = await networkHelpers.loadFixture(mintedFixture);
      await expect(passport.connect(other).addRepairRecord(1n, 1n, REPORT_HASH))
        .to.be.revertedWithCustomError(passport, "AccessControlUnauthorizedAccount")
        .withArgs(other.address, await passport.ORDERS_ROLE());
    });

    it("записи повертаються в хронологічному порядку, подається RepairRecorded", async function () {
      const { passport, other } = await networkHelpers.loadFixture(mintedFixture);
      await passport.grantRole(await passport.ORDERS_ROLE(), other.address);

      await expect(passport.connect(other).addRepairRecord(1n, 1n, REPORT_HASH))
        .to.emit(passport, "RepairRecorded")
        .withArgs(1n, 1n, REPORT_HASH, (await networkHelpers.time.latest()) + 1);
      await networkHelpers.time.increase(100);
      await passport.connect(other).addRepairRecord(1n, 2n, SERIAL_2);

      const repairs = await passport.getRepairs(1n);
      expect(repairs.length).to.equal(2);
      expect(repairs[0].orderId).to.equal(1n);
      expect(repairs[1].orderId).to.equal(2n);
      expect(repairs[1].timestamp).to.be.greaterThan(repairs[0].timestamp);
      expect(await passport.repairCount(1n)).to.equal(2n);
    });

    it("запис для неіснуючого паспорта відхиляється", async function () {
      const { passport, other } = await networkHelpers.loadFixture(mintedFixture);
      await passport.grantRole(await passport.ORDERS_ROLE(), other.address);
      await expect(passport.connect(other).addRepairRecord(99n, 1n, REPORT_HASH))
        .to.be.revertedWithCustomError(passport, "ERC721NonexistentToken")
        .withArgs(99n);
    });
  });

  describe("ролі (FR-15) і аварійна зупинка", function () {
    it("призначити й забрати роль може лише адміністратор; подаються RoleGranted і RoleRevoked", async function () {
      const { passport, admin, other } = await networkHelpers.loadFixture(deployFixture);
      const role = await passport.MANUFACTURER_ROLE();

      await expect(passport.connect(other).grantRole(role, other.address))
        .to.be.revertedWithCustomError(passport, "AccessControlUnauthorizedAccount");

      await expect(passport.connect(admin).grantRole(role, other.address))
        .to.emit(passport, "RoleGranted")
        .withArgs(role, other.address, admin.address);
      await expect(passport.connect(admin).revokeRole(role, other.address))
        .to.emit(passport, "RoleRevoked")
        .withArgs(role, other.address, admin.address);
      expect(await passport.hasRole(role, other.address)).to.equal(false);
    });

    it("підтримує інтерфейси ERC-721 та AccessControl", async function () {
      const { passport } = await networkHelpers.loadFixture(deployFixture);
      expect(await passport.supportsInterface("0x80ac58cd")).to.equal(true); // ERC-721
      expect(await passport.supportsInterface("0x7965db0b")).to.equal(true); // AccessControl
      expect(await passport.supportsInterface("0xffffffff")).to.equal(false);
    });

    it("аварійна зупинка блокує випуск, передачу й запис ремонту; після зняття все працює", async function () {
      const { passport, admin, manufacturer, owner, other } = await networkHelpers.loadFixture(mintedFixture);
      await passport.grantRole(await passport.ORDERS_ROLE(), other.address);

      await expect(passport.connect(admin).pause()).to.emit(passport, "Paused").withArgs(admin.address);

      await expect(passport.connect(manufacturer).mintPassport(SERIAL_2, DOC_HASH, DOC_CID))
        .to.be.revertedWithCustomError(passport, "EnforcedPause");
      await expect(passport.connect(owner).transferFrom(owner.address, other.address, 1n))
        .to.be.revertedWithCustomError(passport, "EnforcedPause");
      await expect(passport.connect(other).addRepairRecord(1n, 1n, REPORT_HASH))
        .to.be.revertedWithCustomError(passport, "EnforcedPause");

      await expect(passport.connect(admin).unpause()).to.emit(passport, "Unpaused").withArgs(admin.address);
      await passport.connect(owner).transferFrom(owner.address, other.address, 1n);
      expect(await passport.ownerOf(1n)).to.equal(other.address);
    });

    it("зупинити й відновити роботу може лише адміністратор", async function () {
      const { passport, other } = await networkHelpers.loadFixture(deployFixture);
      await expect(passport.connect(other).pause()).to.be.revertedWithCustomError(
        passport,
        "AccessControlUnauthorizedAccount",
      );
      await expect(passport.connect(other).unpause()).to.be.revertedWithCustomError(
        passport,
        "AccessControlUnauthorizedAccount",
      );
    });
  });
});
