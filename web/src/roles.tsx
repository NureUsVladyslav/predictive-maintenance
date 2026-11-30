import { parseEther } from "ethers";
import { useState } from "react";
import { api, type PassportSummary } from "./api";
import { contractsFor } from "./chain";
import { dateTime, eth, sameAddress } from "./format";
import { usePoll } from "./hooks";
import { AddEngineCard } from "./AddEngine";
import { agreementUa } from "./Decision";
import { Card, Chip, Empty, Hash, OrderChip, TxButton } from "./ui";
import { useWallet } from "./wallet";

/** Баланси, які можна вивести з контрактів (схема «зарахування й виведення»). */
export function Balances() {
  const { config, signer, address, correctNetwork } = useWallet();
  const { data } = usePoll(async () => {
    if (!signer || !address || !correctNetwork) return null;
    const c = contractsFor(config, signer);
    const [orders, warranty] = (await Promise.all([c.orders.pendingWithdrawal(address), c.warranty.pendingWithdrawal(address)])) as bigint[];
    return { orders, warranty };
  }, `${address}:${correctNetwork}`, 6000);
  if (!signer || !data) return null;
  const c = contractsFor(config, signer);
  return (
    <Card title="Кошти до виведення" testId="balances">
      <dl className="facts">
        <dt>З нарядів</dt>
        <dd>{eth(data.orders)} {data.orders > 0n && <TxButton label="Вивести з нарядів" variant="secondary" testId="withdraw-orders" onSend={() => c.orders.withdraw()} />}</dd>
        <dt>З гарантій</dt>
        <dd>{eth(data.warranty)} {data.warranty > 0n && <TxButton label="Вивести з гарантій" variant="secondary" testId="withdraw-warranty" onSend={() => c.warranty.withdraw()} />}</dd>
      </dl>
    </Card>
  );
}

function OrderDetails({ p }: { p: PassportSummary }) {
  const o = p.order!;
  return (
    <dl className="facts">
      <dt>Наряд</dt>
      <dd>№{o.id} <OrderChip state={o.state} /></dd>
      <dt>Вартість</dt>
      <dd>{eth(o.cost)}</dd>
      {o.state === "Created" && (<><dt>Оплатити до</dt><dd>{dateTime(o.fundingDeadline)}</dd></>)}
      {o.state === "AwaitingConfirmation" && (
        <>
          <dt>Підтвердити до</dt>
          <dd>{dateTime(o.confirmDeadline)}</dd>
          <dt>Хеш звіту</dt>
          <dd><Hash value={o.reportHash} /></dd>
        </>
      )}
      {o.contractor !== "0x0000000000000000000000000000000000000000" && (<><dt>Підрядник</dt><dd><Hash value={o.contractor} /></dd></>)}
    </dl>
  );
}

/** Екран власника агрегата: оплата наряду, скасування, підтвердження роботи. */
export function OwnerView() {
  const { config, signer, address } = useWallet();
  const { data } = usePoll(() => api.passports(), "owner", 4000);
  const mine = (data ?? []).filter((p) => sameAddress(p.owner, address));
  if (!signer) return null;
  const c = contractsFor(config, signer);
  return (
    <div className="stack" data-testid="owner-view">
      <Balances />
      {!data && <Card><Empty>Завантаження…</Empty></Card>}
      {data && mine.length === 0 && <Card><Empty>На цьому акаунті немає паспортів агрегатів. Власник — акаунт, на який передано токен.</Empty></Card>}
      {mine.map((p) => (
        <Card key={p.tokenId} title={`Двигун ${p.unit} · паспорт №${p.tokenId}`} testId={`owner-card-${p.tokenId}`}>
          {!p.order ? (
            <p className="muted">Нарядів немає. Наряд створюється автоматично, коли прогноз опускається нижче порогу.</p>
          ) : (
            <>
              <OrderDetails p={p} />
              <div className="actions">
                {p.order.state === "Created" && <TxButton label={`Оплатити наряд (${eth(p.order.cost)})`} testId="fund" onSend={() => c.orders.fundOrder(p.order!.id, { value: BigInt(p.order!.cost) })} />}
                {p.order.state === "Funded" && <TxButton label="Скасувати наряд" variant="danger" testId="cancel" onSend={() => c.orders.cancelOrder(p.order!.id)} />}
                {p.order.state === "AwaitingConfirmation" && <TxButton label="Підтвердити виконання" testId="confirm" onSend={() => c.orders.confirmWork(p.order!.id)} />}
                {p.order.state === "Created" && Date.now() / 1000 > p.order.fundingDeadline && <TxButton label="Закрити прострочений наряд" variant="secondary" onSend={() => c.orders.expireOrder(p.order!.id)} />}
              </div>
            </>
          )}
          {p.agreement && (
            <p>Гарантія: <strong>{agreementUa(p.agreement.status)}</strong>, виплата {eth(p.agreement.payoutAmount)}, допуск ±{p.agreement.toleranceCycles} циклів.</p>
          )}
        </Card>
      ))}
    </div>
  );
}

