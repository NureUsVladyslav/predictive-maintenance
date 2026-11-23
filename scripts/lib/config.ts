import { parseEther } from "ethers";

// Параметри демонстраційних даних. Невеликі суми, щоб вистачало тестового ETH у Sepolia.
// За потреби перевизначаються змінними середовища (див. .env.example).
export const DEMO = {
  serviceCost: parseEther(process.env.SERVICE_COST_ETH ?? "0.001"), // вартість наряду
  payoutAmount: parseEther(process.env.PAYOUT_ETH ?? "0.002"), // сума гарантійної виплати
  toleranceCycles: Number(process.env.TOLERANCE_CYCLES ?? 10), // допуск, циклів
} as const;
