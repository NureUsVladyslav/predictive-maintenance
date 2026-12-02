import { existsSync, readFileSync } from "node:fs";
import type { ContractTransactionReceipt, ContractTransactionResponse } from "ethers";
import type { Ctx } from "../../../scripts/lib/context.ts";
import { loadDeployment, type Deployment } from "../../../scripts/lib/deployments.ts";
import { Recorder, attach, deployAll, registerParticipants, waitForBlock, type Contracts } from "../../../scripts/lib/system.ts";
import { nowMs, sleep } from "./util.ts";

/**
 * Підключення до системи для експериментів:
 *  - якщо задано DEPLOYMENT_FILE і файл існує (його пише lb4/scripts/stack-setup.ts) — береться він;
 *  - у вбудованій мережі Hardhat або на свіжому локальному вузлі без файлу — контракти розгортаються заново;
 *  - в іншій мережі (Sepolia) — читається deployments/<мережа>.json основного проєкту.
 * Ролі учасників призначаються, якщо їх ще немає (повторний запуск безпечний).
 */
export async function getSystem(ctx: Ctx): Promise<{ deployment: Deployment; c: Contracts }> {
  const file = process.env.DEPLOYMENT_FILE;
  let deployment: Deployment;
  if (file && existsSync(file)) deployment = JSON.parse(readFileSync(file, "utf8")) as Deployment;
  else if (ctx.ephemeral || ctx.networkName === "localhost") deployment = await deployAll(ctx, { save: false });
  else deployment = await loadDeployment(ctx.networkName);
  const c = await attach(ctx, deployment);
  await registerParticipants(ctx, c);
  return { deployment, c };
}

export interface TxTiming {
  step: string;
  method: string;
  /** Скільки мс від початку виклику до прийняття транзакції вузлом (підпис, оцінка газу, eth_sendRawTransaction). */
  submitMs: number;
  /** Скільки мс від прийняття вузлом до отримання квитанції (очікування включення в блок). */
  confirmMs: number;
  totalMs: number;
  gasUsed: bigint;
  txHash: string;
  blockNumber: number;
  /** Різниця міток часу цього блока й попереднього, с (інтервал між блоками). */
  blockIntervalSec: number | null;
}

/** Скільки разів відправку довелося повторити через обмеження «in-flight» (потрапляє в raw.json експерименту). */
export const inFlight = { retries: 0 };

/**
 * Для публічних мереж: якщо вузол відхиляє відправку з повідомленням «in-flight transaction limit reached for delegated accounts»
 * (в пулі ще висить попередня транзакція цього ж акаунта), відправка повторюється через 3 с, до 40 разів. Інші помилки не ковтаються.
 * Час очікування входить у час тієї транзакції, тому кількість повторів записується в результат.
 */
export function retryOnInFlight(signers: { sendTransaction: (tx: never) => Promise<unknown> }[]): void {
  for (const signer of signers) {
    const original = signer.sendTransaction.bind(signer);
    signer.sendTransaction = async (tx: never) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await original(tx);
        } catch (e) {
          const text = e instanceof Error ? `${e.message} ${(e as { info?: { error?: { message?: string } } }).info?.error?.message ?? ""}` : String(e);
          if (!/in-flight transaction limit/i.test(text) || attempt >= 40) throw e;
          inFlight.retries++;
          console.log(`  вузол: попередня транзакція акаунта ще в пулі, повтор відправки №${attempt + 1} через 3 с`);
          await sleep(3000);
        }
      }
    };
  }
}

let txCounter = 0; // наскрізний лічильник транзакцій процесу — для рядка прогресу в консолі

/**
 * Чекає, поки вузол сам перестане вважати попередню транзакцію відправника «у польоті»: nonce у станах latest і pending збігаються
 * й дорівнюють очікуваному. Потрібно, бо вузли Geth для акаунтів із EIP-7702-делегуванням допускають лише одну транзакцію в пулі.
 * Це службове очікування поза вимірюваним часом; помилки тут ніколи не зупиняють прогін.
 */
async function waitForSenderIdle(provider: ContractTransactionResponse["provider"], from: string, expectedNonce: number): Promise<void> {
  try {
    for (let attempt = 0; attempt < 60; attempt++) {
      const [latest, pending] = await Promise.all([provider.getTransactionCount(from, "latest"), provider.getTransactionCount(from, "pending")]);
      if (latest >= expectedNonce && pending === latest) return;
      await sleep(1000);
    }
    console.log(`  попередження: вузол за 60 с не звільнив чергу акаунта ${from}`);
  } catch {
    /* службове очікування */
  }
}

/** Recorder, що додатково вимірює час кожної транзакції. Поведінка щодо газу й пауз та сама, що в основного Recorder. */
export class TimedRecorder extends Recorder {
  readonly timings: TxTiming[] = [];
  private readonly pause: number;

  constructor(pauseMs = 0) {
    super(pauseMs);
    this.pause = pauseMs;
  }

  override async send(step: string, method: string, tx: Promise<ContractTransactionResponse>): Promise<ContractTransactionReceipt> {
    const t0 = nowMs();
    const response = await tx;
    const t1 = nowMs();
    const receipt = await response.wait();
    const t2 = nowMs();
    if (receipt === null) throw new Error(`Транзакцію «${step}» не підтверджено`);
    // службові читання й паузи — поза вимірюваним часом
    await waitForBlock(response.provider, receipt.blockNumber);
    await waitForSenderIdle(response.provider, response.from, response.nonce + 1);
    let interval: number | null = null;
    try {
      const block = await response.provider.getBlock(receipt.blockNumber);
      const parent = receipt.blockNumber > 0 ? await response.provider.getBlock(receipt.blockNumber - 1) : null;
      if (block && parent) interval = block.timestamp - parent.timestamp;
    } catch {
      /* інтервал — додаткова величина */
    }
    console.log(`  транзакція №${++txCounter}: ${method}, ${(t2 - t0).toFixed(0)} мс, блок ${receipt.blockNumber}`);
    if (this.pause > 0) await sleep(this.pause);
    this.records.push({ step, method, gasUsed: receipt.gasUsed, txHash: response.hash });
    this.timings.push({
      step,
      method,
      submitMs: t1 - t0,
      confirmMs: t2 - t1,
      totalMs: t2 - t0,
      gasUsed: receipt.gasUsed,
      txHash: response.hash,
      blockNumber: receipt.blockNumber,
      blockIntervalSec: interval,
    });
    return receipt;
  }
}
