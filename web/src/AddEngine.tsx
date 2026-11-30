import { isAddress, sha256, toUtf8Bytes } from "ethers";
import { useState } from "react";
import { api } from "./api";
import { contractsFor } from "./chain";
import { usePoll, useRefresh } from "./hooks";
import { useTx } from "./tx";
import { Card, Chip } from "./ui";
import { useWallet } from "./wallet";

/** Незавершений випуск: зберігається між натисканнями, щоб після збою можна було продовжити з того місця, де зупинились. */
interface Draft {
  unit: number;
  serial: string;
  docCid?: string;
  docHash?: string;
  tokenId?: number;
  registered?: boolean;
}

/**
 * Додавання двигуна в систему з інтерфейсу (екран виробника). Три кроки, два з них підписує виробник у гаманці:
 *   1) випуск паспорта (транзакція mintPassport);
 *   2) реєстрація в системі: API запам'ятовує, якому двигуну відповідає токен, і оракул починає публікувати прогнози;
 *   3) передача паспорта власнику (транзакція transferFrom).
 * Якщо щось зупинилось посередині, кнопка стає «Продовжити» й виконує лише ті кроки, що лишились.
 */
export function AddEngineCard({ registeredUnits, defaultOwner }: { registeredUnits: number[]; defaultOwner?: string }) {
  const { config, signer, address } = useWallet();
  const { run } = useTx();
  const { bump } = useRefresh();
  const { data: engines } = usePoll(() => api.engines(), "add-engine-list", 15000);
  const [picked, setPicked] = useState<number | null>(null);
  const [ownerInput, setOwnerInput] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const free = (engines ?? []).filter((e) => !registeredUnits.includes(e.unit));
  const unit = draft?.unit ?? (picked !== null && free.some((e) => e.unit === picked) ? picked : (free[0]?.unit ?? null));
  const owner = (ownerInput ?? defaultOwner ?? "").trim();
  const ownerOk = isAddress(owner);
  const ready = !!signer && !!address && unit !== null && ownerOk;

  const submit = async () => {
    if (!signer || !address || unit === null) return;
    const c = contractsFor(config, signer);
    let d: Draft = draft ?? { unit, serial: `ENG-FD001-${String(unit).padStart(3, "0")}-${Date.now().toString(36)}` };
    const save = (next: Draft) => {
      d = next;
      setDraft(next);
    };
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      // 1. документація агрегата йде у сховище, у ланцюг піде лише її хеш
      if (!d.docCid || !d.docHash) {
        const doc = toUtf8Bytes(`Технічна документація агрегата ${d.serial}`);
        setNote("Зберігаємо документацію…");
        const stored = await api.uploadFile(doc.buffer.slice(doc.byteOffset, doc.byteOffset + doc.byteLength) as ArrayBuffer);
        if (stored.hash !== sha256(doc)) throw new Error("Хеш документації від сервера не збігається з обчисленим у браузері");
        save({ ...d, docCid: stored.cid, docHash: stored.hash });
      }

      // 2. випуск паспорта: номер нового токена береться з події PassportMinted у квитанції
      if (d.tokenId === undefined) {
        setNote("Підпишіть випуск паспорта в гаманці…");
        const found: { tokenId?: number } = {};
        const ok = await run(
          `Випуск паспорта: двигун ${d.unit}`,
          () => c.passport.mintPassport(sha256(toUtf8Bytes(d.serial)), d.docHash!, d.docCid!),
          (receipt) => {
            for (const log of receipt.logs) {
              if (log.address.toLowerCase() !== config.contracts.EquipmentPassport.toLowerCase()) continue;
              const parsed = c.passport.interface.parseLog({ topics: [...log.topics], data: log.data });
              if (parsed?.name === "PassportMinted") found.tokenId = Number(parsed.args.tokenId);
            }
          },
        );
        if (!ok || found.tokenId === undefined) {
          setNote("Випуск не завершено (причина в журналі транзакцій нижче). Натисніть кнопку ще раз, щоб повторити.");
          return;
        }
        save({ ...d, tokenId: found.tokenId });
      }

      // 3. реєстрація: тепер оракул знає, який двигун імітатора відповідає цьому токену
      if (!d.registered) {
        setNote("Реєструємо паспорт у системі…");
        await api.registerPassport({ tokenId: d.tokenId!, unit: d.unit, serial: d.serial });
        save({ ...d, registered: true });
        bump();
      }

      // 4. передача власнику (паспорт після випуску належить виробнику)
      setNote("Підпишіть передачу паспорта власнику в гаманці…");
      const moved = await run(`Передача паспорта №${d.tokenId} власнику`, () => c.passport.transferFrom(address, owner, d.tokenId!));
      if (!moved) {
        setNote(`Паспорт №${d.tokenId} випущено й зареєстровано, але не передано власнику. Натисніть кнопку ще раз, щоб повторити передачу.`);
        return;
      }
      setNote(`Готово: паспорт №${d.tokenId} для двигуна ${d.unit} випущено й передано власнику. Оракул опублікує перший прогноз протягом кількох секунд.`);
      setDraft(null);
      setPicked(null);
      bump();
    } catch (e) {
      setError((e as Error).message);
      setNote(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="Додати двигун" testId="add-engine">
      <p className="small muted">
        Випускає цифровий паспорт для ще не підключеного двигуна й передає його власнику. Двигуни беруться з набору даних імітатора (NASA C-MAPSS FD001, тестова вибірка).
        Потрібні два підписи в гаманці: випуск і передача. Після цього оракул сам почне публікувати прогнози.
      </p>
      <div className="form">
        <label>
          Двигун
          <select value={unit ?? ""} disabled={busy || !!draft} onChange={(e) => setPicked(Number(e.target.value))} data-testid="new-engine-unit">
            {free.length === 0 && <option value="">вільних двигунів немає</option>}
            {free.map((e) => (
              <option key={e.unit} value={e.unit}>{`Двигун ${e.unit}`}</option>
            ))}
          </select>
        </label>
        <label>
          Адреса власника
          <input value={owner} onChange={(e) => setOwnerInput(e.target.value)} placeholder="0x…" disabled={busy} data-testid="new-engine-owner" style={{ minWidth: 340 }} />
        </label>
      </div>
      {owner !== "" && !ownerOk && <p className="small error">Це не схоже на адресу: має бути 0x і 40 символів.</p>}
      {draft && (
        <p className="small">
          <Chip tone="info">незавершений випуск</Chip> двигун {draft.unit}, серійний номер {draft.serial}
          {draft.tokenId !== undefined && <>, паспорт №{draft.tokenId}</>}
        </p>
      )}
      <div className="actions">
        <button className="btn btn-primary" onClick={submit} disabled={busy || !ready} data-testid="new-engine-submit" title={!signer ? "Підключіть гаманець" : undefined}>
          {busy ? "Виконується…" : draft ? "Продовжити" : "Випустити паспорт"}
        </button>
        {draft && !busy && (
          <button className="btn btn-secondary" onClick={() => { setDraft(null); setNote(null); setError(null); }} data-testid="new-engine-reset">
            Почати заново
          </button>
        )}
      </div>
      {note && <p className="small" data-testid="new-engine-note">{note}</p>}
      {error && <p className="small error" data-testid="new-engine-error">{error}</p>}
    </Card>
  );
}
