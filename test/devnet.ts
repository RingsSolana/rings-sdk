// The SDK end to end against a devnet copy of Rings. Spends about 0.08 devnet SOL from the test wallet.
//   RINGS_SECRET=<base58 secret key> HELIUS_KEY=<key> RINGS_API=<devnet copy> TEST_COIN=<mint> TEST_COIN2=<mint>
//   [SITE_SECRET=<a wallet that has used the site there>] npx tsx test/devnet.ts
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519";
import { address } from "@solana/kit";
import { Rings, SOL, data } from "../src/index.js";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v;
};
const api = need("RINGS_API");
const COIN = need("TEST_COIN");
const COIN2 = need("TEST_COIN2");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok: boolean, what: string, extra = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${extra ? ` (${extra})` : ""}`);
};
const step = async (name: string, run: () => Promise<void>) => {
  try {
    await run();
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${(e as Error).message}`);
  }
};

const connect = (secretKey: string | Uint8Array) => Rings.connect({ secretKey, heliusKey: need("HELIUS_KEY"), network: "devnet", api });
const rings = await connect(need("RINGS_SECRET"));
console.log(`wallet ${rings.wallet}, account key ${rings.accountKey}`);

const held = async (r: Rings, mint: string) => (await r.balance([mint])).find((h) => h.mint === mint)?.amount ?? 0n;
// The indexer trails the chain by a few seconds.
async function settled(r: Rings, mint: string, done: (now: bigint) => boolean) {
  let now = await held(r, mint);
  for (let i = 0; i < 40 && !done(now); i++) {
    await sleep(2000);
    now = await held(r, mint);
  }
  return now;
}
async function publicCoins(owner: string, mint: string) {
  const r = await rings.client.solanaRpc.getTokenAccountsByOwner(address(owner), { mint: address(mint) }, { encoding: "jsonParsed" }).send();
  return r.value.reduce((t, a) => t + BigInt((a.account.data as unknown as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info.tokenAmount.amount), 0n);
}
async function publicSettled(mint: string, done: (now: bigint) => boolean) {
  let now = await publicCoins(rings.wallet, mint);
  for (let i = 0; i < 30 && !done(now); i++) {
    await sleep(2000);
    now = await publicCoins(rings.wallet, mint);
  }
  return now;
}
async function closed(id: string) {
  let o = await rings.dex.orderStatus(id);
  for (let i = 0; i < 70 && o.state !== "closed"; i++) {
    await sleep(3000);
    o = await rings.dex.orderStatus(id);
  }
  return o;
}
const delivered = (state: string) => state === "done" || state === "delivered";

console.log(`private balance: ${await held(rings, SOL)} lamports, ${await held(rings, COIN)} of coin 1, ${await held(rings, COIN2)} of coin 2`);

await step("add", async () => {
  const before = await held(rings, SOL);
  const sent = await rings.add(SOL, 60_000_000n);
  const after = await settled(rings, SOL, (n) => n !== before);
  check(after - before === 60_000_000n, "add: 0.06 SOL from the wallet into the private balance", sent.signature);
});

await step("swap to the wallet", async () => {
  const pub = await publicCoins(rings.wallet, COIN);
  const q = await rings.dex.quote({ sell: SOL, buy: COIN, amount: 4_000_000n, slippageBps: 300, deliver: "wallet" });
  const s = await rings.dex.swap(q);
  const now = await publicSettled(COIN, (n) => n > pub);
  check(delivered(s.state) && now > pub, "swap SOL -> coin 1 delivered to the wallet, in public", `${s.state}, +${now - pub}`);
  const before = await held(rings, COIN);
  await rings.add(COIN, now - pub);
  const after = await settled(rings, COIN, (n) => n !== before);
  check(after - before === now - pub, "add: those coins from the wallet into the private balance", `+${after - before}`);
});

await step("sale", async () => {
  const amount = (await held(rings, COIN)) / 4n;
  const q = await rings.dex.quote({ sell: COIN, buy: SOL, amount, slippageBps: 300 });
  check(q.fee === null && q.feeBps === 25, "a sale's quote: its fee comes out of the SOL it gives");
  const s = await rings.dex.swap(q);
  const fee = s.out === null ? null : (s.out * 25n + 9_999n) / 10_000n;
  check(delivered(s.state) && s.out !== null && s.received === s.out - fee!, "sale coin 1 -> SOL, privately; 0.25% of what it gave kept", `gave ${s.out}, received ${s.received}`);
});

await step("two coins", async () => {
  const before = await held(rings, COIN2);
  const amount = (await held(rings, COIN)) / 4n;
  const q = await rings.dex.quote({ sell: COIN, buy: COIN2, amount, slippageBps: 300 });
  check(q.fee !== null && q.fee > 0n && q.feeBps === 25, "a two-coin quote: its fee in SOL, paid with it", `fee ${q.fee}`);
  const s = await rings.dex.swap(q);
  const after = await settled(rings, COIN2, (n) => n > before);
  check(delivered(s.state) && after > before, "swap coin 1 -> coin 2, privately", `${s.state}, +${after - before}`);
});

await step("withdraw a coin", async () => {
  const pub = await publicCoins(rings.wallet, COIN2);
  const amount = (await held(rings, COIN2)) / 2n;
  const sent = await rings.withdraw(COIN2, amount);
  const now = await publicSettled(COIN2, (n) => n - pub === amount);
  check(now - pub === amount, "withdraw: coin 2 to the wallet", sent.signature);
});

await step("send", async () => {
  const seed = randomBytes(32);
  const other = await connect(new Uint8Array([...seed, ...ed25519.getPublicKey(seed)]));
  await rings.send(SOL, 3_000_000n, other.address);
  const got = await settled(other, SOL, (n) => n > 0n);
  check(got === 3_000_000n, "send: 0.003 SOL to another Rings account, privately", other.wallet);
});

await step("limit order", async () => {
  const amount = (await held(rings, COIN)) / 3n;
  const o = await rings.dex.order({ kind: "limit", sell: COIN, buy: SOL, amount, targetOut: 1n, expiresIn: 3600 });
  const c = await closed(o.id);
  check(c.outcome === "filled" && c.filledIn === amount.toString(), "limit order: filled at its price, closed", `${c.state} ${c.outcome}, gave ${c.filledOut}`);
});

await step("stop order", async () => {
  const amount = (await held(rings, COIN)) / 3n;
  const o = await rings.dex.order({ kind: "stop", sell: COIN, buy: SOL, amount, targetOut: 10n ** 15n, expiresIn: 3600 });
  const c = await closed(o.id);
  check(c.outcome === "filled" && c.filledIn === amount.toString(), "stop order: fired below its price, closed", `${c.state} ${c.outcome}, gave ${c.filledOut}`);
});

await step("dca", async () => {
  const before = await held(rings, COIN);
  const o = await rings.dex.order({ kind: "dca", sell: SOL, buy: COIN, amount: 4_000_000n, rounds: 2, every: 60 });
  const c = await closed(o.id);
  const after = await settled(rings, COIN, (n) => n > before);
  check(c.outcome === "filled" && c.roundsDone === 2 && after > before, "DCA: two rounds a minute apart, then closed", `${c.state} ${c.outcome}, ${String(c.roundsDone)} rounds, +${after - before}`);
});

await step("cancel", async () => {
  const before = await held(rings, COIN);
  const o = await rings.dex.order({ kind: "limit", sell: COIN, buy: SOL, amount: before, targetOut: 10n ** 15n, expiresIn: 3600 });
  check(o.state === "open", "a limit order that can't fill stays open", o.id.slice(0, 8));
  await rings.dex.cancel(o.id);
  const c = await closed(o.id);
  const back = await settled(rings, COIN, (n) => n === before);
  check(c.outcome === "cancelled" && back === before, "cancel: closed, every coin back", `${c.state} ${c.outcome}`);
  check(!(await rings.dex.orders()).some((x) => x.id === o.id), "a closed order no longer shows under the account");
});

await step("too big", async () => {
  const sol = await held(rings, SOL);
  const q = await rings.dex.quote({ sell: SOL, buy: COIN, amount: sol + 1_000_000_000n });
  const err = await rings.dex.swap(q).then(
    () => null,
    (e: Error) => e,
  );
  check(err !== null && /Nothing was paid/.test(err.message) && (await held(rings, SOL)) === sol, "a swap bigger than the private balance is refused before paying", err?.message);
});

if (process.env.SITE_SECRET) {
  await step("site account", async () => {
    const site = await connect(process.env.SITE_SECRET!);
    const b = await site.balance();
    check(b.some((h) => h.amount > 0n), "a wallet that used the site opens its funded private balance here", b.map((h) => `${h.amount} ${h.mint.slice(0, 4)}`).join(", "));
  });
}

await step("data", async () => {
  const b = await data.board({ api });
  const first = b.tokens[0];
  const coin = first ? await data.coin(first.mint, { api }) : null;
  const [blocks, requests, revenue] = await Promise.all([data.blocks({ api }), data.requests({ api }), data.revenue({ api })]);
  check(b.tokens.length > 0 && coin !== null && Boolean(blocks && requests && revenue), "public data: board, a coin, blocks, requests, revenue", `${b.tokens.length} coins`);
});

console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures ? 1 : 0);
