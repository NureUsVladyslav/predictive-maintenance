import { parseEther, formatEther } from "ethers";
import { connectNetwork } from "./lib/context.ts";

// Роздача тестового ETH з акаунта адміністратора чотирьом іншим акаунтам.
//   npx hardhat run scripts/fund.ts --network sepolia
// Сума на кожен акаунт задається змінною FUND_ETH (за замовчуванням 0.01 ETH).
// Акаунт, у якого вже є потрібна сума, пропускається, тому скрипт можна запускати повторно.
const ctx = await connectNetwork();
const amount = parseEther(process.env.FUND_ETH ?? "0.01");
const { ethers } = ctx;

// FUND_ONLY=manufacturer,oracle — поповнити лише вказані акаунти (manufacturer, owner, contractor, oracle).
const only = process.env.FUND_ONLY?.split(",").map((s) => s.trim());
const targets = [
  { key: "manufacturer", name: "виробник", signer: ctx.manufacturer },
  { key: "owner", name: "власник", signer: ctx.owner },
  { key: "contractor", name: "підрядник", signer: ctx.contractor },
  { key: "oracle", name: "оракул", signer: ctx.oracle },
].filter((t) => !only || only.includes(t.key));
console.log(`Мережа: ${ctx.networkName}`);
console.log(
  `Баланс адміністратора до: ${formatEther(
    await ethers.provider.getBalance(ctx.admin.address),
  )} ETH`,
);

for (const { name, signer } of targets) {
  const balance = await ethers.provider.getBalance(signer.address);
  if (balance >= amount) {
    console.log(
      `  ${name.padEnd(10)} ${signer.address}  вже має ${formatEther(
        balance,
      )} ETH, пропускаємо`,
    );
    continue;
  }
  const tx = await ctx.admin.sendTransaction({
    to: signer.address,
    value: amount - balance,
  });
  await tx.wait();
  console.log(
    `  ${name.padEnd(10)} ${signer.address}  +${formatEther(
      amount - balance,
    )} ETH (tx ${tx.hash})`,
  );
}

console.log(
  `Баланс адміністратора після: ${formatEther(
    await ethers.provider.getBalance(ctx.admin.address),
  )} ETH`,
);
