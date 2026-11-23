import { expect } from "chai";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { auditFiles } from "../scripts/lib/audit.ts";
import type { Ctx } from "../scripts/lib/context.ts";
import { runMainScenario } from "../scripts/lib/scenario.ts";
import { LocalFileStore } from "../scripts/lib/storage.ts";
import { Recorder, attach, deployAll, registerParticipants } from "../scripts/lib/system.ts";
import {
  AgreementStatus,
  ClaimReason,
  DAY,
  FUNDING_PERIOD,
  INPUT_CID,
  INPUT_HASH,
  MODEL_V1,
  OrderState,
  PAYOUT,
  REPORT_CID,
  REPORT_HASH,
  SERIAL_1,
  DOC_CID,
  DOC_HASH,
  SERVICE_COST,
  TOLERANCE,
  agreementFixture,
  connection,
  deployFixture,
  ethers,
  mintedFixture,
  networkHelpers,
} from "./helpers/setup.ts";

// Інтеграційні тести: кілька контрактів разом, повний сценарій теми й наскрізні властивості системи.

/** Контекст, який очікують скрипти, але зібраний із підключення тестів. */
async function testContext(): Promise<Ctx> {
  const [admin, manufacturer, owner, contractor, oracle] = await ethers.getSigners();
  return { connection, ethers, networkName: "hardhat", ephemeral: true, admin, manufacturer, owner, contractor, oracle };
}

describe("головний сценарій: від випуску паспорта до гарантійної виплати", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "scenario-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("сценарій виконується повністю: наряд закрито, ремонт записано в паспорт, гарантійну виплату отримано", async () => {
    const ctx = await testContext();
    const deployment = await deployAll(ctx, { save: false });
    const c = await attach(ctx, deployment);
    await registerParticipants(ctx, c);
    const store = new LocalFileStore(dir);

    const result = await runMainScenario(ctx, c, store, new Recorder(), "SN-INT-1");

    // наряд закрито, підрядник отримав оплату, ремонт записано в паспорт
    expect((await c.orders.getOrder(result.orderId)).state).to.equal(OrderState.Closed);
    expect(await c.passport.repairCount(result.tokenId)).to.equal(1n);
    const repair = await c.passport.getRepair(result.tokenId, 0);
    expect(repair.orderId).to.equal(result.orderId);
    // агрегат позначено як такий, що вийшов з ладу; гарантію виплачено
    expect(await c.orders.isFailed(result.tokenId)).to.equal(true);
    expect((await c.warranty.getAgreement(result.tokenId)).status).to.equal(AgreementStatus.Paid);
    // усі кошти виведено: контракти порожні
    for (const contract of [c.orders, c.warranty]) {
      expect(await ethers.provider.getBalance(await contract.getAddress())).to.equal(0n);
    }
    // нічого не лишилось «зарахованим, але не виведеним»
    expect(await c.warranty.pendingWithdrawal(ctx.owner.address)).to.equal(0n);
    expect(await c.orders.pendingWithdrawal(ctx.contractor.address)).to.equal(0n);
  });

  it("файли зі сховища, на які посилаються хеші в ланцюгу, проходять перевірку, підмінені — ні", async () => {
    const ctx = await testContext();
    const c = await attach(ctx, await deployAll(ctx, { save: false }));
    await registerParticipants(ctx, c);
    const store = new LocalFileStore(dir);
    const result = await runMainScenario(ctx, c, store, new Recorder(), "SN-INT-2");

    const rows = await auditFiles(c, store, result.tokenId, result.orderId, result.files);
    expect(rows.map((row) => row.kind).sort()).to.deep.equal(["documentation", "prediction-input", "repair-report"]);
    for (const row of rows) {
      expect(row.genuine.ok, `${row.kind}: справжній файл`).to.equal(true);
      expect(row.tampered.ok, `${row.kind}: підмінений файл`).to.equal(false);
    }
  });

  it("повторне розгортання й призначення ролей безпечні: наявні ролі пропускаються", async () => {
    const ctx = await testContext();
    const c = await attach(ctx, await deployAll(ctx, { save: false }));
    await registerParticipants(ctx, c);
    await registerParticipants(ctx, c);
    expect(await c.orders.hasRole(await c.orders.ORACLE_ROLE(), ctx.oracle.address)).to.equal(true);
    expect(await c.passport.hasRole(await c.passport.ORDERS_ROLE(), await c.orders.getAddress())).to.equal(true);
    expect(await c.orders.hasRole(await c.orders.WARRANTY_ROLE(), await c.warranty.getAddress())).to.equal(true);
  });
});

