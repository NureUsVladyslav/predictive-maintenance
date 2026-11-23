import { expect } from "chai";
import {
  DOC_CID,
  DOC_HASH,
  INPUT_CID,
  INPUT_HASH,
  MODEL_V1,
  PAYOUT,
  SERIAL_2,
  SERVICE_COST,
  TOLERANCE,
  agreementFixture,
  ethers,
  mintedFixture,
  networkHelpers,
} from "./helpers/setup.ts";

// Тести пунктів контрольного списку вразливостей: повторний вхід, відмова в обслуговуванні через отримувача,
// контроль доступу та обмеження шкоди від скомпрометованого ключа оракула.

/** Селектор помилки ReentrancyGuardReentrantCall() з OpenZeppelin. */
const REENTRANT_CALL_SELECTOR = ethers.id("ReentrancyGuardReentrantCall()").slice(0, 10);

/**
 * MaintenanceOrders: паспорт №1 належить контракту-отримувачу, у контракті лежать і чужі кошти
 * (ескроу наряду №1 для паспорта №2). Отримувачу зараховано суму після скасування власного наряду №2.
 */
async function ordersReceiverFixture() {
  const base = await mintedFixture();
  const { passport, orders, manufacturer, owner, oracle } = base;
  const receiver = await ethers.deployContract("TestReceiver");
  const receiverAddress = await receiver.getAddress();
  const ordersAddress = await orders.getAddress();

  // чужі кошти: наряд №1 для паспорта №2 профінансовано власником owner
  await passport.connect(manufacturer).mintPassport(SERIAL_2, DOC_HASH, DOC_CID);
  await passport.connect(manufacturer).transferFrom(manufacturer.address, owner.address, 2n);
  await orders.connect(oracle).publishPrediction(2n, 100, 10, MODEL_V1, INPUT_HASH, INPUT_CID);
  await orders.connect(owner).fundOrder(1n, { value: SERVICE_COST });

  // паспорт №1 належить контракту-отримувачу: наряд №2 фінансується й скасовується
  await passport.connect(owner).transferFrom(owner.address, receiverAddress, 1n);
  await orders.connect(oracle).publishPrediction(1n, 100, 10, MODEL_V1, INPUT_HASH, INPUT_CID);
  await receiver.fund(ordersAddress, 2n, { value: SERVICE_COST });
  await receiver.cancel(ordersAddress, 2n);

  return { ...base, receiver, receiverAddress, ordersAddress };
}

/** WarrantyAgreement: гарантійну виплату за паспорт №1 зараховано контракту-отримувачу, на контракті є ще й чужий депозит. */
async function warrantyReceiverFixture() {
  const base = await mintedFixture();
  const { passport, orders, warranty, manufacturer, owner, oracle } = base;
  const receiver = await ethers.deployContract("TestReceiver");
  const receiverAddress = await receiver.getAddress();

  await passport.connect(owner).transferFrom(owner.address, receiverAddress, 1n);
  await orders.connect(oracle).publishPrediction(1n, 100, 15, MODEL_V1, INPUT_HASH, INPUT_CID);
  await receiver.fund(await orders.getAddress(), 1n, { value: SERVICE_COST });
  await warranty.connect(manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT });

  // чужий депозит: угода для паспорта №2
  await passport.connect(manufacturer).mintPassport(SERIAL_2, DOC_HASH, DOC_CID);
  await warranty.connect(manufacturer).createAgreement(2n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT });

  await warranty.connect(oracle).recordFailure(1n, 104); // виплата PAYOUT зараховується власнику — контракту-отримувачу
  return { ...base, receiver, receiverAddress, warrantyAddress: await warranty.getAddress() };
}

