import { sha256, toUtf8Bytes, type ContractTransactionResponse } from "ethers";
import { DEMO } from "../../scripts/lib/config.ts";
import { connectNetwork } from "../../scripts/lib/context.ts";
import { STUB_MODEL_VERSION } from "../../scripts/lib/oracleStub.ts";
import { getSystem } from "./lib/system.ts";
import { envInt, outDir, writeJson } from "./lib/util.ts";

// Експеримент 2. Залежність газу від розміру вхідних даних і від кількості записів у контракті (ЛР 4, крок 2).
//
// Гіпотези:
//  H1. Газ записуючих функцій лінійно зростає з довжиною рядка (CID), який потрапляє в подію: це calldata + дані журналу,
//      приблизно 16 газу на ненульовий байт calldata плюс 8 газу на байт даних події (і ще 375 + 375·тем газу за подію).
//  H2. Газ функцій запису НЕ залежить від того, скільки записів уже є в контракті (мапінги й push в кінець масиву — O(1)).
//      Якщо це не так, система не масштабується, і це видно як ненульовий нахил прямої.
//  H3. Читання всієї історії ремонтів getRepairs() у транзакції зростає лінійно з кількістю записів (O(N)), тому
//      інший контракт не повинен викликати його у своїх транзакціях.
// Метод: вбудована мережа Hardhat, кожну точку вимірюємо на LB4_REPEATS (5) окремих паспортах; газ береться з квитанції.
// Успіх: нахил прямої газ(N) для функцій запису в межах ±1 газу на запис (H2); у H1 нахил ≈ 16–24 газу на байт.
//   npx hardhat run lb4/scripts/exp02_gas_scaling.ts            (правила газу за замовчуванням)
//   npx hardhat run lb4/scripts/exp02_gas_scaling.ts --network amsterdam   (правила, які діють у Sepolia після Glamsterdam)
const ctx = await connectNetwork();
if (!ctx.ephemeral) throw new Error("exp02 запускається у вбудованій мережі Hardhat (без --network або з --network amsterdam)");
const REPEATS = envInt("LB4_REPEATS", 5);
const MAX_CYCLES = envInt("LB4_MAX_RECORDS", 100); // скільки ремонтів накопичуємо на одному паспорті
const MAX_TOKENS = envInt("LB4_MAX_TOKENS", 300); // скільки паспортів випускаємо в серії «кількість паспортів»
const { manufacturer, owner, contractor, oracle } = ctx;

const h = (s: string) => sha256(toUtf8Bytes(s));
const gasOf = async (p: Promise<ContractTransactionResponse>): Promise<number> => {
  const receipt = await (await p).wait();
  if (!receipt) throw new Error("Немає квитанції");
  return Number(receipt.gasUsed);
};
const cid = (len: number) => "b".repeat(len);

interface Point {
  x: number;
  repeat: number;
  gas: number;
  label?: string;
}
const series: Record<string, { description: string; xLabel: string; points: Point[] }> = {};
const add = (name: string, description: string, xLabel: string, point: Point) => {
  (series[name] ??= { description, xLabel, points: [] }).points.push(point);
};

async function freshSystem() {
  const { c, deployment } = await getSystem(ctx);
  let next = 1;
  const newToken = async (tag: string, docCidLen = 59): Promise<bigint> => {
    const id = BigInt(next++);
    await c.passport.connect(manufacturer).mintPassport(h(`serial-${tag}-${id}-${Math.random()}`), h("doc"), cid(docCidLen));
    await c.passport.connect(manufacturer).transferFrom(manufacturer.address, owner.address, id);
    return id;
  };
  return { c, deployment, newToken };
}

/** Один повний цикл обслуговування: прогноз → створення наряду → оплата → прийняття → звіт → підтвердження → виведення. */
async function orderCycle(c: Awaited<ReturnType<typeof freshSystem>>["c"], token: bigint, cycle: number, cidLen = 59) {
  const tag = `${token}-${cycle}`;
  const publish = await gasOf(c.orders.connect(oracle).publishPrediction(token, cycle, 10, STUB_MODEL_VERSION, h(`in-${tag}`), cid(cidLen)));
  const orderId = await c.orders.latestOrderId(token);
  const fund = await gasOf(c.orders.connect(owner).fundOrder(orderId, { value: DEMO.serviceCost }));
  const accept = await gasOf(c.orders.connect(contractor).acceptOrder(orderId));
  const done = await gasOf(c.orders.connect(contractor).markDone(orderId, h(`rep-${tag}`), cid(cidLen)));
  const confirm = await gasOf(c.orders.connect(owner).confirmWork(orderId));
  const withdraw = await gasOf(c.orders.connect(contractor).withdraw());
  return { publish, fund, accept, done, confirm, withdraw, orderId };
}

