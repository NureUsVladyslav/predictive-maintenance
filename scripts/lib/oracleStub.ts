import { sha256, toUtf8Bytes, type Signer } from "ethers";
import type { FileStore } from "./storage.ts";
import { Recorder, type Contracts } from "./system.ts";

/**
 * Заглушка оракула (ЛР 2, крок 4): моделі ще немає, тому прогнози — тестові числа.
 * Від імені оракула вона надсилає в контракти ті самі виклики, що надсилатиме справжній сервіс
 * у ЛР 3: publishPrediction (результат, версія моделі, хеш вхідних даних) і recordFailure.
 * У ЛР 3 заглушку просто замінить справжній сервіс.
 */
export const STUB_MODEL_VERSION = sha256(toUtf8Bytes("oracle-stub-model-v0"));

export interface StubPrediction {
  cycle: number;
  remainingCycles: number;
}

/** Тестовий файл вхідних даних: «вікно показників» із детермінованих чисел. Реальних даних датчиків тут немає. */
export function buildInputFile(tokenId: bigint, cycle: number): Uint8Array {
  const window = Array.from({ length: 5 }, (_, row) =>
    Array.from({ length: 14 }, (_, sensor) => Number((cycle * 0.01 + row * 0.1 + sensor).toFixed(3))),
  );
  const file = {
    note: "ТЕСТОВІ ДАНІ заглушки оракула, не реальні показники датчиків",
    tokenId: tokenId.toString(),
    cycle,
    window,
  };
  return toUtf8Bytes(JSON.stringify(file));
}

/** Публікує послідовність тестових прогнозів від імені оракула. */
export async function publishStubPredictions(
  c: Contracts,
  oracle: Signer,
  store: FileStore,
  rec: Recorder,
  tokenId: bigint,
  predictions: StubPrediction[],
): Promise<void> {
  for (const p of predictions) {
    const file = buildInputFile(tokenId, p.cycle);
    const inputCid = await store.put(file); // файл — у сховище
    const inputHash = sha256(file); // хеш — у контракт
    await rec.send(
      `Оракул: прогноз на циклі ${p.cycle} (залишок ${p.remainingCycles})`,
      "publishPrediction",
      c.orders
        .connect(oracle)
        .publishPrediction(tokenId, p.cycle, p.remainingCycles, STUB_MODEL_VERSION, inputHash, inputCid),
    );
  }
}

/** Фіксує відмову агрегата від імені оракула. */
export async function reportStubFailure(
  c: Contracts,
  oracle: Signer,
  rec: Recorder,
  tokenId: bigint,
  failureCycle: number,
): Promise<void> {
  await rec.send(
    `Оракул: відмова агрегата на циклі ${failureCycle}`,
    "recordFailure",
    c.warranty.connect(oracle).recordFailure(tokenId, failureCycle),
  );
}
