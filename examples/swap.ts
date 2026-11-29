// Buys a coin with SOL from the private balance, privately.
//   WALLET_SECRET=... HELIUS_KEY=... [RINGS_NETWORK=devnet RINGS_API=...] npx tsx examples/swap.ts <mint> <lamports>
import { Rings, SOL } from "../src/index.js";

const [mint, lamports = "10000000"] = process.argv.slice(2);
if (!mint) throw new Error("usage: swap.ts <mint> [lamports]");

const rings = await Rings.connect({
  secretKey: process.env.WALLET_SECRET!,
  heliusKey: process.env.HELIUS_KEY!,
  network: process.env.RINGS_NETWORK === "devnet" ? "devnet" : "mainnet",
  api: process.env.RINGS_API,
});
const quote = await rings.dex.quote({ sell: SOL, buy: mint, amount: BigInt(lamports), slippageBps: 100 });
console.log(`about ${quote.out} for ${lamports} lamports, at least ${quote.minOut}; costs ${quote.costs}, fee ${quote.fee}`);

const swap = await rings.dex.swap(quote);
console.log(swap.state, swap.error ?? `received ${swap.received}`);
process.exit(0);
