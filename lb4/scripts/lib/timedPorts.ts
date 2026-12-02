import type { ChainPort, ModelPort, SimulatorPort, StorePort } from "../../../oracle/src/oracle.ts";
import { nowMs } from "./util.ts";

/** Одне вимірювання: до якого компонента належить виклик, що це за операція, скільки мс. */
export interface Segment {
  phase: string;
  component: "simulator" | "model" | "storage" | "chain-read" | "chain-send" | "chain-confirm" | "api" | "oracle";
  op: string;
  ms: number;
}

export class Segments {
  readonly list: Segment[] = [];
  phase = "";
  add(component: Segment["component"], op: string, ms: number) {
    this.list.push({ phase: this.phase, component, op, ms });
  }
  async time<T>(component: Segment["component"], op: string, fn: () => Promise<T>): Promise<T> {
    const t0 = nowMs();
    try {
      return await fn();
    } finally {
      this.add(component, op, nowMs() - t0);
    }
  }
}

/**
 * Обгортки навколо портів оракула (ChainPort, ModelPort, SimulatorPort, StorePort): кожен виклик вимірюється й
 * записується в Segments. Сам оракул (oracle/src/oracle.ts) не змінюється: це той самий код, що працює в системі.
 */
export function instrument(
  s: Segments,
  ports: { chain: ChainPort; model: ModelPort; simulator: SimulatorPort; store: StorePort },
): { chain: ChainPort; model: ModelPort; simulator: SimulatorPort; store: StorePort } {
  const { chain, model, simulator, store } = ports;
  const wrapTx = async (op: string, make: () => Promise<{ hash: string; wait(): Promise<{ blockNumber: number; success: boolean }> }>) => {
    const tx = await s.time("chain-send", op, make);
    return {
      hash: tx.hash,
      wait: () => s.time("chain-confirm", op, () => tx.wait()),
    };
  };
  return {
    chain: {
      latestPredictionCycle: (t) => s.time("chain-read", "latestPredictionCycle", () => chain.latestPredictionCycle(t)),
      isFailed: (t) => s.time("chain-read", "isFailed", () => chain.isFailed(t)),
      failureRecorded: (t) => s.time("chain-read", "failureRecorded", () => chain.failureRecorded(t)),
      isModelActive: (v) => s.time("chain-read", "isModelActive", () => chain.isModelActive(v)),
      receipt: (h) => s.time("chain-read", "receipt", () => chain.receipt(h)),
      sendPrediction: (a) => wrapTx("publishPrediction", () => chain.sendPrediction(a)),
      sendFailure: (t, c) => wrapTx("recordFailure", () => chain.sendFailure(t, c)),
    },
    model: { predict: (id, rows) => s.time("model", "predict", () => model.predict(id, rows)) },
    simulator: {
      engine: (u) => s.time("simulator", "engine", () => simulator.engine(u)),
      readings: (u) => s.time("simulator", "readings", () => simulator.readings(u)),
    },
    store: { put: (d) => s.time("storage", "put", () => store.put(d)) },
  };
}
