import {
  sha256,
  toUtf8Bytes,
  type ContractTransactionResponse,
  type Provider,
} from "ethers";
import { DEMO } from "./config.ts";
import type { Ctx } from "./context.ts";
import {
  saveDeployment,
  type ContractRecord,
  type Deployment,
} from "./deployments.ts";
import type { FileStore } from "./storage.ts";

/** Запис про одну транзакцію (для таблиць газу та вартості сценарію). */
export interface TxRecord {
  step: string;
  method: string;
  gasUsed: bigint;
  txHash: string;
}

/**
 * Публічні RPC-вузли стоять за балансувальником: наступний запит може потрапити на вузол, який ще не бачить
 * щойно підтверджений блок (тоді оцінка газу для залежної транзакції повертає revert). Тому після підтвердження
 * чекаємо, поки вузол дійде до блоку з транзакцією (до 30 с). У локальній мережі це миттєво.
 */
export async function waitForBlock(
  provider: Provider,
  blockNumber: number,
): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    if ((await provider.getBlockNumber()) >= blockNumber) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/** Збирає gasUsed і хеші транзакцій, дочікуючись підтвердження кожної. */
export class Recorder {
  readonly records: TxRecord[] = [];

  /** @param pauseMs пауза після кожної підтвердженої транзакції, мс (для публічних RPC; у тестах 0). */
  constructor(private readonly pauseMs = 0) {}

  async send(
    step: string,
    method: string,
    tx: Promise<ContractTransactionResponse>,
  ) {
    const response = await tx;
    const receipt = await response.wait();
    if (receipt === null)
      throw new Error(`Транзакцію «${step}» не підтверджено`);
    await waitForBlock(response.provider, receipt.blockNumber);
    // Додаткова пауза для публічних RPC: даємо всім вузлам за балансувальником наздогнати блок.
    if (this.pauseMs > 0)
      await new Promise((resolve) => setTimeout(resolve, this.pauseMs));
    this.records.push({
      step,
      method,
      gasUsed: receipt.gasUsed,
      txHash: response.hash,
    });
    return receipt;
  }
}

/**
 * Пауза між транзакціями для скриптів: у вбудованій мережі Hardhat не потрібна (0), у реальній береться зі змінної
 * середовища TX_PAUSE_MS (мс). Тести створюють Recorder без паузи, тому змінна на них не впливає.
 */
export function txPauseMs(ctx: Ctx): number {
  return ctx.ephemeral ? 0 : Number(process.env.TX_PAUSE_MS ?? 0);
}

async function record(deployable: {
  deploymentTransaction(): ContractTransactionResponse | null;
  waitForDeployment(): Promise<unknown>;
  getAddress(): Promise<string>;
}): Promise<ContractRecord> {
  await deployable.waitForDeployment();
  const tx = deployable.deploymentTransaction();
  const receipt = await tx?.wait();
  if (!tx || !receipt)
    throw new Error("Не вдалося отримати транзакцію розгортання");
  return {
    address: await deployable.getAddress(),
    txHash: tx.hash,
    blockNumber: receipt.blockNumber,
  };
}

/** Розгортає три контракти й налаштовує технічні ролі між ними (ORDERS_ROLE, WARRANTY_ROLE). */
export async function deployAll(
  ctx: Ctx,
  options: { save: boolean },
): Promise<Deployment> {
  const { ethers, admin, networkName } = ctx;

  const passport = await ethers.deployContract(
    "EquipmentPassport",
    [admin.address],
    admin,
  );
  const passportRecord = await record(passport);

  const orders = await ethers.deployContract(
    "MaintenanceOrders",
    [admin.address, passportRecord.address, DEMO.serviceCost],
    admin,
  );
  const ordersRecord = await record(orders);

  const warranty = await ethers.deployContract(
    "WarrantyAgreement",
    [admin.address, passportRecord.address, ordersRecord.address],
    admin,
  );
  const warrantyRecord = await record(warranty);

  // MaintenanceOrders записує ремонт у паспорт, WarrantyAgreement позначає відмову в MaintenanceOrders
  await (
    await passport.grantRole(await passport.ORDERS_ROLE(), ordersRecord.address)
  ).wait();
  await (
    await orders.grantRole(await orders.WARRANTY_ROLE(), warrantyRecord.address)
  ).wait();

  const network = await ethers.provider.getNetwork();
  const deployment: Deployment = {
    network: networkName,
    chainId: Number(network.chainId),
    deployedAt: new Date().toISOString(),
    admin: admin.address,
    serviceCost: DEMO.serviceCost.toString(),
    contracts: {
      EquipmentPassport: passportRecord,
      MaintenanceOrders: ordersRecord,
      WarrantyAgreement: warrantyRecord,
    },
  };
  if (options.save) await saveDeployment(deployment);
  return deployment;
}

