import { readFile } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "ethers";
import { connectNetwork } from "./lib/context.ts";
import { loadDeployment, saveDeployment, type PassportRecord } from "./lib/deployments.ts";
import { createStore } from "./lib/storage.ts";
import { Recorder, attach, deployAll, mintAndTransfer, registerParticipants, txPauseMs } from "./lib/system.ts";

// Підготовка системи до ЛР 3 (безпечно запускати повторно):
//   1) розгортає ModelRegistry, якщо його ще немає;
//   2) реєструє версію моделі (SHA-256 файлу моделі з ml/artifacts/production.json), картку моделі й хеш маніфесту даних;
//   3) призначає ролі учасників;
//   4) випускає паспорти для демонстраційних двигунів і передає їх власнику.
//   npx hardhat run scripts/setup-lr3.ts --network localhost   (або sepolia)
const ctx = await connectNetwork();
const store = createStore();
const rec = new Recorder(txPauseMs(ctx));

let deployment = ctx.ephemeral ? await deployAll(ctx, { save: false }) : await loadDeployment(ctx.networkName);
const c = await attach(ctx, deployment);
await registerParticipants(ctx, c);

// 1. Реєстр версій моделі
let registryAddress = deployment.contracts.ModelRegistry?.address;
if (!registryAddress) {
  const registry = await ctx.ethers.deployContract("ModelRegistry", [ctx.admin.address], ctx.admin);
  await registry.waitForDeployment();
  const tx = registry.deploymentTransaction();
  const receipt = await tx?.wait();
  if (!tx || !receipt) throw new Error("Не вдалося отримати транзакцію розгортання ModelRegistry");
  registryAddress = await registry.getAddress();
  deployment.contracts.ModelRegistry = { address: registryAddress, txHash: tx.hash, blockNumber: receipt.blockNumber };
  console.log(`ModelRegistry розгорнуто: ${registryAddress}`);
}
const registry = await ctx.ethers.getContractAt("ModelRegistry", registryAddress, ctx.admin);

// 2. Реєстрація версії моделі
const artifacts = path.resolve(process.env.MODEL_ARTIFACTS ?? path.join("ml", "artifacts"));
const production = JSON.parse(await readFile(path.join(artifacts, "production.json"), "utf8")) as { file: string; sha256: string; title: string };
const modelBytes = new Uint8Array(await readFile(path.join(artifacts, production.file)));
const modelVersion = sha256(modelBytes);
if (modelVersion.slice(2) !== production.sha256) throw new Error("Хеш файлу моделі не збігається з production.json: перенавчіть модель (python -m ml.run_all)");
const cardBytes = new Uint8Array(await readFile(path.resolve(process.env.MODEL_CARD ?? path.join("ml", "MODEL_CARD.md"))));
const manifestBytes = new Uint8Array(await readFile(path.join(artifacts, "data_manifest.json")));
const [status] = await registry.getModel(modelVersion);
if (status === 0n) {
  const modelCid = await store.put(modelBytes);
  const cardCid = await store.put(cardBytes);
  await store.put(manifestBytes);
  await rec.send("Реєстрація версії моделі", "registerModel", registry.registerModel(modelVersion, sha256(cardBytes), sha256(manifestBytes), modelCid, cardCid));
  console.log(`Версію моделі ${production.title} зареєстровано: ${modelVersion}`);
} else {
  console.log(`Версія моделі вже зареєстрована: ${modelVersion}`);
}

// 3-4. Паспорти демонстраційних двигунів
// Двигуни для демонстрації: DEMO_UNITS, інакше ml/artifacts/demo_engines.json (його пише python -m ml.run_all)
const demoFile = path.join(artifacts, "demo_engines.json");
const fromModel = await readFile(demoFile, "utf8").then((t) => (JSON.parse(t) as { units: number[] }).units, () => null);
const units = process.env.DEMO_UNITS ? process.env.DEMO_UNITS.split(",").map(Number) : (fromModel ?? [34, 35, 33]);
const passports: PassportRecord[] = deployment.passports ?? [];
for (const unit of units) {
  if (passports.some((p) => p.unit === unit)) continue;
  const serial = `ENG-FD001-${String(unit).padStart(3, "0")}-${Date.now().toString(36)}`;
  const { tokenId } = await mintAndTransfer(ctx, c, store, rec, serial);
  passports.push({ tokenId: Number(tokenId), unit, serial });
  console.log(`Паспорт №${tokenId}: двигун ${unit}, серійний номер ${serial}, власник ${ctx.owner.address}`);
}
deployment = { ...deployment, passports };
if (!ctx.ephemeral) await saveDeployment(deployment);
console.log(`\nГотово. Транзакцій у цьому запуску: ${rec.records.length}. Дані збережено в deployments/${ctx.networkName}.json`);
