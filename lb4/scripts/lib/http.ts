import { nowMs } from "./util.ts";

/** Один HTTP-запит із вимірюванням часу. Повертає розібране тіло, статус і тривалість у мс. */
export async function timedFetch<T = unknown>(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ status: number; body: T; ms: number }> {
  const t0 = nowMs();
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 60_000) });
  const text = await response.text();
  const ms = nowMs() - t0;
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* не JSON */
  }
  return { status: response.status, body: body as T, ms };
}

export const urls = {
  api: process.env.LB4_API_URL ?? `http://127.0.0.1:${process.env.LB4_API_PORT ?? 3000}`,
  model: process.env.LB4_MODEL_URL ?? `http://127.0.0.1:${process.env.LB4_MODEL_PORT ?? 8000}`,
  sim: process.env.LB4_SIM_URL ?? `http://127.0.0.1:${process.env.LB4_SIM_PORT ?? 8100}`,
  rpc: process.env.LB4_RPC_URL ?? `http://127.0.0.1:${process.env.LB4_CHAIN_PORT ?? 8545}`,
};
