import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export interface ContractRecord {
  address: string;
  txHash: string;
  blockNumber: number;
}

export interface Deployment {
  network: string;
  chainId: number;
  deployedAt: string;
  admin: string;
  serviceCost: string;
  contracts: {
    EquipmentPassport: ContractRecord;
    MaintenanceOrders: ContractRecord;
    WarrantyAgreement: ContractRecord;
  };
}

const fileFor = (networkName: string) => path.resolve("deployments", `${networkName}.json`);

export async function saveDeployment(deployment: Deployment): Promise<void> {
  await mkdir(path.dirname(fileFor(deployment.network)), { recursive: true });
  await writeFile(fileFor(deployment.network), JSON.stringify(deployment, null, 2) + "\n");
}

export async function loadDeployment(networkName: string): Promise<Deployment> {
  try {
    return JSON.parse(await readFile(fileFor(networkName), "utf8")) as Deployment;
  } catch {
    throw new Error(
      `Не знайдено deployments/${networkName}.json. Спочатку розгорніть контракти: npx hardhat run scripts/deploy.ts --network ${networkName}`,
    );
  }
}
