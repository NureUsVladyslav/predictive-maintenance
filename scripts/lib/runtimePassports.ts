import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Паспорти, додані вже під час роботи системи (кнопка «Додати двигун» на екрані виробника).
 * Початкові паспорти лежать у deployments/<мережа>.json і не змінюються; нові API дописує в окремий файл
 * data/runtime/passports.json, а оракул перечитує його на кожному проході, тому перезапуск не потрібен.
 * Спільний код для API й оракула: файл читають обидва, пише лише API.
 */
export interface PassportRef {
  tokenId: number;
  /** Номер двигуна в наборі C-MAPSS FD001, дані якого подає імітатор. */
  unit: number;
  serial: string;
}

/** Читає файл доданих паспортів. Немає файлу або він пошкоджений — порожній список (початкові паспорти це не зачіпає). */
export function readRuntimePassports(file: string): PassportRef[] {
  if (!existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is PassportRef =>
        typeof p === "object" && p !== null && Number.isInteger((p as PassportRef).tokenId) && Number.isInteger((p as PassportRef).unit) && typeof (p as PassportRef).serial === "string",
    );
  } catch {
    return [];
  }
}

/** Дописує паспорт у файл. Запис атомарний (тимчасовий файл і перейменування), тож оракул ніколи не прочитає половину файлу. */
export function appendRuntimePassport(file: string, passport: PassportRef): void {
  const all = readRuntimePassports(file);
  if (all.some((p) => p.tokenId === passport.tokenId)) return;
  all.push(passport);
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  writeFileSync(temp, JSON.stringify(all, null, 2) + "\n");
  renameSync(temp, file);
}

/** Початкові паспорти плюс додані. Якщо токен є в обох списках, береться початковий запис. */
export function mergePassports(base: PassportRef[], extra: PassportRef[]): PassportRef[] {
  const seen = new Set(base.map((p) => p.tokenId));
  return [...base, ...extra.filter((p) => !seen.has(p.tokenId))];
}
