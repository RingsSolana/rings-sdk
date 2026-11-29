// Sells a coin for SOL once it would give at least <minLamports>, within a day.
//   WALLET_SECRET=... HELIUS_KEY=... [RINGS_NETWORK=devnet RINGS_API=...] npx tsx examples/limit-order.ts <mint> <amount> <minLamports>
import { Rings, SOL } from "../src/index.js";

const [mint, amount, minLamports] = process.argv.slice(2);
if (!mint || !amount || !minLamports) throw new Error("usage: limit-order.ts <mint> <amount> <minLamports>");

const rings = await Rings.connect({
  secretKey: process.env.WALLET_SECRET!,
  heliusKey: process.env.HELIUS_KEY!,
  network: process.env.RINGS_NETWORK === "devnet" ? "devnet" : "mainnet",
  api: process.env.RINGS_API,
});
const order = await rings.dex.order({ kind: "limit", sell: mint, buy: SOL, amount: BigInt(amount), targetOut: BigInt(minLamports), expiresIn: 86_400 });
console.log(`order ${order.id} is ${order.state}`);

for (const o of await rings.dex.orders()) console.log(o.id, o.kind, o.state, o.filledOut ?? "");
process.exit(0);
