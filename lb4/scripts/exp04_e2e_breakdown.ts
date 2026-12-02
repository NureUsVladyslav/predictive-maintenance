import { readFileSync } from "node:fs";
import path from "node:path";
import { sha256, toUtf8Bytes } from "ethers";
import { DEMO } from "../../scripts/lib/config.ts";
import { connectNetwork } from "../../scripts/lib/context.ts";
import { createStore } from "../../scripts/lib/storage.ts";
import { Recorder, mintAndTransfer } from "../../scripts/lib/system.ts";
import { createChain, createModelClient, createSimulatorClient } from "../../oracle/src/adapters.ts";
import { Journal } from "../../oracle/src/journal.ts";
import { Oracle } from "../../oracle/src/oracle.ts";
import { timedFetch, urls } from "./lib/http.ts";
import { getSystem } from "./lib/system.ts";
import { Segments, instrument } from "./lib/timedPorts.ts";
import { envInt, nowMs, outDir, writeJson } from "./lib/util.ts";

// Експеримент 4. Час повного проходження головного сценарію з розкладом по компонентах (ЛР 4, обов'язковий пункт; NFR-6).
//
// Гіпотеза: у локальній мережі час сценарію визначають сервіс моделі (особливо з поясненням SHAP) й API, а не ланцюг;
//   у публічній мережі домінуватиме очікування блока (див. exp01), бо оракул чекає підтвердження кожної транзакції послідовно.
// Метод: справжній код оракула (oracle/src/oracle.ts) із справжніми адаптерами, кожен виклик до ланцюга, сервісу моделі,
//   імітатора й сховища вимірюється обгорткою (lb4/scripts/lib/timedPorts.ts). Для кожного з LB4_RUNS двигунів, у яких модель
//   наприкінці життя прогнозує залишок ≤ 20 циклів, проходиться повний сценарій: паспорт → реєстрація в API → угода →
//   прогноз на початку → «старіння» → прогноз (створює наряд) → екран рішення в API → фінансування → прийняття → звіт →
//   підтвердження → оплата → відмова → фіксація оракулом → виплата.
// Вимагає запущених: вузол Hardhat, сервіс моделі, імітатор, API (їх піднімає lb4/run_all.py).
//   npx hardhat run lb4/scripts/exp04_e2e_breakdown.ts --network localhost
const ctx = await connectNetwork();
const { deployment, c } = await getSystem(ctx);
const store = createStore();
const RUNS = envInt("LB4_RUNS", 8);
const key = process.env.ORACLE_PRIVATE_KEY;
if (!key) throw new Error("Не задано ORACLE_PRIVATE_KEY (ключ акаунта №4 локального вузла)");

// двигуни, для яких модель наприкінці життя дає «потрібен наряд» (прогноз ≤ 20) — той самий критерій, що в demo.py
const csv = readFileSync(path.resolve("ml", "artifacts", "predictions_test.csv"), "utf8").trim().split("\n");
const head = csv[0].split(",");
const col = (name: string) => head.indexOf(name);
const candidates = csv
  .slice(1)
  .map((l) => l.split(","))
  .filter((r) => Number(r[col("pred_rf")]) <= 15)
  .map((r) => Number(r[col("unit")]));
if (candidates.length < RUNS) throw new Error(`Двигунів із прогнозом ≤ 15 лише ${candidates.length}, потрібно ${RUNS}`);
const production = JSON.parse(readFileSync(path.resolve("ml", "artifacts", "production.json"), "utf8")) as { sha256: string };
const modelVersion = "0x" + production.sha256;

