import { formatEther } from "ethers";
import { connectNetwork } from "../../scripts/lib/context.ts";

// Діагностика акаунтів перед прогоном у публічній мережі:
//   npx hardhat run lb4/scripts/check-accounts.ts --network sepolia
// Для кожного акаунта: баланс, nonce за станом latest і pending, і чи є в акаунта код (EIP-7702-делегування починається з 0xef0100).
const ctx = await connectNetwork();
const provider = ctx.ethers.provider;
const names: [string, string][] = [
  ["адміністратор", ctx.admin.address],
  ["виробник", ctx.manufacturer.address],
  ["власник", ctx.owner.address],
  ["підрядник", ctx.contractor.address],
  ["оракул", ctx.oracle.address],
];
console.log(`Мережа: ${ctx.networkName}`);
for (const [name, address] of names) {
  const [balance, latest, pending, code] = await Promise.all([
    provider.getBalance(address),
    provider.getTransactionCount(address, "latest"),
    provider.getTransactionCount(address, "pending"),
    provider.getCode(address),
  ]);
  const delegated = code.toLowerCase().startsWith("0xef0100");
  console.log(
    `${name.padEnd(14)} ${address}  баланс ${formatEther(balance)} ETH  nonce latest=${latest} pending=${pending}` +
      `${pending !== latest ? "  <-- є транзакція, що застрягла" : ""}  код: ${code === "0x" ? "немає" : delegated ? `ДЕЛЕГУВАННЯ → 0x${code.slice(8)}` : `${(code.length - 2) / 2} байт`}`,
  );
}
