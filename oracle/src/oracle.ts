import { sha256, toUtf8Bytes } from "ethers";
import { Journal } from "./journal.ts";
import { PermanentError, withRetry, type RetryOptions } from "./retry.ts";

// --- Порти: усе зовнішнє (ланцюг, сервіс моделі, імітатор, сховище) оракул бачить лише через ці інтерфейси ---

export interface PassportRef {
  tokenId: number;
  unit: number;
}

export interface EngineInfo {
  unit: number;
  current_cycle: number;
  failure_cycle: number;
  failed: boolean;
}

export interface SensorRow {
  cycle: number;
  [sensor: string]: number;
}

export interface PredictResult {
  remaining_cycles: number;
  uncertainty_cycles: number;
  model_version: string;
  cycle: number;
}

export interface SentTx {
  hash: string;
  wait(): Promise<{ blockNumber: number; success: boolean }>;
}

export interface ChainPort {
  /** Цикл чинного прогнозу в ланцюгу; null, якщо прогнозів ще немає. */
  latestPredictionCycle(tokenId: number): Promise<number | null>;
  isFailed(tokenId: number): Promise<boolean>;
  failureRecorded(tokenId: number): Promise<boolean>;
  isModelActive(modelVersion: string): Promise<boolean>;
  receipt(txHash: string): Promise<{ blockNumber: number; success: boolean } | null>;
  sendPrediction(args: {
    tokenId: number;
    cycle: number;
    remainingCycles: number;
    modelVersion: string;
    inputHash: string;
    inputCid: string;
  }): Promise<SentTx>;
  sendFailure(tokenId: number, failureCycle: number): Promise<SentTx>;
}

export interface ModelPort {
  predict(engineId: number, rows: SensorRow[]): Promise<PredictResult>;
}

export interface SimulatorPort {
  engine(unit: number): Promise<EngineInfo>;
  readings(unit: number): Promise<SensorRow[]>;
}

export interface StorePort {
  put(data: Uint8Array): Promise<string>;
}

export interface OracleDeps {
  chain: ChainPort;
  model: ModelPort;
  simulator: SimulatorPort;
  store: StorePort;
  journal: Journal;
  retry: RetryOptions;
  /** Скільки мс чекати підтвердження надісланої транзакції, перш ніж надсилати знову. */
  resendAfterMs: number;
  now?: () => number;
  log?: (message: string) => void;
}

export type Outcome =
  | "published" // прогноз опубліковано
  | "failure_recorded" // відмову зафіксовано
  | "duplicate" // уже оброблено (журнал або ланцюг), нічого не надсилалось
  | "waiting" // транзакцію вже надіслано, чекаємо підтвердження
  | "rejected" // відхилено без повторів
  | "idle"; // нічого робити

/**
 * Оракул: бере показники двигуна, просить прогноз у моделі й публікує його в контракті MaintenanceOrders;
 * якщо двигун відмовив — фіксує відмову в WarrantyAgreement.
 *
 * Захист від подвійної обробки (три рівні):
 *  1. ключ ідемпотентності pred:<токен>:<цикл> у журналі — підтверджене не обробляється повторно;
 *  2. звірка зі станом ланцюга перед надсиланням — якщо в ланцюгу цикл уже є, нічого не надсилається;
 *  3. сам контракт відхиляє прогноз із циклом, не більшим за останній (CycleNotIncreasing).
 */
export class Oracle {
  private readonly d: OracleDeps;
  private readonly rejected = new Set<string>();

  constructor(deps: OracleDeps) {
    this.d = deps;
  }

