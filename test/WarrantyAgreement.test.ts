import { expect } from "chai";
import {
  AgreementStatus,
  ClaimReason,
  FUNDING_PERIOD,
  INPUT_CID,
  INPUT_HASH,
  MODEL_V1,
  MODEL_V2,
  PAYOUT,
  SERVICE_COST,
  TOLERANCE,
  agreementFixture,
  awaitingFixture,
  deployFixture,
  ethers,
  mintedFixture,
  networkHelpers,
  orderFixture,
} from "./helpers/setup.ts";

// У orderFixture чинний прогноз: цикл 100, залишок 15 → прогнозований цикл відмови 115.
// За допуску 10 виплата належить, якщо відмова настала на циклі < 115 − 10 = 105.

describe("WarrantyAgreement", function () {
  describe("створення угоди (FR-10)", function () {
    it("виробник-випускач створює угоду: депозит лежить на контракті, статус «активна», подається AgreementCreated", async function () {
      const { warranty, manufacturer } = await networkHelpers.loadFixture(mintedFixture);

      await expect(warranty.connect(manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT }))
        .to.emit(warranty, "AgreementCreated")
        .withArgs(1n, manufacturer.address, PAYOUT, TOLERANCE, MODEL_V1);

      const agreement = await warranty.getAgreement(1n);
      expect(agreement.manufacturer).to.equal(manufacturer.address);
      expect(agreement.payoutAmount).to.equal(PAYOUT);
      expect(agreement.toleranceCycles).to.equal(BigInt(TOLERANCE));
      expect(agreement.modelVersion).to.equal(MODEL_V1);
      expect(agreement.status).to.equal(AgreementStatus.Active);
      expect(await ethers.provider.getBalance(await warranty.getAddress())).to.equal(PAYOUT);
    });

    it("депозит, що не дорівнює сумі виплати, відхиляється", async function () {
      const { warranty, manufacturer } = await networkHelpers.loadFixture(mintedFixture);
      await expect(warranty.connect(manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT - 1n }))
        .to.be.revertedWithCustomError(warranty, "WrongDeposit")
        .withArgs(PAYOUT - 1n, PAYOUT);
    });

    it("нульова сума виплати відхиляється", async function () {
      const { warranty, manufacturer } = await networkHelpers.loadFixture(mintedFixture);
      await expect(
        warranty.connect(manufacturer).createAgreement(1n, 0n, TOLERANCE, MODEL_V1, { value: 0n }),
      ).to.be.revertedWithCustomError(warranty, "InvalidParameters");
    });

    it("створити угоду без ролі виробника не можна", async function () {
      const { warranty, other } = await networkHelpers.loadFixture(mintedFixture);
      await expect(warranty.connect(other).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT }))
        .to.be.revertedWithCustomError(warranty, "AccessControlUnauthorizedAccount")
        .withArgs(other.address, await warranty.MANUFACTURER_ROLE());
    });

    it("угоду створює лише той виробник, що випустив паспорт", async function () {
      const { warranty, other } = await networkHelpers.loadFixture(mintedFixture);
      await warranty.grantRole(await warranty.MANUFACTURER_ROLE(), other.address);
      await expect(warranty.connect(other).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT }))
        .to.be.revertedWithCustomError(warranty, "NotPassportIssuer")
        .withArgs(other.address, 1n);
    });

    it("для одного агрегата не більше однієї угоди; умови чинної угоди не змінюються", async function () {
      const { warranty, manufacturer } = await networkHelpers.loadFixture(agreementFixture);
      await expect(
        warranty.connect(manufacturer).createAgreement(1n, PAYOUT * 2n, 99, MODEL_V2, { value: PAYOUT * 2n }),
      )
        .to.be.revertedWithCustomError(warranty, "AgreementAlreadyExists")
        .withArgs(1n);

      const agreement = await warranty.getAgreement(1n);
      expect(agreement.payoutAmount).to.equal(PAYOUT);
      expect(agreement.toleranceCycles).to.equal(BigInt(TOLERANCE));
      expect(agreement.modelVersion).to.equal(MODEL_V1);
    });

    it("для неіснуючого паспорта угоду створити не можна", async function () {
      const { warranty, passport, manufacturer } = await networkHelpers.loadFixture(mintedFixture);
      await expect(warranty.connect(manufacturer).createAgreement(99n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT }))
        .to.be.revertedWithCustomError(passport, "ERC721NonexistentToken")
        .withArgs(99n);
    });

    it("після фіксації відмови угоду створити не можна", async function () {
      const { warranty, manufacturer, oracle } = await networkHelpers.loadFixture(mintedFixture);
      await warranty.connect(oracle).recordFailure(1n, 50);
      await expect(warranty.connect(manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT }))
        .to.be.revertedWithCustomError(warranty, "FailureAlreadyRecorded")
        .withArgs(1n);
    });

    it("конструктор відхиляє нульові адреси", async function () {
      const { passport, orders, admin } = await networkHelpers.loadFixture(deployFixture);
      const passportAddress = await passport.getAddress();
      const ordersAddress = await orders.getAddress();
      const factory = await ethers.getContractFactory("WarrantyAgreement");
      await expect(factory.deploy(ethers.ZeroAddress, passportAddress, ordersAddress)).to.be.revertedWithCustomError(
        factory,
        "InvalidParameters",
      );
      await expect(factory.deploy(admin.address, ethers.ZeroAddress, ordersAddress)).to.be.revertedWithCustomError(
        factory,
        "InvalidParameters",
      );
      await expect(factory.deploy(admin.address, passportAddress, ethers.ZeroAddress)).to.be.revertedWithCustomError(
        factory,
        "InvalidParameters",
      );
    });
  });

  describe("фіксація відмови (FR-11)", function () {
    it("лише оракул може зафіксувати відмову", async function () {
      const { warranty, other } = await networkHelpers.loadFixture(agreementFixture);
      await expect(warranty.connect(other).recordFailure(1n, 104))
        .to.be.revertedWithCustomError(warranty, "AccessControlUnauthorizedAccount")
        .withArgs(other.address, await warranty.ORACLE_ROLE());
    });

    it("відмову можна зафіксувати один раз; номер циклу зберігається", async function () {
      const { warranty, oracle } = await networkHelpers.loadFixture(agreementFixture);
      await expect(warranty.connect(oracle).recordFailure(1n, 104))
        .to.emit(warranty, "FailureRecorded")
        .withArgs(1n, 104);

      const [recorded, cycle] = await warranty.failureOf(1n);
      expect(recorded).to.equal(true);
      expect(cycle).to.equal(104n);

      await expect(warranty.connect(oracle).recordFailure(1n, 105))
        .to.be.revertedWithCustomError(warranty, "FailureAlreadyRecorded")
        .withArgs(1n);
    });

    it("цикл відмови менший за цикл чинного прогнозу відхиляється, рівний — приймається", async function () {
      const first = await networkHelpers.loadFixture(agreementFixture);
      await expect(first.warranty.connect(first.oracle).recordFailure(1n, 99))
        .to.be.revertedWithCustomError(first.warranty, "FailureBeforeLastPrediction")
        .withArgs(1n, 100, 99);

      await first.warranty.connect(first.oracle).recordFailure(1n, 100);
      expect((await first.warranty.failureOf(1n)).cycle).to.equal(100n);
    });

    it("для неіснуючого паспорта відмову зафіксувати не можна", async function () {
      const { warranty, passport, oracle } = await networkHelpers.loadFixture(deployFixture);
      await expect(warranty.connect(oracle).recordFailure(1n, 10))
        .to.be.revertedWithCustomError(passport, "ERC721NonexistentToken")
        .withArgs(1n);
    });

    it("без угоди відмова лише фіксується: агрегат позначено у MaintenanceOrders, виплат немає", async function () {
      const { warranty, orders, oracle } = await networkHelpers.loadFixture(orderFixture);
      const tx = warranty.connect(oracle).recordFailure(1n, 110);
      await expect(tx).to.emit(warranty, "FailureRecorded").withArgs(1n, 110);
      await expect(tx).to.emit(orders, "AggregateMarkedFailed").withArgs(1n);
      await expect(tx).to.not.emit(warranty, "ClaimPaid");
      await expect(tx).to.not.emit(warranty, "ClaimRejected");
      expect(await orders.isFailed(1n)).to.equal(true);
    });
  });

  describe("правила визначення виплати (таблиця 5.12, FR-12)", function () {
    it("правило 1: прогнозів не було — виплати немає, депозит зараховано виробнику (NoPrediction)", async function () {
      const { warranty, manufacturer, oracle } = await networkHelpers.loadFixture(mintedFixture);
      await warranty.connect(manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT });

      await expect(warranty.connect(oracle).recordFailure(1n, 5))
        .to.emit(warranty, "ClaimRejected")
        .withArgs(1n, manufacturer.address, PAYOUT, ClaimReason.NoPrediction);
      expect((await warranty.getAgreement(1n)).status).to.equal(AgreementStatus.ClosedNoPayout);
      expect(await warranty.pendingWithdrawal(manufacturer.address)).to.equal(PAYOUT);
    });

    it("правило 2: наряд прострочено — виплати немає навіть за іншої версії моделі (OwnerIgnoredMaintenance)", async function () {
      const { warranty, orders, manufacturer, oracle } = await networkHelpers.loadFixture(orderFixture);
      await warranty.connect(manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V2, { value: PAYOUT });
      await networkHelpers.time.increase(FUNDING_PERIOD + 1);
      await orders.expireOrder(1n);

      await expect(warranty.connect(oracle).recordFailure(1n, 100))
        .to.emit(warranty, "ClaimRejected")
        .withArgs(1n, manufacturer.address, PAYOUT, ClaimReason.OwnerIgnoredMaintenance);
    });

    it("правило 2: наряд скасовано — виплати немає (OwnerIgnoredMaintenance)", async function () {
      const { warranty, orders, owner, manufacturer, oracle } = await networkHelpers.loadFixture(agreementFixture);
      await orders.connect(owner).fundOrder(1n, { value: SERVICE_COST });
      await orders.connect(owner).cancelOrder(1n);

      await expect(warranty.connect(oracle).recordFailure(1n, 100))
        .to.emit(warranty, "ClaimRejected")
        .withArgs(1n, manufacturer.address, PAYOUT, ClaimReason.OwnerIgnoredMaintenance);
    });

    it("правило 2: наряд залишився «Створено» після строку фінансування — виплати немає", async function () {
      const { warranty, manufacturer, oracle } = await networkHelpers.loadFixture(agreementFixture);
      await networkHelpers.time.increase(FUNDING_PERIOD + 1);

      await expect(warranty.connect(oracle).recordFailure(1n, 100))
        .to.emit(warranty, "ClaimRejected")
        .withArgs(1n, manufacturer.address, PAYOUT, ClaimReason.OwnerIgnoredMaintenance);
    });

    it("правило 3: версія моделі прогнозу відрізняється від версії в угоді — виплата власнику (ModelMismatch)", async function () {
      const { warranty, orders, owner, manufacturer, oracle } = await networkHelpers.loadFixture(orderFixture);
      await warranty.connect(manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V2, { value: PAYOUT });
      await orders.connect(owner).fundOrder(1n, { value: SERVICE_COST });

      // відмова пізно (цикл 200), але прогноз зроблено не тією моделлю
      await expect(warranty.connect(oracle).recordFailure(1n, 200))
        .to.emit(warranty, "ClaimPaid")
        .withArgs(1n, owner.address, PAYOUT, ClaimReason.ModelMismatch);
      expect((await warranty.getAgreement(1n)).status).to.equal(AgreementStatus.Paid);
    });

    it("правило 4: відмова раніше за прогнозований цикл мінус допуск — виплата поточному власнику (EarlierThanPrediction)", async function () {
      const { warranty, passport, owner, other, oracle } = await networkHelpers.loadFixture(agreementFixture);
      // паспорт змінив власника до відмови — виплата належить поточному власнику
      await passport.connect(owner).transferFrom(owner.address, other.address, 1n);

      await expect(warranty.connect(oracle).recordFailure(1n, 104))
        .to.emit(warranty, "ClaimPaid")
        .withArgs(1n, other.address, PAYOUT, ClaimReason.EarlierThanPrediction);
      expect(await warranty.pendingWithdrawal(other.address)).to.equal(PAYOUT);
      expect(await warranty.pendingWithdrawal(owner.address)).to.equal(0n);
    });

    it("правило 5: відмова на межі допуску (цикл 105) — виплати немає, депозит виробнику (WithinTolerance)", async function () {
      const { warranty, manufacturer, oracle } = await networkHelpers.loadFixture(agreementFixture);
      await expect(warranty.connect(oracle).recordFailure(1n, 105))
        .to.emit(warranty, "ClaimRejected")
        .withArgs(1n, manufacturer.address, PAYOUT, ClaimReason.WithinTolerance);
      expect(await warranty.pendingWithdrawal(manufacturer.address)).to.equal(PAYOUT);
    });

    it("правило 5: відмова пізніше за прогноз — виплати немає (WithinTolerance)", async function () {
      const { warranty, manufacturer, oracle } = await networkHelpers.loadFixture(agreementFixture);
      await expect(warranty.connect(oracle).recordFailure(1n, 150))
        .to.emit(warranty, "ClaimRejected")
        .withArgs(1n, manufacturer.address, PAYOUT, ClaimReason.WithinTolerance);
    });

    it("закритий (виконаний) наряд не вважається проігнорованим — виплата можлива", async function () {
      const { warranty, orders, owner, manufacturer, oracle } = await networkHelpers.loadFixture(awaitingFixture);
      await orders.connect(owner).confirmWork(1n);
      await warranty.connect(manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT });

      await expect(warranty.connect(oracle).recordFailure(1n, 104))
        .to.emit(warranty, "ClaimPaid")
        .withArgs(1n, owner.address, PAYOUT, ClaimReason.EarlierThanPrediction);
    });

    it("якщо наряд не створювався (прогноз вище порогу), виплата визначається за циклами", async function () {
      const { warranty, orders, owner, manufacturer, oracle } = await networkHelpers.loadFixture(mintedFixture);
      await orders.connect(oracle).publishPrediction(1n, 100, 50, MODEL_V1, INPUT_HASH, INPUT_CID);
      await warranty.connect(manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT });

      // прогнозований цикл відмови 150, допуск 10 → виплата за відмови до циклу 140
      await expect(warranty.connect(oracle).recordFailure(1n, 139))
        .to.emit(warranty, "ClaimPaid")
        .withArgs(1n, owner.address, PAYOUT, ClaimReason.EarlierThanPrediction);
    });

    it("допуск, більший за прогнозований цикл відмови, не призводить до помилки обчислення", async function () {
      const { warranty, orders, manufacturer, oracle } = await networkHelpers.loadFixture(mintedFixture);
      await orders.connect(oracle).publishPrediction(1n, 10, 5, MODEL_V1, INPUT_HASH, INPUT_CID);
      await warranty.connect(manufacturer).createAgreement(1n, PAYOUT, 1000, MODEL_V1, { value: PAYOUT });
      await expect(warranty.connect(oracle).recordFailure(1n, 12))
        .to.emit(warranty, "ClaimRejected")
        .withArgs(1n, manufacturer.address, PAYOUT, ClaimReason.WithinTolerance);
    });

    it("після виплати повторна виплата й нова угода неможливі", async function () {
      const { warranty, manufacturer, oracle } = await networkHelpers.loadFixture(agreementFixture);
      await warranty.connect(oracle).recordFailure(1n, 104);

      await expect(warranty.connect(oracle).recordFailure(1n, 104))
        .to.be.revertedWithCustomError(warranty, "FailureAlreadyRecorded")
        .withArgs(1n);
      await expect(warranty.connect(manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT }))
        .to.be.revertedWithCustomError(warranty, "AgreementAlreadyExists")
        .withArgs(1n);
    });
  });

  describe("виведення коштів", function () {
    it("власник забирає гарантійну виплату, подається Withdrawn", async function () {
      const { warranty, owner, oracle } = await networkHelpers.loadFixture(agreementFixture);
      await warranty.connect(oracle).recordFailure(1n, 104);

      const tx = warranty.connect(owner).withdraw();
      await expect(tx).to.emit(warranty, "Withdrawn").withArgs(owner.address, PAYOUT);
      await expect(tx).to.changeEtherBalance(ethers, owner, PAYOUT);
      expect(await ethers.provider.getBalance(await warranty.getAddress())).to.equal(0n);
    });

    it("виробник забирає депозит, якщо виплати немає", async function () {
      const { warranty, manufacturer, oracle } = await networkHelpers.loadFixture(agreementFixture);
      await warranty.connect(oracle).recordFailure(1n, 150);
      await expect(warranty.connect(manufacturer).withdraw()).to.changeEtherBalance(ethers, manufacturer, PAYOUT);
    });

    it("виведення за відсутності зарахованої суми відхиляється", async function () {
      const { warranty, other } = await networkHelpers.loadFixture(deployFixture);
      await expect(warranty.connect(other).withdraw())
        .to.be.revertedWithCustomError(warranty, "NothingToWithdraw")
        .withArgs(other.address);
    });
  });

  describe("заміна оракула й аварійна зупинка", function () {
    it("адміністратор замінює оракула: старий втрачає доступ, новий отримує, подається OracleReplaced", async function () {
      const { warranty, admin, oracle, other } = await networkHelpers.loadFixture(agreementFixture);
      await expect(warranty.connect(admin).replaceOracle(oracle.address, other.address))
        .to.emit(warranty, "OracleReplaced")
        .withArgs(oracle.address, other.address);

      await expect(warranty.connect(oracle).recordFailure(1n, 104))
        .to.be.revertedWithCustomError(warranty, "AccessControlUnauthorizedAccount")
        .withArgs(oracle.address, await warranty.ORACLE_ROLE());
      await warranty.connect(other).recordFailure(1n, 104);
    });

    it("недопустима заміна оракула відхиляється; замінювати може лише адміністратор", async function () {
      const { warranty, admin, oracle, other } = await networkHelpers.loadFixture(deployFixture);
      await expect(warranty.connect(admin).replaceOracle(oracle.address, ethers.ZeroAddress))
        .to.be.revertedWithCustomError(warranty, "InvalidOracleReplacement")
        .withArgs(oracle.address, ethers.ZeroAddress);
      await expect(warranty.connect(admin).replaceOracle(other.address, admin.address))
        .to.be.revertedWithCustomError(warranty, "InvalidOracleReplacement")
        .withArgs(other.address, admin.address);
      await expect(warranty.connect(other).replaceOracle(oracle.address, other.address))
        .to.be.revertedWithCustomError(warranty, "AccessControlUnauthorizedAccount");
    });

    it("під час зупинки створення угод і фіксація відмов блокуються, а виведення працює", async function () {
      const { warranty, admin, owner, manufacturer, oracle } = await networkHelpers.loadFixture(agreementFixture);
      await warranty.connect(oracle).recordFailure(1n, 104);
      await warranty.connect(admin).pause();

      await expect(warranty.connect(manufacturer).createAgreement(2n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT }))
        .to.be.revertedWithCustomError(warranty, "EnforcedPause");
      await expect(warranty.connect(oracle).recordFailure(2n, 1)).to.be.revertedWithCustomError(
        warranty,
        "EnforcedPause",
      );
      await expect(warranty.connect(owner).withdraw()).to.changeEtherBalance(ethers, owner, PAYOUT);

      await warranty.connect(admin).unpause();
      expect(await warranty.paused()).to.equal(false);
    });

    it("зупинити й відновити роботу може лише адміністратор", async function () {
      const { warranty, other } = await networkHelpers.loadFixture(deployFixture);
      await expect(warranty.connect(other).pause()).to.be.revertedWithCustomError(
        warranty,
        "AccessControlUnauthorizedAccount",
      );
      await expect(warranty.connect(other).unpause()).to.be.revertedWithCustomError(
        warranty,
        "AccessControlUnauthorizedAccount",
      );
    });
  });
});
