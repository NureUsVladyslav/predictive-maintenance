import { useState, type ReactNode } from "react";
import { orderStateUa } from "./chain";
import { short, txUrl } from "./format";
import { useTx } from "./tx";
import { useWallet } from "./wallet";

export type Tone = "good" | "warn" | "bad" | "info" | "muted";

/** Стан завжди передається і кольором, і значком, і текстом: колір сам по собі не несе змісту. */
export function Chip({ tone, children, title }: { tone: Tone; children: ReactNode; title?: string }) {
  const icon = { good: "✓", warn: "!", bad: "✕", info: "i", muted: "·" }[tone];
  return (
    <span className={`chip chip-${tone}`} title={title}>
      <span aria-hidden="true">{icon}</span> {children}
    </span>
  );
}

export function ModelStatusChip({ status }: { status: string }) {
  if (status === "Active") return <Chip tone="good">модель діюча</Chip>;
  if (status === "Deprecated") return <Chip tone="warn">модель виведена з ужитку</Chip>;
  return <Chip tone="bad">модель не зареєстрована</Chip>;
}

export function OrderChip({ state }: { state: string }) {
  const tone: Tone = state === "Closed" ? "good" : state === "Expired" || state === "Cancelled" ? "muted" : state === "Created" ? "warn" : "info";
  return <Chip tone={tone}>{orderStateUa(state)}</Chip>;
}

export function Hash({ value, label }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="hash" title={value}>
      {label && <span className="muted">{label} </span>}
      <code>{short(value, 8, 6)}</code>
      <button
        className="link"
        type="button"
        aria-label="Скопіювати повне значення"
        onClick={() => {
          void navigator.clipboard?.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }}
      >
        {copied ? "скопійовано" : "копіювати"}
      </button>
    </span>
  );
}

export function TxLink({ hash }: { hash: string }) {
  const { config } = useWallet();
  const url = txUrl(config.network, hash);
  return url ? (
    <a href={url} target="_blank" rel="noreferrer" data-testid="tx-link">
      <code>{short(hash, 8, 6)}</code> ↗
    </a>
  ) : (
    <Hash value={hash} />
  );
}

export function Card({ title, children, actions, testId }: { title?: ReactNode; children: ReactNode; actions?: ReactNode; testId?: string }) {
  return (
    <section className="card" data-testid={testId}>
      {(title || actions) && (
        <header className="card-head">
          {title && <h3>{title}</h3>}
          {actions}
        </header>
      )}
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

/** Кнопка транзакції: вимкнена без підключеного гаманця й у неправильній мережі. */
export function TxButton({ label, onSend, disabled, variant = "primary", testId }: { label: string; onSend: () => Promise<import("ethers").TransactionResponse>; disabled?: boolean; variant?: "primary" | "secondary" | "danger"; testId?: string }) {
  const { run } = useTx();
  const { signer, correctNetwork } = useWallet();
  const [busy, setBusy] = useState(false);
  const blocked = !signer ? "Підключіть гаманець" : !correctNetwork ? "Перемкніть мережу" : undefined;
  return (
    <button
      className={`btn btn-${variant}`}
      data-testid={testId}
      disabled={busy || !!disabled || !!blocked}
      title={blocked}
      onClick={async () => {
        setBusy(true);
        try {
          await run(label, onSend);
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? "Виконується…" : label}
    </button>
  );
}

const STATUS_TEXT = { signing: "Очікує підпису в гаманці", pending: "Надіслано, чекаємо підтвердження блоку", confirmed: "Підтверджено", failed: "Помилка" } as const;

export function TxLog() {
  const { records, clear } = useTx();
  if (records.length === 0) return null;
  return (
    <aside className="txlog" aria-live="polite" data-testid="txlog">
      <header>
        <strong>Транзакції</strong>
        <button className="link" onClick={clear}>очистити</button>
      </header>
      <ul>
        {records.map((r) => (
          <li key={r.id} className={`tx tx-${r.status}`} data-testid={`tx-${r.status}`}>
            <div>
              <Chip tone={r.status === "confirmed" ? "good" : r.status === "failed" ? "bad" : "info"}>{STATUS_TEXT[r.status]}</Chip> {r.label}
            </div>
            {r.hash && (
              <div className="small">
                <TxLink hash={r.hash} /> {r.block !== undefined && <span className="muted">блок {r.block}</span>}
              </div>
            )}
            {r.error && <div className="small error">{r.error}</div>}
          </li>
        ))}
      </ul>
    </aside>
  );
}
