import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Journal } from "../src/journal.ts";
import { Oracle, type ChainPort, type EngineInfo, type ModelPort, type OracleDeps, type SensorRow } from "../src/oracle.ts";
import { PermanentError, withRetry } from "../src/retry.ts";

const VERSION = "0x" + "ab".repeat(32);
const PASSPORT = { tokenId: 1, unit: 41 };

/** Підроблений ланцюг: рахує надіслані транзакції й пам'ятає останній цикл. */
function fakeChain(over: Partial<ChainPort> = {}) {
  const calls = { prediction: [] as { cycle: number; remainingCycles: number; inputHash: string }[], failure: [] as number[] };
  let last: number | null = null;
  let failureDone = false;
  const chain: ChainPort = {
    latestPredictionCycle: async () => last,
    isFailed: async () => false,
    failureRecorded: async () => failureDone,
    isModelActive: async (v) => v === VERSION,
    receipt: async () => null,
    sendPrediction: async (a) => {
      calls.prediction.push({ cycle: a.cycle, remainingCycles: a.remainingCycles, inputHash: a.inputHash });
      last = a.cycle;
      return { hash: `0xtx${calls.prediction.length}`, wait: async () => ({ blockNumber: 10, success: true }) };
    },
    sendFailure: async (_t, cycle) => {
      calls.failure.push(cycle);
      failureDone = true;
      return { hash: "0xfail", wait: async () => ({ blockNumber: 11, success: true }) };
    },
    ...over,
  };
  return { chain, calls };
}

const rows: SensorRow[] = [{ cycle: 72, s2: 1 }, { cycle: 73, s2: 2 }];
const okModel: ModelPort = { predict: async () => ({ remaining_cycles: 57.4, uncertainty_cycles: 14, model_version: VERSION, cycle: 73 }) };

function build(over: { chain?: ChainPort; model?: ModelPort; engine?: Partial<EngineInfo>; journal?: Journal; now?: () => number; retries?: number } = {}) {
  const sleeps: number[] = [];
  const stored: Uint8Array[] = [];
  const journal = over.journal ?? new Journal(null);
  const deps: OracleDeps = {
    chain: over.chain ?? fakeChain().chain,
    model: over.model ?? okModel,
    simulator: {
      engine: async () => ({ unit: 41, current_cycle: 73, failure_cycle: 141, failed: false, ...over.engine }),
      readings: async () => rows,
    },
    store: { put: async (d) => (stored.push(d), `cid-${stored.length}`) },
    journal,
    retry: { retries: over.retries ?? 3, baseMs: 100, maxMs: 1000, sleep: async (ms) => void sleeps.push(ms) },
    resendAfterMs: 60_000,
    now: over.now,
  };
  return { oracle: new Oracle(deps), journal, sleeps, stored };
}