// ---------- S1–S3: довжина рядка CID ----------
const LENGTHS = [0, 32, 64, 128, 256, 512, 1024, 2048];
{
  const { c, newToken } = await freshSystem();
  for (const len of LENGTHS) {
    for (let r = 1; r <= REPEATS; r++) {
      const t = await newToken(`s1-${len}-${r}`);
      await gasOf(c.orders.connect(oracle).publishPrediction(t, 1, 100, STUB_MODEL_VERSION, h(`a${t}`), cid(10))); // перший прогноз (записує нові комірки)
      const g = await gasOf(c.orders.connect(oracle).publishPrediction(t, 2, 100, STUB_MODEL_VERSION, h(`b${t}`), cid(len))); // другий: оновлення
      add("publishPrediction_vs_cidLength", "publishPrediction (оновлення прогнозу, наряд не створюється): газ від довжини inputCid, байт", "довжина рядка CID, байт", { x: len, repeat: r, gas: g });
    }
    for (let r = 1; r <= REPEATS; r++) {
      const g = await gasOf(c.passport.connect(manufacturer).mintPassport(h(`s3-${len}-${r}-${Math.random()}`), h("doc"), cid(len)));
      add("mintPassport_vs_docCidLength", "mintPassport: газ від довжини docCid, байт", "довжина рядка CID, байт", { x: len, repeat: r, gas: g });
    }
    for (let r = 1; r <= REPEATS; r++) {
      const t = await newToken(`s2-${len}-${r}`);
      await gasOf(c.orders.connect(oracle).publishPrediction(t, 1, 10, STUB_MODEL_VERSION, h(`c${t}`), cid(10)));
      const orderId = await c.orders.latestOrderId(t);
      await gasOf(c.orders.connect(owner).fundOrder(orderId, { value: DEMO.serviceCost }));
      await gasOf(c.orders.connect(contractor).acceptOrder(orderId));
      const g = await gasOf(c.orders.connect(contractor).markDone(orderId, h(`r${t}`), cid(len)));
      add("markDone_vs_reportCidLength", "markDone: газ від довжини reportCid, байт", "довжина рядка CID, байт", { x: len, repeat: r, gas: g });
    }
  }
  console.log("S1–S3 (довжина CID) готово");
}

// ---------- S4: кількість записів про ремонт на паспорті ----------
const repairsProbe = new Set([0, 1, 2, 5, 10, 25, 50, 75, 100, 150, 200].filter((n) => n <= MAX_CYCLES));
for (let r = 1; r <= REPEATS; r++) {
  const { c, newToken } = await freshSystem();
  const t = await newToken(`s4-${r}`);
  for (let k = 0; k < MAX_CYCLES; k++) {
    // k — скільки ремонтів уже записано в паспорт до цього циклу
    const g = await orderCycle(c, t, k + 1);
    add("publishPrediction_createsOrder_vs_ordersCount", "publishPrediction, що створює наряд: газ від кількості нарядів, які вже є в контракті", "кількість нарядів у контракті до виклику", { x: k, repeat: r, gas: g.publish });
    add("fundOrder_vs_ordersCount", "fundOrder: газ від кількості нарядів у контракті", "кількість нарядів у контракті до виклику", { x: k, repeat: r, gas: g.fund });
    add("acceptOrder_vs_ordersCount", "acceptOrder: газ від кількості нарядів у контракті", "кількість нарядів у контракті до виклику", { x: k, repeat: r, gas: g.accept });
    add("markDone_vs_ordersCount", "markDone: газ від кількості нарядів у контракті", "кількість нарядів у контракті до виклику", { x: k, repeat: r, gas: g.done });
    add("confirmWork_vs_repairsOnPassport", "confirmWork (запис ремонту в паспорт): газ від кількості ремонтів, що вже є в паспорті", "кількість записів про ремонт у паспорті до виклику", { x: k, repeat: r, gas: g.confirm });
    add("withdraw_vs_ordersCount", "withdraw підрядника: газ від кількості закритих нарядів", "кількість нарядів у контракті до виклику", { x: k, repeat: r, gas: g.withdraw });
    if (repairsProbe.has(k + 1)) {
      // читання історії в транзакції: оцінка газу виклику (так само платить інший контракт, якщо викличе функцію)
      const count = k + 1;
      const all = Number(await ctx.ethers.provider.estimateGas({ to: await c.passport.getAddress(), data: c.passport.interface.encodeFunctionData("getRepairs", [t]) }));
      const one = Number(await ctx.ethers.provider.estimateGas({ to: await c.passport.getAddress(), data: c.passport.interface.encodeFunctionData("getRepair", [t, count - 1]) }));
      const cnt = Number(await ctx.ethers.provider.estimateGas({ to: await c.passport.getAddress(), data: c.passport.interface.encodeFunctionData("repairCount", [t]) }));
      add("view_getRepairs_vs_repairs", "getRepairs(tokenId) — повертає всю історію: газ виклику (estimateGas) від кількості записів", "кількість записів про ремонт у паспорті", { x: count, repeat: r, gas: all });
      add("view_getRepair_vs_repairs", "getRepair(tokenId, i) — один запис: газ виклику від кількості записів", "кількість записів про ремонт у паспорті", { x: count, repeat: r, gas: one });
      add("view_repairCount_vs_repairs", "repairCount(tokenId): газ виклику від кількості записів", "кількість записів про ремонт у паспорті", { x: count, repeat: r, gas: cnt });
    }
  }
  console.log(`S4 (ремонти й наряди), повтор ${r}/${REPEATS} готово`);
}

