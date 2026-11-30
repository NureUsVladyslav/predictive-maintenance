import { Contract, JsonRpcProvider, Network, isError, type ContractEventName, type EventLog, type InterfaceAbi } from "ethers";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createLogScanner } from "./logScanner.ts";
import type { AgreementInfo, ChainReader, ClaimInfo, ModelStatus, OrderInfo, PredictionEvent } from "./ports.ts";

const abi = (name: string): InterfaceAbi => JSON.parse(readFileSync(path.resolve("abi", `${name}.json`), "utf8")) as InterfaceAbi;

const ORDER_STATES = ["Created", "Funded", "InProgress", "AwaitingConfirmation", "Closed", "Expired", "Cancelled"];
const AGREEMENT_STATUSES = ["None", "Active", "Paid", "ClosedNoPayout"];
const MODEL_STATUSES: ModelStatus[] = ["None", "Active", "Deprecated"];
const CLAIM_REASONS = ["NoPrediction", "OwnerIgnoredMaintenance", "ModelMismatch", "EarlierThanPrediction", "WithinTolerance"];

export interface ChainReaderConfig {
  rpcUrl: string;
  passport: string;
  orders: string;
  warranty: string;
  registry: string;
  /** Блок розгортання: події шукаються лише від нього. */
  fromBlock: number;
  /**
   * Вузол для журналів подій і старих блоків. Поточний стан контрактів читається через rpcUrl, а журнали потребують
   * вузла з повною історією (публічні вузли Sepolia її не зберігають). Якщо не задано, усе читається через rpcUrl.
   */
  logsRpcUrl?: string;
  /** Ідентифікатор мережі: якщо відомий, ethers не перепитує його вузол перед кожним запитом. */
  chainId?: number;
  /** Розмір запиту eth_getLogs у блоках (за замовчуванням 9000: безкоштовний Infura дозволяє до 10 000). */
  logsChunk?: number;
}

