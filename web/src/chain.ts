import { Contract, Interface, type ContractRunner } from "ethers";
import orders from "../../abi/MaintenanceOrders.json";
import passport from "../../abi/EquipmentPassport.json";
import registry from "../../abi/ModelRegistry.json";
import warranty from "../../abi/WarrantyAgreement.json";
import type { Config } from "./api";

export function contractsFor(config: Config, runner: ContractRunner) {
  return {
    passport: new Contract(config.contracts.EquipmentPassport, passport, runner),
    orders: new Contract(config.contracts.MaintenanceOrders, orders, runner),
    warranty: new Contract(config.contracts.WarrantyAgreement, warranty, runner),
    registry: new Contract(config.contracts.ModelRegistry, registry, runner),
  };
}

const interfaces = [orders, passport, warranty, registry].map((abi) => new Interface(abi));

const ORDER_STATE_UA: Record<string, string> = {
  Created: "Очікує оплати",
  Funded: "Оплачено, шукає підрядника",
  InProgress: "У роботі",
  AwaitingConfirmation: "Очікує підтвердження власника",
  Closed: "Закрито, оплачено підряднику",
  Expired: "Прострочено",
  Cancelled: "Скасовано",
};
export const orderStateUa = (s: string) => ORDER_STATE_UA[s] ?? s;

/** Зрозумілі повідомлення для помилок контрактів. Ключ — назва custom error. */
const ERRORS_UA: Record<string, string> = {
  NotTokenOwner: "Ця дія доступна лише власнику агрегата.",
  NotOrderContractor: "Ця дія доступна лише підряднику, який взяв наряд.",
  InvalidOrderState: "Наряд зараз не в тому стані, у якому ця дія можлива (оновіть сторінку).",
  WrongAmount: "Сума не збігається з вартістю наряду.",
  WrongDeposit: "Депозит має дорівнювати сумі гарантійної виплати.",
  FundingDeadlinePassed: "Строк оплати наряду минув.",
  FundingDeadlineNotPassed: "Строк оплати ще не минув.",
  ConfirmDeadlineNotPassed: "Строк підтвердження власником ще не минув, забрати оплату поки не можна.",
  NothingToWithdraw: "На вашому рахунку в контракті немає коштів до виведення.",
  AgreementAlreadyExists: "Для цього агрегата гарантійна угода вже є.",
  NotPassportIssuer: "Угоду може створити лише виробник, який випустив цей паспорт.",
  AccessControlUnauthorizedAccount: "У цього акаунта немає потрібної ролі.",
  EnforcedPause: "Контракт зупинено адміністратором.",
  CycleNotIncreasing: "Прогноз на цьому або ранішому циклі вже опубліковано.",
  FailureAlreadyRecorded: "Відмову цього агрегата вже зафіксовано.",
  ModelNotActive: "Версія моделі не діюча.",
  ModelAlreadyRegistered: "Версію моделі вже зареєстровано.",
};

interface ErrorLike {
  code?: string;
  data?: string;
  shortMessage?: string;
  message?: string;
  info?: { error?: { data?: string; message?: string } };
  error?: { data?: string; message?: string };
  revert?: { name: string };
  reason?: string;
}

/** Перетворює помилку гаманця або контракту на повідомлення українською. */
export function explainError(raw: unknown): string {
  const e = (raw ?? {}) as ErrorLike;
  if (e.code === "ACTION_REJECTED" || /user rejected|user denied/i.test(e.message ?? "")) return "Ви відхилили підпис у гаманці. Нічого не надіслано.";
  if (e.code === "INSUFFICIENT_FUNDS") return "Недостатньо коштів на акаунті для суми й комісії.";
  const data = e.data ?? e.error?.data ?? e.info?.error?.data;
  let name = e.revert?.name;
  if (!name && typeof data === "string" && data.length >= 10) {
    for (const iface of interfaces) {
      try {
        const parsed = iface.parseError(data);
        if (parsed) {
          name = parsed.name;
          break;
        }
      } catch {
        /* інший інтерфейс */
      }
    }
  }
  if (name && ERRORS_UA[name]) return ERRORS_UA[name];
  if (name) return `Контракт відхилив транзакцію: ${name}.`;
  return e.shortMessage ?? e.message ?? "Невідома помилка";
}
