import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sha256 } from "ethers";
import { connectNetwork } from "../../scripts/lib/context.ts";
import type { Deployment, PassportRecord } from "../../scripts/lib/deployments.ts";
import { createStore } from "../../scripts/lib/storage.ts";
import { Recorder, attach, deployAll, mintAndTransfer, registerParticipants } from "../../scripts/lib/system.ts";

// Підготовка свіжого локального вузла для експериментів ЛР 4:
//   1) розгортає три контракти й ModelRegistry;
//   2) призначає ролі учасників (виробник, підрядник, оракул);
//   3) реєструє версію моделі з ml/artifacts/production.json (та сама, що працює в сервісі моделі);
//   4) випускає паспорти для двигунів із LB4_UNITS і передає їх власнику;
//   5) пише файл розгортання в DEPLOYMENT_FILE (за замовчуванням lb4/results/runtime/deployment.json),
//      тобто deployments/localhost.json основного проєкту не змінюється.
// Запуск: LB4_UNITS=34,35 npx hardhat run lb4/scripts/stack-setup.ts --network localhost
const ctx = await connectNetwork();
const store = createStore();
const rec = new Recorder(0);

const out = process.env.DEPLOYMENT_FILE ?? path.resolve("lb4", "results", "runtime", "deployment.json");
const deployment = await deployAll(ctx, { save: false });
const c = await attach(ctx, deployment);
await registerParticipants(ctx, c);

// реєстр моделей
const registry = await ctx.ethers.deployContract("ModelRegistry", [ctx.admin.address], ctx.admin);
await registry.waitForDeployment();
const regTx = registry.deploymentTransaction();
const regReceipt = await regTx?.wait();
if (!regTx || !regReceipt) throw new Error("Не вдалося отримати транзакцію розгортання ModelRegistry");
deployment.contracts.ModelRegistry = { address: await registry.getAddress(), txHash: regTx.hash, blockNumber: regReceipt.blockNumber };

const artifacts = path.resolve(process.env.MODEL_ARTIFACTS ?? path.join("ml", "artifacts"));
const production = JSON.parse(readFileSync(path.join(artifacts, "production.json"), "utf8")) as { file: string; sha256: string; title: string };
const modelBytes = new Uint8Array(readFileSync(path.join(artifacts, production.file)));
const modelVersion = sha256(modelBytes);
if (modelVersion.slice(2) !== production.sha256) throw new Error("Хеш файлу моделі не збігається з production.json");
const cardBytes = new Uint8Array(readFileSync(path.resolve("ml", "MODEL_CARD.md")));
const manifestBytes = new Uint8Array(readFileSync(path.join(artifacts, "data_manifest.json")));
const modelCid = await store.put(modelBytes);
const cardCid = await store.put(cardBytes);
await store.put(manifestBytes);
await rec.send("Реєстрація версії моделі", "registerModel", registry.registerModel(modelVersion, sha256(cardBytes), sha256(manifestBytes), modelCid, cardCid));

// паспорти
const units = (process.env.LB4_UNITS ?? "").split(",").filter(Boolean).map(Number);
const passports: PassportRecord[] = [];
if (process.env.LB4_MINT !== "0") {
  for (const unit of units) {
    const serial = `ENG-FD001-${String(unit).padStart(3, "0")}-${Date.now().toString(36)}${passports.length}`;
    const { tokenId } = await mintAndTransfer(ctx, c, store, rec, serial);
    passports.push({ tokenId: Number(tokenId), unit, serial });
  }
}
const full: Deployment = { ...deployment, passports };
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(full, null, 2) + "\n");
console.log(`Розгорнуто: ${Object.keys(full.contracts).join(", ")}; паспортів: ${passports.length}; файл ${out}`);