/** Підключення до розгорнутих контрактів. */
export async function attach(ctx: Ctx, deployment: Deployment) {
  const { ethers, admin } = ctx;
  return {
    passport: await ethers.getContractAt(
      "EquipmentPassport",
      deployment.contracts.EquipmentPassport.address,
      admin,
    ),
    orders: await ethers.getContractAt(
      "MaintenanceOrders",
      deployment.contracts.MaintenanceOrders.address,
      admin,
    ),
    warranty: await ethers.getContractAt(
      "WarrantyAgreement",
      deployment.contracts.WarrantyAgreement.address,
      admin,
    ),
  };
}

export type Contracts = Awaited<ReturnType<typeof attach>>;

/** Адміністратор призначає ролі учасникам (FR-15). Повторний запуск безпечний: наявні ролі пропускаються. */
export async function registerParticipants(
  ctx: Ctx,
  c: Contracts,
): Promise<void> {
  const { manufacturer, contractor, oracle } = ctx;
  const grants: [
    Contracts["passport"] | Contracts["orders"] | Contracts["warranty"],
    string,
    string,
  ][] = [
    [c.passport, await c.passport.MANUFACTURER_ROLE(), manufacturer.address],
    [c.warranty, await c.warranty.MANUFACTURER_ROLE(), manufacturer.address],
    [c.orders, await c.orders.CONTRACTOR_ROLE(), contractor.address],
    [c.orders, await c.orders.ORACLE_ROLE(), oracle.address],
    [c.warranty, await c.warranty.ORACLE_ROLE(), oracle.address],
  ];
  for (const [contract, role, account] of grants) {
    if (!(await contract.hasRole(role, account))) {
      await (await contract.grantRole(role, account)).wait();
    }
  }
}

/** Файл у позаланцюговому сховищі, що відповідає хешу в ланцюгу. */
export interface StoredFile {
  kind: "documentation" | "prediction-input" | "repair-report";
  id: string;
  hash: string;
}

/** Виробник випускає паспорт (документація — у сховище, хеш — у контракт) і передає його власнику агрегата. */
export async function mintAndTransfer(
  ctx: Ctx,
  c: Contracts,
  store: FileStore,
  rec: Recorder,
  serialNumber: string,
): Promise<{ tokenId: bigint; doc: StoredFile }> {
  const { manufacturer, owner } = ctx;
  const file = toUtf8Bytes(`Технічна документація агрегата ${serialNumber}`);
  const docCid = await store.put(file);
  const docHash = sha256(file);

  const receipt = await rec.send(
    "Виробник випускає паспорт",
    "mintPassport",
    c.passport
      .connect(manufacturer)
      .mintPassport(sha256(toUtf8Bytes(serialNumber)), docHash, docCid),
  );
  const minted = receipt.logs
    .map((log) => c.passport.interface.parseLog(log))
    .find((parsed) => parsed?.name === "PassportMinted");
  if (!minted) throw new Error("У транзакції немає події PassportMinted");
  const tokenId = minted.args.tokenId as bigint;

  await rec.send(
    "Виробник передає паспорт власнику",
    "transferFrom",
    c.passport
      .connect(manufacturer)
      .transferFrom(manufacturer.address, owner.address, tokenId),
  );
  return { tokenId, doc: { kind: "documentation", id: docCid, hash: docHash } };
}
