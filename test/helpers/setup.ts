import { network } from "hardhat";
import { parseEther, sha256, toUtf8Bytes } from "ethers";

// Одне підключення до локальної мережі Hardhat на весь запуск тестів.
// Ізоляцію між тестами забезпечує networkHelpers.loadFixture (знімок стану мережі).
export const connection = await network.create();
export const { ethers, networkHelpers } = connection;

// ---------- Константи сценарію ----------
export const DAY = 24 * 60 * 60;
export const FUNDING_PERIOD = 3 * DAY; // за замовчуванням, таблиця 5.11
export const CONFIRM_PERIOD = 7 * DAY; // за замовчуванням, таблиця 5.11
export const THRESHOLD = 20n; // за замовчуванням, таблиця 5.11
export const SERVICE_COST = parseEther("0.01");
export const PAYOUT = parseEther("0.05");
export const TOLERANCE = 10;

/** SHA-256 тексту як bytes32 (так само хешуються файли в позаланцюговому сховищі). */
export const hashOf = (text: string): string => sha256(toUtf8Bytes(text));

export const SERIAL_1 = hashOf("SN-0001");
export const SERIAL_2 = hashOf("SN-0002");
export const DOC_HASH = hashOf("технічна документація");
export const DOC_CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
export const REPORT_HASH = hashOf("звіт про ремонт");
export const REPORT_CID = "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rk4qjxwlj7ae";
export const INPUT_HASH = hashOf("вхідні дані прогнозу");
export const INPUT_CID = "bafybeidv2d3sd7ik3l5w6yhq5eucnxqhd6v7fzwd5rb7a6pygc2vnsrrki";
export const MODEL_V1 = hashOf("model-v1");
export const MODEL_V2 = hashOf("model-v2");

/** Стани наряду (збігаються з enum OrderState у контракті). */
export const OrderState = {
  Created: 0n,
  Funded: 1n,
  InProgress: 2n,
  AwaitingConfirmation: 3n,
  Closed: 4n,
  Expired: 5n,
  Cancelled: 6n,
} as const;

/** Статуси гарантійної угоди (enum AgreementStatus). */
export const AgreementStatus = { None: 0n, Active: 1n, Paid: 2n, ClosedNoPayout: 3n } as const;

/** Причини результату гарантійної перевірки (enum ClaimReason, таблиця 5.12). */
export const ClaimReason = {
  NoPrediction: 0n,
  OwnerIgnoredMaintenance: 1n,
  ModelMismatch: 2n,
  EarlierThanPrediction: 3n,
  WithinTolerance: 4n,
} as const;

/** Розгортає три контракти й налаштовує ролі так само, як це робить scripts/deploy.ts. */
export async function deployFixture() {
  const [admin, manufacturer, owner, contractor, oracle, other] = await ethers.getSigners();

  const passport = await ethers.deployContract("EquipmentPassport", [admin.address]);
  const orders = await ethers.deployContract("MaintenanceOrders", [
    admin.address,
    await passport.getAddress(),
    SERVICE_COST,
  ]);
  const warranty = await ethers.deployContract("WarrantyAgreement", [
    admin.address,
    await passport.getAddress(),
    await orders.getAddress(),
  ]);

  // технічні ролі між контрактами
  await passport.grantRole(await passport.ORDERS_ROLE(), await orders.getAddress());
  await orders.grantRole(await orders.WARRANTY_ROLE(), await warranty.getAddress());
  // ролі учасників
  await passport.grantRole(await passport.MANUFACTURER_ROLE(), manufacturer.address);
  await warranty.grantRole(await warranty.MANUFACTURER_ROLE(), manufacturer.address);
  await orders.grantRole(await orders.CONTRACTOR_ROLE(), contractor.address);
  await orders.grantRole(await orders.ORACLE_ROLE(), oracle.address);
  await warranty.grantRole(await warranty.ORACLE_ROLE(), oracle.address);

  return { passport, orders, warranty, admin, manufacturer, owner, contractor, oracle, other };
}

/** Паспорт №1 випущено виробником і передано власнику. */
export async function mintedFixture() {
  const base = await deployFixture();
  const { passport, manufacturer, owner } = base;
  await passport.connect(manufacturer).mintPassport(SERIAL_1, DOC_HASH, DOC_CID);
  await passport.connect(manufacturer).transferFrom(manufacturer.address, owner.address, 1n);
  return base;
}

/** Є паспорт №1 (власник — owner) і наряд №1 у стані «Створено» (прогноз 15 циклів на циклі 100). */
export async function orderFixture() {
  const base = await mintedFixture();
  await base.orders.connect(base.oracle).publishPrediction(1n, 100, 15, MODEL_V1, INPUT_HASH, INPUT_CID);
  return base;
}

/** Наряд №1 профінансований. */
export async function fundedFixture() {
  const base = await orderFixture();
  await base.orders.connect(base.owner).fundOrder(1n, { value: SERVICE_COST });
  return base;
}

/** Наряд №1 прийнято підрядником («У роботі»). */
export async function inProgressFixture() {
  const base = await fundedFixture();
  await base.orders.connect(base.contractor).acceptOrder(1n);
  return base;
}

/** Підрядник позначив роботу виконаною («Очікує підтвердження»). */
export async function awaitingFixture() {
  const base = await inProgressFixture();
  await base.orders.connect(base.contractor).markDone(1n, REPORT_HASH, REPORT_CID);
  return base;
}

/** Час блока, у який потрапила транзакція. */
export async function blockTimeOf(tx: Promise<{ wait(): Promise<{ blockNumber: number } | null> }>): Promise<number> {
  const receipt = await (await tx).wait();
  const block = await ethers.provider.getBlock(receipt!.blockNumber);
  return block!.timestamp;
}

/** Паспорт №1, наряд №1 («Створено») і активна гарантійна угода (допуск 10 циклів, модель MODEL_V1). */
export async function agreementFixture() {
  const base = await orderFixture();
  await base.warranty.connect(base.manufacturer).createAgreement(1n, PAYOUT, TOLERANCE, MODEL_V1, { value: PAYOUT });
  return base;
}
