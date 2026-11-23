import { readFile } from "node:fs/promises";
import path from "node:path";
import { auditFiles, printAudit } from "./lib/audit.ts";
import { connectNetwork } from "./lib/context.ts";
import { loadDeployment } from "./lib/deployments.ts";
import { runMainScenario } from "./lib/scenario.ts";
import { createStore } from "./lib/storage.ts";
import { Recorder, attach, deployAll, registerParticipants } from "./lib/system.ts";

// Перевірка цілісності файлів зі сховища (ЛР 2, крок 3): справжній файл перевірку проходить, підмінений — ні.
//   npx hardhat run scripts/verify-integrity.ts                      (вбудована мережа: сценарій виконується тут же)
//   npx hardhat run scripts/verify-integrity.ts --network sepolia    (за результатами reports/scenario-sepolia.json)
const ctx = await connectNetwork();
const store = createStore();

if (ctx.ephemeral) {
  const c = await attach(ctx, await deployAll(ctx, { save: false }));
  await registerParticipants(ctx, c);
  const result = await runMainScenario(ctx, c, store, new Recorder(), `SN-AUDIT-${Date.now()}`);
  printAudit(await auditFiles(c, store, result.tokenId, result.orderId, result.files));
} else {
  const c = await attach(ctx, await loadDeployment(ctx.networkName));
  const saved = JSON.parse(await readFile(path.resolve("reports", `scenario-${ctx.networkName}.json`), "utf8"));
  printAudit(await auditFiles(c, store, BigInt(saved.tokenId), BigInt(saved.orderId), saved.files));
}
