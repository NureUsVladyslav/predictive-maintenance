import "dotenv/config";
import hardhatToolboxMochaEthersPlugin from "@nomicfoundation/hardhat-toolbox-mocha-ethers";
import { configVariable, defineConfig } from "hardhat/config";

// Конфігурація Hardhat 3. Версії інструментів відповідають таблиці 4.3 звіту до ЛР 1.
// Для Sepolia використовується п'ять окремих акаунтів у такому порядку
// (той самий порядок, що й у локальній мережі, тому скрипти однакові для обох мереж):
//   0 — адміністратор, 1 — виробник, 2 — власник агрегата, 3 — підрядник, 4 — оракул.
export default defineConfig({
  plugins: [hardhatToolboxMochaEthersPlugin],
  solidity: {
    profiles: {
      default: {
        version: "0.8.38",
        settings: {
          optimizer: { enabled: true, runs: 200 },
        },
      },
    },
  },
  networks: {
    hardhatMainnet: {
      type: "edr-simulated",
      chainType: "l1",
    },
    amsterdam: {
      type: "edr-simulated",
      chainType: "l1",
      hardfork: "amsterdam",
    },
    localhost: {
      type: "http",
      chainType: "l1",
      url: process.env.LOCAL_RPC_URL ?? "http://127.0.0.1:8545", // у Docker вузол живе в окремому контейнері
    },
    sepolia: {
      type: "http",
      chainType: "l1",
      url: configVariable("SEPOLIA_RPC_URL"),
      gas: process.env.SEPOLIA_GAS_LIMIT
        ? Number(process.env.SEPOLIA_GAS_LIMIT)
        : "auto",
      accounts: [
        configVariable("ADMIN_PRIVATE_KEY"),
        configVariable("MANUFACTURER_PRIVATE_KEY"),
        configVariable("OWNER_PRIVATE_KEY"),
        configVariable("CONTRACTOR_PRIVATE_KEY"),
        configVariable("ORACLE_PRIVATE_KEY"),
      ],
    },
  },
  verify: {
    etherscan: {
      apiKey: configVariable("ETHERSCAN_API_KEY"),
    },
  },
});