const segs = new Segments();
const ports = instrument(segs, {
  chain: createChain({
    rpcUrl: urls.rpc,
    privateKey: key,
    orders: deployment.contracts.MaintenanceOrders.address,
    warranty: deployment.contracts.WarrantyAgreement.address,
    registry: deployment.contracts.ModelRegistry!.address,
  }),
  model: createModelClient(urls.model),
  simulator: createSimulatorClient(urls.sim),
  store,
});
const oracle = new Oracle({ ...ports, journal: new Journal(null), retry: { retries: 2, baseMs: 200, maxMs: 1000 }, resendAfterMs: 60_000 });
const post = (url: string, body?: unknown) =>
  // заголовок content-type ставимо лише коли є тіло: Fastify відповідає 400 на POST з порожнім тілом і content-type: application/json
  timedFetch(url, { method: "POST", headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

const runs: unknown[] = [];
for (let r = 0; r < RUNS; r++) {
  const unit = candidates[r];
  segs.list.length = 0;
  segs.phase = "0 підготовка (не входить у сценарій)";
  const serial = `ENG-FD001-${String(unit).padStart(3, "0")}-${Date.now().toString(36)}${r}`;
  const rec = new Recorder(0);
  const { tokenId } = await mintAndTransfer(ctx, c, store, rec, serial);
  const token = Number(tokenId);
  await post(`${urls.sim}/engines/${unit}/reset`);
  await rec.send("угода", "createAgreement", c.warranty.connect(ctx.manufacturer).createAgreement(tokenId, DEMO.payoutAmount, DEMO.toleranceCycles, modelVersion, { value: DEMO.payoutAmount }));
  const reg = await post(`${urls.api}/api/passports`, { tokenId: token, unit, serial });
  if (reg.status !== 201 && reg.status !== 200) throw new Error(`API не прийняв паспорт: ${reg.status} ${JSON.stringify(reg.body)}`);

  const userTx = async (phase: string, op: string, send: () => Promise<{ wait(): Promise<unknown> }>) => {
    segs.phase = phase;
    const tx = await segs.time("chain-send", op, send);
    await segs.time("chain-confirm", op, () => tx.wait() as Promise<unknown>);
  };
  const wall0 = nowMs();

  segs.phase = "1 імітатор: скидання двигуна на початок";
  await segs.time("simulator", "reset", async () => post(`${urls.sim}/engines/${unit}/reset`));
  segs.phase = "2 оракул: прогноз на початку демонстрації";
  const first = await oracle.processPassport({ tokenId: token, unit });
  segs.phase = "3 імітатор: «старіння» на 50 циклів";
  await segs.time("simulator", "advance", async () => post(`${urls.sim}/engines/${unit}/advance`, { cycles: 50 }));
  segs.phase = "4 оракул: прогноз наприкінці життя (створює наряд)";
  const second = await oracle.processPassport({ tokenId: token, unit });

  segs.phase = "5 API: екран рішення, аудит і перевірка цілісності";
  const fresh = `?fresh=${Date.now() + r}`;
  const decision = await segs.time("api", "GET decision (з поясненням SHAP)", async () => timedFetch(`${urls.api}/api/passports/${token}/decision${fresh}`));
  await segs.time("api", "GET predictions (аудит)", async () => timedFetch(`${urls.api}/api/passports/${token}/predictions${fresh}`));
  const verify = await segs.time("api", "POST verify (цілісність)", async () => post(`${urls.api}/api/passports/${token}/verify`));

  if (verify.status !== 200) throw new Error(`Перевірка цілісності (POST verify) повернула HTTP ${verify.status}, очікувався 200`);
  const orderId = await c.orders.latestOrderId(tokenId);
  if (orderId === 0n) throw new Error(`Наряд не створено (двигун ${unit}); результат оракула: ${second}`);
  await userTx("6 власник: фінансування наряду", "fundOrder", () => c.orders.connect(ctx.owner).fundOrder(orderId, { value: DEMO.serviceCost }));
  await userTx("7 підрядник: прийняття наряду", "acceptOrder", () => c.orders.connect(ctx.contractor).acceptOrder(orderId));
  const report = toUtf8Bytes(`Звіт про ремонт за нарядом №${orderId}, агрегат ${serial}`);
  segs.phase = "7 підрядник: звіт про ремонт";
  const cid = await segs.time("storage", "put (звіт)", () => store.put(report));
  await userTx("7 підрядник: звіт про ремонт", "markDone", () => c.orders.connect(ctx.contractor).markDone(orderId, sha256(report), cid));
  await userTx("8 власник: підтвердження роботи", "confirmWork", () => c.orders.connect(ctx.owner).confirmWork(orderId));
  await userTx("9 підрядник: виведення оплати", "withdraw", () => c.orders.connect(ctx.contractor).withdraw());

  segs.phase = "10 імітатор: відмова двигуна";
  await segs.time("simulator", "fail", async () => post(`${urls.sim}/engines/${unit}/fail`));
  segs.phase = "11 оракул: фіксація відмови (гарантійна перевірка)";
  const failure = await oracle.processPassport({ tokenId: token, unit });
  const ownerPending = await c.warranty.pendingWithdrawal(ctx.owner.address);
  const who = ownerPending > 0n ? ctx.owner : ctx.manufacturer;
  await userTx("12 виведення гарантійних коштів", "withdraw", () => c.warranty.connect(who).withdraw());
  const wallMs = nowMs() - wall0;

  runs.push({
    run: r + 1,
    unit,
    tokenId: token,
    outcomes: { first, second, failure },
    warrantyPaidToOwner: ownerPending > 0n,
    decisionStatus: decision.status,
    verifyStatus: verify.status,
    verifyOk: (verify.body as { ok?: boolean }).ok ?? null,
    wallMs,
    segments: [...segs.list],
  });
  console.log(`Прогін ${r + 1}/${RUNS}: двигун ${unit}, ${(wallMs / 1000).toFixed(2)} с; оракул: ${first}/${second}/${failure}`);
}

const dir = outDir("exp04_e2e_breakdown");
writeJson(`${dir}/raw.json`, { meta: { network: ctx.networkName, runs: RUNS, finishedAt: new Date().toISOString() }, runs });
console.log(`Збережено: ${dir}/raw.json`);
