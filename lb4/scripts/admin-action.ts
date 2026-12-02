import { connectNetwork } from "../../scripts/lib/context.ts";
import { getSystem } from "./lib/system.ts";

// Допоміжний скрипт експериментів: pause / unpause контракту MaintenanceOrders від імені адміністратора.
//   LB4_ACTION=pause npx hardhat run lb4/scripts/admin-action.ts --network localhost
const ctx = await connectNetwork();
const { c } = await getSystem(ctx);
const action = process.env.LB4_ACTION;
if (action !== "pause" && action !== "unpause") throw new Error("LB4_ACTION має бути pause або unpause");
await (await c.orders.connect(ctx.admin)[action]()).wait();
console.log(`MaintenanceOrders: ${action} виконано`);
