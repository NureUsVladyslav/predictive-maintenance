import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { auditFiles, printAudit } from "./lib/audit.ts";
import { connectNetwork } from "./lib/context.ts";
import { loadDeployment } from "./lib/deployments.ts";
import { runMainScenario } from "./lib/scenario.ts";
import { createStore } from "./lib/storage.ts";
import {
  Recorder,
  attach,
  deployAll,
  registerParticipants,
  txPauseMs,
} from "./lib/system.ts";

// Головний сценарій теми: паспорт → угода → прогнози оракула → наряд → оплата → відмова → гарантійна виплата.
//   npx hardhat run scripts/scenario.ts --network localhost
//   npx hardhat run scripts/scenario.ts --network sepolia
const ctx = await connectNetwork();
const deployment = ctx.ephemeral
  ? await deployAll(ctx, { save: false })
  : await loadDeployment(ctx.networkName);
const c = await attach(ctx, deployment);
const store = createStore();
const rec = new Recorder(txPauseMs(ctx));

await registerParticipants(ctx, c);
const result = await runMainScenario(
  ctx,
  c,
  store,
  rec,
  `SN-SCN-${Date.now()}`,
);

console.log(`Мережа: ${ctx.networkName}; сховище файлів: ${store.kind}`);
console.log(`Агрегат (токен) №${result.tokenId}, наряд №${result.orderId}\n`);
console.log(
  "№  Крок                                              Функція            Газ        Транзакція",
);
let total = 0n;
rec.records.forEach((r, i) => {
  total += r.gasUsed;
  console.log(
    `${String(i + 1).padStart(2)} ${r.step.padEnd(50)}${r.method.padEnd(
      19,
    )}${String(r.gasUsed).padEnd(11)}${r.txHash}`,
  );
});
console.log(`\nУсього газу на сценарій: ${total}`);

printAudit(
  await auditFiles(c, store, result.tokenId, result.orderId, result.files),
);

// підсумок для розрахунку вартості (scripts/gas-report.ts) і для скрипта перевірки цілісності
const out = path.resolve("reports", `scenario-${ctx.networkName}.json`);
await mkdir(path.dirname(out), { recursive: true });
await writeFile(
  out,
  JSON.stringify(
    {
      network: ctx.networkName,
      tokenId: result.tokenId.toString(),
      orderId: result.orderId.toString(),
      files: result.files,
      totalGas: total.toString(),
      transactions: rec.records.map((r) => ({
        ...r,
        gasUsed: r.gasUsed.toString(),
      })),
    },
    null,
    2,
  ) + "\n",
);
console.log(`\nПодробиці збережено в ${path.relative(process.cwd(), out)}`);
