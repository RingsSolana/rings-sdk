// Bridging through the SDK on a devnet copy of Rings, where the other chain is a stand-in: out (paid privately,
// delivered by the stand-in) and in (the stand-in's arrival is a transfer to the bridge's key, made here).
//   RINGS_SECRET=<base58 secret key> HELIUS_KEY=<key> RINGS_API=<devnet copy> npx tsx test/devnet-bridge.ts
import { randomBytes } from "node:crypto";
import { Rings, SOL } from "../src/index.js";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v;
};
let failures = 0;
const check = (ok: boolean, what: string, extra = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${extra ? ` (${extra})` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rings = await Rings.connect({ secretKey: need("RINGS_SECRET"), heliusKey: need("HELIUS_KEY"), network: "devnet", api: need("RINGS_API") });
const held = async () => (await rings.balance()).find((h) => h.mint === SOL)!.amount;
const evm = `0x${randomBytes(20).toString("hex")}`;
const ARBITRUM_USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

// Enough in the private balance for both directions: a bridge out of 0.02 SOL with its costs, and the stand-in arrival.
async function topUp(least: bigint) {
  const have = await held();
  if (have >= least) return;
  await rings.add(SOL, least - have + 10_000_000n);
  for (let i = 0; i < 30 && (await held()) < least; i++) await sleep(2000);
}
await topUp(70_000_000n);

const out = { coin: "SOL", amount: 20_000_000n, toChain: 42161, toToken: ARBITRUM_USDC, to: evm } as const;
const q = await rings.bridge.quoteOut(out);
check(q.toAmount > 0n, "quote out: 0.02 SOL to USDC on Arbitrum", `${q.toAmount} out, about ${q.seconds} s`);
const before = await held();
const sent = await rings.bridge.out(out);
let after = await held();
for (let i = 0; i < 20 && after === before; i++) {
  await sleep(2000);
  after = await held();
}
check(["done", "delivered"].includes(sent.state) && before - after >= 20_000_000n, "bridge out: paid privately and delivered", `${sent.state}, private SOL -${before - after}`);

const short = await rings.withdraw(SOL, 10n ** 15n).then(
  () => null,
  (e: Error) => e.message,
);
check(short !== null && /Nothing was sent/.test(short), "a withdrawal bigger than the private balance is refused before sending", short ?? "");
await topUp(20_000_000n);

const bi = await rings.bridge.in({ fromChain: 8453, fromToken: BASE_USDC, amount: 5_000_000n, from: evm, arrive: "SOL" });
check(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(bi.key) && Boolean(bi.tx), "bridge in: a one-time key to arrive at, and the transaction for the wallet there", bi.key);
// The stand-in for the other chain's delivery: SOL reaching the bridge's key.
await rings.withdraw(SOL, 15_000_000n, bi.key);
const start = await held();
await rings.bridge.sent(bi.id, `0x${randomBytes(32).toString("hex")}`);
const done = await rings.bridge.waitIn(bi.id, 600_000);
let now = await held();
for (let i = 0; i < 20 && now <= start; i++) {
  await sleep(2000);
  now = await held();
}
check(done.state === "done" && now > start, "bridge in: arrived and moved into the private balance", `${done.state} ${done.error ?? ""}, private SOL +${now - start}, received ${String(done.received)}, delivered ${String(done.delivered)}`);

console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures ? 1 : 0);
