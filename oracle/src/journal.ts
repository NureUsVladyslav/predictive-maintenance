import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type JournalStatus =
  | "pending" // дані підготовлено, транзакцію ще не надіслано
  | "sent" // транзакцію надіслано, підтвердження ще немає
  | "confirmed" // підтверджено в блоці
  | "skipped" // пропущено: уже опубліковано або не потрібно
  | "rejected"; // відхилено без повторів (аномальні дані, нереєстрована модель)

export interface JournalEntry {
  /** Ключ ідемпотентності: pred:<tokenId>:<cycle> або failure:<tokenId>. */
  key: string;
  kind: "prediction" | "failure";
  tokenId: number;
  unit: number;
  cycle: number;
  status: JournalStatus;
  ts: string;
  attempts?: number;
  remainingCycles?: number;
  uncertaintyCycles?: number;
  modelVersion?: string;
  inputHash?: string;
  inputCid?: string;
  txHash?: string;
  blockNumber?: number;
  reason?: string;
  error?: string;
}

/**
 * Журнал оракула: файл JSON Lines, у який кожна зміна стану дописується новим рядком (старі не змінюються).
 * Остання запис за ключем — поточний стан. Журнал перечитується під час запуску, тому після аварійної зупинки
 * оракул знає, що вже зробив, і не обробляє те саме вдруге.
 */
export class Journal {
  private readonly file: string | null;
  private readonly latest = new Map<string, JournalEntry>();
  private readonly all: JournalEntry[] = [];

  /** file = null — журнал лише в пам'яті (для тестів). */
  constructor(file: string | null) {
    this.file = file;
    if (file) {
      mkdirSync(path.dirname(file), { recursive: true });
      if (existsSync(file)) {
        for (const line of readFileSync(file, "utf8").split("\n")) {
          if (!line.trim()) continue;
          const entry = JSON.parse(line) as JournalEntry;
          this.all.push(entry);
          this.latest.set(entry.key, entry);
        }
      }
    }
  }

  get(key: string): JournalEntry | undefined {
    return this.latest.get(key);
  }

  write(entry: Omit<JournalEntry, "ts">, now: Date = new Date()): JournalEntry {
    const full: JournalEntry = { ...entry, ts: now.toISOString() };
    if (this.file) appendFileSync(this.file, JSON.stringify(full) + "\n");
    this.all.push(full);
    this.latest.set(full.key, full);
    return full;
  }

  /** Усі записи в порядку появи (для звітів). */
  entries(): JournalEntry[] {
    return [...this.all];
  }
}