/** Читання стану з ланцюга через ethers; жодного ключа, жодної транзакції. */
export function createChainReader(config: ChainReaderConfig): ChainReader {
  const network = config.chainId ? Network.from(config.chainId) : undefined;
  const provider = new JsonRpcProvider(config.rpcUrl, network, network ? { staticNetwork: network } : undefined);
  // Окремий вузол для журналів. batchMaxCount: 1 — кожен запит іде окремо: пакетна відповідь із помилкою
  // «Too Many Requests» в ethers перетворюється на незрозумілий збій усього пакета.
  const logsProvider =
    config.logsRpcUrl && config.logsRpcUrl !== config.rpcUrl
      ? new JsonRpcProvider(config.logsRpcUrl, network, { batchMaxCount: 1, ...(network ? { staticNetwork: network } : {}) })
      : provider;
  const passport = new Contract(config.passport, abi("EquipmentPassport"), provider);
  const orders = new Contract(config.orders, abi("MaintenanceOrders"), provider);
  const warranty = new Contract(config.warranty, abi("WarrantyAgreement"), provider);
  const registry = new Contract(config.registry, abi("ModelRegistry"), provider);
  const blockTimes = new Map<number, number>();

  // Фільтри подій за ключем; читання журналу частинами з кешем (див. logScanner.ts).
  const filters = new Map<string, { contract: Contract; filter: ContractEventName }>();
  const scanner = createLogScanner<EventLog>({
    fromBlock: config.fromBlock,
    chunk: config.logsChunk ?? 9000,
    confirmations: 5,
    latestBlock: () => logsProvider.getBlockNumber(),
    fetchRange: async (key, from, to) => {
      const entry = filters.get(key)!;
      const started = Date.now();
      try {
        const result = (await entry.contract.connect(logsProvider).queryFilter(entry.filter, from, to)) as EventLog[];
        const ms = Date.now() - started;
        // Короткі хвостові запити не пишемо, щоб не засмічувати вивід; повільні й великі — так
        if (ms > 1500 || to - from > 500) console.log(`[api] журнал ${key} блоки ${from}-${to}: ${ms} мс, подій ${result.length}`);
        return result;
      } catch (e) {
        console.warn(`[api] журнал ${key} блоки ${from}-${to}: помилка через ${Date.now() - started} мс: ${(e as Error).message.slice(0, 200)}`);
        throw e;
      }
    },
  });
  const logsOf = (key: string, contract: Contract, filter: ContractEventName, untilFound = false) => {
    filters.set(key, { contract, filter });
    return scanner(key, untilFound);
  };
  // Незмінні дані читаємо з журналу один раз: публічні вузли Sepolia повільно віддають eth_getLogs,
  // а екран опитує API кожні кілька секунд.
  const docCids = new Map<number, string | null>();
  const modelCids = new Map<string, { modelCid: string | null; cardCid: string | null }>();
  const claims = new Map<number, ClaimInfo>();

  async function timestampOf(blockNumber: number): Promise<number> {
    const cached = blockTimes.get(blockNumber);
    if (cached !== undefined) return cached;
    const block = await logsProvider.getBlock(blockNumber);
    const ts = block?.timestamp ?? 0;
    blockTimes.set(blockNumber, ts);
    return ts;
  }

  return {
    async chainId() {
      return Number((await provider.getNetwork()).chainId);
    },

    async maintenanceThreshold() {
      return Number(await orders.maintenanceThreshold());
    },

    async passport(tokenId) {
      try {
        const [owner, [serialHash, docHash], issuer] = (await Promise.all([
          passport.ownerOf(tokenId),
          passport.getPassport(tokenId),
          passport.issuerOf(tokenId),
        ])) as [string, [string, string], string];
        if (!docCids.has(tokenId)) {
          // Посилання на файл лежить лише в журналі. Якщо вузол уже не віддає старі журнали, список паспортів
          // усе одно показуємо, а посилання пробуємо отримати наступного разу.
          try {
            const minted = await logsOf(`minted:${tokenId}`, passport, passport.filters.PassportMinted(tokenId), true);
            docCids.set(tokenId, minted.length ? String((minted[0] as unknown as { args: { docCid: string } }).args.docCid) : null);
          } catch {
            return { owner, issuer, serialHash, docHash, docCid: null };
          }
        }
        return { owner, issuer, serialHash, docHash, docCid: docCids.get(tokenId) ?? null };
      } catch (error) {
        if (isError(error, "CALL_EXCEPTION")) return null; // ERC721NonexistentToken
        throw error;
      }
    },

    async latestPrediction(tokenId) {
      const [exists, cycle, remainingCycles, modelVersion, inputHash] = (await orders.latestPrediction(tokenId)) as [boolean, bigint, bigint, string, string];
      return { exists, cycle: Number(cycle), remainingCycles: Number(remainingCycles), modelVersion, inputHash };
    },

    async predictionEvents(tokenId) {
      const logs = await logsOf(`predictions:${tokenId}`, orders, orders.filters.PredictionPublished(tokenId));
      const result: PredictionEvent[] = [];
      for (const log of logs) {
        const l = log as unknown as { args: { cycle: bigint; remainingCycles: bigint; modelVersion: string; inputHash: string; inputCid: string }; transactionHash: string; blockNumber: number };
        result.push({
          cycle: Number(l.args.cycle),
          remainingCycles: Number(l.args.remainingCycles),
          modelVersion: l.args.modelVersion,
          inputHash: l.args.inputHash,
          inputCid: l.args.inputCid,
          txHash: l.transactionHash,
          blockNumber: l.blockNumber,
          timestamp: await timestampOf(l.blockNumber),
        });
      }
      return result;
    },

    async isFailed(tokenId) {
      return (await orders.isFailed(tokenId)) as boolean;
    },

    async failure(tokenId) {
      const [recorded, cycle] = (await warranty.failureOf(tokenId)) as [boolean, bigint];
      return { recorded, cycle: Number(cycle) };
    },

    async latestOrder(tokenId) {
      const id = Number(await orders.latestOrderId(tokenId));
      if (id === 0) return null;
      const o = (await orders.getOrder(id)) as { state: bigint; cost: bigint; contractor: string; fundingDeadline: bigint; confirmDeadline: bigint; reportHash: string };
      const info: OrderInfo = {
        id,
        state: ORDER_STATES[Number(o.state)] ?? String(o.state),
        cost: o.cost.toString(),
        contractor: o.contractor,
        fundingDeadline: Number(o.fundingDeadline),
        confirmDeadline: Number(o.confirmDeadline),
        reportHash: o.reportHash,
      };
      return info;
    },

    async agreement(tokenId) {
      const a = (await warranty.getAgreement(tokenId)) as { manufacturer: string; toleranceCycles: bigint; status: bigint; payoutAmount: bigint; modelVersion: string };
      if (Number(a.status) === 0) return null;
      const info: AgreementInfo = {
        status: AGREEMENT_STATUSES[Number(a.status)] ?? String(a.status),
        manufacturer: a.manufacturer,
        payoutAmount: a.payoutAmount.toString(),
        toleranceCycles: Number(a.toleranceCycles),
        modelVersion: a.modelVersion,
      };
      return info;
    },

    async claim(tokenId) {
      const cached = claims.get(tokenId);
      if (cached) return cached;
      // Виплата чи відмова в ній можливі лише після відмови агрегата, тому без неї журнал не читаємо.
      const [recorded] = (await warranty.failureOf(tokenId)) as [boolean, bigint];
      if (!recorded) return null;
      let paid, rejected;
      try {
        paid = await logsOf(`paid:${tokenId}`, warranty, warranty.filters.ClaimPaid(tokenId), true);
        rejected = await logsOf(`rejected:${tokenId}`, warranty, warranty.filters.ClaimRejected(tokenId), true);
      } catch {
        return null; // вузол не віддав журнал: причину виплати покажемо, коли він стане доступним
      }
      const log = (paid[0] ?? rejected[0]) as unknown as { args: { amount: bigint; reason: bigint } } | undefined;
      if (!log) return null;
      const info: ClaimInfo = { outcome: paid.length ? "paid" : "rejected", reason: CLAIM_REASONS[Number(log.args.reason)] ?? String(log.args.reason), amount: log.args.amount.toString() };
      claims.set(tokenId, info);
      return info;
    },

    async model(version) {
      const [status, registeredAt, registrar, cardHash, dataHash] = (await registry.getModel(version)) as [bigint, bigint, string, string, string];
      let files = modelCids.get(version);
      if (!files && Number(status) !== 0) {
        let logs: unknown[] = [];
        try {
          logs = await logsOf(`model:${version}`, registry, registry.filters.ModelRegistered(version), true);
        } catch {
          // журнал недоступний: статус моделі беремо зі стану контракту, посилання на файли — наступного разу
        }
        if (logs.length) {
          const args = (logs[0] as unknown as { args: { modelCid: string; cardCid: string } }).args;
          files = { modelCid: args.modelCid, cardCid: args.cardCid };
          modelCids.set(version, files);
        }
      }
      const modelCid = files?.modelCid ?? null;
      const cardCid = files?.cardCid ?? null;
      return { version, status: MODEL_STATUSES[Number(status)] ?? "None", registeredAt: Number(registeredAt), registrar, cardHash, dataHash, modelCid, cardCid };
    },

    async modelVersions() {
      return (await registry.versions()) as string[];
    },
  };
}
