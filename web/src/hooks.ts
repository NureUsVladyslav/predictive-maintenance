import { createContext, useContext, useEffect, useRef, useState } from "react";

/** Глобальний лічильник оновлень: збільшується після кожної підтвердженої транзакції, і всі екрани перечитують дані. */
export const RefreshContext = createContext<{ tick: number; bump(): void }>({ tick: 0, bump: () => {} });
export const useRefresh = () => useContext(RefreshContext);

/** Завантажує дані й оновлює їх за таймером і після кожної підтвердженої транзакції. */
export function usePoll<T>(load: () => Promise<T>, key: unknown, intervalMs = 5000) {
  const { tick } = useRefresh();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let alive = true;
    const run = async () => {
      try {
        const result = await loadRef.current();
        if (alive) {
          setData(result);
          setError(null);
        }
      } catch (e) {
        if (alive) setError((e as Error).message);
      }
    };
    void run();
    const timer = intervalMs > 0 ? setInterval(run, intervalMs) : undefined;
    return () => {
      alive = false;
      if (timer) clearInterval(timer);
    };
  }, [key, tick, intervalMs]);

  return { data, error };
}
