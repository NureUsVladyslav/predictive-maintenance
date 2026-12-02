import { sha256, toUtf8Bytes } from "ethers";
import { connectNetwork } from "../../scripts/lib/context.ts";
import { STUB_MODEL_VERSION } from "../../scripts/lib/oracleStub.ts";
import { runMainScenario } from "../../scripts/lib/scenario.ts";
import { createStore } from "../../scripts/lib/storage.ts";
import { mintAndTransfer, txPauseMs } from "../../scripts/lib/system.ts";
import { TimedRecorder, getSystem, inFlight, retryOnInFlight } from "./lib/system.ts";
import { envInt, nowMs, outDir, writeJson } from "./lib/util.ts";

// Експеримент 1. Затримка підтвердження транзакцій (ЛР 4, крок 2; NFR-1).
//
// Гіпотеза (локальна мережа): час підтвердження визначається лише обробкою запиту вузлом і виконанням EVM, тому на
//   автоматичному вузлі він складає одиниці-десятки мілісекунд і майже не залежить від виду операції.
// Гіпотеза (Sepolia): час визначається слотом блока (12 с), тому медіана не перевищує 15 с, а 95-й процентиль — 60 с (NFR-1).
// Що вимірюється: від початку виклику до отримання квитанції; окремо — до прийняття транзакції вузлом і очікування блока.
// Частина A: LB4_OPS послідовних publishPrediction (однакова операція, за замовчуванням 50 локально й 100 у Sepolia).
// Частина B: LB4_RUNS повних проходжень головного сценарію (13 транзакцій кожне; за замовчуванням 10 локально й 3 у Sepolia).
// Успіх: у Sepolia медіана ≤ 15 с і p95 ≤ 60 с; локально — лише опис (мережа не відображає консенсусу).
//
//   Локально:  npx hardhat run lb4/scripts/exp01_latency.ts --network localhost
//   Sepolia:   npx hardhat run lb4/scripts/exp01_latency.ts --network sepolia   (потрібен .env із ключами; ~100+40 транзакцій)
const ctx = await connectNetwork();
const live = !ctx.ephemeral && ctx.networkName !== "localhost";
const nOps = envInt("LB4_OPS", live ? 100 : 50);
const runs = envInt("LB4_RUNS", live ? 3 : 10);
const pause = txPauseMs(ctx);
if (live) retryOnInFlight([ctx.admin, ctx.manufacturer, ctx.owner, ctx.contractor, ctx.oracle]);
const { deployment, c } = await getSystem(ctx);
const store = createStore();
const { ethers } = ctx;

const network = await ethers.provider.getNetwork();
const latest = await ethers.provider.getBlock("latest");
let client = "невідомо";
try {
  client = (await ethers.provider.send("web3_clientVersion", [])) as string;
} catch {
  /* не всі вузли віддають */
}
const meta = {
  network: ctx.networkName,
  chainId: Number(network.chainId),
  client,
  blockGasLimit: latest ? Number(latest.gasLimit) : null,
  startedAt: new Date().toISOString(),
  nOps,
  runs,
  pauseMsBetweenTx: pause,
  contracts: Object.fromEntries(Object.entries(deployment.contracts).map(([k, v]) => [k, v.address])),
};
const dir = outDir("exp01_latency", ctx.ephemeral ? `inprocess-${ctx.networkName}` : ctx.networkName);

// ---------- Частина A: однакова операція N разів ----------
const recA = new TimedRecorder(pause);
const { tokenId } = await mintAndTransfer(ctx, c, store, new TimedRecorder(pause), `EXP01-${Date.now().toString(36)}`);
for (let i = 1; i <= nOps; i++) {
  const inputHash = sha256(toUtf8Bytes(`exp01:${tokenId}:${i}`));
  await recA.send(`publishPrediction #${i}`, "publishPrediction", c.orders.connect(ctx.oracle).publishPrediction(tokenId, i, 100, STUB_MODEL_VERSION, inputHash, `local-${inputHash.slice(2)}`));
}
console.log(`A: ${recA.timings.length} транзакцій publishPrediction`);

// ---------- Частина B: головний сценарій ----------
const scenarioRuns: { run: number; wallMs: number; steps: TimedRecorder["timings"] }[] = [];
for (let r = 1; r <= runs; r++) {
  const rec = new TimedRecorder(pause);
  const t0 = nowMs();
  await runMainScenario(ctx, c, store, rec, `EXP01-S${r}-${Date.now().toString(36)}`);
  scenarioRuns.push({ run: r, wallMs: nowMs() - t0, steps: rec.timings });
  console.log(`B: сценарій ${r}/${runs}: ${(scenarioRuns[r - 1].wallMs / 1000).toFixed(2)} с, транзакцій ${rec.timings.length}`);
}

writeJson(`${dir}/raw.json`, { meta, inFlightRetries: inFlight.retries, opsPublishPrediction: recA.timings, scenarioRuns });
console.log(`Збережено: ${dir}/raw.json`);
