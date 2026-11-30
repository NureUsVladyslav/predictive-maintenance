/** Помилка, яку повторювати марно (відхилений запит, відкат транзакції): оракул одразу зупиняє спроби. */
export class PermanentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PermanentError";
    this.code = code;
  }
}

export interface RetryOptions {
  /** Скільки разів повторити після першої невдалої спроби. */
  retries: number;
  /** Початкова пауза, мс; далі подвоюється (експоненційна затримка). */
  baseMs: number;
  maxMs: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Виконує fn; після тимчасової помилки чекає й повторює. PermanentError не повторюється. */
export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<{ value: T; attempts: number }> {
  const sleep = options.sleep ?? defaultSleep;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return { value: await fn(), attempts: attempt };
    } catch (error) {
      if (error instanceof PermanentError || attempt > options.retries) throw error;
      const delay = Math.min(options.baseMs * 2 ** (attempt - 1), options.maxMs);
      options.onRetry?.(error, attempt, delay);
      await sleep(delay);
    }
  }
}
