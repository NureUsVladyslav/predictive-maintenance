import { api, type PassportSummary } from "./api";
import { FactorsChart, IntervalBar } from "./charts";
import { usePoll } from "./hooks";
import { Card, Chip, Empty, Hash, ModelStatusChip, OrderChip, TxLink } from "./ui";

/**
 * Екран рішення: що прогнозує модель, наскільки їй можна вірити, які датчики вплинули,
 * і де в ланцюгу записано цей прогноз.
 */
export function Decision({ passport, threshold }: { passport: PassportSummary; threshold?: number }) {
  const { data, error } = usePoll(() => api.decision(passport.tokenId), `${passport.tokenId}:${passport.prediction?.cycle ?? 0}`, 0);

  if (passport.failure.recorded) {
    return (
      <Card title={`Двигун ${passport.unit}: відмову зафіксовано`} testId="decision">
        <p>
          <Chip tone="bad">відмова на циклі {passport.failure.cycle}</Chip> Новi прогнози для цього агрегата не приймаються.
        </p>
        {passport.agreement && <p>Гарантійна угода: <strong>{agreementUa(passport.agreement.status)}</strong>.</p>}
        {passport.claim && (
          <p data-testid="claim-reason">
            {passport.claim.outcome === "paid" ? <Chip tone="info">виплата власнику</Chip> : <Chip tone="muted">виплати немає, депозит повернено виробнику</Chip>}{" "}
            {CLAIM_REASON_UA[passport.claim.reason] ?? passport.claim.reason}
          </p>
        )}
      </Card>
    );
  }
  if (!passport.prediction) return <Card title={`Двигун ${passport.unit}`} testId="decision"><Empty>Прогнозу ще немає. Оракул опублікує його після першого проходу.</Empty></Card>;
  if (error) return <Card title="Рішення" testId="decision"><p className="error">{error}</p></Card>;
  if (!data) return <Card title="Рішення" testId="decision"><Empty>Завантаження…</Empty></Card>;

  const e = data.explanation;
  const needsService = threshold !== undefined && data.remainingCycles <= threshold;
  return (
    <Card title={`Двигун ${data.unit}: рішення за прогнозом на циклі ${data.cycle}`} testId="decision">
      <div className="decision-top">
        <div>
          <div className="big" data-testid="remaining">{data.remainingCycles}</div>
          <div className="muted">циклів до відмови (прогноз)</div>
        </div>
        <div className="decision-verdict">
          {needsService ? <Chip tone="warn">потрібне обслуговування (≤ {threshold} циклів)</Chip> : <Chip tone="good">обслуговування поки не потрібне</Chip>}
          {data.order && <div style={{ marginTop: 8 }}><OrderChip state={data.order.state} /> <span className="muted">наряд №{data.order.id}</span></div>}
        </div>
      </div>

      <h4>Наскільки можна вірити</h4>
      {e.available ? (
        <>
          <IntervalBar value={data.remainingCycles} low={e.interval90[0]} high={e.interval90[1]} threshold={threshold} />
          <p className="small muted">
            Це емпіричний інтервал: у 90 % перевірених випадків справжній ресурс відрізнявся від прогнозу не більше ніж на ±{Math.round(e.uncertaintyCycles)} циклів. Це не ймовірність відмови.
          </p>
        </>
      ) : (
        <p className="small"><Chip tone="warn">недоступно</Chip> {e.reason}</p>
      )}

      <h4>Що вплинуло на рішення</h4>
      {e.available ? (
        <>
          <FactorsChart factors={e.factors} />
          <p className="small muted">Метод: {e.method ?? "—"}. Показано внесок кожного датчика в прогноз цього двигуна, а не загальну важливість ознак.</p>
        </>
      ) : (
        <p className="small muted">Пояснення відтворюється з вхідних даних, записаних для цього прогнозу; зараз воно недоступне.</p>
      )}

      <h4>Де це записано</h4>
      <dl className="facts">
        <dt>Транзакція</dt>
        <dd>{data.txHash ? <TxLink hash={data.txHash} /> : "—"} {data.blockNumber !== null && <span className="muted">блок {data.blockNumber}</span>}</dd>
        <dt>Версія моделі</dt>
        <dd><Hash value={data.modelVersion} /> <ModelStatusChip status={passport.prediction.modelStatus} /></dd>
        <dt>Хеш вхідних даних</dt>
        <dd><Hash value={data.inputHash} /></dd>
        {e.available && (
          <>
            <dt>Відтворюваність</dt>
            <dd>{e.reproduced ? <Chip tone="good">модель на сервісі дає той самий результат</Chip> : <Chip tone="warn">модель на сервісі інша або результат відрізняється</Chip>}</dd>
          </>
        )}
      </dl>
    </Card>
  );
}

const CLAIM_REASON_UA: Record<string, string> = {
  NoPrediction: "Причина: до відмови не було жодного прогнозу.",
  OwnerIgnoredMaintenance: "Причина: власник проігнорував наряд на обслуговування.",
  ModelMismatch: "Причина: прогнози робила не та версія моделі, що вказана в угоді.",
  EarlierThanPrediction: "Причина: відмова настала раніше за прогноз більше ніж на допуск.",
  WithinTolerance: "Причина: відмова настала в межах допуску від прогнозу, модель не помилилась.",
};

export const agreementUa = (s: string) => ({ Active: "діє", Paid: "виплату проведено власнику", ClosedNoPayout: "закрито без виплати", None: "немає" })[s] ?? s;
