// Клієнт API. Усі типи відповідають /docs (OpenAPI) сервера.

export interface Config {
  network: string;
  chainId: number;
  maintenanceThreshold: number;
  rpcUrl: string | null;
  contracts: Record<"EquipmentPassport" | "MaintenanceOrders" | "WarrantyAgreement" | "ModelRegistry", string>;
  passports: { tokenId: number; unit: number; serial: string }[];
}

export interface Order {
  id: number;
  state: string;
  cost: string;
  contractor: string;
  fundingDeadline: number;
  confirmDeadline: number;
  reportHash: string;
}

export interface Agreement {
  status: string;
  manufacturer: string;
  payoutAmount: string;
  toleranceCycles: number;
  modelVersion: string;
}

export interface PassportSummary {
  tokenId: number;
  unit: number;
  serial: string;
  owner: string | null;
  issuer: string | null;
  failed: boolean;
  prediction: { cycle: number; remainingCycles: number; modelVersion: string; modelStatus: string } | null;
  order: Order | null;
  agreement: Agreement | null;
  failure: { recorded: boolean; cycle: number };
  claim: { outcome: "paid" | "rejected"; reason: string; amount: string } | null;
}

export interface PredictionRow {
  cycle: number;
  remainingCycles: number;
  modelVersion: string;
  modelStatus: string;
  inputHash: string;
  inputCid: string;
  txHash: string;
  blockNumber: number;
  timestamp: number;
}

export interface Factor {
  sensor: string;
  label: string;
  impact_cycles: number;
}

export interface Decision {
  tokenId: number;
  unit: number;
  cycle: number;
  remainingCycles: number;
  modelVersion: string;
  inputHash: string;
  txHash: string | null;
  blockNumber: number | null;
  order: Order | null;
  explanation:
    | { available: false; reason: string }
    | { available: true; method: string | null; uncertaintyCycles: number; interval90: [number, number]; factors: Factor[]; reproduced: boolean; serviceModelVersion: string };
}

export interface Check {
  id: string;
  title: string;
  ok: boolean;
  expected?: string;
  actual?: string;
  note?: string;
}

export interface Verification {
  tokenId: number;
  ok: boolean;
  checkedAt: string;
  checks: Check[];
}

export interface ModelRecord {
  version: string;
  status: "None" | "Active" | "Deprecated";
  registeredAt: number;
  registrar: string;
  cardHash: string;
  dataHash: string;
  modelCid: string | null;
  cardCid: string | null;
}

export interface JournalEntry {
  key: string;
  kind: "prediction" | "failure";
  tokenId: number;
  unit: number;
  cycle: number;
  status: string;
  ts: string;
  remainingCycles?: number;
  txHash?: string;
  reason?: string;
  error?: string;
}

export interface Engine {
  unit: number;
  current_cycle: number;
  last_known_cycle: number;
  failure_cycle: number;
  at_end: boolean;
  failed: boolean;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      message = ((await response.json()) as { error?: { message?: string } }).error?.message ?? message;
    } catch {
      /* не JSON */
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

// Мітка часу останньої підтвердженої транзакції: API за нею скидає кеш підсумків, і сайт одразу бачить новий стан.
let freshMark = 0;
export const markFresh = () => {
  freshMark = Date.now();
};

export const api = {
  config: () => request<Config>("/api/config"),
  passports: () => request<PassportSummary[]>(`/api/passports${freshMark ? `?fresh=${freshMark}` : ""}`),
  predictions: (id: number) => request<PredictionRow[]>(`/api/passports/${id}/predictions${freshMark ? `?fresh=${freshMark}` : ""}`),
  decision: (id: number) => request<Decision>(`/api/passports/${id}/decision${freshMark ? `?fresh=${freshMark}` : ""}`),
  verify: (id: number) => request<Verification>(`/api/passports/${id}/verify`, { method: "POST" }),
  /** Зв'язує випущений паспорт із двигуном імітатора: після цього оракул публікує прогнози для нього. */
  registerPassport: (p: { tokenId: number; unit: number; serial: string }) =>
    request<{ tokenId: number; unit: number; serial: string }>("/api/passports", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(p) }),
  models: () => request<ModelRecord[]>("/api/models"),
  journal: (limit = 12) => request<JournalEntry[]>(`/api/oracle/journal?limit=${limit}`),
  engines: () => request<Engine[]>("/api/simulator/engines"),
  simulator: (unit: number, action: "advance" | "fail" | "reset", cycles?: number) =>
    request<Engine>(`/api/simulator/${unit}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(cycles ? { cycles } : {}) }),
  uploadFile: (bytes: ArrayBuffer) => request<{ cid: string; hash: string; size: number }>("/api/files", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: bytes }),
  fileUrl: (cid: string) => `/api/files/${encodeURIComponent(cid)}`,
};