describe("Безпека", function () {
  describe("повторний вхід (reentrancy) у withdraw", function () {
    it("MaintenanceOrders: спробу повторного входу відбито, отримувач отримує свою суму один раз", async function () {
      const { orders, receiver, receiverAddress, ordersAddress } =
        await networkHelpers.loadFixture(ordersReceiverFixture);
      expect(await orders.pendingWithdrawal(receiverAddress)).to.equal(SERVICE_COST);
      expect(await ethers.provider.getBalance(ordersAddress)).to.equal(SERVICE_COST * 2n);

      await receiver.setMode(2); // Reenter
      await receiver.withdrawFrom(ordersAddress);

      expect(await receiver.reentrancyBlocked()).to.equal(true);
      // повторний виклик відбито саме захистом ReentrancyGuard, а не лише нульовим балансом
      expect(await receiver.reentryError()).to.equal(REENTRANT_CALL_SELECTOR);
      expect(await receiver.received()).to.equal(SERVICE_COST);
      expect(await orders.pendingWithdrawal(receiverAddress)).to.equal(0n);
      // чужі кошти на ескроу не постраждали
      expect(await ethers.provider.getBalance(ordersAddress)).to.equal(SERVICE_COST);
    });

    it("WarrantyAgreement: спробу повторного входу відбито, отримувач отримує свою суму один раз", async function () {
      const { warranty, receiver, receiverAddress, warrantyAddress } =
        await networkHelpers.loadFixture(warrantyReceiverFixture);
      expect(await warranty.pendingWithdrawal(receiverAddress)).to.equal(PAYOUT);
      expect(await ethers.provider.getBalance(warrantyAddress)).to.equal(PAYOUT * 2n);

      await receiver.setMode(2); // Reenter
      await receiver.withdrawFrom(warrantyAddress);

      expect(await receiver.reentrancyBlocked()).to.equal(true);
      expect(await receiver.reentryError()).to.equal(REENTRANT_CALL_SELECTOR);
      expect(await receiver.received()).to.equal(PAYOUT);
      expect(await warranty.pendingWithdrawal(receiverAddress)).to.equal(0n);
      expect(await ethers.provider.getBalance(warrantyAddress)).to.equal(PAYOUT);
    });
  });

  describe("отримувач, що відхиляє платіж, не блокує систему", function () {
    it("MaintenanceOrders: виведення відхиляється з TransferFailed, зарахована сума зберігається, інші отримувачі працюють", async function () {
      const { orders, receiver, receiverAddress, owner } = await networkHelpers.loadFixture(ordersReceiverFixture);
      await receiver.setMode(1); // Reject

      await expect(receiver.withdrawFrom(await orders.getAddress()))
        .to.be.revertedWithCustomError(orders, "TransferFailed")
        .withArgs(receiverAddress, SERVICE_COST);
      expect(await orders.pendingWithdrawal(receiverAddress)).to.equal(SERVICE_COST);

      // інший учасник спокійно виводить свої кошти
      await orders.connect(owner).cancelOrder(1n);
      await expect(orders.connect(owner).withdraw()).to.changeEtherBalance(ethers, owner, SERVICE_COST);
    });

    it("WarrantyAgreement: виведення відхиляється з TransferFailed, виплата зберігається, інші отримувачі працюють", async function () {
      const { warranty, receiver, receiverAddress, manufacturer, oracle } =
        await networkHelpers.loadFixture(warrantyReceiverFixture);
      await receiver.setMode(1); // Reject

      await expect(receiver.withdrawFrom(await warranty.getAddress()))
        .to.be.revertedWithCustomError(warranty, "TransferFailed")
        .withArgs(receiverAddress, PAYOUT);
      expect(await warranty.pendingWithdrawal(receiverAddress)).to.equal(PAYOUT);

      // відмова іншого агрегата обробляється як зазвичай: депозит виробнику
      await warranty.connect(oracle).recordFailure(2n, 500);
      await expect(warranty.connect(manufacturer).withdraw()).to.changeEtherBalance(ethers, manufacturer, PAYOUT);
    });
  });

  describe("скомпрометований ключ оракула: що зловмисник може й чого не може", function () {
    it("не може вивести чужі кошти, діяти за інші ролі й змінювати налаштування; після заміни оракула втрачає доступ", async function () {
      const { orders, warranty, oracle, admin, other } = await networkHelpers.loadFixture(agreementFixture);
      const attacker = oracle;

      // може опублікувати хибний прогноз (блокчейн не перевіряє правдивість — залишковий ризик)
      await orders.connect(attacker).publishPrediction(1n, 101, 500, MODEL_V1, INPUT_HASH, INPUT_CID);
      expect((await orders.latestPrediction(1n)).remainingCycles).to.equal(500n);
      // але номер циклу має зростати
      await expect(orders.connect(attacker).publishPrediction(1n, 101, 1, MODEL_V1, INPUT_HASH, INPUT_CID))
        .to.be.revertedWithCustomError(orders, "CycleNotIncreasing")
        .withArgs(1n, 101, 101);

      // не може забрати чужі кошти
      await expect(orders.connect(attacker).withdraw()).to.be.revertedWithCustomError(orders, "NothingToWithdraw");
      await expect(warranty.connect(attacker).withdraw()).to.be.revertedWithCustomError(warranty, "NothingToWithdraw");
      // не може фінансувати, скасовувати, підтверджувати (не власник токена), приймати наряд (не підрядник)
      await expect(orders.connect(attacker).cancelOrder(1n)).to.be.revertedWithCustomError(orders, "NotTokenOwner");
      await expect(orders.connect(attacker).confirmWork(1n)).to.be.revertedWithCustomError(orders, "NotTokenOwner");
      await expect(orders.connect(attacker).acceptOrder(1n)).to.be.revertedWithCustomError(
        orders,
        "AccessControlUnauthorizedAccount",
      );
      // не може створювати угоди, змінювати параметри чи ролі
      await expect(
        warranty.connect(attacker).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT }),
      ).to.be.revertedWithCustomError(warranty, "AccessControlUnauthorizedAccount");
      await expect(orders.connect(attacker).setParameters(1, 1, 1, 1)).to.be.revertedWithCustomError(
        orders,
        "AccessControlUnauthorizedAccount",
      );
      await expect(orders.connect(attacker).grantRole(await orders.ORACLE_ROLE(), other.address))
        .to.be.revertedWithCustomError(orders, "AccessControlUnauthorizedAccount");

      // адміністратор замінює оракула в обох контрактах — старий ключ більше нічого не публікує й не фіксує
      await orders.connect(admin).replaceOracle(attacker.address, other.address);
      await warranty.connect(admin).replaceOracle(attacker.address, other.address);
      await expect(orders.connect(attacker).publishPrediction(1n, 102, 5, MODEL_V1, INPUT_HASH, INPUT_CID))
        .to.be.revertedWithCustomError(orders, "AccessControlUnauthorizedAccount");
      await expect(warranty.connect(attacker).recordFailure(1n, 110)).to.be.revertedWithCustomError(
        warranty,
        "AccessControlUnauthorizedAccount",
      );
    });

    it("шкода від хибної відмови обмежена депозитом угоди й можлива лише один раз", async function () {
      const { warranty, orders, owner, oracle } = await networkHelpers.loadFixture(agreementFixture);
      const warrantyAddress = await warranty.getAddress();

      // зловмисник фіксує передчасну відмову (цикл 100 < 105): виплата, але не більша за депозит
      await expect(warranty.connect(oracle).recordFailure(1n, 100)).to.emit(warranty, "ClaimPaid");
      expect(await warranty.pendingWithdrawal(owner.address)).to.equal(PAYOUT);
      expect(await ethers.provider.getBalance(warrantyAddress)).to.equal(PAYOUT);

      // повторити не можна: ні відмову, ні нові прогнози для цього агрегата
      await expect(warranty.connect(oracle).recordFailure(1n, 100)).to.be.revertedWithCustomError(
        warranty,
        "FailureAlreadyRecorded",
      );
      await expect(orders.connect(oracle).publishPrediction(1n, 120, 5, MODEL_V1, INPUT_HASH, INPUT_CID))
        .to.be.revertedWithCustomError(orders, "FailureAlreadyRecorded");
    });
  });
});
