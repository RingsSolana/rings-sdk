// Launches a coin on a devnet copy of Rings through the SDK, with a first buy and a creator share, and with BASKET a
// holders' share paid in those coins. VENUE=raydium launches on LaunchLab instead of Meteora. Spends about 0.04 devnet
// SOL from the test wallet's private balance.
//   RINGS_SECRET=<base58 secret key> HELIUS_KEY=<key> RINGS_API=<devnet copy> IMAGE=<png> [OTHER_SECRET=<another wallet>]
//   [BASKET=<mint,mint,...>] [VENUE=raydium] npx tsx test/devnet-launch.ts
import { readFileSync } from "node:fs";
import { Rings, SOL, data } from "../src/index.js";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v;
};
const api = need("RINGS_API");
let failures = 0;
const check = (ok: boolean, what: string, extra = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${extra ? ` (${extra})` : ""}`);
};
const basket = process.env.BASKET?.split(",").filter(Boolean);
const venue = process.env.VENUE === "raydium" ? "raydium" : undefined;
const connect = (secretKey: string) => Rings.connect({ secretKey, heliusKey: need("HELIUS_KEY"), network: "devnet", api });
const rings = await connect(need("RINGS_SECRET"));

const symbol = `SDK${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const name = `SDK test ${symbol}`;
const before = await rings.balance();
const sol = before.find((h) => h.mint === SOL)!.amount;
console.log(`launching ${symbol} on ${venue ?? "meteora"} with 0.01 SOL first buy; private SOL ${sol}`);

if (basket) {
  const refused = await rings.launch.create({ name, symbol, image: readFileSync(need("IMAGE")), basket }).then(() => "launched", (e: Error) => e.message);
  check(refused.includes("holders a share"), "a basket without a holders' share is refused before paying", refused);
}

const free = await rings.launch.shield(name, symbol);
check(free.shield === null && free.fee > 0n, "shield check: the name and ticker are free", `fee to launch over a shield: ${free.fee}`);

const launched = await rings.launch.create({
  name,
  symbol,
  description: "Launched by the Rings SDK's devnet test.",
  image: readFileSync(need("IMAGE")),
  firstBuy: 10_000_000n,
  creatorBps: 1000,
  ...(basket && { holdersBps: 1000, basket }),
  ...(venue && { venue }),
});
check(launched.state === "done" && launched.tokens !== null && launched.tokens > 0n, "launch: the coin exists and the first buy was delivered", `${launched.state} ${launched.mint} ${launched.tokens ?? launched.error}`);

const held = (await rings.balance([launched.mint])).find((h) => h.mint === launched.mint)?.amount ?? 0n;
check(held === launched.tokens, "the first buy's coins are in the private balance", `${held}`);

const taken = await rings.launch.shield(name, symbol);
check(taken.shield !== null && taken.shield.symbol === symbol, "the new coin now shields its ticker", JSON.stringify(taken.shield));

const mine = await rings.launch.rewards(launched.mint);
check(mine.isCreator === true && mine.claimable !== undefined, "creator rewards: Rings says this account launched it", `claimable ${mine.claimable}`);
if (process.env.OTHER_SECRET) {
  const other = await connect(process.env.OTHER_SECRET);
  check((await other.launch.rewards(launched.mint)).isCreator === false, "another account learns only that it isn't theirs");
}

let listed = false;
for (let i = 0; i < 20 && !listed; i++) {
  listed = (await data.board({ api })).tokens.some((t) => t.mint === launched.mint);
  if (!listed) await new Promise((r) => setTimeout(r, 3000));
}
const coin = await data.coin(launched.mint, { api });
check(listed && Object.keys(coin).length > 0, "the coin is on the board and readable");
if (venue) {
  const row = (await data.board({ api })).tokens.find((t) => t.mint === launched.mint) as { venue?: string } | undefined;
  check(row?.venue === venue, `it trades on ${venue}`, row?.venue);
}
if (basket) {
  const row = (await data.board({ api })).tokens.find((t) => t.mint === launched.mint) as { feeSplit?: { holders: number; basket?: { coin: string }[] } } | undefined;
  check(row?.feeSplit?.holders === 10 && row.feeSplit.basket?.length === basket.length, "its holders are paid in the basket", JSON.stringify(row?.feeSplit));
}

console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures ? 1 : 0);
