import { network } from "hardhat";

/**
 * Підключення до мережі, вибраної параметром --network (за замовчуванням — вбудована мережа Hardhat).
 * Акаунти йдуть у фіксованому порядку (однаковому для локальної мережі й Sepolia, див. hardhat.config.ts):
 * 0 — адміністратор, 1 — виробник, 2 — власник агрегата, 3 — підрядник, 4 — оракул.
 */
export async function connectNetwork() {
  const connection = await network.create();
  const { ethers } = connection;
  const signers = await ethers.getSigners();
  if (signers.length < 5) {
    throw new Error(`Потрібно щонайменше 5 акаунтів (адміністратор, виробник, власник, підрядник, оракул), знайдено ${signers.length}`);
  }
  const [admin, manufacturer, owner, contractor, oracle] = signers;
  return {
    connection,
    ethers,
    networkName: connection.networkName,
    /** true для вбудованої мережі Hardhat: стан існує лише під час роботи скрипта. */
    ephemeral: connection.networkConfig.type === "edr-simulated",
    admin,
    manufacturer,
    owner,
    contractor,
    oracle,
  };
}

export type Ctx = Awaited<ReturnType<typeof connectNetwork>>;
