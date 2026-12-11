// Opens a small long in the perps pool with a stop-loss under it, then closes it. The pool account needs USDC first:
// rings.perps.fund("USDC", 10_000_000n) bridges 10 USDC in from the private balance.
//   WALLET_SECRET=... HELIUS_KEY=... npx tsx examples/perps.ts [coin] [size]
import { Rings } from "../src/index.js";

const [coin = "SOL", size = "0.1"] = process.argv.slice(2);

const rings = await Rings.connect({
  secretKey: process.env.WALLET_SECRET!,
  heliusKey: process.env.HELIUS_KEY!,
  network: process.env.RINGS_NETWORK === "devnet" ? "devnet" : "mainnet",
  api: process.env.RINGS_API,
});
const account = await rings.perps.account();
console.log(`pool account ${account.address}: ${Number(account.collateral) / 1e6} USDC in, ${account.positions.length} positions`);

const opened = await rings.perps.order({ coin, side: "buy", size: Number(size) });
if (opened.state !== "filled" || !opened.fill) throw new Error(`not filled: ${opened.state} ${opened.reason ?? ""}`);
console.log(`long ${opened.fill.size} ${coin} at ${opened.fill.price}`);

const stop = await rings.perps.order({ coin, side: "sell", size: opened.fill.size, trigger: opened.fill.price * 0.9, reduceOnly: true });
console.log(`stop-loss waits at ${stop.trigger}`);

const closed = await rings.perps.close(coin);
console.log(`closed at ${closed.fill?.price}, pnl ${Number(closed.fill?.pnl ?? 0n) / 1e6} USDC`);
process.exit(0);
