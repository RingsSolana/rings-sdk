// Adds liquidity to a coin's fullest pool around its price, paid from the private balance; prints the position.
//   WALLET_SECRET=... HELIUS_KEY=... [RINGS_NETWORK=devnet RINGS_API=...] npx tsx examples/liquidity.ts <mint> <coin units> <quote units>
import { Rings } from "../src/index.js";

const [mint, tokenIn, quoteIn] = process.argv.slice(2);
if (!mint || !tokenIn || !quoteIn) throw new Error("usage: liquidity.ts <mint> <coin units> <quote units>");

const rings = await Rings.connect({
  secretKey: process.env.WALLET_SECRET!,
  heliusKey: process.env.HELIUS_KEY!,
  network: process.env.RINGS_NETWORK === "devnet" ? "devnet" : "mainnet",
  api: process.env.RINGS_API,
});

const pools = await rings.liquidity.pools(mint);
const pool = pools.sort((a, b) => b.quoteReserve - a.quoteReserve)[0];
if (!pool) throw new Error("no pool for that coin");
console.log(`${pool.kind} pool ${pool.address}, price ${pool.price} ${pool.quoteSymbol}`);

// 20% either side of the price; full-range pools (DAMM v2, CPMM) ignore it.
const position = await rings.liquidity.add({ pool, mint, tokenIn: BigInt(tokenIn), quoteIn: BigInt(quoteIn), range: [pool.price * 0.8, pool.price * 1.2] });
console.log(`position ${position.id} is ${position.state}`);
process.exit(0);
