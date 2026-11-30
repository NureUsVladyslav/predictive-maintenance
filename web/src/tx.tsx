import type { TransactionReceipt, TransactionResponse } from "ethers";
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { explainError } from "./chain";
import { useWallet } from "./wallet";

export type TxStatus = "signing" | "pending" | "confirmed" | "failed";

export interface TxRecord {
  id: number;
  label: string;
  status: TxStatus;
  hash?: string;
  block?: number;
  error?: string;
}

interface TxValue {
  records: TxRecord[];
  /** Виконує транзакцію й веде її статус: підпис у гаманці → очікування блоку → підтверджено або помилка. */
  /** Третій параметр (необов'язковий) отримує квитанцію підтвердженої транзакції, наприклад щоб прочитати номер нового паспорта з події. */
  run(label: string, send: () => Promise<TransactionResponse>, onReceipt?: (receipt: TransactionReceipt) => void): Promise<boolean>;
  clear(): void;
}

const Ctx = createContext<TxValue | null>(null);
export const useTx = () => {
  const v = useContext(Ctx);
  if (!v) throw new Error("useTx поза TxProvider");
  return v;
};

export function TxProvider({ children, onConfirmed }: { children: ReactNode; onConfirmed?: () => void }) {
  const [records, setRecords] = useState<TxRecord[]>([]);
  const counter = useRef(0);
  const { correctNetwork } = useWallet();

  const patch = (id: number, change: Partial<TxRecord>) => setRecords((list) => list.map((r) => (r.id === id ? { ...r, ...change } : r)));

  const run = useCallback(
    async (label: string, send: () => Promise<TransactionResponse>, onReceipt?: (receipt: TransactionReceipt) => void) => {
      const id = ++counter.current;
      setRecords((list) => [{ id, label, status: "signing" as TxStatus }, ...list].slice(0, 12));
      if (!correctNetwork) {
        patch(id, { status: "failed", error: "Гаманець підключено до іншої мережі. Перемкніть мережу й повторіть." });
        return false;
      }
      try {
        const response = await send();
        patch(id, { status: "pending", hash: response.hash });
        const receipt = await response.wait();
        if (!receipt || receipt.status !== 1) throw new Error("Транзакцію відхилено в блоці");
        patch(id, { status: "confirmed", block: receipt.blockNumber });
        onReceipt?.(receipt);
        onConfirmed?.();
        return true;
      } catch (e) {
        patch(id, { status: "failed", error: explainError(e) });
        return false;
      }
    },
    [correctNetwork, onConfirmed],
  );

  return <Ctx.Provider value={{ records, run, clear: () => setRecords([]) }}>{children}</Ctx.Provider>;
}