describe("оракул: публікація прогнозу", () => {
  it("публікує прогноз: округлений залишок, версія моделі, хеш і CID вхідних даних, запис у журналі", async () => {
    const { chain, calls } = fakeChain();
    const { oracle, journal, stored } = build({ chain });
    assert.equal(await oracle.processPassport(PASSPORT), "published");
    assert.equal(calls.prediction.length, 1);
    assert.equal(calls.prediction[0].remainingCycles, 57);
    assert.equal(stored.length, 1);
    const entry = journal.get("pred:1:73")!;
    assert.equal(entry.status, "confirmed");
    assert.equal(entry.modelVersion, VERSION);
    assert.equal(entry.txHash, "0xtx1");
    assert.equal(entry.inputCid, "cid-1");
  });

  it("повторний прохід на тому самому циклі нічого не надсилає (ідемпотентність за журналом)", async () => {
    const { chain, calls } = fakeChain();
    const { oracle } = build({ chain });
    await oracle.processPassport(PASSPORT);
    assert.equal(await oracle.processPassport(PASSPORT), "duplicate");
    assert.equal(calls.prediction.length, 1);
  });

  it("після перезапуску (новий екземпляр, той самий файл журналу) подвійної публікації немає", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "oracle-")), "journal.jsonl");
    const { chain, calls } = fakeChain();
    await build({ chain, journal: new Journal(file) }).oracle.processPassport(PASSPORT);
    const restarted = build({ chain, journal: new Journal(file) });
    assert.equal(await restarted.oracle.processPassport(PASSPORT), "duplicate");
    assert.equal(calls.prediction.length, 1);
  });

  it("якщо в ланцюгу цикл уже є (журнал втрачено), нічого не надсилається", async () => {
    const { chain, calls } = fakeChain({ latestPredictionCycle: async () => 73 });
    const { oracle, journal } = build({ chain });
    assert.equal(await oracle.processPassport(PASSPORT), "duplicate");
    assert.equal(calls.prediction.length, 0);
    assert.equal(journal.get("pred:1:73")!.status, "skipped");
  });

  it("контракт відхилив цикл, що не зріс (гонка двох оракулів): це не помилка, запис skipped", async () => {
    const { chain } = fakeChain({
      sendPrediction: async () => {
        throw new PermanentError("revert:CycleNotIncreasing", "Контракт відхилив транзакцію: CycleNotIncreasing");
      },
    });
    const { oracle, journal } = build({ chain });
    assert.equal(await oracle.processPassport(PASSPORT), "duplicate");
    assert.equal(journal.get("pred:1:73")!.status, "skipped");
  });

  it("журнал застарів (ланцюг створено заново): «підтверджене» в журналі, але в ланцюгу немає — публікується знову", async () => {
    const journal = new Journal(null);
    journal.write({ key: "pred:1:73", kind: "prediction", tokenId: 1, unit: 41, cycle: 73, status: "confirmed", txHash: "0xstale" });
    const { chain, calls } = fakeChain(); // у ланцюгу прогнозів немає
    const { oracle } = build({ chain, journal });
    assert.equal(await oracle.processPassport(PASSPORT), "published");
    assert.equal(calls.prediction.length, 1);
    assert.equal(journal.get("pred:1:73")!.txHash, "0xtx1");
  });

  it("повторні проходи не роздувають журнал: запис про вже опубліковане не дописується щоразу", async () => {
    const { chain } = fakeChain();
    const { oracle, journal } = build({ chain });
    await oracle.processPassport(PASSPORT);
    const before = journal.entries().length;
    for (let i = 0; i < 5; i++) await oracle.processPassport(PASSPORT);
    assert.equal(journal.entries().length, before);
  });

  it("новий цикл після старого публікується окремо", async () => {
    const { chain, calls } = fakeChain();
    let cycle = 73;
    const a = build({ chain });
    await a.oracle.processPassport(PASSPORT);
    cycle = 83;
    const b = new Oracle({
      chain,
      model: okModel,
      simulator: { engine: async () => ({ unit: 41, current_cycle: cycle, failure_cycle: 141, failed: false }), readings: async () => rows },
      store: { put: async () => "cid" },
      journal: a.journal,
      retry: { retries: 0, baseMs: 1, maxMs: 1 },
      resendAfterMs: 1000,
    });
    assert.equal(await b.processPassport(PASSPORT), "published");
    assert.deepEqual(calls.prediction.map((p) => p.cycle), [73, 83]);
  });

  it("однакові показники дають однаковий хеш вхідних даних", async () => {
    const hashes: string[] = [];
    for (let i = 0; i < 2; i++) {
      const { chain, calls } = fakeChain();
      await build({ chain }).oracle.processPassport(PASSPORT);
      hashes.push(calls.prediction[0].inputHash);
    }
    assert.equal(hashes[0], hashes[1]);
  });
});