describe("наскрізні властивості системи", () => {
  it("баланс контракту MaintenanceOrders дорівнює ескроу відкритих нарядів плюс зараховані до виведення суми", async () => {
    const { orders, owner, contractor, oracle } = await networkHelpers.loadFixture(mintedFixture);
    const ordersAddress = await orders.getAddress();
    const balance = () => ethers.provider.getBalance(ordersAddress);

    await orders.connect(oracle).publishPrediction(1n, 100, 15, MODEL_V1, INPUT_HASH, INPUT_CID);
    expect(await balance()).to.equal(0n); // наряд «Створено»: коштів ще немає

    await orders.connect(owner).fundOrder(1n, { value: SERVICE_COST });
    expect(await balance()).to.equal(SERVICE_COST); // ескроу

    await orders.connect(contractor).acceptOrder(1n);
    await orders.connect(contractor).markDone(1n, REPORT_HASH, REPORT_CID);
    expect(await balance()).to.equal(SERVICE_COST); // усе ще ескроу

    await orders.connect(owner).confirmWork(1n);
    // ескроу перейшло в «зараховано підряднику»: баланс незмінний
    expect(await balance()).to.equal(await orders.pendingWithdrawal(contractor.address));

    await orders.connect(contractor).withdraw();
    expect(await balance()).to.equal(0n);
  });

  it("власник не профінансував наряд: наряд прострочено, а за відмови депозит гарантії повертається виробнику", async () => {
    const { orders, warranty, manufacturer, oracle } = await networkHelpers.loadFixture(agreementFixture);

    await networkHelpers.time.increase(FUNDING_PERIOD + 1);
    await orders.expireOrder(1n);
    expect((await orders.getOrder(1n)).state).to.equal(OrderState.Expired);

    await expect(warranty.connect(oracle).recordFailure(1n, 105))
      .to.emit(warranty, "ClaimRejected")
      .withArgs(1n, manufacturer.address, PAYOUT, ClaimReason.OwnerIgnoredMaintenance);
    await expect(warranty.connect(manufacturer).withdraw()).to.changeEtherBalance(ethers, manufacturer, PAYOUT);
  });

  it("два ремонти одного агрегата записуються в історію паспорта в хронологічному порядку", async () => {
    const { passport, orders, owner, contractor, oracle } = await networkHelpers.loadFixture(mintedFixture);

    for (const [cycle, reportSeed] of [
      [100, "перший"],
      [200, "другий"],
    ] as const) {
      await orders.connect(oracle).publishPrediction(1n, cycle, 10, MODEL_V1, INPUT_HASH, INPUT_CID);
      const orderId = await orders.latestOrderId(1n);
      await orders.connect(owner).fundOrder(orderId, { value: SERVICE_COST });
      await orders.connect(contractor).acceptOrder(orderId);
      await orders
        .connect(contractor)
        .markDone(orderId, ethers.keccak256(ethers.toUtf8Bytes(reportSeed)), REPORT_CID);
      await orders.connect(owner).confirmWork(orderId);
      await networkHelpers.time.increase(DAY);
    }

    const repairs = await passport.getRepairs(1n);
    expect(repairs.map((r) => r.orderId)).to.deep.equal([1n, 2n]);
    expect(repairs[1].timestamp).to.be.greaterThan(repairs[0].timestamp);
    expect(await passport.repairCount(1n)).to.equal(2n);
  });

  it("передача паспорта між прогнозом і відмовою: гарантійну виплату отримує новий власник", async () => {
    const { passport, warranty, owner, other, oracle } = await networkHelpers.loadFixture(agreementFixture);
    // чинний прогноз: цикл 100 + 15 = 115; відмова на циклі 100 + 10 < 115 ⇒ виплата
    await passport.connect(owner).transferFrom(owner.address, other.address, 1n);

    await expect(warranty.connect(oracle).recordFailure(1n, 100))
      .to.emit(warranty, "ClaimPaid")
      .withArgs(1n, other.address, PAYOUT, ClaimReason.EarlierThanPrediction);
    expect(await warranty.pendingWithdrawal(other.address)).to.equal(PAYOUT);
    expect(await warranty.pendingWithdrawal(owner.address)).to.equal(0n);
  });

  it("новий власник паспорта фінансує наряд, а колишній власник — ні", async () => {
    const { passport, orders, owner, other, oracle } = await networkHelpers.loadFixture(mintedFixture);
    await orders.connect(oracle).publishPrediction(1n, 100, 15, MODEL_V1, INPUT_HASH, INPUT_CID);
    await passport.connect(owner).transferFrom(owner.address, other.address, 1n);

    await expect(orders.connect(owner).fundOrder(1n, { value: SERVICE_COST })).to.be.revertedWithCustomError(
      orders,
      "NotTokenOwner",
    );
    await expect(orders.connect(other).fundOrder(1n, { value: SERVICE_COST })).to.emit(orders, "OrderFunded");
  });
});

