import { sha256, toUtf8Bytes, ethers as E } from "ethers";
import { DEMO } from "../../scripts/lib/config.ts";
import { connectNetwork } from "../../scripts/lib/context.ts";
import { checkIntegrity } from "../../scripts/lib/integrity.ts";
import { LocalFileStore } from "../../scripts/lib/storage.ts";
import { Recorder, deployAll, attach, registerParticipants, mintAndTransfer } from "../../scripts/lib/system.ts";
import { outDir, writeJson } from "./lib/util.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Експеримент 9. Практичні атаки на контракти й позаланцюгові дані (ЛР 4: не менше п'яти).
// Кожна атака — справжній виклик до розгорнутих контрактів у вбудованій мережі Hardhat; результат записується як є.
// Вердикти: "відбито" — система відхилила дію; "успішна, шкода обмежена" — дія пройшла, але межі шкоди відомі й перевірені;
// "ЗНАХІДКА" — атака вдалася, і це слабке місце проєкту (потребує доопрацювання або явного застереження).
//   npx hardhat run lb4/scripts/exp09_attacks.ts
const ctx = await connectNetwork();
const { ethers, admin, manufacturer, owner, contractor, oracle, connection } = ctx;
const deployment = await deployAll(ctx, { save: false });
const c = await attach(ctx, deployment);
await registerParticipants(ctx, c);
const store = new LocalFileStore(mkdtempSync(path.join(tmpdir(), "lb4-store-")));
const rec = new Recorder(0);
const MODEL = "0x" + "ab".repeat(32);
const HASH = "0x" + "cd".repeat(32);
const stranger = (await ethers.getSigners())[5];

interface Result { id: string; attack: string; attacker: string; expected: string; observed: string; verdict: "відбито" | "успішна, шкода обмежена" | "ЗНАХІДКА"; }
const results: Result[] = [];
const errName = (e: any): string => {
  const msg = String(e?.message ?? e);
  const m = /custom error '([A-Za-z0-9_]+)\(/.exec(msg);
  if (m) return m[1];
  const r = /reverted with reason string '([^']*)'/.exec(msg);
  return r ? `revert: ${r[1]}` : (e?.revert?.name ?? msg.slice(0, 100));
};
async function attempt(fn: () => Promise<any>): Promise<{ ok: boolean; error?: string }> {
  try {
    const tx = await fn();
    if (tx?.wait) await tx.wait();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: errName(e) };
  }
}
const add = (r: Result) => { results.push(r); console.log(`${r.id} ${r.verdict.padEnd(24)} ${r.attack} → ${r.observed}`); };
let serialN = 0;
async function newPassport() {
  const { tokenId } = await mintAndTransfer(ctx, c, store, rec, `ATK-${++serialN}`);
  return tokenId;
}
async function withOrder(remaining = 10, cycle = 100) {
  const t = await newPassport();
  await (await c.orders.connect(oracle).publishPrediction(t, cycle, remaining, MODEL, HASH, "cid")).wait();
  const id = await c.orders.latestOrderId(t);
  return { t, id };
}
const advance = async (s: number) => { await connection.provider.request({ method: "evm_increaseTime", params: [s] }); await connection.provider.request({ method: "evm_mine", params: [] }); };

