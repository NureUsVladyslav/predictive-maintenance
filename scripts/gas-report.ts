import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { formatEther, parseUnits, sha256, toUtf8Bytes, type ContractTransactionResponse } from "ethers";
import { DEMO } from "./lib/config.ts";
import { connectNetwork } from "./lib/context.ts";
import { runMainScenario } from "./lib/scenario.ts";
import { LocalFileStore } from "./lib/storage.ts";
import { STUB_MODEL_VERSION } from "./lib/oracleStub.ts";
import { Recorder, attach, deployAll, registerParticipants } from "./lib/system.ts";

// Вимірювання газу всіх функцій, що змінюють стан (ЛР 2, крок 7), і вартості головного сценарію.
//   GAS_LABEL=after GAS_PRICE_NORMAL_GWEI=… GAS_PRICE_HIGH_GWEI=… ETH_USD=… npx hardhat run scripts/gas-report.ts
// Працює лише у вбудованій мережі Hardhat: кожна функція виконується в зафіксованому, повторюваному стані.
// GAS_LABEL (before | after) визначає ім'я файлу reports/gas-<label>.json.
const ctx = await connectNetwork();
if (!ctx.ephemeral) throw new Error("gas-report.ts запускається у вбудованій мережі Hardhat (без --network)");

const { ethers, admin, manufacturer, owner, contractor, oracle } = ctx;
const { time } = ctx.connection.networkHelpers;
const label = process.env.GAS_LABEL ?? "after";
const [, , , , , other] = await ethers.getSigners();

interface Row {
  contract: string;
  function: string;
  scenario: string;
  gas: number;
}
const rows: Row[] = [];

async function measure(
  contract: string,
  fn: string,
  scenario: string,
  tx: Promise<ContractTransactionResponse>,
): Promise<void> {
  const receipt = await (await tx).wait();
  if (!receipt) throw new Error(`Не підтверджено ${contract}.${fn}`);
  rows.push({ contract, function: fn, scenario, gas: Number(receipt.gasUsed) });
}

// ---------- розгортання ----------
const deployment = await deployAll(ctx, { save: false });
for (const [name, record] of Object.entries(deployment.contracts)) {
  const receipt = await ethers.provider.getTransactionReceipt(record.txHash);
  rows.push({ contract: name, function: "розгортання", scenario: "constructor", gas: Number(receipt!.gasUsed) });
}
const c = await attach(ctx, deployment);
const store = new LocalFileStore("offchain-storage-gas");
const hash = (s: string) => sha256(toUtf8Bytes(s));
const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const payout = DEMO.payoutAmount;
const cost = DEMO.serviceCost;

// ---------- ролі ----------
await measure(
  "EquipmentPassport",
  "grantRole",
  "призначення ролі",
  c.passport.grantRole(await c.passport.MANUFACTURER_ROLE(), manufacturer.address),
);
await measure(
  "EquipmentPassport",
  "revokeRole",
  "відкликання ролі",
  c.passport.revokeRole(await c.passport.MANUFACTURER_ROLE(), manufacturer.address),
);
await registerParticipants(ctx, c);

// ---------- EquipmentPassport ----------
await measure(
  "EquipmentPassport",
  "mintPassport",
  "перший випуск",
  c.passport.connect(manufacturer).mintPassport(hash("SN-1"), hash("doc-1"), cid),
);
await c.passport.connect(manufacturer).mintPassport(hash("SN-2"), hash("doc-2"), cid);
await c.passport.connect(manufacturer).mintPassport(hash("SN-3"), hash("doc-3"), cid);
await c.passport.connect(manufacturer).mintPassport(hash("SN-4"), hash("doc-4"), cid);
await measure("EquipmentPassport", "approve", "дозвіл на токен", c.passport.connect(manufacturer).approve(other.address, 1n));
await measure(
  "EquipmentPassport",
  "setApprovalForAll",
  "дозвіл оператору",
  c.passport.connect(manufacturer).setApprovalForAll(other.address, true),
);
await measure(
  "EquipmentPassport",
  "transferFrom",
  "передача власнику",
  c.passport.connect(manufacturer).transferFrom(manufacturer.address, owner.address, 1n),
);
await measure(
  "EquipmentPassport",
  "safeTransferFrom",
  "передача власнику",
  c.passport
    .connect(manufacturer)
    ["safeTransferFrom(address,address,uint256)"](manufacturer.address, owner.address, 3n),
);
await c.passport.connect(manufacturer).transferFrom(manufacturer.address, owner.address, 2n);
// addRepairRecord викликає контракт MaintenanceOrders; для прямого вимірювання роль тимчасово отримує акаунт other
await c.passport.grantRole(await c.passport.ORDERS_ROLE(), other.address);
await measure(
  "EquipmentPassport",
  "addRepairRecord",
  "перший запис в історії",
  c.passport.connect(other).addRepairRecord(4n, 99n, hash("report-x")),
);
await c.passport.revokeRole(await c.passport.ORDERS_ROLE(), other.address);