describe("оракул: збої й повтори", () => {
  it("тимчасова помилка моделі: повтори з подвоєнням паузи, потім успіх", async () => {
    let n = 0;
    const model: ModelPort = {
      predict: async (...args) => {
        if (++n <= 2) throw new Error("сервіс недоступний");
        return okModel.predict(...args);
      },
    };
    const { chain, calls } = fakeChain();
    const { oracle, sleeps, journal } = build({ chain, model });
    assert.equal(await oracle.processPassport(PASSPORT), "published");
    assert.deepEqual(sleeps, [100, 200]);
    assert.equal(calls.prediction.length, 1);
    assert.equal(journal.get("pred:1:73")!.attempts, 1);
  });

  it("постійна помилка моделі (аномальні дані): без повторів, прогноз не публікується", async () => {
    let n = 0;
    const model: ModelPort = {
      predict: async () => {
        n++;
        throw new PermanentError("anomalous_input", "значення поза межами");
      },
    };
    const { chain, calls } = fakeChain();
    const { oracle, journal, sleeps } = build({ chain, model });
    assert.equal(await oracle.processPassport(PASSPORT), "rejected");
    assert.equal(n, 1);
    assert.equal(sleeps.length, 0);
    assert.equal(calls.prediction.length, 0);
    assert.equal(journal.get("pred:1:73")!.reason, "anomalous_input");
  });

  it("після вичерпання повторів помилка спливає, а записів про публікацію немає", async () => {
    const model: ModelPort = { predict: async () => { throw new Error("недоступний"); } };
    const { chain, calls } = fakeChain();
    const { oracle, journal } = build({ chain, model, retries: 2 });
    await assert.rejects(oracle.processPassport(PASSPORT), /недоступний/);
    assert.equal(calls.prediction.length, 0);
    assert.equal(journal.get("pred:1:73"), undefined);
  });

  it("версія моделі не зареєстрована в реєстрі: прогноз не публікується", async () => {
    const model: ModelPort = { predict: async () => ({ remaining_cycles: 50, uncertainty_cycles: 10, model_version: "0x" + "cd".repeat(32), cycle: 73 }) };
    const { chain, calls } = fakeChain();
    const { oracle, journal } = build({ chain, model });
    assert.equal(await oracle.processPassport(PASSPORT), "rejected");
    assert.equal(calls.prediction.length, 0);
    assert.equal(journal.get("pred:1:73")!.reason, "model_not_active");
  });

  it("транзакцію надіслано, але оракул упав: після перезапуску підтверджена транзакція не надсилається вдруге", async () => {
    const journal = new Journal(null);
    journal.write({ key: "pred:1:73", kind: "prediction", tokenId: 1, unit: 41, cycle: 73, status: "sent", txHash: "0xold" });
    const { chain, calls } = fakeChain({ receipt: async () => ({ blockNumber: 7, success: true }) });
    const { oracle } = build({ chain, journal });
    assert.equal(await oracle.processPassport(PASSPORT), "duplicate");
    assert.equal(calls.prediction.length, 0);
    assert.equal(journal.get("pred:1:73")!.status, "confirmed");
  });

  it("транзакція ще не підтверджена: спершу чекаємо, після таймауту надсилаємо знову", async () => {
    const journal = new Journal(null);
    const t0 = Date.parse("2026-11-24T10:00:00Z");
    journal.write({ key: "pred:1:73", kind: "prediction", tokenId: 1, unit: 41, cycle: 73, status: "sent", txHash: "0xold" }, new Date(t0));
    const { chain, calls } = fakeChain();
    let now = t0 + 10_000;
    const { oracle } = build({ chain, journal, now: () => now });
    assert.equal(await oracle.processPassport(PASSPORT), "waiting");
    assert.equal(calls.prediction.length, 0);
    now = t0 + 120_000;
    assert.equal(await oracle.processPassport(PASSPORT), "published");
    assert.equal(calls.prediction.length, 1);
  });

  it("помилка одного паспорта не зупиняє обробку інших", async () => {
    const { chain, calls } = fakeChain();
    const bad: ModelPort = {
      predict: async (unit, r) => {
        if (unit === 41) throw new Error("збій");
        return okModel.predict(unit, r);
      },
    };
    const { oracle } = build({ chain, model: bad, retries: 0 });
    const result = await oracle.runOnce([PASSPORT, { tokenId: 2, unit: 36 }]);
    assert.deepEqual(result, { 1: "error", 2: "published" });
    assert.equal(calls.prediction.length, 1);
  });
});

describe("оракул: відмова агрегата", () => {
  it("відмову фіксує один раз, повторний прохід нічого не надсилає", async () => {
    const { chain, calls } = fakeChain();
    const { oracle, journal } = build({ chain, engine: { failed: true } });
    assert.equal(await oracle.processPassport(PASSPORT), "failure_recorded");
    assert.deepEqual(calls.failure, [141]);
    assert.equal(journal.get("failure:1")!.status, "confirmed");
    assert.equal(await oracle.processPassport(PASSPORT), "duplicate");
    assert.equal(calls.failure.length, 1);
  });

  it("агрегат, що вже позначений як відмовивший у ланцюгу, пропускається", async () => {
    const { chain, calls } = fakeChain({ isFailed: async () => true });
    const { oracle } = build({ chain, engine: { failed: true } });
    assert.equal(await oracle.processPassport(PASSPORT), "idle");
    assert.equal(calls.failure.length + calls.prediction.length, 0);
  });
});

describe("withRetry", () => {
  it("PermanentError не повторюється", async () => {
    let n = 0;
    await assert.rejects(withRetry(async () => { n++; throw new PermanentError("x", "y"); }, { retries: 5, baseMs: 1, maxMs: 1, sleep: async () => {} }));
    assert.equal(n, 1);
  });
  it("пауза росте вдвічі, але не перевищує maxMs", async () => {
    const sleeps: number[] = [];
    await assert.rejects(withRetry(async () => { throw new Error("x"); }, { retries: 4, baseMs: 100, maxMs: 300, sleep: async (ms) => void sleeps.push(ms) }));
    assert.deepEqual(sleeps, [100, 200, 300, 300]);
  });
});

describe("журнал", () => {
  it("записи зберігаються у файлі й читаються після перезапуску, остання версія запису перемагає", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "journal-")), "j.jsonl");
    const j = new Journal(file);
    j.write({ key: "k", kind: "prediction", tokenId: 1, unit: 1, cycle: 1, status: "pending" });
    j.write({ key: "k", kind: "prediction", tokenId: 1, unit: 1, cycle: 1, status: "confirmed", txHash: "0x1" });
    const reopened = new Journal(file);
    assert.equal(reopened.get("k")!.status, "confirmed");
    assert.equal(reopened.entries().length, 2);
  });
});