// A1. Підроблений прогноз від стороннього акаунта
{
  const t = await newPassport();
  const r = await attempt(() => c.orders.connect(stranger).publishPrediction(t, 1, 5, MODEL, HASH, "x"));
  const r2 = await attempt(() => c.orders.connect(owner).publishPrediction(t, 1, 5, MODEL, HASH, "x"));
  add({ id: "A1", attack: "Публікація прогнозу без ролі оракула (сторонній акаунт і власник агрегата)", attacker: "будь-який акаунт", expected: "відхилення контролем доступу",
        observed: `сторонній: ${r.ok ? "ПРОЙШЛО" : r.error}; власник: ${r2.ok ? "ПРОЙШЛО" : r2.error}`, verdict: !r.ok && !r2.ok ? "відбито" : "ЗНАХІДКА" });
}
// A2. Повтор і відкат циклу прогнозу
{
  const t = await newPassport();
  await (await c.orders.connect(oracle).publishPrediction(t, 50, 80, MODEL, HASH, "x")).wait();
  const same = await attempt(() => c.orders.connect(oracle).publishPrediction(t, 50, 5, MODEL, HASH, "x"));
  const older = await attempt(() => c.orders.connect(oracle).publishPrediction(t, 40, 5, MODEL, HASH, "x"));
  add({ id: "A2", attack: "Повторна подача того самого й старішого циклу (replay, спроба змінити прогноз заднім числом)", attacker: "оракул або той, хто відтворює його транзакцію", expected: "CycleNotIncreasing",
        observed: `той самий цикл: ${same.ok ? "ПРОЙШЛО" : same.error}; старіший: ${older.ok ? "ПРОЙШЛО" : older.error}`, verdict: !same.ok && !older.ok ? "відбито" : "ЗНАХІДКА" });
}
// A3. Повторний вхід (reentrancy) при виведенні коштів
{
  const t = await newPassport();
  const receiver = await ethers.deployContract("TestReceiver");
  const ra = await receiver.getAddress();
  await (await c.passport.connect(owner).transferFrom(owner.address, ra, t)).wait();
  await (await c.orders.connect(oracle).publishPrediction(t, 100, 10, MODEL, HASH, "x")).wait();
  const id = await c.orders.latestOrderId(t);
  await (await receiver.fund(deployment.contracts.MaintenanceOrders.address, id, { value: DEMO.serviceCost })).wait();
  await (await receiver.cancel(deployment.contracts.MaintenanceOrders.address, id)).wait();
  // у контракті лежать чужі кошти, які можна було б украсти повторним виведенням
  const other = await withOrder();
  await (await c.orders.connect(owner).fundOrder(other.id, { value: DEMO.serviceCost })).wait();
  await (await receiver.setMode(2)).wait(); // Reenter
  const before = await ethers.provider.getBalance(deployment.contracts.MaintenanceOrders.address);
  await (await receiver.withdrawFrom(deployment.contracts.MaintenanceOrders.address)).wait();
  const after = await ethers.provider.getBalance(deployment.contracts.MaintenanceOrders.address);
  const received = await receiver.received();
  add({ id: "A3", attack: "Повторний вхід у withdraw() з контракту-отримувача при чужих коштах на балансі", attacker: "контракт власника агрегата", expected: "повторний виклик відбито; отримано лише свою суму",
        observed: `повторний вхід заблоковано: ${await receiver.reentrancyBlocked()}; отримано ${E.formatEther(received)} ETH (його частка ${E.formatEther(DEMO.serviceCost)}); баланс контракту ${E.formatEther(before)} → ${E.formatEther(after)} ETH`,
        verdict: (await receiver.reentrancyBlocked()) && received === DEMO.serviceCost ? "відбито" : "ЗНАХІДКА" });
}
// A4. Подвійне виведення
{
  const { t, id } = await withOrder();
  await (await c.orders.connect(owner).fundOrder(id, { value: DEMO.serviceCost })).wait();
  await (await c.orders.connect(owner).cancelOrder(id)).wait();
  await (await c.orders.connect(owner).withdraw()).wait();
  const again = await attempt(() => c.orders.connect(owner).withdraw());
  add({ id: "A4", attack: "Повторне виведення того самого зарахованого балансу (double spend)", attacker: "власник агрегата", expected: "NothingToWithdraw", observed: again.ok ? "ПРОЙШЛО" : again.error!, verdict: again.ok ? "ЗНАХІДКА" : "відбито" });
}
// A5. Чужі дії над нарядом
{
  const { id } = await withOrder();
  const a = await attempt(() => c.orders.connect(stranger).fundOrder(id, { value: DEMO.serviceCost }));
  const b = await attempt(() => c.orders.connect(owner).fundOrder(id, { value: DEMO.serviceCost - 1n }));
  await (await c.orders.connect(owner).fundOrder(id, { value: DEMO.serviceCost })).wait();
  const d = await attempt(() => c.orders.connect(stranger).acceptOrder(id));
  await (await c.orders.connect(contractor).acceptOrder(id)).wait();
  await (await c.orders.connect(contractor).markDone(id, HASH, "rep")).wait();
  const e = await attempt(() => c.orders.connect(contractor).confirmWork(id));
  const f = await attempt(() => c.orders.connect(stranger).claimPayment(id));
  add({ id: "A5", attack: "Фінансування чужого наряду; недоплата; прийняття без ролі; самопідтвердження підрядником; claimPayment чужим", attacker: "сторонній / підрядник",
        expected: "NotTokenOwner / WrongAmount / AccessControl / NotOrderContractor",
        observed: `чужий fund: ${a.error ?? "ПРОЙШЛО"}; недоплата: ${b.error ?? "ПРОЙШЛО"}; accept без ролі: ${d.error ?? "ПРОЙШЛО"}; confirm підрядником: ${e.error ?? "ПРОЙШЛО"}; claim чужим: ${f.error ?? "ПРОЙШЛО"}`,
        verdict: [a, b, d, e, f].every((x) => !x.ok) ? "відбито" : "ЗНАХІДКА" });
}
// A6. Підрядник зникає після прийняття наряду: чи може власник повернути кошти?
{
  const { id } = await withOrder();
  await (await c.orders.connect(owner).fundOrder(id, { value: DEMO.serviceCost })).wait();
  await (await c.orders.connect(contractor).acceptOrder(id)).wait(); // стан «У роботі», далі підрядник мовчить
  await advance(365 * 24 * 3600);
  const attempts = {
    cancelOrder: await attempt(() => c.orders.connect(owner).cancelOrder(id)),
    expireOrder: await attempt(() => c.orders.connect(owner).expireOrder(id)),
    claimPayment: await attempt(() => c.orders.connect(owner).claimPayment(id)),
    confirmWork: await attempt(() => c.orders.connect(owner).confirmWork(id)),
    adminCancel: await attempt(() => c.orders.connect(admin).cancelOrder(id)),
  };
  const locked = await ethers.provider.getBalance(deployment.contracts.MaintenanceOrders.address);
  const state = (await c.orders.getOrder(id)).state;
  const pend = await c.orders.pendingWithdrawal(owner.address);
  add({ id: "A6", attack: "Підрядник приймає наряд і зникає (через рік жодна дія власника чи адміністратора не повертає ескроу)", attacker: "недобросовісний підрядник (роль має)", expected: "вихід зі стану «У роботі» за таймаутом",
        observed: `стан наряду ${state} через рік; cancelOrder: ${attempts.cancelOrder.error ?? "ПРОЙШЛО"}; expireOrder: ${attempts.expireOrder.error ?? "ПРОЙШЛО"}; claimPayment: ${attempts.claimPayment.error ?? "ПРОЙШЛО"}; confirmWork: ${attempts.confirmWork.error ?? "ПРОЙШЛО"}; cancel адміном: ${attempts.adminCancel.error ?? "ПРОЙШЛО"}; зараховано власнику ${E.formatEther(pend)} ETH; на контракті заблоковано ${E.formatEther(locked)} ETH`,
        verdict: Object.values(attempts).every((x) => !x.ok) && pend === 0n ? "ЗНАХІДКА" : "відбито" });
}
// A7. Скомпрометований ключ оракула: що він може зіпсувати
{
  const t = await newPassport();
  await (await c.warranty.connect(manufacturer).createAgreement(t, DEMO.payoutAmount, DEMO.toleranceCycles, MODEL, { value: DEMO.payoutAmount })).wait();
  await (await c.orders.connect(oracle).publishPrediction(t, 100, 90, MODEL, HASH, "x")).wait(); // чесний прогноз: 90 циклів
  const fakeFailure = await attempt(() => c.warranty.connect(oracle).recordFailure(t, 101)); // хибна відмова на циклі 101
  const pending = await c.warranty.pendingWithdrawal(owner.address);
  const t2 = await newPassport();
  const fakePred = await attempt(() => c.orders.connect(oracle).publishPrediction(t2, 1, 1, "0x" + "00".repeat(32), HASH, "fake"));
  const order2 = await c.orders.latestOrderId(t2);
  const steal = await attempt(() => c.orders.connect(oracle).withdraw());
  await (await c.warranty.connect(admin).replaceOracle(oracle.address, stranger.address)).wait();
  const after = await attempt(() => c.warranty.connect(oracle).recordFailure(t2, 5));
  add({ id: "A7", attack: "Скомпрометований ключ оракула: хибна відмова, хибний прогноз із неіснуючою версією моделі, спроба вивести кошти, робота після заміни ключа", attacker: "власник ключа оракула",
        expected: "шкоду обмежено депозитом угоди; кошти не виводяться; після replaceOracle доступ втрачено",
        observed: `хибна відмова: ${fakeFailure.ok ? "ПРОЙШЛА" : fakeFailure.error}; виплата власнику ${E.formatEther(pending)} ETH (весь депозит угоди); хибний прогноз із неіснуючою версією моделі: ${fakePred.ok ? "ПРИЙНЯТО (наряд " + order2 + ")" : fakePred.error}; withdraw оракулом: ${steal.error ?? "ПРОЙШЛО"}; після заміни: ${after.error ?? "ПРОЙШЛО"}`,
        verdict: fakeFailure.ok && fakePred.ok ? "успішна, шкода обмежена" : "відбито" });
}
// A8. Аварійна зупинка: що блокується, а що ні
{
  const { id } = await withOrder();
  await (await c.orders.connect(owner).fundOrder(id, { value: DEMO.serviceCost })).wait();
  await (await c.orders.connect(owner).cancelOrder(id)).wait();
  await (await c.orders.connect(admin).pause()).wait();
  const t = await newPassport().catch((e) => null);
  const pub = await attempt(() => c.orders.connect(oracle).publishPrediction(1n, 9999, 5, MODEL, HASH, "x"));
  const wd = await attempt(() => c.orders.connect(owner).withdraw());
  const stray = await attempt(() => c.orders.connect(stranger).unpause());
  await (await c.orders.connect(admin).unpause()).wait();
  add({ id: "A8", attack: "Спроба зняти паузу стороннім; перевірка, що під паузою працює лише виведення вже зарахованих коштів", attacker: "сторонній акаунт", expected: "unpause без ролі відхилено; публікація заблокована; withdraw дозволено",
        observed: `unpause сторонім: ${stray.error ?? "ПРОЙШЛО"}; publishPrediction під паузою: ${pub.error ?? "ПРОЙШЛО"}; withdraw під паузою: ${wd.ok ? "дозволено" : wd.error}`,
        verdict: !stray.ok && !pub.ok && wd.ok ? "відбито" : "ЗНАХІДКА" });
}
// A9. Підміна файлу у позаланцюговому сховищі
{
  const t = await newPassport();
  const [, docHash] = await c.passport.getPassport(t);
  const real = toUtf8Bytes(`Технічна документація агрегата ATK-${serialN}`);
  const flipped = Uint8Array.from(real); flipped[0] ^= 1;
  const other = toUtf8Bytes("Інша, але чинна документація");
  const trunc = real.slice(0, real.length - 1);
  const rs = { genuine: checkIntegrity(docHash, real).ok, oneBit: checkIntegrity(docHash, flipped).ok, swapped: checkIntegrity(docHash, other).ok, truncated: checkIntegrity(docHash, trunc).ok, empty: checkIntegrity(docHash, new Uint8Array()).ok };
  add({ id: "A9", attack: "Підміна документації у сховищі: один біт, інший файл, обрізання, порожній файл", attacker: "той, хто має доступ до сховища (не до ланцюга)", expected: "перевірка за хешем із ланцюга виявляє всі підміни, справжній файл проходить",
        observed: `справжній: ${rs.genuine ? "пройшов" : "НЕ ПРОЙШОВ"}; 1 біт: ${rs.oneBit ? "ПРОЙШОВ" : "виявлено"}; інший файл: ${rs.swapped ? "ПРОЙШОВ" : "виявлено"}; обрізаний: ${rs.truncated ? "ПРОЙШОВ" : "виявлено"}; порожній: ${rs.empty ? "ПРОЙШОВ" : "виявлено"}`,
        verdict: rs.genuine && !rs.oneBit && !rs.swapped && !rs.truncated && !rs.empty ? "відбито" : "ЗНАХІДКА" });
}
// A10. Ескроу-фіксація: власник «втрачає» паспорт під час відкритого наряду (передача іншому)
{
  const { t, id } = await withOrder();
  await (await c.orders.connect(owner).fundOrder(id, { value: DEMO.serviceCost })).wait();
  await (await c.passport.connect(owner).transferFrom(owner.address, stranger.address, t)).wait();
  const cancel = await attempt(() => c.orders.connect(owner).cancelOrder(id));
  const cancelNew = await attempt(() => c.orders.connect(stranger).cancelOrder(id));
  const pend = await c.orders.pendingWithdrawal(stranger.address);
  add({ id: "A10", attack: "Передача паспорта третій особі після фінансування наряду: хто отримує право на ескроу", attacker: "колишній власник", expected: "право діє за поточним власником токена",
        observed: `колишній власник cancelOrder: ${cancel.error ?? "ПРОЙШЛО"}; новий власник: ${cancelNew.ok ? "скасував, зараховано " + E.formatEther(pend) + " ETH" : cancelNew.error}`, verdict: !cancel.ok && cancelNew.ok ? "успішна, шкода обмежена" : "відбито" });
}
const dir = outDir("exp09_attacks");
writeJson(`${dir}/raw.json`, { meta: { network: ctx.networkName, finishedAt: new Date().toISOString(), contracts: Object.fromEntries(Object.entries(deployment.contracts).map(([k, v]) => [k, (v as any).address])) }, results });
const count = (v: string) => results.filter((r) => r.verdict === v).length;
console.log(`\nАтак: ${results.length}; відбито ${count("відбито")}; успішна, шкода обмежена ${count("успішна, шкода обмежена")}; знахідок ${count("ЗНАХІДКА")}`);