/** Екран підрядника: вільні наряди, виконання з завантаженням звіту, отримання оплати. */
export function ContractorView() {
  const { config, signer, address } = useWallet();
  const { data } = usePoll(() => api.passports(), "contractor", 4000);
  const [files, setFiles] = useState<Record<number, File | null>>({});
  const [uploadError, setUploadError] = useState<string | null>(null);
  if (!signer) return null;
  const c = contractsFor(config, signer);
  const withOrders = (data ?? []).filter((p) => p.order);

  const report = async (p: PassportSummary) => {
    const file = files[p.tokenId];
    if (!file) throw new Error("Спершу оберіть файл звіту");
    const uploaded = await api.uploadFile(await file.arrayBuffer());
    return c.orders.markDone(p.order!.id, uploaded.hash, uploaded.cid);
  };

  return (
    <div className="stack" data-testid="contractor-view">
      <Balances />
      {!data && <Card><Empty>Завантаження…</Empty></Card>}
      {data && withOrders.length === 0 && <Card><Empty>Нарядів немає.</Empty></Card>}
      {withOrders.map((p) => {
        const o = p.order!;
        const mineOrder = sameAddress(o.contractor, address);
        return (
          <Card key={p.tokenId} title={`Наряд №${o.id} · двигун ${p.unit}`} testId={`contractor-card-${p.tokenId}`}>
            <OrderDetails p={p} />
            <div className="actions">
              {o.state === "Funded" && <TxButton label="Взяти в роботу" testId="accept" onSend={() => c.orders.acceptOrder(o.id)} />}
              {o.state === "InProgress" && mineOrder && (
                <>
                  <label className="file">
                    Звіт про ремонт
                    <input type="file" data-testid="report-file" onChange={(e) => { setUploadError(null); setFiles({ ...files, [p.tokenId]: e.target.files?.[0] ?? null }); }} />
                  </label>
                  <TxButton label="Позначити виконаним" testId="done" disabled={!files[p.tokenId]} onSend={async () => { try { return await report(p); } catch (e) { setUploadError((e as Error).message); throw e; } }} />
                </>
              )}
              {o.state === "AwaitingConfirmation" && mineOrder && <TxButton label="Забрати оплату (строк минув)" variant="secondary" testId="claim" disabled={Date.now() / 1000 <= o.confirmDeadline} onSend={() => c.orders.claimPayment(o.id)} />}
            </div>
            {uploadError && <p className="error small">{uploadError}</p>}
            {o.state === "InProgress" && !mineOrder && <p className="muted small">Наряд узяв інший підрядник.</p>}
          </Card>
        );
      })}
    </div>
  );
}

/** Екран виробника: гарантійні угоди для випущених ним паспортів. */
export function ManufacturerView() {
  const { config, signer, address } = useWallet();
  const { data } = usePoll(() => api.passports(), "manufacturer", 4000);
  const { data: models } = usePoll(() => api.models(), "models", 15000);
  const [payout, setPayout] = useState("0.002");
  const [tolerance, setTolerance] = useState("10");
  if (!signer) return null;
  const c = contractsFor(config, signer);
  const mine = (data ?? []).filter((p) => sameAddress(p.issuer, address));
  const active = (models ?? []).filter((m) => m.status === "Active");

  return (
    <div className="stack" data-testid="manufacturer-view">
      <AddEngineCard registeredUnits={(data ?? []).map((p) => p.unit)} defaultOwner={(data ?? []).find((p) => p.owner && !sameAddress(p.owner, address))?.owner ?? undefined} />
      <Balances />
      <Card title="Параметри нової гарантійної угоди">
        <div className="form">
          <label>Сума виплати, ETH<input value={payout} onChange={(e) => setPayout(e.target.value)} data-testid="payout" inputMode="decimal" /></label>
          <label>Допуск, циклів<input value={tolerance} onChange={(e) => setTolerance(e.target.value)} data-testid="tolerance" inputMode="numeric" /></label>
        </div>
        <p className="small muted">Депозит дорівнює сумі виплати й блокується в контракті до настання відмови. Версія моделі в угоді фіксується назавжди{active[0] ? <>: <Hash value={active[0].version} /></> : ""}.</p>
      </Card>
      {!data && <Card><Empty>Завантаження…</Empty></Card>}
      {data && mine.length === 0 && <Card><Empty>Цей акаунт не випускав паспортів.</Empty></Card>}
      {mine.map((p) => {
        let amount: bigint | null = null;
        try { amount = parseEther(payout); } catch { amount = null; }
        const valid = amount !== null && amount > 0n && /^\d+$/.test(tolerance);
        return (
          <Card key={p.tokenId} title={`Двигун ${p.unit} · паспорт №${p.tokenId}`} testId={`manufacturer-card-${p.tokenId}`}>
            {p.agreement ? (
              <p>Угода: <strong>{agreementUa(p.agreement.status)}</strong> · виплата {eth(p.agreement.payoutAmount)} · допуск ±{p.agreement.toleranceCycles} циклів · <Hash value={p.agreement.modelVersion} label="модель" /></p>
            ) : (
              <>
                <p className="muted">Угоди ще немає.</p>
                <div className="actions">
                  <TxButton label="Створити угоду з депозитом" testId="create-agreement" disabled={!valid || !active[0]} onSend={() => c.warranty.createAgreement(p.tokenId, amount!, Number(tolerance), active[0].version, { value: amount! })} />
                </div>
              </>
            )}
            {p.failure.recorded && <p><Chip tone="bad">відмова на циклі {p.failure.cycle}</Chip></p>}
          </Card>
        );
      })}
    </div>
  );
}
