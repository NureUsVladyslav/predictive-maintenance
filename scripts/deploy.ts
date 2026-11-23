import { connectNetwork } from "./lib/context.ts";
import { deployAll } from "./lib/system.ts";

// Розгортання трьох контрактів і налаштування технічних ролей.
//   npx hardhat run scripts/deploy.ts --network localhost   (потрібен запущений `npx hardhat node`)
//   npx hardhat run scripts/deploy.ts --network sepolia
// Адреси зберігаються в deployments/<мережа>.json (для вбудованої мережі Hardhat файл не створюється).
const ctx = await connectNetwork();
console.log(`Мережа: ${ctx.networkName}; адміністратор: ${ctx.admin.address}`);

const deployment = await deployAll(ctx, { save: !ctx.ephemeral });

console.log("\nРозгорнуто:");
for (const [name, record] of Object.entries(deployment.contracts)) {
  console.log(`  ${name.padEnd(18)} ${record.address}  (блок ${record.blockNumber}, tx ${record.txHash})`);
}
if (ctx.ephemeral) {
  console.log("\nВбудована мережа Hardhat існує лише під час роботи скрипта, тому адреси не збережено.");
} else {
  console.log(`\nАдреси збережено в deployments/${ctx.networkName}.json`);
}
