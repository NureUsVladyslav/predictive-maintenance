import { connectNetwork } from "./lib/context.ts";
import { loadDeployment } from "./lib/deployments.ts";
import {
  publishStubPredictions,
  reportStubFailure,
  type StubPrediction,
} from "./lib/oracleStub.ts";
import { createStore } from "./lib/storage.ts";
import {
  Recorder,
  attach,
  deployAll,
  mintAndTransfer,
  registerParticipants,
  txPauseMs,
} from "./lib/system.ts";

// Заглушка оракула (ЛР 2, крок 4): від імені оракула надсилає в контракти тестові результати.
//   TOKEN_ID=1 PREDICTIONS="50:70,100:35,130:18" FAILURE_CYCLE=135 npx hardhat run scripts/oracle-stub.ts --network localhost
// PREDICTIONS — пари «цикл:залишковий ресурс»; FAILURE_CYCLE — необов'язково, цикл відмови агрегата.
// У вбудованій мережі Hardhat скрипт сам розгортає контракти й випускає паспорт №1 для демонстрації.
const ctx = await connectNetwork();
const store = createStore();
const rec = new Recorder(txPauseMs(ctx));

let c;
let tokenId: bigint;
if (ctx.ephemeral) {
  c = await attach(ctx, await deployAll(ctx, { save: false }));
  await registerParticipants(ctx, c);
  tokenId = (await mintAndTransfer(ctx, c, store, rec, "SN-STUB-DEMO")).tokenId;
} else {
  c = await attach(ctx, await loadDeployment(ctx.networkName));
  if (!process.env.TOKEN_ID)
    throw new Error("Вкажіть номер паспорта: TOKEN_ID=1");
  tokenId = BigInt(process.env.TOKEN_ID);
}

const predictions: StubPrediction[] = (
  process.env.PREDICTIONS ?? "50:70,100:35,130:18"
)
  .split(",")
  .map((pair) => {
    const [cycle, remainingCycles] = pair.split(":").map(Number);
    return { cycle, remainingCycles };
  });
const before = rec.records.length;
await publishStubPredictions(c, ctx.oracle, store, rec, tokenId, predictions);
if (process.env.FAILURE_CYCLE) {
  await reportStubFailure(
    c,
    ctx.oracle,
    rec,
    tokenId,
    Number(process.env.FAILURE_CYCLE),
  );
}

for (const r of rec.records.slice(before))
  console.log(`${r.step.padEnd(52)} газ ${r.gasUsed}  ${r.txHash}`);
const prediction = await c.orders.latestPrediction(tokenId);
console.log(
  `\nЧинний прогноз агрегата №${tokenId}: цикл ${prediction.cycle}, залишок ${prediction.remainingCycles}`,
);
console.log(
  `Останній наряд агрегата: №${await c.orders.latestOrderId(
    tokenId,
  )} (0 — нарядів немає)`,
);
