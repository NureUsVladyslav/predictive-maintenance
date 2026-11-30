/**
 * Читання журналу подій частинами з кешем.
 *
 * Навіщо: вузли обмежують eth_getLogs за діапазоном блоків (Infura на безкоштовному плані — 10 000), а екрани
 * опитують API кожні кілька секунд. Тому діапазон ділиться на шматки, а вже прочитане запам'ятовується:
 * наступний виклик читає лише нові блоки.
 *
 * Останні `confirmations` блоків у кеш не потрапляють: вони можуть змінитися через реорганізацію ланцюга,
 * тому читаються щоразу наново.
 */
export interface LogScannerOptions<T> {
  fromBlock: number;
  /** Розмір одного запиту в блоках; має бути меншим за ліміт вузла. */
  chunk: number;
  confirmations: number;
  /** Скільки запитів журналу може виконуватися одночасно (за замовчуванням 2): вузли обмежують частоту запитів. */
  maxConcurrent?: number;
  latestBlock(): Promise<number>;
  fetchRange(key: string, from: number, to: number): Promise<T[]>;
}

interface KeyState<T> {
  next: number;
  items: T[];
}

export function createLogScanner<T>(options: LogScannerOptions<T>) {
  const states = new Map<string, KeyState<T>>();
  const queues = new Map<string, Promise<unknown>>();

  // Спільне обмеження одночасних запитів до вузла. Без нього перший виклик після запуску розсилає десяток
  // запитів журналу разом, вузол відповідає «Too Many Requests», і клієнт тривалий час повторює спроби.
  const limit = options.maxConcurrent ?? 2;
  let active = 0;
  const waiting: Array<() => void> = [];
  async function limited<R>(task: () => Promise<R>): Promise<R> {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  }

  async function scan(key: string, untilFound: boolean): Promise<T[]> {
    const state = states.get(key) ?? { next: options.fromBlock, items: [] };
    states.set(key, state);
    // Для разових подій (випуск паспорта, реєстрація моделі) досить знайти запис один раз: далі нічого не читаємо.
    if (untilFound && state.items.length > 0) return [...state.items];
    const latest = await options.latestBlock();
    const stable = latest - options.confirmations;

    // Стабільна частина: читаємо шматками й запам'ятовуємо після кожного шматка, щоб збій не губив прогрес.
    while (state.next <= stable) {
      const to = Math.min(state.next + options.chunk - 1, stable);
      const part = await limited(() => options.fetchRange(key, state.next, to));
      state.items.push(...part);
      state.next = to + 1;
      if (untilFound && state.items.length > 0) return [...state.items];
    }
    // Хвіст: кілька останніх блоків, без кешування.
    const from = Math.max(state.next, options.fromBlock);
    const tail = from <= latest ? await limited(() => options.fetchRange(key, from, latest)) : [];
    return tail.length ? [...state.items, ...tail] : [...state.items];
  }

  /** Виклики з однаковим ключем виконуються по черзі, щоб одночасні запити не читали й не додавали той самий шматок двічі. */
  return function read(key: string, untilFound = false): Promise<T[]> {
    const previous = queues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => scan(key, untilFound));
    queues.set(key, run);
    return run;
  };
}