// ---------- WarrantyAgreement: угода ----------
await measure(
  "WarrantyAgreement",
  "createAgreement",
  "створення угоди з депозитом",
  c.warranty.connect(manufacturer).createAgreement(1n, payout, DEMO.toleranceCycles, STUB_MODEL_VERSION, { value: payout }),
);
await c.warranty.connect(manufacturer).createAgreement(2n, payout, DEMO.toleranceCycles, STUB_MODEL_VERSION, { value: payout });

// ---------- MaintenanceOrders: прогнози ----------
const predict = (token: bigint, cycle: number, remaining: number) =>
  c.orders.connect(oracle).publishPrediction(token, cycle, remaining, STUB_MODEL_VERSION, hash(`in-${token}-${cycle}`), cid);

await measure("MaintenanceOrders", "publishPrediction", "перший прогноз агрегата, з створенням першого наряду", predict(3n, 100, 10)); // наряд №1 (токен 3)

// наряд №1 прострочується раніше за наряд №2: між їх створенням минає 2 доби, строк фінансування — 3 доби
await time.increase(2 * 24 * 60 * 60);
await measure("MaintenanceOrders", "publishPrediction", "перший прогноз агрегата, без наряду", predict(1n, 50, 70));
await measure("MaintenanceOrders", "publishPrediction", "наступний прогноз, без наряду", predict(1n, 100, 35));
await measure("MaintenanceOrders", "publishPrediction", "наступний прогноз, з створенням наряду", predict(1n, 130, 18)); // наряд №2 (токен 1)

// ---------- наряд №1 (токен 3): прострочення ----------
await time.increase(24 * 60 * 60 + 60);
await measure("MaintenanceOrders", "expireOrder", "строк фінансування минув", c.orders.expireOrder(1n));

// ---------- наряд №2 (токен 1): повний шлях ----------
await measure("MaintenanceOrders", "fundOrder", "внесення оплати", c.orders.connect(owner).fundOrder(2n, { value: cost }));
await measure("MaintenanceOrders", "acceptOrder", "прийняття підрядником", c.orders.connect(contractor).acceptOrder(2n));
await measure(
  "MaintenanceOrders",
  "markDone",
  "здача роботи",
  c.orders.connect(contractor).markDone(2n, hash("report-2"), cid),
);
await measure("MaintenanceOrders", "confirmWork", "підтвердження власником", c.orders.connect(owner).confirmWork(2n));
await measure("MaintenanceOrders", "withdraw", "виведення оплати підрядником", c.orders.connect(contractor).withdraw());

// ---------- наряд №3 (токен 1): скасування ----------
await c.orders.connect(oracle).publishPrediction(1n, 140, 10, STUB_MODEL_VERSION, hash("in-1-140"), cid);
await c.orders.connect(owner).fundOrder(3n, { value: cost });
await measure("MaintenanceOrders", "cancelOrder", "скасування профінансованого наряду", c.orders.connect(owner).cancelOrder(3n));
await measure("MaintenanceOrders", "withdraw", "виведення повернення власником", c.orders.connect(owner).withdraw());

// ---------- наряд №4 (токен 1): автоматичне підтвердження ----------
await c.orders.connect(oracle).publishPrediction(1n, 150, 8, STUB_MODEL_VERSION, hash("in-1-150"), cid);
await c.orders.connect(owner).fundOrder(4n, { value: cost });
await c.orders.connect(contractor).acceptOrder(4n);
await c.orders.connect(contractor).markDone(4n, hash("report-4"), cid);
await time.increase(7 * 24 * 60 * 60 + 1);
await measure("MaintenanceOrders", "claimPayment", "підрядник сам після строку", c.orders.connect(contractor).claimPayment(4n));

