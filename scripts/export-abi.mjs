// Копіює ABI скомпільованих контрактів у каталог abi/: їх читають оракул, API і веб-інтерфейс.
//   npm run export-abi   (після npm run compile)
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const names = ["EquipmentPassport", "MaintenanceOrders", "WarrantyAgreement", "ModelRegistry"];
await mkdir("abi", { recursive: true });
for (const name of names) {
  const artifact = JSON.parse(await readFile(path.join("artifacts", "contracts", `${name}.sol`, `${name}.json`), "utf8"));
  await writeFile(path.join("abi", `${name}.json`), JSON.stringify(artifact.abi, null, 2) + "\n");
  console.log(`abi/${name}.json: ${artifact.abi.length} елементів`);
}
