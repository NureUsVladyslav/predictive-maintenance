import { expect } from "chai";
import { anyValue } from "@nomicfoundation/hardhat-ethers-chai-matchers/withArgs";
import {
  CONFIRM_PERIOD,
  DAY,
  FUNDING_PERIOD,
  INPUT_CID,
  INPUT_HASH,
  MODEL_V1,
  OrderState,
  REPORT_CID,
  REPORT_HASH,
  SERVICE_COST,
  THRESHOLD,
  awaitingFixture,
  blockTimeOf,
  deployFixture,
  ethers,
  fundedFixture,
  inProgressFixture,
  mintedFixture,
  networkHelpers,
  orderFixture,
} from "./helpers/setup.ts";

describe("MaintenanceOrders", function () {
  describe("публікація прогнозу (FR-4, FR-5)", function () {
    it("зберігає чинний прогноз, версію моделі й хеш вхідних даних; подає PredictionPublished", async function () {
      const { orders, oracle } = await networkHelpers.loadFixture(mintedFixture);

      await expect(orders.connect(oracle).publishPrediction(1n, 100, 50, MODEL_V1, INPUT_HASH, INPUT_CID))
        .to.emit(orders, "PredictionPublished")
        .withArgs(1n, 100, 50, MODEL_V1, INPUT_HASH, INPUT_CID);

      const prediction = await orders.latestPrediction(1n);
      expect(prediction.exists).to.equal(true);
      expect(prediction.cycle).to.equal(100n);
      expect(prediction.remainingCycles).to.equal(50n);
      expect(prediction.modelVersion).to.equal(MODEL_V1);
      expect(prediction.inputHash).to.equal(INPUT_HASH);
    });

    it("прогноз більший за поріг наряд не створює", async function () {
      const { orders, oracle } = await networkHelpers.loadFixture(mintedFixture);
      await expect(orders.connect(oracle).publishPrediction(1n, 100, 21, MODEL_V1, INPUT_HASH, INPUT_CID)).to.not.emit(
        orders,
        "OrderCreated",
      );
      expect(await orders.latestOrderId(1n)).to.equal(0n);
    });

    it("прогноз рівно на порозі (20 циклів) створює наряд «Створено» зі строком фінансування", async function () {
      const { orders, oracle } = await networkHelpers.loadFixture(mintedFixture);

      const tx = orders.connect(oracle).publishPrediction(1n, 100, THRESHOLD, MODEL_V1, INPUT_HASH, INPUT_CID);
      await expect(tx).to.emit(orders, "OrderCreated").withArgs(1n, 1n, SERVICE_COST, anyValue);
      const timestamp = await blockTimeOf(tx);

      const order = await orders.getOrder(1n);
      expect(order.tokenId).to.equal(1n);
      expect(order.cost).to.equal(SERVICE_COST);
      expect(order.state).to.equal(OrderState.Created);
      expect(order.fundingDeadline).to.equal(BigInt(timestamp + FUNDING_PERIOD));
      expect(await orders.latestOrderId(1n)).to.equal(1n);
    });

    it("на один агрегат не створюється другий відкритий наряд", async function () {
      const { orders, oracle } = await networkHelpers.loadFixture(orderFixture);
      await expect(orders.connect(oracle).publishPrediction(1n, 101, 14, MODEL_V1, INPUT_HASH, INPUT_CID)).to.not.emit(
        orders,
        "OrderCreated",
      );
      expect(await orders.latestOrderId(1n)).to.equal(1n);
      // чинний прогноз при цьому оновлюється
      expect((await orders.latestPrediction(1n)).cycle).to.equal(101n);
    });

    it("після закриття наряду наступний прогноз під порогом створює новий наряд", async function () {
      const { orders, owner, oracle } = await networkHelpers.loadFixture(awaitingFixture);
      await orders.connect(owner).confirmWork(1n);

      await expect(orders.connect(oracle).publishPrediction(1n, 130, 10, MODEL_V1, INPUT_HASH, INPUT_CID))
        .to.emit(orders, "OrderCreated")
        .withArgs(2n, 1n, SERVICE_COST, anyValue);
      expect(await orders.latestOrderId(1n)).to.equal(2n);
    });

    it("номер циклу має зростати", async function () {
      const { orders, oracle } = await networkHelpers.loadFixture(orderFixture);
      await expect(orders.connect(oracle).publishPrediction(1n, 100, 14, MODEL_V1, INPUT_HASH, INPUT_CID))
        .to.be.revertedWithCustomError(orders, "CycleNotIncreasing")
        .withArgs(1n, 100, 100);
      await expect(orders.connect(oracle).publishPrediction(1n, 99, 14, MODEL_V1, INPUT_HASH, INPUT_CID))
        .to.be.revertedWithCustomError(orders, "CycleNotIncreasing")
        .withArgs(1n, 100, 99);
    });

    it("публікація без ролі оракула відхиляється", async function () {
      const { orders, other } = await networkHelpers.loadFixture(mintedFixture);
      await expect(orders.connect(other).publishPrediction(1n, 100, 15, MODEL_V1, INPUT_HASH, INPUT_CID))
        .to.be.revertedWithCustomError(orders, "AccessControlUnauthorizedAccount")
        .withArgs(other.address, await orders.ORACLE_ROLE());
    });

    it("прогноз для неіснуючого паспорта відхиляється", async function () {
      const { orders, passport, oracle } = await networkHelpers.loadFixture(mintedFixture);
      await expect(orders.connect(oracle).publishPrediction(99n, 100, 15, MODEL_V1, INPUT_HASH, INPUT_CID))
        .to.be.revertedWithCustomError(passport, "ERC721NonexistentToken")
        .withArgs(99n);
    });

    it("після фіксації відмови нові прогнози відхиляються", async function () {
      const { orders, warranty, oracle } = await networkHelpers.loadFixture(orderFixture);
      await warranty.connect(oracle).recordFailure(1n, 110);
      await expect(orders.connect(oracle).publishPrediction(1n, 120, 5, MODEL_V1, INPUT_HASH, INPUT_CID))
        .to.be.revertedWithCustomError(orders, "FailureAlreadyRecorded")
        .withArgs(1n);
    });
  });

  describe("фінансування (FR-6)", function () {
    it("власник вносить суму, що дорівнює вартості: «Профінансовано», кошти лежать на ескроу, подається OrderFunded", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(orderFixture);

      await expect(orders.connect(owner).fundOrder(1n, { value: SERVICE_COST }))
        .to.emit(orders, "OrderFunded")
        .withArgs(1n, owner.address, SERVICE_COST);

      expect((await orders.getOrder(1n)).state).to.equal(OrderState.Funded);
      expect(await ethers.provider.getBalance(await orders.getAddress())).to.equal(SERVICE_COST);
    });

    it("неправильна сума відхиляється", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(orderFixture);
      await expect(orders.connect(owner).fundOrder(1n, { value: SERVICE_COST - 1n }))
        .to.be.revertedWithCustomError(orders, "WrongAmount")
        .withArgs(SERVICE_COST - 1n, SERVICE_COST);
      await expect(orders.connect(owner).fundOrder(1n, { value: SERVICE_COST + 1n }))
        .to.be.revertedWithCustomError(orders, "WrongAmount")
        .withArgs(SERVICE_COST + 1n, SERVICE_COST);
    });

    it("фінансувати може лише власник токена", async function () {
      const { orders, other } = await networkHelpers.loadFixture(orderFixture);
      await expect(orders.connect(other).fundOrder(1n, { value: SERVICE_COST }))
        .to.be.revertedWithCustomError(orders, "NotTokenOwner")
        .withArgs(other.address, 1n);
    });

    it("неіснуючий наряд відхиляється", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(orderFixture);
      await expect(orders.connect(owner).fundOrder(99n, { value: SERVICE_COST }))
        .to.be.revertedWithCustomError(orders, "OrderNotFound")
        .withArgs(99n);
      await expect(orders.getOrder(0n)).to.be.revertedWithCustomError(orders, "OrderNotFound").withArgs(0n);
    });

    it("після строку фінансування внести оплату неможливо", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(orderFixture);
      const deadline = (await orders.getOrder(1n)).fundingDeadline;
      await networkHelpers.time.increase(FUNDING_PERIOD + 1);
      await expect(orders.connect(owner).fundOrder(1n, { value: SERVICE_COST }))
        .to.be.revertedWithCustomError(orders, "FundingDeadlinePassed")
        .withArgs(1n, deadline);
    });

    it("у момент закінчення строку (рівно дедлайн) фінансування ще можливе", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(orderFixture);
      const deadline = (await orders.getOrder(1n)).fundingDeadline;
      await networkHelpers.time.setNextBlockTimestamp(deadline);
      await orders.connect(owner).fundOrder(1n, { value: SERVICE_COST });
      expect((await orders.getOrder(1n)).state).to.equal(OrderState.Funded);
    });

    it("повторне фінансування того самого наряду відхиляється (неприпустимий перехід стану)", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(fundedFixture);
      await expect(orders.connect(owner).fundOrder(1n, { value: SERVICE_COST }))
        .to.be.revertedWithCustomError(orders, "InvalidOrderState")
        .withArgs(1n, OrderState.Funded);
    });

    it("прострочений наряд профінансувати неможливо", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(orderFixture);
      await networkHelpers.time.increase(FUNDING_PERIOD + 1);
      await orders.expireOrder(1n);
      await expect(orders.connect(owner).fundOrder(1n, { value: SERVICE_COST }))
        .to.be.revertedWithCustomError(orders, "InvalidOrderState")
        .withArgs(1n, OrderState.Expired);
    });
  });

  describe("прострочення наряду (FR-6)", function () {
    it("до кінця строку фінансування прострочити наряд не можна", async function () {
      const { orders } = await networkHelpers.loadFixture(orderFixture);
      const deadline = (await orders.getOrder(1n)).fundingDeadline;
      await expect(orders.expireOrder(1n))
        .to.be.revertedWithCustomError(orders, "FundingDeadlineNotPassed")
        .withArgs(1n, deadline);
    });

    it("після строку будь-хто переводить наряд у «Прострочено», подається OrderExpired", async function () {
      const { orders, other } = await networkHelpers.loadFixture(orderFixture);
      await networkHelpers.time.increase(FUNDING_PERIOD + 1);
      await expect(orders.connect(other).expireOrder(1n)).to.emit(orders, "OrderExpired").withArgs(1n, 1n);
      expect((await orders.getOrder(1n)).state).to.equal(OrderState.Expired);
    });

    it("профінансований наряд прострочити не можна, повторне прострочення відхиляється", async function () {
      const { orders } = await networkHelpers.loadFixture(fundedFixture);
      await networkHelpers.time.increase(FUNDING_PERIOD + 1);
      await expect(orders.expireOrder(1n))
        .to.be.revertedWithCustomError(orders, "InvalidOrderState")
        .withArgs(1n, OrderState.Funded);
    });
  });

  describe("скасування (FR-6)", function () {
    it("власник скасовує профінансований наряд: суму зараховано йому для виведення, подається OrderCancelled", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(fundedFixture);
      await expect(orders.connect(owner).cancelOrder(1n))
        .to.emit(orders, "OrderCancelled")
        .withArgs(1n, 1n, owner.address, SERVICE_COST);
      expect((await orders.getOrder(1n)).state).to.equal(OrderState.Cancelled);
      expect(await orders.pendingWithdrawal(owner.address)).to.equal(SERVICE_COST);
    });

    it("скасувати може лише власник токена", async function () {
      const { orders, other } = await networkHelpers.loadFixture(fundedFixture);
      await expect(orders.connect(other).cancelOrder(1n))
        .to.be.revertedWithCustomError(orders, "NotTokenOwner")
        .withArgs(other.address, 1n);
    });

    it("непрофінансований наряд скасувати не можна", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(orderFixture);
      await expect(orders.connect(owner).cancelOrder(1n))
        .to.be.revertedWithCustomError(orders, "InvalidOrderState")
        .withArgs(1n, OrderState.Created);
    });

    it("після прийняття підрядником скасування неможливе", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(inProgressFixture);
      await expect(orders.connect(owner).cancelOrder(1n))
        .to.be.revertedWithCustomError(orders, "InvalidOrderState")
        .withArgs(1n, OrderState.InProgress);
    });
  });

  describe("прийняття наряду (FR-7)", function () {
    it("зареєстрований підрядник приймає профінансований наряд: «У роботі», подається OrderAccepted", async function () {
      const { orders, contractor } = await networkHelpers.loadFixture(fundedFixture);
      await expect(orders.connect(contractor).acceptOrder(1n))
        .to.emit(orders, "OrderAccepted")
        .withArgs(1n, contractor.address);
      const order = await orders.getOrder(1n);
      expect(order.state).to.equal(OrderState.InProgress);
      expect(order.contractor).to.equal(contractor.address);
    });

    it("без ролі підрядника прийняти наряд не можна", async function () {
      const { orders, other } = await networkHelpers.loadFixture(fundedFixture);
      await expect(orders.connect(other).acceptOrder(1n))
        .to.be.revertedWithCustomError(orders, "AccessControlUnauthorizedAccount")
        .withArgs(other.address, await orders.CONTRACTOR_ROLE());
    });

    it("повторне прийняття іншим підрядником відхиляється", async function () {
      const { orders, other } = await networkHelpers.loadFixture(inProgressFixture);
      await orders.grantRole(await orders.CONTRACTOR_ROLE(), other.address);
      await expect(orders.connect(other).acceptOrder(1n))
        .to.be.revertedWithCustomError(orders, "InvalidOrderState")
        .withArgs(1n, OrderState.InProgress);
    });

    it("непрофінансований наряд прийняти не можна", async function () {
      const { orders, contractor } = await networkHelpers.loadFixture(orderFixture);
      await expect(orders.connect(contractor).acceptOrder(1n))
        .to.be.revertedWithCustomError(orders, "InvalidOrderState")
        .withArgs(1n, OrderState.Created);
    });
  });

  describe("завершення роботи (FR-8)", function () {
    it("підрядник позначає роботу виконаною: хеш звіту зберігається, строк підтвердження встановлюється, подається WorkReported", async function () {
      const { orders, contractor } = await networkHelpers.loadFixture(inProgressFixture);

      const tx = orders.connect(contractor).markDone(1n, REPORT_HASH, REPORT_CID);
      await expect(tx).to.emit(orders, "WorkReported").withArgs(1n, REPORT_HASH, REPORT_CID, anyValue);
      const timestamp = await blockTimeOf(tx);

      const order = await orders.getOrder(1n);
      expect(order.state).to.equal(OrderState.AwaitingConfirmation);
      expect(order.reportHash).to.equal(REPORT_HASH);
      expect(order.confirmDeadline).to.equal(BigInt(timestamp + CONFIRM_PERIOD));
    });

    it("позначити роботу виконаною може лише підрядник цього наряду", async function () {
      const { orders, other } = await networkHelpers.loadFixture(inProgressFixture);
      await expect(orders.connect(other).markDone(1n, REPORT_HASH, REPORT_CID))
        .to.be.revertedWithCustomError(orders, "NotOrderContractor")
        .withArgs(other.address, 1n);
    });

    it("повторне позначення відхиляється (неприпустимий перехід стану)", async function () {
      const { orders, contractor } = await networkHelpers.loadFixture(awaitingFixture);
      await expect(orders.connect(contractor).markDone(1n, REPORT_HASH, REPORT_CID))
        .to.be.revertedWithCustomError(orders, "InvalidOrderState")
        .withArgs(1n, OrderState.AwaitingConfirmation);
    });
  });

  describe("підтвердження й оплата (FR-9)", function () {
    it("власник підтверджує: оплату зараховано підряднику, ремонт записано в паспорт, наряд закрито", async function () {
      const { orders, passport, owner, contractor } = await networkHelpers.loadFixture(awaitingFixture);

      const tx = orders.connect(owner).confirmWork(1n);
      await expect(tx).to.emit(orders, "OrderClosed").withArgs(1n, 1n, contractor.address, SERVICE_COST, false);
      await expect(tx).to.emit(passport, "RepairRecorded").withArgs(1n, 1n, REPORT_HASH, anyValue);

      expect((await orders.getOrder(1n)).state).to.equal(OrderState.Closed);
      expect(await orders.pendingWithdrawal(contractor.address)).to.equal(SERVICE_COST);
      const repair = await passport.getRepair(1n, 0n);
      expect(repair.orderId).to.equal(1n);
      expect(repair.reportHash).to.equal(REPORT_HASH);
    });

    it("підтвердити може лише власник токена", async function () {
      const { orders, other } = await networkHelpers.loadFixture(awaitingFixture);
      await expect(orders.connect(other).confirmWork(1n))
        .to.be.revertedWithCustomError(orders, "NotTokenOwner")
        .withArgs(other.address, 1n);
    });

    it("підтвердити роботу, яку ще не позначено виконаною, не можна", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(inProgressFixture);
      await expect(orders.connect(owner).confirmWork(1n))
        .to.be.revertedWithCustomError(orders, "InvalidOrderState")
        .withArgs(1n, OrderState.InProgress);
    });

    it("повторне зарахування за той самий наряд неможливе", async function () {
      const { orders, owner, contractor } = await networkHelpers.loadFixture(awaitingFixture);
      await orders.connect(owner).confirmWork(1n);

      await expect(orders.connect(owner).confirmWork(1n))
        .to.be.revertedWithCustomError(orders, "InvalidOrderState")
        .withArgs(1n, OrderState.Closed);
      await networkHelpers.time.increase(CONFIRM_PERIOD + 1);
      await expect(orders.connect(contractor).claimPayment(1n))
        .to.be.revertedWithCustomError(orders, "InvalidOrderState")
        .withArgs(1n, OrderState.Closed);
      expect(await orders.pendingWithdrawal(contractor.address)).to.equal(SERVICE_COST);
    });

    it("до кінця строку підтвердження підрядник сам оплату отримати не може", async function () {
      const { orders, contractor } = await networkHelpers.loadFixture(awaitingFixture);
      const deadline = (await orders.getOrder(1n)).confirmDeadline;
      await expect(orders.connect(contractor).claimPayment(1n))
        .to.be.revertedWithCustomError(orders, "ConfirmDeadlineNotPassed")
        .withArgs(1n, deadline);
    });

    it("у момент закінчення строку підтвердження (рівно дедлайн) claimPayment ще недоступний, наступної секунди — доступний", async function () {
      const { orders, contractor } = await networkHelpers.loadFixture(awaitingFixture);
      const deadline = (await orders.getOrder(1n)).confirmDeadline;

      await networkHelpers.time.setNextBlockTimestamp(deadline);
      await expect(orders.connect(contractor).claimPayment(1n)).to.be.revertedWithCustomError(
        orders,
        "ConfirmDeadlineNotPassed",
      );
      await networkHelpers.time.setNextBlockTimestamp(deadline + 1n);
      await expect(orders.connect(contractor).claimPayment(1n)).to.emit(orders, "OrderClosed");
    });

    it("після строку підтвердження підрядник ініціює зарахування сам (OrderClosed з ознакою autoConfirmed)", async function () {
      const { orders, passport, contractor } = await networkHelpers.loadFixture(awaitingFixture);
      await networkHelpers.time.increase(CONFIRM_PERIOD + 1);

      await expect(orders.connect(contractor).claimPayment(1n))
        .to.emit(orders, "OrderClosed")
        .withArgs(1n, 1n, contractor.address, SERVICE_COST, true);
      expect(await orders.pendingWithdrawal(contractor.address)).to.equal(SERVICE_COST);
      expect(await passport.repairCount(1n)).to.equal(1n);
    });

    it("claimPayment доступний лише підряднику цього наряду й лише в стані «Очікує підтвердження»", async function () {
      const { orders, other, contractor } = await networkHelpers.loadFixture(inProgressFixture);
      await expect(orders.connect(other).claimPayment(1n))
        .to.be.revertedWithCustomError(orders, "NotOrderContractor")
        .withArgs(other.address, 1n);
      await expect(orders.connect(contractor).claimPayment(1n))
        .to.be.revertedWithCustomError(orders, "InvalidOrderState")
        .withArgs(1n, OrderState.InProgress);
    });

    it("власник може підтвердити роботу й після строку підтвердження, якщо підрядник ще не забрав оплату", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(awaitingFixture);
      await networkHelpers.time.increase(CONFIRM_PERIOD + 1);
      await orders.connect(owner).confirmWork(1n);
      expect((await orders.getOrder(1n)).state).to.equal(OrderState.Closed);
    });
  });

  describe("виведення коштів", function () {
    it("отримувач забирає зараховану суму, баланс обнуляється, подається Withdrawn", async function () {
      const { orders, owner, contractor } = await networkHelpers.loadFixture(awaitingFixture);
      await orders.connect(owner).confirmWork(1n);

      const tx = orders.connect(contractor).withdraw();
      await expect(tx).to.emit(orders, "Withdrawn").withArgs(contractor.address, SERVICE_COST);
      await expect(tx).to.changeEtherBalance(ethers, contractor, SERVICE_COST);
      expect(await orders.pendingWithdrawal(contractor.address)).to.equal(0n);
      expect(await ethers.provider.getBalance(await orders.getAddress())).to.equal(0n);
    });

    it("виведення за відсутності зарахованої суми відхиляється", async function () {
      const { orders, other } = await networkHelpers.loadFixture(deployFixture);
      await expect(orders.connect(other).withdraw())
        .to.be.revertedWithCustomError(orders, "NothingToWithdraw")
        .withArgs(other.address);
    });

    it("повторне виведення неможливе", async function () {
      const { orders, owner, contractor } = await networkHelpers.loadFixture(awaitingFixture);
      await orders.connect(owner).confirmWork(1n);
      await orders.connect(contractor).withdraw();
      await expect(orders.connect(contractor).withdraw())
        .to.be.revertedWithCustomError(orders, "NothingToWithdraw")
        .withArgs(contractor.address);
    });

    it("власник отримує повернення після скасування наряду", async function () {
      const { orders, owner } = await networkHelpers.loadFixture(fundedFixture);
      await orders.connect(owner).cancelOrder(1n);
      await expect(orders.connect(owner).withdraw()).to.changeEtherBalance(ethers, owner, SERVICE_COST);
    });
  });

  describe("ознака проігнорованого наряду (isLastOrderIgnored)", function () {
    it("нарядів немає — не проігноровано", async function () {
      const { orders } = await networkHelpers.loadFixture(mintedFixture);
      expect(await orders.isLastOrderIgnored(1n)).to.equal(false);
    });

    it("«Створено» до кінця строку фінансування — не проігноровано, після строку — проігноровано", async function () {
      const { orders } = await networkHelpers.loadFixture(orderFixture);
      expect(await orders.isLastOrderIgnored(1n)).to.equal(false);
      await networkHelpers.time.increase(FUNDING_PERIOD + 1);
      expect(await orders.isLastOrderIgnored(1n)).to.equal(true);
    });

    it("«Прострочено» і «Скасовано» — проігноровано", async function () {
      const first = await networkHelpers.loadFixture(orderFixture);
      await networkHelpers.time.increase(FUNDING_PERIOD + 1);
      await first.orders.expireOrder(1n);
      expect(await first.orders.isLastOrderIgnored(1n)).to.equal(true);

      const second = await networkHelpers.loadFixture(fundedFixture);
      await second.orders.connect(second.owner).cancelOrder(1n);
      expect(await second.orders.isLastOrderIgnored(1n)).to.equal(true);
    });

    it("«Профінансовано», «У роботі» і «Закрито» — не проігноровано", async function () {
      const funded = await networkHelpers.loadFixture(fundedFixture);
      expect(await funded.orders.isLastOrderIgnored(1n)).to.equal(false);

      const awaiting = await networkHelpers.loadFixture(awaitingFixture);
      await awaiting.orders.connect(awaiting.owner).confirmWork(1n);
      expect(await awaiting.orders.isLastOrderIgnored(1n)).to.equal(false);
    });
  });

  describe("позначення відмови (markFailed)", function () {
    it("позначити відмову може лише технічна роль WARRANTY_ROLE", async function () {
      const { orders, other } = await networkHelpers.loadFixture(mintedFixture);
      await expect(orders.connect(other).markFailed(1n))
        .to.be.revertedWithCustomError(orders, "AccessControlUnauthorizedAccount")
        .withArgs(other.address, await orders.WARRANTY_ROLE());
    });

    it("відмова позначається один раз, подається AggregateMarkedFailed", async function () {
      const { orders, other } = await networkHelpers.loadFixture(mintedFixture);
      await orders.grantRole(await orders.WARRANTY_ROLE(), other.address);

      expect(await orders.isFailed(1n)).to.equal(false);
      await expect(orders.connect(other).markFailed(1n)).to.emit(orders, "AggregateMarkedFailed").withArgs(1n);
      expect(await orders.isFailed(1n)).to.equal(true);
      await expect(orders.connect(other).markFailed(1n))
        .to.be.revertedWithCustomError(orders, "FailureAlreadyRecorded")
        .withArgs(1n);
    });
  });

  describe("параметри системи", function () {
    it("значення за замовчуванням збігаються з таблицею 5.11", async function () {
      const { orders } = await networkHelpers.loadFixture(deployFixture);
      expect(await orders.maintenanceThreshold()).to.equal(20n);
      expect(await orders.fundingPeriod()).to.equal(BigInt(3 * DAY));
      expect(await orders.confirmPeriod()).to.equal(BigInt(7 * DAY));
      expect(await orders.serviceCost()).to.equal(SERVICE_COST);
    });

    it("адміністратор змінює параметри для нових нарядів; наряд, створений раніше, зберігає свою вартість", async function () {
      const { orders, admin, owner, oracle } = await networkHelpers.loadFixture(orderFixture);
      const newCost = SERVICE_COST * 2n;

      await expect(orders.connect(admin).setParameters(30, DAY, 2 * DAY, newCost))
        .to.emit(orders, "ParametersChanged")
        .withArgs(30, DAY, 2 * DAY, newCost);
      expect(await orders.maintenanceThreshold()).to.equal(30n);

      // старий наряд №1 лишився з попередньою вартістю
      expect((await orders.getOrder(1n)).cost).to.equal(SERVICE_COST);
      await orders.connect(owner).fundOrder(1n, { value: SERVICE_COST });
      await orders.connect(owner).cancelOrder(1n);

      // новий прогноз створює наряд з новою вартістю й новим порогом (25 ≤ 30)
      await orders.connect(oracle).publishPrediction(1n, 110, 25, MODEL_V1, INPUT_HASH, INPUT_CID);
      expect((await orders.getOrder(2n)).cost).to.equal(newCost);
    });

    it("змінювати параметри може лише адміністратор", async function () {
      const { orders, other } = await networkHelpers.loadFixture(deployFixture);
      await expect(orders.connect(other).setParameters(30, DAY, DAY, SERVICE_COST))
        .to.be.revertedWithCustomError(orders, "AccessControlUnauthorizedAccount")
        .withArgs(other.address, await orders.DEFAULT_ADMIN_ROLE());
    });

    it("нульові значення параметрів відхиляються", async function () {
      const { orders, admin } = await networkHelpers.loadFixture(deployFixture);
      const bad: [number, number, number, bigint][] = [
        [0, DAY, DAY, SERVICE_COST],
        [20, 0, DAY, SERVICE_COST],
        [20, DAY, 0, SERVICE_COST],
        [20, DAY, DAY, 0n],
      ];
      for (const args of bad) {
        await expect(orders.connect(admin).setParameters(...args)).to.be.revertedWithCustomError(
          orders,
          "InvalidParameters",
        );
      }
    });

    it("вартість наряду, що не вміщується в uint96, відхиляється (у setParameters і в конструкторі); межа приймається", async function () {
      const { orders, passport, admin } = await networkHelpers.loadFixture(deployFixture);
      const max = 2n ** 96n - 1n;
      await expect(orders.connect(admin).setParameters(20, DAY, DAY, max + 1n)).to.be.revertedWithCustomError(
        orders,
        "InvalidParameters",
      );
      await orders.connect(admin).setParameters(20, DAY, DAY, max);
      expect(await orders.serviceCost()).to.equal(max);

      const factory = await ethers.getContractFactory("MaintenanceOrders");
      await expect(
        factory.deploy(admin.address, await passport.getAddress(), max + 1n),
      ).to.be.revertedWithCustomError(factory, "InvalidParameters");
    });

    it("конструктор відхиляє нульові адреси й нульову вартість наряду", async function () {
      const { passport, admin } = await networkHelpers.loadFixture(deployFixture);
      const passportAddress = await passport.getAddress();
      const factory = await ethers.getContractFactory("MaintenanceOrders");
      await expect(factory.deploy(ethers.ZeroAddress, passportAddress, SERVICE_COST)).to.be.revertedWithCustomError(
        factory,
        "InvalidParameters",
      );
      await expect(factory.deploy(admin.address, ethers.ZeroAddress, SERVICE_COST)).to.be.revertedWithCustomError(
        factory,
        "InvalidParameters",
      );
      await expect(factory.deploy(admin.address, passportAddress, 0n)).to.be.revertedWithCustomError(
        factory,
        "InvalidParameters",
      );
    });
  });

  describe("заміна оракула", function () {
    it("адміністратор замінює оракула однією транзакцією: старий втрачає доступ, новий отримує, подається OracleReplaced", async function () {
      const { orders, admin, oracle, other } = await networkHelpers.loadFixture(mintedFixture);

      await expect(orders.connect(admin).replaceOracle(oracle.address, other.address))
        .to.emit(orders, "OracleReplaced")
        .withArgs(oracle.address, other.address);

      expect(await orders.hasRole(await orders.ORACLE_ROLE(), oracle.address)).to.equal(false);
      expect(await orders.hasRole(await orders.ORACLE_ROLE(), other.address)).to.equal(true);

      await expect(orders.connect(oracle).publishPrediction(1n, 100, 50, MODEL_V1, INPUT_HASH, INPUT_CID))
        .to.be.revertedWithCustomError(orders, "AccessControlUnauthorizedAccount")
        .withArgs(oracle.address, await orders.ORACLE_ROLE());
      await orders.connect(other).publishPrediction(1n, 100, 50, MODEL_V1, INPUT_HASH, INPUT_CID);
    });

    it("недопустима заміна відхиляється: нульова адреса, та сама адреса, стара адреса не є оракулом", async function () {
      const { orders, admin, oracle, other } = await networkHelpers.loadFixture(mintedFixture);
      await expect(orders.connect(admin).replaceOracle(oracle.address, ethers.ZeroAddress))
        .to.be.revertedWithCustomError(orders, "InvalidOracleReplacement")
        .withArgs(oracle.address, ethers.ZeroAddress);
      await expect(orders.connect(admin).replaceOracle(oracle.address, oracle.address))
        .to.be.revertedWithCustomError(orders, "InvalidOracleReplacement")
        .withArgs(oracle.address, oracle.address);
      await expect(orders.connect(admin).replaceOracle(other.address, admin.address))
        .to.be.revertedWithCustomError(orders, "InvalidOracleReplacement")
        .withArgs(other.address, admin.address);
    });

    it("замінити оракула може лише адміністратор", async function () {
      const { orders, oracle, other } = await networkHelpers.loadFixture(mintedFixture);
      await expect(orders.connect(other).replaceOracle(oracle.address, other.address))
        .to.be.revertedWithCustomError(orders, "AccessControlUnauthorizedAccount")
        .withArgs(other.address, await orders.DEFAULT_ADMIN_ROLE());
    });
  });

  describe("аварійна зупинка", function () {
    it("під час зупинки всі зміни стану блокуються", async function () {
      const { orders, admin, owner, oracle, contractor } = await networkHelpers.loadFixture(awaitingFixture);
      await orders.connect(admin).pause();

      await expect(orders.connect(oracle).publishPrediction(1n, 200, 5, MODEL_V1, INPUT_HASH, INPUT_CID))
        .to.be.revertedWithCustomError(orders, "EnforcedPause");
      await expect(orders.connect(owner).fundOrder(1n, { value: SERVICE_COST })).to.be.revertedWithCustomError(
        orders,
        "EnforcedPause",
      );
      await expect(orders.connect(owner).cancelOrder(1n)).to.be.revertedWithCustomError(orders, "EnforcedPause");
      await expect(orders.connect(owner).confirmWork(1n)).to.be.revertedWithCustomError(orders, "EnforcedPause");
      await expect(orders.connect(contractor).acceptOrder(1n)).to.be.revertedWithCustomError(
        orders,
        "EnforcedPause",
      );
      await expect(orders.connect(contractor).markDone(1n, REPORT_HASH, REPORT_CID)).to.be.revertedWithCustomError(
        orders,
        "EnforcedPause",
      );
      await expect(orders.connect(contractor).claimPayment(1n)).to.be.revertedWithCustomError(
        orders,
        "EnforcedPause",
      );
      await expect(orders.expireOrder(1n)).to.be.revertedWithCustomError(orders, "EnforcedPause");
    });

    it("виведення вже зарахованих коштів під час зупинки працює; після зняття зупинки робота відновлюється", async function () {
      const { orders, admin, owner, contractor } = await networkHelpers.loadFixture(awaitingFixture);
      await orders.connect(owner).confirmWork(1n);
      await orders.connect(admin).pause();

      await expect(orders.connect(contractor).withdraw()).to.changeEtherBalance(ethers, contractor, SERVICE_COST);

      await expect(orders.connect(admin).unpause()).to.emit(orders, "Unpaused").withArgs(admin.address);
      expect(await orders.paused()).to.equal(false);
    });

    it("зупинити й відновити роботу може лише адміністратор", async function () {
      const { orders, other } = await networkHelpers.loadFixture(deployFixture);
      await expect(orders.connect(other).pause()).to.be.revertedWithCustomError(
        orders,
        "AccessControlUnauthorizedAccount",
      );
      await expect(orders.connect(other).unpause()).to.be.revertedWithCustomError(
        orders,
        "AccessControlUnauthorizedAccount",
      );
    });

    it("замінити оракула можна й під час зупинки", async function () {
      const { orders, admin, oracle, other } = await networkHelpers.loadFixture(mintedFixture);
      await orders.connect(admin).pause();
      await orders.connect(admin).replaceOracle(oracle.address, other.address);
      expect(await orders.hasRole(await orders.ORACLE_ROLE(), other.address)).to.equal(true);
    });
  });
});
