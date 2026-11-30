import { Contract, JsonRpcProvider, NonceManager, Wallet, isError, type InterfaceAbi } from "ethers";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ChainPort, EngineInfo, ModelPort, PredictResult, SensorRow, SimulatorPort } from "./oracle.ts";
import { PermanentError } from "./retry.ts";

const abi = (name: string): InterfaceAbi => JSON.parse(readFileSync(path.resolve("abi", `${name}.json`), "utf8")) as InterfaceAbi;

export interface ChainConfig {
  rpcUrl: string;
  privateKey: string;
  orders: string;
  warranty: string;
  registry: string;
}

/** Перетворює відкат транзакції на PermanentError з назвою помилки контракту; усе інше (мережа) лишається тимчасовим. */
function mapChainError(error: unknown): never {
  if (isError(error, "CALL_EXCEPTION")) {
    const name = error.revert?.name ?? error.reason ?? "unknown";
    throw new PermanentError(`revert:${name}`, `Контракт відхилив транзакцію: ${name}`);
  }
  throw error;
}

export function createChain(config: ChainConfig): ChainPort & { address: string } {
  const provider = new JsonRpcProvider(config.rpcUrl);
  const wallet = new NonceManager(new Wallet(config.privateKey, provider));
  const orders = new Contract(config.orders, abi("MaintenanceOrders"), wallet);
  const warranty = new Contract(config.warranty, abi("WarrantyAgreement"), wallet);
  const registry = new Contract(config.registry, abi("ModelRegistry"), provider);

  const track = (response: { hash: string; wait(): Promise<{ blockNumber: number; status: number | null } | null> }) => ({
    hash: response.hash,
    wait: async () => {
      try {
        const receipt = await response.wait();
        if (!receipt) throw new Error("порожнє підтвердження");
        return { blockNumber: receipt.blockNumber, success: receipt.status === 1 };
      } catch (error) {
        return mapChainError(error);
      }
    },
  });

  return {
    address: (wallet.signer as Wallet).address,
    async latestPredictionCycle(tokenId) {
      const [exists, cycle] = (await orders.latestPrediction(tokenId)) as [boolean, bigint];
      return exists ? Number(cycle) : null;
    },
    async isFailed(tokenId) {
      return (await orders.isFailed(tokenId)) as boolean;
    },
    async failureRecorded(tokenId) {
      const [recorded] = (await warranty.failureOf(tokenId)) as [boolean, bigint];
      return recorded;
    },
    async isModelActive(modelVersion) {
      return (await registry.isActive(modelVersion)) as boolean;
    },
    async receipt(txHash) {
      const r = await provider.getTransactionReceipt(txHash);
      return r ? { blockNumber: r.blockNumber, success: r.status === 1 } : null;
    },
    async sendPrediction(a) {
      try {
        return track(await orders.publishPrediction(a.tokenId, a.cycle, a.remainingCycles, a.modelVersion, a.inputHash, a.inputCid));
      } catch (error) {
        return mapChainError(error);
      }
    },
    async sendFailure(tokenId, failureCycle) {
      try {
        return track(await warranty.recordFailure(tokenId, failureCycle));
      } catch (error) {
        return mapChainError(error);
      }
    },
  };
}

async function request<T>(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 15_000) });
  } catch (error) {
    throw new Error(`Немає зв'язку з ${url}: ${error instanceof Error ? error.message : String(error)}`); // тимчасова помилка
  }
  if (response.ok) return (await response.json()) as T;
  const body = await response.text();
  // 4xx — запит помилковий, повтор нічого не змінить; 5xx — тимчасово
  if (response.status >= 400 && response.status < 500) {
    let code = `http_${response.status}`;
    try {
      const detail = (JSON.parse(body) as { detail?: { code?: string } }).detail;
      if (detail?.code) code = detail.code;
    } catch {
      /* тіло не JSON */
    }
    throw new PermanentError(code, `${url}: HTTP ${response.status} ${body.slice(0, 300)}`);
  }
  throw new Error(`${url}: HTTP ${response.status}`);
}

export function createModelClient(baseUrl: string): ModelPort {
  return {
    async predict(engineId, rows) {
      return request<PredictResult>(`${baseUrl}/predict`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ engine_id: engineId, rows, explain: false }),
      });
    },
  };
}

export function createSimulatorClient(baseUrl: string): SimulatorPort {
  return {
    engine: (unit) => request<EngineInfo>(`${baseUrl}/engines/${unit}`),
    readings: async (unit) => (await request<{ rows: SensorRow[] }>(`${baseUrl}/engines/${unit}/readings`)).rows,
  };
}
