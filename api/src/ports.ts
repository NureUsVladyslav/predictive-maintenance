// Порти API: усе зовнішнє (ланцюг, сервіс моделі, імітатор, файлове сховище, журнал оракула) подається ззовні,
// тому тести підставляють підробки, а server.ts — справжні реалізації.

export type ModelStatus = "None" | "Active" | "Deprecated";

export interface PredictionEvent {
  cycle: number;
  remainingCycles: number;
  modelVersion: string;
  inputHash: string;
  inputCid: string;
  txHash: string;
  blockNumber: number;
  timestamp: number;
}

export interface OrderInfo {
  id: number;
  state: string;
  cost: string;
  contractor: string;
  fundingDeadline: number;
  confirmDeadline: number;
  reportHash: string;
}

export interface AgreementInfo {
  status: string;
  manufacturer: string;
  payoutAmount: string;
  toleranceCycles: number;
  modelVersion: string;
}

export interface ClaimInfo {
  outcome: "paid" | "rejected";
  reason: string;
  amount: string;
}

export interface ModelInfo {
  version: string;
  status: ModelStatus;
  registeredAt: number;
  registrar: string;
  cardHash: string;
  dataHash: string;
  modelCid: string | null;
  cardCid: string | null;
}

export interface ChainReader {
  chainId(): Promise<number>;
  /** Поріг залишкового ресурсу, нижче якого створюється наряд. */
  maintenanceThreshold(): Promise<number>;
  /** null, якщо токена не існує. */
  passport(tokenId: number): Promise<{ owner: string; issuer: string; serialHash: string; docHash: string; docCid: string | null } | null>;
  latestPrediction(tokenId: number): Promise<{ exists: boolean; cycle: number; remainingCycles: number; modelVersion: string; inputHash: string }>;
  predictionEvents(tokenId: number): Promise<PredictionEvent[]>;
  isFailed(tokenId: number): Promise<boolean>;
  failure(tokenId: number): Promise<{ recorded: boolean; cycle: number }>;
  latestOrder(tokenId: number): Promise<OrderInfo | null>;
  agreement(tokenId: number): Promise<AgreementInfo | null>;
  /** Результат гарантійної перевірки після відмови (з подій ClaimPaid / ClaimRejected); null, якщо угоди чи відмови не було. */
  claim(tokenId: number): Promise<ClaimInfo | null>;
  model(version: string): Promise<ModelInfo>;
  modelVersions(): Promise<string[]>;
}

export interface Factor {
  sensor: string;
  label: string;
  impact_cycles: number;
}

export interface ModelServiceInfo {
  model_version: string;
  model_kind: string;
  title: string;
  test_rmse: number | null;
}

export interface ModelServicePrediction {
  remaining_cycles: number;
  uncertainty_cycles: number;
  interval90: [number, number];
  model_version: string;
  explanation_method: string | null;
  factors: Factor[];
}

export interface ModelService {
  info(): Promise<ModelServiceInfo>;
  predict(engineId: number, rows: unknown[]): Promise<ModelServicePrediction>;
}

export interface Simulator {
  engines(): Promise<unknown[]>;
  action(unit: number, action: "advance" | "fail" | "reset", cycles?: number): Promise<unknown>;
}

export interface FileReader {
  get(id: string): Promise<Uint8Array>;
  /** Кладе файл у сховище (звіт підрядника) і повертає його ідентифікатор. */
  put(data: Uint8Array): Promise<string>;
}

export interface JournalReader {
  entries(): Record<string, unknown>[];
}

export interface Passport {
  tokenId: number;
  unit: number;
  serial: string;
}

export interface ApiDeps {
  chain: ChainReader;
  model: ModelService;
  simulator: Simulator;
  files: FileReader;
  journal: JournalReader;
  passports: Passport[];
  contracts: Record<string, string>;
  networkName: string;
  /** Адреса контрактів і мережа для веб-інтерфейсу (публічні дані). */
  rpcUrl?: string;
  /**
   * Скільки мілісекунд підсумок паспорта вважається свіжим. Протягом цього часу відповідь береться з кешу, після —
   * віддається кеш і одночасно оновлюється у фоні. 0 (за замовчуванням) вимикає кеш.
   */
  summaryTtlMs?: number;
  /**
   * Зберігає щойно зареєстрований паспорт (див. POST /api/passports), щоб він пережив перезапуск, а оракул його побачив.
   * Якщо не задано, нові паспорти живуть лише в пам'яті процесу.
   */
  persistPassport?: (passport: Passport) => void | Promise<void>;
}
