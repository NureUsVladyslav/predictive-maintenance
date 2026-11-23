import { connectNetwork } from "./lib/context.ts";
import { loadDeployment } from "./lib/deployments.ts";
import { createStore } from "./lib/storage.ts";
import {
  Recorder,
  attach,
  deployAll,
  mintAndTransfer,
  registerParticipants,
  txPauseMs,
} from "./lib/system.ts";

// Наповнення системи демонстраційними даними: ролі учасників і три паспорти агрегатів власника.
//   npx hardhat run scripts/seed.ts --network localhost
const ctx = await connectNetwork();
const deployment = ctx.ephemeral
  ? await deployAll(ctx, { save: false })
  : await loadDeployment(ctx.networkName);
const c = await attach(ctx, deployment);
const store = createStore();
const rec = new Recorder(txPauseMs(ctx));

await registerParticipants(ctx, c);
console.log("Ролі призначено: виробник, підрядник, оракул.");

const batch = Date.now();
for (let i = 1; i <= 3; i++) {
  const { tokenId, doc } = await mintAndTransfer(
    ctx,
    c,
    store,
    rec,
    `SN-DEMO-${batch}-${i}`,
  );
  console.log(
    `Паспорт №${tokenId}: власник ${ctx.owner.address}, документація ${doc.id} (${store.kind})`,
  );
}
console.log(`\nГотово: ${rec.records.length} транзакцій.`);