  private log(message: string) {
    this.d.log?.(message);
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** Один прохід по всіх паспортах. Помилка одного паспорта не зупиняє інших. */
  async runOnce(passports: PassportRef[]): Promise<Record<number, Outcome | "error">> {
    const result: Record<number, Outcome | "error"> = {};
    for (const p of passports) {
      try {
        result[p.tokenId] = await this.processPassport(p);
      } catch (error) {
        result[p.tokenId] = "error";
        this.log(`паспорт ${p.tokenId}: помилка — ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return result;
  }

  async processPassport(p: PassportRef): Promise<Outcome> {
    const { chain, simulator } = this.d;
    if (await chain.isFailed(p.tokenId)) return "idle";
    const engine = await this.retried(() => simulator.engine(p.unit));
    if (engine.failed) return this.recordFailure(p, engine.failure_cycle);
    return this.publishPrediction(p, engine.current_cycle);
  }

  // --- прогноз ---

  private async publishPrediction(p: PassportRef, cycle: number): Promise<Outcome> {
    const { chain, model, simulator, store, journal } = this.d;
    const key = `pred:${p.tokenId}:${cycle}`;
    const base = { key, kind: "prediction" as const, tokenId: p.tokenId, unit: p.unit, cycle };
    const known = journal.get(key);

    // відхилене в цьому запуску не перевіряємо щоп'ять секунд; після перезапуску оцінюємо наново
    if (this.rejected.has(key)) return "rejected";

    // рівень 2: стан ланцюга — джерело істини, журнал лише пам'ять оракула.
    // Якщо журнал каже «підтверджено», а в ланцюгу цього немає (ланцюг створено заново), прогноз публікується знову.
    const last = await this.retried(() => chain.latestPredictionCycle(p.tokenId));
    if (last !== null && last >= cycle) {
      if (known?.status !== "confirmed" && known?.status !== "skipped") {
        journal.write({ ...base, status: "skipped", reason: `у ланцюгу вже є прогноз на циклі ${last}` });
      }
      return "duplicate";
    }
    if (known?.status === "confirmed" || known?.status === "skipped") {
      this.log(`${key}: журнал каже «${known.status}», але в ланцюгу цього немає; обробляємо знову`);
    }

    // транзакцію вже надсилали: дізнаємось, що з нею
    if (known?.status === "sent" && known.txHash) {
      const receipt = await this.retried(() => chain.receipt(known.txHash as string));
      if (receipt?.success) {
        journal.write({ ...known, status: "confirmed", blockNumber: receipt.blockNumber });
        return "duplicate";
      }
      const age = this.now() - Date.parse(known.ts);
      if (!receipt && age < this.d.resendAfterMs) return "waiting";
      this.log(`${key}: попередня транзакція ${known.txHash} не підтверджена, надсилаємо знову`);
    }

    // підготовка даних: однакові показники дають однаковий файл і хеш, тож повтор після збою не плодить різних версій
    const rows = await this.retried(() => simulator.readings(p.unit));
    let prediction: PredictResult;
    let predictAttempts: number;
    try {
      const r = await withRetry(() => model.predict(p.unit, rows), this.d.retry);
      prediction = r.value;
      predictAttempts = r.attempts;
    } catch (error) {
      if (error instanceof PermanentError) {
        journal.write({ ...base, status: "rejected", reason: error.code, error: error.message });
        this.rejected.add(key);
        this.log(`${key}: модель відхилила дані (${error.code})`);
        return "rejected";
      }
      throw error;
    }

    if (!(await this.retried(() => chain.isModelActive(prediction.model_version)))) {
      journal.write({ ...base, status: "rejected", reason: "model_not_active", modelVersion: prediction.model_version, error: "Версія моделі не зареєстрована в ModelRegistry або виведена з ужитку" });
      this.rejected.add(key);
      this.log(`${key}: версія моделі ${prediction.model_version} не діюча в реєстрі, прогноз не публікується`);
      return "rejected";
    }

    const inputFile = toUtf8Bytes(
      JSON.stringify({ tokenId: p.tokenId, unit: p.unit, cycle, modelVersion: prediction.model_version, rows }),
    );
    const inputHash = sha256(inputFile);
    const inputCid = await this.retried(() => store.put(inputFile));
    const remainingCycles = Math.max(0, Math.round(prediction.remaining_cycles));
    const prepared = {
      ...base,
      remainingCycles,
      uncertaintyCycles: prediction.uncertainty_cycles,
      modelVersion: prediction.model_version,
      inputHash,
      inputCid,
      attempts: predictAttempts,
    };
    journal.write({ ...prepared, status: "pending" });

    try {
      const { value: tx, attempts } = await withRetry(
        () =>
          chain.sendPrediction({ tokenId: p.tokenId, cycle, remainingCycles, modelVersion: prediction.model_version, inputHash, inputCid }),
        this.d.retry,
      );
      journal.write({ ...prepared, status: "sent", txHash: tx.hash, attempts });
      const receipt = await tx.wait();
      if (!receipt.success) throw new PermanentError("reverted", `Транзакцію ${tx.hash} відхилено контрактом`);
      journal.write({ ...prepared, status: "confirmed", txHash: tx.hash, blockNumber: receipt.blockNumber, attempts });
      this.log(`${key}: прогноз ${remainingCycles} циклів опубліковано, транзакція ${tx.hash}`);
      return "published";
    } catch (error) {
      // рівень 3: контракт сам не пускає цикл, що не зріс, — хтось уже опублікував
      if (error instanceof Error && /CycleNotIncreasing/.test(error.message)) {
        journal.write({ ...prepared, status: "skipped", reason: "контракт: цикл не зріс (CycleNotIncreasing)" });
        return "duplicate";
      }
      if (error instanceof PermanentError) {
        journal.write({ ...prepared, status: "rejected", reason: error.code, error: error.message });
        this.rejected.add(key);
        return "rejected";
      }
      throw error;
    }
  }

  // --- відмова ---

  private async recordFailure(p: PassportRef, failureCycle: number): Promise<Outcome> {
    const { chain, journal } = this.d;
    const key = `failure:${p.tokenId}`;
    const base = { key, kind: "failure" as const, tokenId: p.tokenId, unit: p.unit, cycle: failureCycle };
    const known = journal.get(key);
    if (this.rejected.has(key)) return "rejected";
    if (await this.retried(() => chain.failureRecorded(p.tokenId))) {
      if (known?.status !== "confirmed" && known?.status !== "skipped") {
        journal.write({ ...base, status: "skipped", reason: "відмова вже зафіксована в ланцюгу" });
      }
      return "duplicate";
    }
    if (known?.status === "sent" && known.txHash) {
      const receipt = await this.retried(() => chain.receipt(known.txHash as string));
      if (receipt?.success) {
        journal.write({ ...known, status: "confirmed", blockNumber: receipt.blockNumber });
        return "duplicate";
      }
      if (!receipt && this.now() - Date.parse(known.ts) < this.d.resendAfterMs) return "waiting";
    }
    try {
      const { value: tx, attempts } = await withRetry(() => chain.sendFailure(p.tokenId, failureCycle), this.d.retry);
      journal.write({ ...base, status: "sent", txHash: tx.hash, attempts });
      const receipt = await tx.wait();
      if (!receipt.success) throw new PermanentError("reverted", `Транзакцію ${tx.hash} відхилено контрактом`);
      journal.write({ ...base, status: "confirmed", txHash: tx.hash, blockNumber: receipt.blockNumber, attempts });
      this.log(`${key}: відмову на циклі ${failureCycle} зафіксовано, транзакція ${tx.hash}`);
      return "failure_recorded";
    } catch (error) {
      if (error instanceof PermanentError) {
        journal.write({ ...base, status: "rejected", reason: error.code, error: error.message });
        this.rejected.add(key);
        return "rejected";
      }
      throw error;
    }
  }

  private async retried<T>(fn: () => Promise<T>): Promise<T> {
    return (await withRetry(fn, this.d.retry)).value;
  }
}
