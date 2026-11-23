import { sha256, toUtf8Bytes } from "ethers";
import { DEMO } from "./config.ts";
import type { Ctx } from "./context.ts";
import {
  STUB_MODEL_VERSION,
  publishStubPredictions,
  reportStubFailure,
} from "./oracleStub.ts";
import type { FileStore } from "./storage.ts";
import {
  Recorder,
  mintAndTransfer,
  type Contracts,
  type StoredFile,
} from "./system.ts";

export interface ScenarioResult {
  tokenId: bigint;
  orderId: bigint;
  files: StoredFile[];
}

/**
 * Головний сценарій теми (ЛР 2, крок 8): від випуску паспорта до гарантійної виплати.
 *  1. виробник випускає паспорт і передає його власнику;
 *  2. виробник створює гарантійну угоду з депозитом;
 *  3. оракул (заглушка) публікує прогнози; останній (залишок ≤ 20) створює наряд;
 *  4. власник фінансує наряд, підрядник приймає, виконує й здає роботу, власник підтверджує;
 *  5. підрядник виводить оплату;
 *  6. оракул фіксує відмову раніше за прогноз мінус допуск — гарантійна виплата власнику, він її виводить.
 */
export async function runMainScenario(
  ctx: Ctx,
  c: Contracts,
  store: FileStore,
  rec: Recorder,
  serialNumber: string,
): Promise<ScenarioResult> {
  const { manufacturer, owner, contractor, oracle } = ctx;
  const files: StoredFile[] = [];
  const startBlock = await ctx.ethers.provider.getBlockNumber();
  // 1. паспорт
  const { tokenId, doc } = await mintAndTransfer(
    ctx,
    c,
    store,
    rec,
    serialNumber,
  );
  files.push(doc);

  // 2. гарантійна угода
  await rec.send(
    "Виробник створює гарантійну угоду",
    "createAgreement",
    c.warranty
      .connect(manufacturer)
      .createAgreement(
        tokenId,
        DEMO.payoutAmount,
        DEMO.toleranceCycles,
        STUB_MODEL_VERSION,
        {
          value: DEMO.payoutAmount,
        },
      ),
  );

  // 3. прогнози; останній створює наряд
  await publishStubPredictions(c, oracle, store, rec, tokenId, [
    { cycle: 50, remainingCycles: 70 },
    { cycle: 100, remainingCycles: 35 },
    { cycle: 130, remainingCycles: 18 },
  ]);
  const orderId = await c.orders.latestOrderId(tokenId);
  if (orderId === 0n) throw new Error("Наряд не створено");

  // 4. наряд
  await rec.send(
    "Власник фінансує наряд",
    "fundOrder",
    c.orders.connect(owner).fundOrder(orderId, { value: DEMO.serviceCost }),
  );
  await rec.send(
    "Підрядник приймає наряд",
    "acceptOrder",
    c.orders.connect(contractor).acceptOrder(orderId),
  );

  const report = toUtf8Bytes(
    `Звіт про ремонт за нарядом №${orderId}, агрегат ${serialNumber}`,
  );
  const reportCid = await store.put(report);
  const reportHash = sha256(report);
  files.push({ kind: "repair-report", id: reportCid, hash: reportHash });
  await rec.send(
    "Підрядник здає роботу",
    "markDone",
    c.orders.connect(contractor).markDone(orderId, reportHash, reportCid),
  );
  await rec.send(
    "Власник підтверджує роботу",
    "confirmWork",
    c.orders.connect(owner).confirmWork(orderId),
  );

  // 5. оплата підряднику
  await rec.send(
    "Підрядник виводить оплату",
    "withdraw",
    c.orders.connect(contractor).withdraw(),
  );

  // 6. відмова раніше за прогноз мінус допуск (130 + 18 − 10 = 138 > 135) — гарантійна виплата
  await reportStubFailure(c, oracle, rec, tokenId, 135);
  await rec.send(
    "Власник виводить гарантійну виплату",
    "withdraw",
    c.warranty.connect(owner).withdraw(),
  );

  // файл вхідних даних останнього прогнозу — для перевірки цілісності
  const prediction = await c.orders.latestPrediction(tokenId);
  const inputCid = await findInputCid(c, tokenId, startBlock);
  files.push({
    kind: "prediction-input",
    id: inputCid,
    hash: prediction.inputHash,
  });

  return { tokenId, orderId, files };
}

/** CID вхідних даних береться з події PredictionPublished (у стані контракту його немає, NFR-7). */
async function findInputCid(
  c: Contracts,
  tokenId: bigint,
  fromBlock: number,
): Promise<string> {
  const events = await c.orders.queryFilter(
    c.orders.filters.PredictionPublished(tokenId),
    fromBlock,
  );
  const last = events[events.length - 1];
  if (!last) throw new Error("Подій PredictionPublished не знайдено");
  return last.args.inputCid;
}
