import { useState } from "react";
import { api, type PassportSummary } from "./api";
import { Decision } from "./Decision";
import { usePoll } from "./hooks";
import { Card, Chip, Empty, ModelStatusChip, OrderChip } from "./ui";
import { useWallet } from "./wallet";

export function Overview({ threshold }: { threshold?: number }) {
  const { data, error } = usePoll(() => api.passports(), "passports", 4000);
  const [selected, setSelected] = useState<number | null>(null);
  const { address } = useWallet();

  if (error && !data) return <Card><p className="error">Не вдалося завантажити паспорти: {error}</p></Card>;
  if (!data) return <Card><Empty>Завантаження…</Empty></Card>;
  const current = data.find((p) => p.tokenId === selected) ?? data[0];

  return (
    <div className="split">
      <div className="list" data-testid="passport-list">
        {data.map((p) => (
          <PassportRow key={p.tokenId} p={p} active={p.tokenId === current?.tokenId} mine={!!address && p.owner?.toLowerCase() === address.toLowerCase()} onSelect={() => setSelected(p.tokenId)} threshold={threshold} />
        ))}
      </div>
      <div>{current ? <Decision passport={current} threshold={threshold} /> : <Empty>Паспортів немає</Empty>}</div>
    </div>
  );
}

function PassportRow({ p, active, mine, onSelect, threshold }: { p: PassportSummary; active: boolean; mine: boolean; onSelect: () => void; threshold?: number }) {
  const low = p.prediction && threshold !== undefined && p.prediction.remainingCycles <= threshold;
  return (
    <button className={`row ${active ? "active" : ""}`} onClick={onSelect} data-testid={`passport-${p.tokenId}`}>
      <div className="row-head">
        <strong>Двигун {p.unit}</strong>
        <span className="muted">паспорт №{p.tokenId}</span>
        {mine && <Chip tone="info">ваш</Chip>}
      </div>
      <div className="row-main">
        {p.failure.recorded ? (
          <Chip tone="bad">відмова на циклі {p.failure.cycle}</Chip>
        ) : p.prediction ? (
          <>
            <span className="num">{p.prediction.remainingCycles}</span> <span className="muted">циклів · цикл {p.prediction.cycle}</span>
          </>
        ) : (
          <span className="muted">прогнозу ще немає</span>
        )}
      </div>
      <div className="row-tags">
        {low && !p.failure.recorded && <Chip tone="warn">потрібне обслуговування</Chip>}
        {p.order && <OrderChip state={p.order.state} />}
        {p.prediction && <ModelStatusChip status={p.prediction.modelStatus} />}
      </div>
    </button>
  );
}
