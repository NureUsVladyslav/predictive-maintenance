import { readFileSync } from "node:fs";
import path from "node:path";
import { createStore } from "../../scripts/lib/storage.ts";
import {
  mergePassports,
  readRuntimePassports,
} from "../../scripts/lib/runtimePassports.ts";
import {
  createChain,
  createModelClient,
  createSimulatorClient,
} from "./adapters.ts";
import { Journal } from "./journal.ts";
import { Oracle } from "./oracle.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Не задано змінну середовища ${name}`);
  return value;
}

const deploymentFile =
  process.env.DEPLOYMENT_FILE ??
  path.resolve("deployments", `${process.env.NETWORK ?? "localhost"}.json`);
const deployment = JSON.parse(readFileSync(deploymentFile, "utf8")) as {
  contracts: Record<string, { address: string }>;
  passports?: { tokenId: number; unit: number; serial: string }[];
};
if (!deployment.contracts.ModelRegistry) {
  throw new Error(
    `У ${deploymentFile} немає ModelRegistry: виконайте npm run setup:local (або setup:sepolia)`,
  );
}
// Паспорти з deployments/*.json плюс додані з інтерфейсу (їх API дописує в PASSPORTS_FILE): список перечитується на кожному проході
const passportsFile =
  process.env.PASSPORTS_FILE ??
  path.resolve("data", "runtime", "passports.json");
const currentPassports = () =>
  mergePassports(
    deployment.passports ?? [],
    readRuntimePassports(passportsFile),
  );

const chain = createChain({
  rpcUrl: process.env.RPC_URL ?? "http://127.0.0.1:8545",
  privateKey: required("ORACLE_PRIVATE_KEY"),
  orders: deployment.contracts.MaintenanceOrders.address,
  warranty: deployment.contracts.WarrantyAgreement.address,
  registry: deployment.contracts.ModelRegistry.address,
});
const journal = new Journal(
  process.env.JOURNAL_FILE ??
    path.resolve("data", "runtime", "oracle-journal.jsonl"),
);
const oracle = new Oracle({
  chain,
  model: createModelClient(
    process.env.MODEL_SERVICE_URL ?? "http://127.0.0.1:8000",
  ),
  simulator: createSimulatorClient(
    process.env.SIMULATOR_URL ?? "http://127.0.0.1:8100",
  ),
  store: createStore(),
  journal,
  retry: {
    retries: Number(process.env.MAX_RETRIES ?? 4),
    baseMs: Number(process.env.RETRY_BASE_MS ?? 1000),
    maxMs: 15_000,
    onRetry: (error, attempt, delay) =>
      console.warn(
        `[оракул] спроба ${attempt} невдала (${
          error instanceof Error ? error.message : error
        }); повтор через ${delay} мс`,
      ),
  },
  resendAfterMs: Number(process.env.RESEND_AFTER_MS ?? 120_000),
  log: (message) => console.log(`[оракул] ${message}`),
});

const once = process.argv.includes("--once");
const interval = Number(process.env.POLL_INTERVAL_MS ?? 5000);
console.log(
  `[оракул] акаунт ${chain.address}, паспортів: ${
    currentPassports().length
  }, журнал: ${
    process.env.JOURNAL_FILE ?? "data/runtime/oracle-journal.jsonl"
  }`,
);
let knownCount = currentPassports().length;

let stopping = false;
process.on("SIGINT", () => (stopping = true));
process.on("SIGTERM", () => (stopping = true));
do {
  const passports = currentPassports();
  if (passports.length !== knownCount) {
    console.log(
      `[оракул] кількість паспортів змінилась: ${knownCount} → ${passports.length}`,
    );
    knownCount = passports.length;
  }
  const result = await oracle.runOnce(passports);
  console.log(
    `[оракул] прохід: ${Object.entries(result)
      .map(([t, o]) => `№${t}=${o}`)
      .join(", ")}`,
  );
  if (once || stopping) break;
  await new Promise((resolve) => setTimeout(resolve, interval));
} while (!stopping);
