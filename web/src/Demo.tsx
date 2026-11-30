import { api } from "./api";
import { useRefresh, usePoll } from "./hooks";
import { Card, Chip, Empty } from "./ui";
import { useState } from "react";

const STATUS_UA: Record<string, string> = { pending: "готується", sent: "надіслано", confirmed: "підтверджено", skipped: "пропущено (вже є)", rejected: "відхилено" };
const TONE: Record<string, "good" | "info" | "warn" | "bad" | "muted"> = { confirmed: "good", sent: "info", pending: "info", skipped: "muted", rejected: "bad" };

/** Демонстраційна панель: рухає імітатор датчиків і показує, що робить оракул. Не є частиною бойового сценарію. */
export function DemoView() {
  const { bump } = useRefresh();
  const { data: engines } = usePoll(() => api.engines(), "engines", 3000);
  const { data: passports } = usePoll(() => api.passports(), "demo-passports", 3000);
  const { data: journal } = usePoll(() => api.journal(14), "journal", 2500);
  const [error, setError] = useState<string | null>(null);

  const act = async (unit: number, action: "advance" | "fail" | "reset", cycles?: number) => {
    setError(null);
    try { await api.simulator(unit, action, cycles); bump(); } catch (e) { setError((e as Error).message); }
  };
  const mine = (engines ?? []).filter((e) => passports?.some((p) => p.unit === e.unit));

  return (
    <div className="stack" data-testid="demo-view">
      <Card title="Імітатор датчиків">
        <p className="small muted">Показує, як «живе» обладнання: двигун просувається по циклах, оракул забирає нові показники, питає модель і публікує прогноз у контракті. Кнопка «Відмова» імітує вихід двигуна з ладу: оракул зафіксує його в гарантійному контракті.</p>
        {error && <p className="error">{error}</p>}
        {mine.length === 0 ? <Empty>Двигунів із паспортами немає.</Empty> : (
          <table>
            <thead><tr><th>Двигун</th><th>Поточний цикл</th><th>Цикл відмови</th><th>Дії</th></tr></thead>
            <tbody>
              {mine.map((e) => (
                <tr key={e.unit} data-testid={`engine-${e.unit}`}>
                  <td><strong>{e.unit}</strong></td>
                  <td>{e.current_cycle} <span className="muted">з {e.last_known_cycle}</span></td>
                  <td>{e.failed ? <Chip tone="bad">відмовив</Chip> : <span className="muted">{e.failure_cycle}</span>}</td>
                  <td className="actions-inline">
                    <button className="btn btn-secondary" data-testid={`adv10-${e.unit}`} disabled={e.failed || e.at_end} onClick={() => act(e.unit, "advance", 10)}>+10 циклів</button>
                    <button className="btn btn-secondary" disabled={e.failed || e.at_end} onClick={() => act(e.unit, "advance", 30)}>+30</button>
                    <button className="btn btn-danger" data-testid={`fail-${e.unit}`} disabled={e.failed} onClick={() => act(e.unit, "fail")}>Відмова</button>
                    <button className="btn btn-secondary" onClick={() => act(e.unit, "reset")}>Скинути</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <Card title="Журнал оракула" testId="oracle-journal">
        {!journal || journal.length === 0 ? <Empty>Записів ще немає.</Empty> : (
          <ul className="journal">
            {journal.map((j, i) => (
              <li key={`${j.key}-${j.status}-${i}`}>
                <span className="muted">{new Date(j.ts).toLocaleTimeString("uk-UA")}</span>{" "}
                <Chip tone={TONE[j.status] ?? "muted"}>{STATUS_UA[j.status] ?? j.status}</Chip>{" "}
                {j.kind === "failure" ? <>відмова агрегата №{j.tokenId} на циклі {j.cycle}</> : <>прогноз №{j.tokenId}, цикл {j.cycle}{j.remainingCycles !== undefined && <> → {j.remainingCycles} циклів</>}</>}
                {(j.reason || j.error) && <span className="small error"> · {j.reason ?? j.error}</span>}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
