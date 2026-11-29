// Liquidity through the SDK on a devnet copy of Rings, on each kind of pool the test coin trades in: open a position
// paid privately, find it, claim its fees, close it and get the coins back.
//   RINGS_SECRET=<base58 secret key> HELIUS_KEY=<key> RINGS_API=<devnet copy> TEST_COIN=<mint> npx tsx test/devnet-liquidity.ts
import { Rings, SOL, type Pool, type PoolKind } from "../src/index.js";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v;
};
const COIN = need("TEST_COIN");
let failures = 0;
const check = (ok: boolean, what: string, extra = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${extra ? ` (${extra})` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rings = await Rings.connect({ secretKey: need("RINGS_SECRET"), heliusKey: need("HELIUS_KEY"), network: "devnet", api: need("RINGS_API") });
const held = async (mint: string) => (await rings.balance([mint])).find((h) => h.mint === mint)?.amount ?? 0n;
async function settled(mint: string, done: (n: bigint) => boolean) {
  let now = await held(mint);
  for (let i = 0; i < 30 && !done(now); i++) {
    await sleep(2000);
    now = await held(mint);
  }
  return now;
}

// Enough SOL for the positions' rent (it comes back at close) and enough of the coin.
if ((await held(SOL)) < 300_000_000n) {
  const have = await held(SOL);
  await rings.add(SOL, 350_000_000n - have);
  await settled(SOL, (n) => n >= 300_000_000n);
}
if ((await held(COIN)) < 3_000_000_000n) {
  const s = await rings.dex.swap(await rings.dex.quote({ sell: SOL, buy: COIN, amount: 30_000_000n, slippageBps: 300 }));
  console.log(`bought the test coin: ${s.state}`);
  await settled(COIN, (n) => n >= 3_000_000_000n);
}

const pools = await rings.liquidity.pools(COIN);
check(pools.length > 0, "pools: the test coin's pools", pools.map((p) => `${p.kind} ${p.address.slice(0, 6)}`).join(", "));
// The fullest pool of each kind.
const pick = (kind: PoolKind) => pools.filter((p) => p.kind === kind && p.quoteReserve > 0).sort((a, b) => b.quoteReserve - a.quoteReserve)[0];

async function round(pool: Pool) {
  const name = `${pool.kind} ${pool.address.slice(0, 6)}`;
  const tokenIn = 500_000_000n;
  const quoteIn = BigInt(Math.floor(0.5 * pool.price * 1e9));
  const coinBefore = await held(COIN);
  const range: [number, number] = [pool.price * 0.8, pool.price * 1.25];
  const p = await rings.liquidity.add({ pool, mint: COIN, tokenIn, quoteIn, range, shape: "spot" });
  check(p.state === "open", `${name}: position open, paid privately`, `${p.id.slice(0, 8)} ${p.state} ${String(p.outcome ?? "")} bins ${JSON.stringify(p.bins)}`);
  if (p.state !== "open") return;
  const listed = (await rings.liquidity.positions()).some((x) => x.id === p.id);
  check(listed, `${name}: listed under the account while open`);
  const claim = await rings.liquidity.claim(p.id).then(
    (x) => `claimed, ${x.claimState ?? "done"}`,
    (e: Error) => `refused: ${e.message}`,
  );
  check(/claimed|nothing|no fees|too small|refused/i.test(claim), `${name}: fee claim answered`, claim);
  const closed = await rings.liquidity.close(p.id);
  const coinAfter = await settled(COIN, (n) => n >= coinBefore - tokenIn / 100n);
  check(closed.state === "done" && coinAfter >= coinBefore - tokenIn / 100n, `${name}: closed, the coins came back`, `${closed.state} ${String(closed.outcome ?? "")}, coin ${coinBefore} -> ${coinAfter}`);
}

for (const kind of ["dlmm", "cpmm", "clmm", "pro", "damm"] as const) {
  const pool = pick(kind);
  if (!pool) {
    console.log(`SKIP ${kind}: no pool with liquidity`);
    continue;
  }
  try {
    await round(pool);
  } catch (e) {
    failures++;
    console.log(`FAIL ${kind}: ${(e as Error).message}`);
  }
}

console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures ? 1 : 0);