// ---------- відмови ----------
await c.orders.grantRole(await c.orders.WARRANTY_ROLE(), other.address);
await measure("MaintenanceOrders", "markFailed", "пряме позначення відмови", c.orders.connect(other).markFailed(4n));
await c.orders.revokeRole(await c.orders.WARRANTY_ROLE(), other.address);
// токен 2 має угоду й прогноз без наряду: прогнозований цикл відмови 100 + 35 = 135, відмова на циклі 120 (120 + 10 < 135) ⇒ виплата
await c.orders.connect(oracle).publishPrediction(2n, 100, 35, STUB_MODEL_VERSION, hash("in-2-100"), cid);
await measure("WarrantyAgreement", "recordFailure", "з гарантійною виплатою", c.warranty.connect(oracle).recordFailure(2n, 120));
await measure("WarrantyAgreement", "recordFailure", "без угоди", c.warranty.connect(oracle).recordFailure(3n, 120));
await measure("WarrantyAgreement", "withdraw", "виведення виплати власником", c.warranty.connect(owner).withdraw());

// ---------- адміністрування ----------
await measure(
  "MaintenanceOrders",
  "setParameters",
  "зміна параметрів",
  c.orders.connect(admin).setParameters(25, 2 * 24 * 60 * 60, 5 * 24 * 60 * 60, cost * 2n),
);
await measure("MaintenanceOrders", "replaceOracle", "заміна оракула", c.orders.connect(admin).replaceOracle(oracle.address, other.address));
await measure("WarrantyAgreement", "replaceOracle", "заміна оракула", c.warranty.connect(admin).replaceOracle(oracle.address, other.address));
for (const [name, contract] of [
  ["EquipmentPassport", c.passport],
  ["MaintenanceOrders", c.orders],
  ["WarrantyAgreement", c.warranty],
] as const) {
  await measure(name, "pause", "аварійна зупинка", contract.connect(admin).pause());
  await measure(name, "unpause", "зняття зупинки", contract.connect(admin).unpause());
}

// ---------- головний сценарій (свіже розгортання) ----------
const fresh = await attach(ctx, await deployAll(ctx, { save: false }));
await registerParticipants(ctx, fresh);
const rec = new Recorder();
await runMainScenario(ctx, fresh, store, rec, `SN-GAS-${label}`);
const scenarioGas = rec.records.reduce((sum, r) => sum + r.gasUsed, 0n);

// ---------- результат ----------
const deployGas = rows.filter((r) => r.function === "розгортання").reduce((sum, r) => sum + r.gas, 0);
const nfr2 = rows
  .filter((r) => r.function !== "розгортання")
  .map((r) => ({ ...r, limit: r.function === "mintPassport" ? 300_000 : 200_000 }))
  .map((r) => ({ ...r, ok: r.gas <= r.limit }));

console.log(`\nГаз (${label}):`);
for (const r of rows) {
  console.log(`  ${r.contract.padEnd(19)}${r.function.padEnd(18)}${String(r.gas).padStart(9)}  ${r.scenario}`);
}
console.log(`\nГаз головного сценарію (${rec.records.length} транзакцій, без розгортання): ${scenarioGas}`);
console.log(`Газ розгортання трьох контрактів: ${deployGas}`);
const violations = nfr2.filter((r) => !r.ok);
console.log(
  violations.length === 0
    ? "NFR-2: усі функції запису вкладаються в ліміт (випуск паспорта ≤ 300 000, інші ≤ 200 000)."
    : `NFR-2 порушено: ${violations.map((v) => `${v.function} (${v.scenario}) = ${v.gas}`).join("; ")}`,
);

// ---------- вартість сценарію ----------
const normal = process.env.GAS_PRICE_NORMAL_GWEI;
const high = process.env.GAS_PRICE_HIGH_GWEI;
const ethUsd = process.env.ETH_USD;
let costs: unknown = null;
if (normal && high && ethUsd) {
  const price = (gwei: string) => {
    const wei = parseUnits(gwei, "gwei") * scenarioGas;
    const eth = Number(formatEther(wei));
    return { gasPriceGwei: gwei, eth, usd: eth * Number(ethUsd) };
  };
  costs = { scenarioGas: scenarioGas.toString(), ethUsd: Number(ethUsd), normal: price(normal), high: price(high) };
  console.log("\nВартість головного сценарію:");
  console.log(JSON.stringify(costs, null, 2));
} else {
  console.log("\nВартість у ETH і доларах не розраховано: задайте GAS_PRICE_NORMAL_GWEI, GAS_PRICE_HIGH_GWEI і ETH_USD.");
}

const out = path.resolve("reports", `gas-${label}.json`);
await mkdir(path.dirname(out), { recursive: true });
await writeFile(
  out,
  JSON.stringify({ label, rows, deployGas, scenarioGas: scenarioGas.toString(), scenarioTransactions: rec.records.length, costs }, null, 2) + "\n",
);
console.log(`\nЗбережено ${path.relative(process.cwd(), out)}`);
