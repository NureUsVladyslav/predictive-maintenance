import { checkIntegrity, type IntegrityResult } from "./integrity.ts";
import type { FileStore } from "./storage.ts";
import type { Contracts, StoredFile } from "./system.ts";

export interface AuditRow {
  kind: StoredFile["kind"];
  id: string;
  genuine: IntegrityResult;
  tampered: IntegrityResult;
}

/**
 * Перевірка цілісності файлів (ЛР 2, крок 3, питання до захисту №6).
 * Очікуваний хеш читається з ланцюга, файл — зі сховища; показано обидва випадки:
 * справжній файл перевірку проходить, підмінений (змінено один байт) — ні.
 */
export async function auditFiles(
  c: Contracts,
  store: FileStore,
  tokenId: bigint,
  orderId: bigint,
  files: Pick<StoredFile, "kind" | "id">[],
): Promise<AuditRow[]> {
  const [, docHash] = await c.passport.getPassport(tokenId);
  const reportHash = (await c.orders.getOrder(orderId)).reportHash;
  const inputHash = (await c.orders.latestPrediction(tokenId)).inputHash;
  const onChain: Record<StoredFile["kind"], string> = {
    documentation: docHash,
    "repair-report": reportHash,
    "prediction-input": inputHash,
  };

  const rows: AuditRow[] = [];
  for (const file of files) {
    const bytes = await store.get(file.id);
    const forged = Uint8Array.from(bytes);
    forged[forged.length - 1] ^= 0x01; // підміна: змінено один біт останнього байта
    rows.push({
      kind: file.kind,
      id: file.id,
      genuine: checkIntegrity(onChain[file.kind], bytes),
      tampered: checkIntegrity(onChain[file.kind], forged),
    });
  }
  return rows;
}

export function printAudit(rows: AuditRow[]): void {
  console.log("\nПеревірка цілісності файлів (хеш із ланцюга ↔ SHA-256 файлу зі сховища):");
  for (const row of rows) {
    console.log(`\n  ${row.kind}  (${row.id})`);
    console.log(`    хеш у ланцюгу:   ${row.genuine.expectedHash}`);
    console.log(`    справжній файл:  ${row.genuine.actualHash}  → ${row.genuine.ok ? "ПЕРЕВІРКУ ПРОЙДЕНО" : "НЕ ПРОЙДЕНО"}`);
    console.log(`    підмінений файл: ${row.tampered.actualHash}  → ${row.tampered.ok ? "ПЕРЕВІРКУ ПРОЙДЕНО" : "НЕ ПРОЙДЕНО (підміну виявлено)"}`);
  }
}
