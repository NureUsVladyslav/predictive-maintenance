import { existsSync, readFileSync } from "node:fs";
import { connectNetwork } from "../../scripts/lib/context.ts";
import { loadDeployment, type Deployment } from "../../scripts/lib/deployments.ts";
import { attach } from "../../scripts/lib/system.ts";

// Разовий очищувальний скрипт. Через помилку в lb4/lib/stack.py (виправлена) прогін exp01 у Sepolia підставляв замість вашого
// ORACLE_PRIVATE_KEY публічний ключ акаунта №4 Hardhat, а registerParticipants видавав цьому акаунту ORACLE_ROLE.
// Скрипт перевіряє, чи має цей публічний акаунт роль ORACLE_ROLE у MaintenanceOrders і WarrantyAgreement, і від імені адміністратора знімає її.
//   npx hardhat run lb4/scripts/revoke-dev-oracle.ts --network sepolia
const DEV_ORACLE = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65"; // акаунт №4 вбудованої мережі Hardhat; його ключ публічний

const ctx = await connectNetwork();
if (ctx.ephemeral || (ctx.networkName === "localhost" && !process.env.LB4_ALLOW_LOCAL)) {
  throw new Error("Скрипт призначений для публічних мереж (Sepolia). Локально цей акаунт і є оракулом.");
}
const file = process.env.DEPLOYMENT_FILE;
const deployment: Deployment = file && existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Deployment) : await loadDeployment(ctx.networkName);
const c = await attach(ctx, deployment);
console.log(`Мережа: ${ctx.networkName}; адміністратор: ${ctx.admin.address}; публічний акаунт Hardhat №4: ${DEV_ORACLE}`);

const orderRole = await c.orders.ORACLE_ROLE();
if (await c.orders.hasRole(orderRole, DEV_ORACLE)) {
  await (await c.orders.revokeRole(orderRole, DEV_ORACLE)).wait();
  console.log("MaintenanceOrders: ORACLE_ROLE знято");
} else console.log("MaintenanceOrders: ролі в цього акаунта немає");

const warrantyRole = await c.warranty.ORACLE_ROLE();
if (await c.warranty.hasRole(warrantyRole, DEV_ORACLE)) {
  await (await c.warranty.revokeRole(warrantyRole, DEV_ORACLE)).wait();
  console.log("WarrantyAgreement: ORACLE_ROLE знято");
} else console.log("WarrantyAgreement: ролі в цього акаунта немає");

console.log(`Ваш оракул (ORACLE_PRIVATE_KEY): ${ctx.oracle.address}; роль у MaintenanceOrders: ${await c.orders.hasRole(orderRole, ctx.oracle.address)}`);
