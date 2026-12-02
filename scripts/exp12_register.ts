import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "ethers";
import { connectNetwork } from "../../scripts/lib/context.ts";
import { loadDeployment } from "../../scripts/lib/deployments.ts";
import { createStore } from "../../scripts/lib/storage.ts";
import { Recorder, txPauseMs } from "../../scripts/lib/system.ts";

// Експеримент 12, ланцюгова частина: реєструє в ModelRegistry ті версії моделі, яких там ще немає,
// і записує в chain.json те, що зберігає контракт. Повторний запуск нових транзакцій не надсилає.
// Окремо не запускається: його викликає python lb4/scripts/exp12_model_versions.py --network <мережа>.

interface Item {
  name: string;
  model: string;
  card: string;
  manifest: string;
}

const dir = process.env.EXP12_DIR;
if (!dir) throw new Error("Запускайте через python lb4/scripts/exp12_model_versions.py");
const items = JSON.parse(await readFile(path.join(dir, "versions.json"), "utf8")) as Item[];

const ctx = await connectNetwork();
if (ctx.ephemeral) throw new Error("Потрібна мережа зі збереженим станом: --network localhost або sepolia");
const deployment = await loadDeployment(ctx.networkName);
const record = deployment.contracts.ModelRegistry;
if (!record) throw new Error(`У deployments/${ctx.networkName}.json немає ModelRegistry: спочатку виконайте setup`);
const registry = await ctx.ethers.getContractAt("ModelRegistry", record.address, ctx.admin);
const store = createStore();
const rec = new Recorder(txPauseMs(ctx));
const STATUS = ["None", "Active", "Deprecated"];

/** Шукає транзакцію реєстрації за подією ModelRegistered (порціями: публічні вузли обмежують діапазон блоків). */
async function findRegistration(version: string) {
  const latest = await ctx.ethers.provider.getBlockNumber();
  const step = 5000;
  for (let from = record!.blockNumber; from <= latest; from += step) {
    const logs = await registry.queryFilter(registry.filters.ModelRegistered(version), from, Math.min(from + step - 1, latest));
    if (logs.length > 0) {
      const receipt = await ctx.ethers.provider.getTransactionReceipt(logs[0].transactionHash);
      if (!receipt) return null;
      return { txHash: receipt.hash, blockNumber: receipt.blockNumber, gasUsed: Number(receipt.gasUsed) };
    }
  }
  return null;
}

const results = [];
for (const item of items) {
  const modelBytes = new Uint8Array(await readFile(item.model));
  const cardBytes = new Uint8Array(await readFile(item.card));
  const manifestBytes = new Uint8Array(await readFile(item.manifest));
  const version = sha256(modelBytes);
  const [before] = await registry.getModel(version);
  let registration: { txHash: string; blockNumber: number; gasUsed: number } | null = null;
  const registeredNow = before === 0n;
  if (registeredNow) {
    const modelCid = await store.put(modelBytes);
    const cardCid = await store.put(cardBytes);
    await store.put(manifestBytes);
    const receipt = await rec.send(
      `Реєстрація версії ${item.name}`,
      "registerModel",
      registry.registerModel(version, sha256(cardBytes), sha256(manifestBytes), modelCid, cardCid),
    );
    registration = { txHash: receipt.hash, blockNumber: receipt.blockNumber, gasUsed: Number(receipt.gasUsed) };
    console.log(`${item.name}: зареєстровано, транзакція ${receipt.hash}, газ ${receipt.gasUsed}`);
  } else {
    try {
      registration = await findRegistration(version);
    } catch (error) {
      console.log(`${item.name}: не вдалося прочитати подію реєстрації (${(error as Error).message.slice(0, 120)})`);
    }
    console.log(`${item.name}: уже зареєстровано, нову транзакцію не надіслано`);
  }
  const [status, registeredAt, registrar, cardHash, dataHash] = await registry.getModel(version);
  results.push({
    name: item.name,
    modelVersion: version,
    status: STATUS[Number(status)],
    registeredAt: new Date(Number(registeredAt) * 1000).toISOString(),
    registrar,
    cardHashOnChain: cardHash,
    cardHashLocal: sha256(cardBytes),
    dataHashOnChain: dataHash,
    dataHashLocal: sha256(manifestBytes),
    registeredInThisRun: registeredNow,
    registration,
  });
}

const network = await ctx.ethers.provider.getNetwork();
const out = {
  network: ctx.networkName,
  chainId: Number(network.chainId),
  registry: record.address,
  collectedAt: new Date().toISOString(),
  allVersions: Array.from(await registry.versions()),
  versions: results,
};
await writeFile(path.join(dir, "chain.json"), JSON.stringify(out, null, 2) + "\n");
console.log(`Дані з ланцюга записано в ${path.join(dir, "chain.json")}`);