// ---------- S5: кількість випущених паспортів і угод ----------
for (let r = 1; r <= REPEATS; r++) {
  const { c } = await freshSystem();
  for (let i = 0; i < MAX_TOKENS; i++) {
    const id = BigInt(i + 1);
    const mint = await gasOf(c.passport.connect(manufacturer).mintPassport(h(`s5-${r}-${i}`), h("doc"), cid(59)));
    const transfer = await gasOf(c.passport.connect(manufacturer).transferFrom(manufacturer.address, owner.address, id));
    add("mintPassport_vs_passportsCount", "mintPassport: газ від кількості вже випущених паспортів", "кількість паспортів до виклику", { x: i, repeat: r, gas: mint });
    add("transferFrom_vs_passportsCount", "transferFrom: газ від кількості вже випущених паспортів", "кількість паспортів до виклику", { x: i, repeat: r, gas: transfer });
    if (i < Math.min(MAX_TOKENS, 150)) {
      const g = await gasOf(c.warranty.connect(manufacturer).createAgreement(id, DEMO.payoutAmount, DEMO.toleranceCycles, STUB_MODEL_VERSION, { value: DEMO.payoutAmount }));
      add("createAgreement_vs_agreementsCount", "createAgreement: газ від кількості вже створених угод", "кількість угод до виклику", { x: i, repeat: r, gas: g });
    }
  }
  console.log(`S5 (кількість паспортів), повтор ${r}/${REPEATS} готово`);
}

// ---------- S6: реєстр версій моделі ----------
for (let r = 1; r <= REPEATS; r++) {
  const registry = await ctx.ethers.deployContract("ModelRegistry", [ctx.admin.address], ctx.admin);
  await registry.waitForDeployment();
  for (let i = 0; i < 60; i++) {
    const g = await gasOf(registry.registerModel(h(`model-${r}-${i}`), h("card"), h("data"), cid(59), cid(59)));
    add("registerModel_vs_versionsCount", "registerModel: газ від кількості вже зареєстрованих версій", "кількість версій до виклику", { x: i, repeat: r, gas: g });
    if (i + 1 === 1 || (i + 1) % 10 === 0) {
      const v = Number(await ctx.ethers.provider.estimateGas({ to: await registry.getAddress(), data: registry.interface.encodeFunctionData("versions") }));
      add("view_versions_vs_versionsCount", "versions() — список усіх версій: газ виклику від кількості версій", "кількість версій у реєстрі", { x: i + 1, repeat: r, gas: v });
    }
  }
}
console.log("S6 (реєстр моделей) готово");

// ---------- S7: перший прогноз проти оновлення проти створення наряду ----------
{
  const { c, newToken } = await freshSystem();
  for (let r = 1; r <= REPEATS; r++) {
    const t = await newToken(`s7-${r}`);
    const first = await gasOf(c.orders.connect(oracle).publishPrediction(t, 1, 100, STUB_MODEL_VERSION, h(`f${t}`), cid(59)));
    const update = await gasOf(c.orders.connect(oracle).publishPrediction(t, 2, 90, STUB_MODEL_VERSION, h(`g${t}`), cid(59)));
    const order = await gasOf(c.orders.connect(oracle).publishPrediction(t, 3, 10, STUB_MODEL_VERSION, h(`o${t}`), cid(59)));
    add("publishPrediction_kinds", "publishPrediction: перший прогноз / оновлення / прогноз зі створенням наряду", "вид виклику (1 — перший, 2 — оновлення, 3 — зі створенням наряду)", { x: 1, repeat: r, gas: first, label: "перший прогноз" });
    add("publishPrediction_kinds", "publishPrediction: перший прогноз / оновлення / прогноз зі створенням наряду", "вид виклику (1 — перший, 2 — оновлення, 3 — зі створенням наряду)", { x: 2, repeat: r, gas: update, label: "оновлення" });
    add("publishPrediction_kinds", "publishPrediction: перший прогноз / оновлення / прогноз зі створенням наряду", "вид виклику (1 — перший, 2 — оновлення, 3 — зі створенням наряду)", { x: 3, repeat: r, gas: order, label: "зі створенням наряду" });
  }
}

const network = await ctx.ethers.provider.getNetwork();
const dir = outDir("exp02_gas_scaling", `inprocess-${ctx.networkName}`);
writeJson(`${dir}/raw.json`, {
  meta: { network: ctx.networkName, chainId: Number(network.chainId), repeats: REPEATS, maxRecords: MAX_CYCLES, maxTokens: MAX_TOKENS, finishedAt: new Date().toISOString() },
  series,
});
console.log(`Збережено: ${dir}/raw.json, серій: ${Object.keys(series).length}`);
