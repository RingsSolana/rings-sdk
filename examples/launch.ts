// Launches a coin on Rings Launch with a small first buy, paid from the private balance.
//   WALLET_SECRET=... HELIUS_KEY=... [RINGS_NETWORK=devnet RINGS_API=...] npx tsx examples/launch.ts <name> <ticker> <picture.png>
import { readFileSync } from "node:fs";
import { Rings } from "../src/index.js";

const [name, symbol, picture] = process.argv.slice(2);
if (!name || !symbol || !picture) throw new Error("usage: launch.ts <name> <ticker> <picture>");

const rings = await Rings.connect({
  secretKey: process.env.WALLET_SECRET!,
  heliusKey: process.env.HELIUS_KEY!,
  network: process.env.RINGS_NETWORK === "devnet" ? "devnet" : "mainnet",
  api: process.env.RINGS_API,
});

const { shield } = await rings.launch.shield(name, symbol);
if (shield) throw new Error(`$${shield.symbol} shields that name or ticker for now`);

const launched = await rings.launch.create({ name, symbol, image: readFileSync(picture), firstBuy: 10_000_000n });
console.log(launched.state, launched.mint, launched.tokens ?? launched.error);
process.exit(0);
