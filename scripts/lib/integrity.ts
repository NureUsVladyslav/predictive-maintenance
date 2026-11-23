import { sha256 } from "ethers";

export interface IntegrityResult {
  ok: boolean;
  expectedHash: string;
  actualHash: string;
}

/**
 * Перевірка цілісності файлу: отримали файл, обчислили SHA-256, звірили із хешем, записаним у ланцюгу.
 * @param expectedHash хеш із контракту (bytes32, 0x…)
 * @param file вміст файлу, отриманий зі сховища
 */
export function checkIntegrity(expectedHash: string, file: Uint8Array): IntegrityResult {
  const actualHash = sha256(file);
  return { ok: actualHash.toLowerCase() === expectedHash.toLowerCase(), expectedHash, actualHash };
}
