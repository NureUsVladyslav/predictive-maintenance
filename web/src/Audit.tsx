import { useState } from "react";
import { api, type PassportSummary, type PredictionRow, type Verification } from "./api";
import { TrendChart } from "./charts";
import { dateTime, sha256Hex } from "./format";
import { usePoll } from "./hooks";
import { Card, Chip, Empty, Hash, ModelStatusChip, TxLink } from "./ui";

/** Екран аудитора: усе, що записано в ланцюгу, і перевірка цілісності. Підключення гаманця не потрібне. */
export function AuditView({ threshold }: { threshold?: number }) {
  const { data: passports } = usePoll(() => api.passports(), "audit-passports", 6000);
  const [selected, setSelected] = useState<number | null>(null);
  const tokenId = selected ?? passports?.[0]?.tokenId ?? null;
  const { data: rows } = usePoll(() => (tokenId ? api.predictions(tokenId) : Promise.resolve([] as PredictionRow[])), `audit:${tokenId}`, 6000);
  const current = passports?.find((p) => p.tokenId === tokenId);

  return (
    <div className="stack" data-testid="audit-view">
      <Card title="Аудит прогнозів із ланцюга">
        <div className="form">
          <label>
            Паспорт
            <select value={tokenId ?? ""} onChange={(e) => setSelected(Number(e.target.value))} data-testid="audit-select">
              {(passports ?? []).map((p) => <option key={p.tokenId} value={p.tokenId}>Двигун {p.unit} · паспорт №{p.tokenId}</option>)}
            </select>
          </label>
        </div>
        {!rows ? <Empty>Завантаження…</Empty> : rows.length === 0 ? <Empty>Прогнозів ще немає.</Empty> : (
          <>
            <TrendChart rows={rows} threshold={threshold} />
            <div className="table-wrap">
              <table data-testid="audit-table">
                <thead>
                  <tr><th>Цикл</th><th>Залишок</th><th>Модель</th><th>Хеш вхідних даних</th><th>Транзакція</th><th>Час</th></tr>
                </thead>
                <tbody>
                  {[...rows].reverse().map((r) => (
                    <tr key={r.txHash}>
                      <td>{r.cycle}</td>
                      <td><strong>{r.remainingCycles}</strong></td>
                      <td><Hash value={r.modelVersion} /> <ModelStatusChip status={r.modelStatus} /></td>
                      <td><Hash value={r.inputHash} /> <a className="link" href={api.fileUrl(r.inputCid)} download>файл</a></td>
                      <td><TxLink hash={r.txHash} /></td>
                      <td className="muted">{dateTime(r.timestamp)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Card>
      {current && <IntegrityPanel passport={current} rows={rows ?? []} />}
    </div>
  );
}

function IntegrityPanel({ passport, rows }: { passport: PassportSummary; rows: PredictionRow[] }) {
  const [result, setResult] = useState<Verification | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileCheck, setFileCheck] = useState<{ name: string; actual: string; expected: string; ok: boolean } | null>(null);
  const latest = rows[rows.length - 1];

  return (
    <Card title="Перевірка цілісності" testId="integrity">
      <p className="small muted">Хеші в ланцюгу порівнюються з SHA-256 файлів у сховищі: документація паспорта, вхідні дані прогнозу, файл і картка моделі.</p>
      <div className="actions">
        <button className="btn btn-primary" data-testid="verify" disabled={busy} onClick={async () => {
          setBusy(true); setError(null);
          try { setResult(await api.verify(passport.tokenId)); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
        }}>{busy ? "Перевірка…" : "Перевірити цілісність"}</button>
      </div>
      {error && <p className="error">{error}</p>}
      {result && (
        <div data-testid="verify-result">
          <p>{result.ok ? <Chip tone="good">усі перевірки пройдено</Chip> : <Chip tone="bad">є розбіжності: дані могли бути змінені</Chip>}</p>
          <ul className="checks">
            {result.checks.map((c) => (
              <li key={c.id} data-testid={`check-${c.id}`} data-ok={c.ok}>
                <Chip tone={c.ok ? "good" : "bad"}>{c.ok ? "збігається" : "не збігається"}</Chip> {c.title}
                {c.note && <div className="small error">{c.note}</div>}
                {!c.ok && c.expected && c.actual && (
                  <div className="small muted">у ланцюгу <code>{c.expected.slice(0, 18)}…</code> · у файлі <code>{c.actual.slice(0, 18)}…</code></div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {latest && (
        <>
          <h4>Перевірити власний файл</h4>
          <p className="small muted">Скачайте файл вхідних даних останнього прогнозу (посилання «файл» у таблиці), за бажанням змініть у ньому один символ, і оберіть його тут. Хеш рахується в браузері й порівнюється з тим, що записано в ланцюгу (цикл {latest.cycle}).</p>
          <input type="file" data-testid="check-file" onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return setFileCheck(null);
            const actual = await sha256Hex(await file.arrayBuffer());
            setFileCheck({ name: file.name, actual, expected: latest.inputHash, ok: actual === latest.inputHash });
          }} />
          {fileCheck && (
            <div data-testid="file-check" data-ok={fileCheck.ok}>
              {fileCheck.ok ? <Chip tone="good">файл справжній: хеш збігається з ланцюгом</Chip> : <Chip tone="bad">файл змінено: хеш не збігається з ланцюгом</Chip>}
              <div className="small muted">у ланцюгу <code>{fileCheck.expected}</code><br />у файлі {fileCheck.name} <code>{fileCheck.actual}</code></div>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