describe("аварійна зупинка всієї системи", () => {
  it("під час зупинки записи блокуються в усіх трьох контрактах, а виведення вже зарахованих коштів працює", async () => {
    const { passport, orders, warranty, admin, manufacturer, owner, contractor, oracle } =
      await networkHelpers.loadFixture(deployFixture);

    // стан до зупинки: паспорт, угода, закритий наряд із сумою до виведення
    await passport.connect(manufacturer).mintPassport(SERIAL_1, DOC_HASH, DOC_CID);
    await passport.connect(manufacturer).transferFrom(manufacturer.address, owner.address, 1n);
    await warranty.connect(manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT });
    await orders.connect(oracle).publishPrediction(1n, 100, 15, MODEL_V1, INPUT_HASH, INPUT_CID);
    await orders.connect(owner).fundOrder(1n, { value: SERVICE_COST });
    await orders.connect(contractor).acceptOrder(1n);
    await orders.connect(contractor).markDone(1n, REPORT_HASH, REPORT_CID);
    await orders.connect(owner).confirmWork(1n);

    await passport.connect(admin).pause();
    await orders.connect(admin).pause();
    await warranty.connect(admin).pause();

    await expect(
      passport.connect(manufacturer).mintPassport(ethers.id("SN-2"), DOC_HASH, DOC_CID),
    ).to.be.revertedWithCustomError(passport, "EnforcedPause");
    await expect(
      orders.connect(oracle).publishPrediction(1n, 200, 15, MODEL_V1, INPUT_HASH, INPUT_CID),
    ).to.be.revertedWithCustomError(orders, "EnforcedPause");
    await expect(warranty.connect(oracle).recordFailure(1n, 120)).to.be.revertedWithCustomError(
      warranty,
      "EnforcedPause",
    );
    await expect(
      warranty.connect(manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT }),
    ).to.be.revertedWithCustomError(warranty, "EnforcedPause");

    // зараховані кошти можна забрати
    await expect(orders.connect(contractor).withdraw()).to.changeEtherBalance(ethers, contractor, SERVICE_COST);

    await passport.connect(admin).unpause();
    await orders.connect(admin).unpause();
    await warranty.connect(admin).unpause();

    await expect(orders.connect(oracle).publishPrediction(1n, 200, 15, MODEL_V1, INPUT_HASH, INPUT_CID)).to.emit(
      orders,
      "PredictionPublished",
    );
  });
});

describe("заміна оракула в обох контрактах", () => {
  it("після заміни новий оракул публікує прогнози й фіксує відмови, старий втрачає доступ", async () => {
    const { orders, warranty, admin, oracle, other } = await networkHelpers.loadFixture(agreementFixture);

    await orders.connect(admin).replaceOracle(oracle.address, other.address);
    await warranty.connect(admin).replaceOracle(oracle.address, other.address);

    await expect(
      orders.connect(oracle).publishPrediction(1n, 110, 40, MODEL_V1, INPUT_HASH, INPUT_CID),
    ).to.be.revertedWithCustomError(orders, "AccessControlUnauthorizedAccount");
    await expect(warranty.connect(oracle).recordFailure(1n, 120)).to.be.revertedWithCustomError(
      warranty,
      "AccessControlUnauthorizedAccount",
    );

    await expect(orders.connect(other).publishPrediction(1n, 110, 40, MODEL_V1, INPUT_HASH, INPUT_CID)).to.emit(
      orders,
      "PredictionPublished",
    );
    await expect(warranty.connect(other).recordFailure(1n, 112)).to.emit(warranty, "FailureRecorded");
  });

  it("уже опубліковані прогнози й наряди після заміни оракула лишаються чинними", async () => {
    const { orders, admin, oracle, other } = await networkHelpers.loadFixture(agreementFixture);
    await orders.connect(admin).replaceOracle(oracle.address, other.address);
    const prediction = await orders.latestPrediction(1n);
    expect(prediction.exists).to.equal(true);
    expect(prediction.cycle).to.equal(100n);
    expect((await orders.getOrder(1n)).state).to.equal(OrderState.Created);
  });
});
