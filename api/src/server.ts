// Запуск API із кореня репозиторію:  node api/src/server.ts
// Змінні: RPC_URL, NETWORK (localhost|sepolia), MODEL_SERVICE_URL, SIMULATOR_URL, JOURNAL_FILE, API_PORT, IPFS_API_URL
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createStore } from "../../scripts/lib/storage.ts";
import { appendRuntimePassport, mergePassports, readRuntimePassports } from "../../scripts/lib/runtimePassports.ts";
import { buildApp } from "./app.ts";
import { createChainReader } from "./chainReader.ts";
import type { ModelService, Simulator } from "./ports.ts";

const network = process.env.NETWORK ?? "localhost";
const deploymentFile = process.env.DEPLOYMENT_FILE ?? path.resolve("deployments", `${network}.json`);
const deployment = JSON.parse(readFileSync(deploymentFile, "utf8")) as {
  chainId?: number;
  contracts: Record<string, { address: string; blockNumber: number }>;
  passports?: { tokenId: number; unit: number; serial: string }[];
};
const c = deployment.contracts;
if (!c.ModelRegistry) throw new Error(`У ${deploymentFile} немає ModelRegistry: виконайте npm run setup:local`);

const modelUrl = process.env.MODEL_SERVICE_URL ?? "http://127.0.0.1:8000";
const simUrl = process.env.SIMULATOR_URL ?? "http://127.0.0.1:8100";
const journalFile = process.env.JOURNAL_FILE ?? path.resolve("data", "runtime", "oracle-journal.jsonl");
const rpcUrl = process.env.RPC_URL ?? "http://127.0.0.1:8545";
// Паспорти, додані з інтерфейсу, лежать окремо від deployments/*.json (той файл змонтовано лише для читання)
const passportsFile = process.env.PASSPORTS_FILE ?? path.resolve("data", "runtime", "passports.json");

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

const model: ModelService = {
  info: () => json(`${modelUrl}/model`),
  predict: (engineId, rows) =>
    json(`${modelUrl}/predict`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ engine_id: engineId, rows, explain: true }) }),
};
const simulator: Simulator = {
  engines: () => json(`${simUrl}/engines`),
  action: (unit, action, cycles) =>
    json(`${simUrl}/engines/${unit}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: action === "advance" ? JSON.stringify({ cycles }) : undefined }),
};
const store = createStore();

const app = await buildApp({
  chain: createChainReader({
    rpcUrl,
    chainId: deployment.chainId,
    // Журнали подій читаються з вузла з повною історією (LOGS_RPC_URL), решта — з основного вузла
    logsRpcUrl: process.env.LOGS_RPC_URL || undefined,
    passport: c.EquipmentPassport.address,
    orders: c.MaintenanceOrders.address,
    warranty: c.WarrantyAgreement.address,
    registry: c.ModelRegistry.address,
    // Події шукаються від блоку розгортання ModelRegistry: усі паспорти ЛР 3 випущено після нього, а публічні вузли
    // Sepolia віддають журнали лише за останній час («pruned history unavailable» для старіших блоків).
    // Змінна EVENTS_FROM_BLOCK дозволяє задати інший блок.
    fromBlock: Number(process.env.EVENTS_FROM_BLOCK ?? c.ModelRegistry.blockNumber),
  }),
  model,
  simulator,
  files: { get: (id) => store.get(id), put: (data) => store.put(data) },
  journal: {
    // журнал читається щоразу заново: оракул дописує його в окремому процесі
    entries: () =>
      existsSync(journalFile)
        ? readFileSync(journalFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
        : [],
  },
  passports: mergePassports(deployment.passports ?? [], readRuntimePassports(passportsFile)),
  persistPassport: (passport) => appendRuntimePassport(passportsFile, passport),
  contracts: Object.fromEntries(Object.entries(c).map(([name, r]) => [name, r.address])),
  networkName: network,
  rpcUrl: process.env.PUBLIC_RPC_URL ?? rpcUrl,
  // Підсумки паспортів кешуються на кілька секунд, щоб екрани не чекали повільного читання ланцюга
  summaryTtlMs: Number(process.env.SUMMARY_TTL_MS ?? 5000),
});

const port = Number(process.env.API_PORT ?? 3000);
await app.listen({ port, host: process.env.API_HOST ?? "0.0.0.0" });
console.log(`[api] http://localhost:${port}  (документація OpenAPI: /docs, схема: /docs/json)`);

// Прогрів кешу: перше читання журналів із ланцюга повільне, тож робимо його до того, як сайт попросить паспорти.
const warmStarted = Date.now();
app.inject({ method: "GET", url: "/api/passports" }).then(
  async (r) => {
    console.log(`[api] кеш прогріто (${r.statusCode}) за ${Math.round((Date.now() - warmStarted) / 1000)} с`);
    // Екрани рішення й аудиту теж прогріваємо (помилки тут неважливі: це лише прискорення першого відкриття)
    const second = Date.now();
    const tokens = (deployment.passports ?? []).map((p) => p.tokenId);
    await Promise.all(tokens.flatMap((id) => [app.inject(`/api/passports/${id}/decision`), app.inject(`/api/passports/${id}/predictions`)])).catch(() => undefined);
    console.log(`[api] екрани рішення й аудиту прогріто за ${Math.round((Date.now() - second) / 1000)} с`);
  },
  (e: Error) => console.warn(`[api] прогрів кешу не вдався: ${e.message}`),
);
