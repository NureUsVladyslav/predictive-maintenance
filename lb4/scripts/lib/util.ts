import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Каталог результатів: lb4/results/<name>/… (змінна LB4_RESULTS перевизначає корінь). */
export function outDir(...parts: string[]): string {
  const root = process.env.LB4_RESULTS ?? path.resolve("lb4", "results");
  const dir = path.join(root, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeJson(file: string, data: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
}

export function envInt(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Змінна ${name} має бути числом, а не «${v}»`);
  return n;
}

/** Перцентиль із лінійною інтерполяцією (як numpy.percentile за замовчуванням). */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const k = (s.length - 1) * (p / 100);
  const lo = Math.floor(k);
  const hi = Math.ceil(k);
  return s[lo] + (s[hi] - s[lo]) * (k - lo);
}

export const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Годинник для вимірювань: монотонний, у мілісекундах із дробовою частиною. */
export const nowMs = () => performance.now();

export function summary(values: number[]) {
  return {
    n: values.length,
    mean: mean(values),
    min: Math.min(...values),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Math.max(...values),
  };
}
