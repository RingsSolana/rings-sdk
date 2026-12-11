// Perps end to end through the SDK against a Rings copy whose pool runs on HyperEVM testnet: a market order and its
// fill, a stop-loss and a limit order waiting, a cancel sent on chain, a close, a withdrawal to the account's address
// and the deposit that puts it back. Test USDC only; the account needs about 12 of it in the pool.
//   RINGS_SECRET=<base58 secret key> HELIUS_KEY=<key> RINGS_API=<copy with the testnet pool> [ACCOUNT=<expected 0x address>]
//   npx tsx test/testnet-perps.ts
import { Rings, type PerpsAction, type PerpsOrder } from "../src/index.js";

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
const usd = (v: bigint) => (Number(v) / 1e6).toFixed(4);
const t0 = Date.now();
const secs = () => `${((Date.now() - t0) / 1000).toFixed(0)}s`;

const rings = await Rings.connect({ secretKey: need("RINGS_SECRET"), heliusKey: need("HELIUS_KEY"), network: "devnet", api: need("RINGS_API") });
const perps = rings.perps;

const info = await perps.info();
check(!!info && info.chainId === 998 && info.markets.some((m) => m.coin === "BTC"), "the testnet pool and its markets", info ? `${info.pool}, ${info.markets.map((m) => `${m.coin} ${m.maxLeverage}x`).join(", ")}` : "off");
if (!info) process.exit(1);
const address = await perps.address();
if (process.env.ACCOUNT) check(address === process.env.ACCOUNT, "the pool account is the one the DEX opened for this wallet", address);

let a = await perps.account();
check(a.address === address, "the account reads with its view signature", `${usd(a.collateral)} USDC in, ${usd(a.onAddress)} on the address, ${a.positions.length} positions, ${a.orders.length} orders`);
for (const p of a.positions) console.log(`  open: ${p.coin} ${p.size} at ${p.entryPrice}`);
const collateral0 = a.collateral;

const fund = await perps.fund("USDC", 10_000_000n).then(() => "funded", (e: Error) => e.message);
check(/testnet/i.test(fund), "fund is refused on testnet before anything is paid", fund);

const px = await perps.price("BTC");
check(px > 0, "Hyperliquid testnet's BTC mid", String(px));
const btc = info.markets.find((m) => m.coin === "BTC")!;
const step = 10 ** -btc.szDecimals;
// a little over the pool's $10 minimum
const size = Math.ceil(12 / px / step) * step;

const opened = await perps.order({ coin: "BTC", side: "buy", size });
check(opened.state === "filled" && !!opened.fill && Math.abs(opened.fill.size - size) < step / 2, "a market buy fills in the next batch", opened.fill ? `${opened.fill.size} BTC at ${opened.fill.price}, fee ${usd(opened.fill.fee)} USDC, ${secs()}` : `${opened.state} ${opened.reason}`);
a = await perps.account();
const pos = a.positions.find((p) => p.coin === "BTC");
check(!!pos && pos.size > 0 && pos.size >= size - step / 2, "the position shows on the account", pos ? `${pos.size} BTC at ${pos.entryPrice}, mark ${pos.markPrice}` : "none");

const stop = await perps.order({ coin: "BTC", side: "sell", size: pos?.size ?? size, trigger: px * 0.8, reduceOnly: true });
check(stop.state === "waiting" && stop.trigger !== null && stop.reduceOnly && stop.side === "sell", "a stop-loss waits at Rings", `trigger ${stop.trigger}, worst price ${stop.price}`);

const limitSize = Math.ceil(12 / (px * 0.5) / step) * step;
const limit = await perps.order({ coin: "BTC", side: "buy", size: limitSize, kind: "limit", price: Math.round(px * 0.5) });
check(limit.state === "waiting" && limit.kind === "limit" && limit.trigger === null, "a limit buy far under the price waits", `${limit.size} BTC at ${limit.price}`);

const beforeCancel = (await perps.account()).collateral;
const cancelId = await perps.cancel(limit.id);
const cancelled = (await perps.wait(cancelId, 120_000)) as PerpsAction;
a = await perps.account();
const limitNow = a.orders.find((o) => o.id === limit.id);
check(cancelled.state === "done" && limitNow?.state === "cancelled", "cancel: the order dropped and the cancel landed on chain", `${cancelled.state} ${cancelled.tx ?? cancelled.error ?? ""}, order ${limitNow?.state}, ${secs()}`);
check(beforeCancel - a.collateral === info.cancelFee, "the cancel fee came out of the account", `${usd(beforeCancel)} -> ${usd(a.collateral)}, fee ${usd(info.cancelFee)}; since the start ${usd(collateral0)} -> ${usd(a.collateral)}`);

const closed = await perps.close("BTC");
a = await perps.account();
const left = a.orders.filter((o) => o.coin === "BTC" && o.reduceOnly && (o.state === "waiting" || o.state === "committed"));
check(closed.state === "filled" && !a.positions.some((p) => p.coin === "BTC"), "close: the position is gone", closed.fill ? `${closed.fill.size} at ${closed.fill.price}, pnl ${usd(closed.fill.pnl)}, ${secs()}` : `${closed.state} ${closed.reason}`);
check(left.length === 0, "nothing still waits to shrink it", `the stop-loss is ${a.orders.find((o) => o.id === stop.id)?.state}${a.orders.find((o) => o.id === stop.id)?.reason ? `, ${a.orders.find((o) => o.id === stop.id)?.reason}` : ""}`);

// enough on the address afterwards for a deposit at the pool's minimum
const out = info.minDeposit - a.onAddress > 2_000_000n ? info.minDeposit - a.onAddress : 2_000_000n;
const q = await perps.quoteWithdraw(out);
check(q.out === out, "a testnet withdrawal quote is the amount itself", `${usd(q.out)}`);
const onAddress0 = a.onAddress;
const w = await perps.withdraw(out);
check(w.bridge === null, "a testnet withdrawal has no bridge: it pays the account's own address");
const withdrawn = (await perps.wait(w.id, 300_000)) as PerpsAction;
// the pool pays the address a little after the withdrawal itself lands
for (let i = 0; i < 60; i++) {
  a = await perps.account();
  if (a.onAddress - onAddress0 >= out || withdrawn.state !== "done") break;
  await new Promise((r) => setTimeout(r, 2000));
}
check(withdrawn.state === "done" && a.onAddress - onAddress0 === out, "withdraw: paid out to the address", `${withdrawn.state} ${withdrawn.error ?? ""}, on the address ${usd(onAddress0)} -> ${usd(a.onAddress)}, ${secs()}`);

const before = a.collateral;
const depositId = await perps.deposit();
const deposited = (await perps.wait(depositId, 300_000)) as PerpsAction;
a = await perps.account();
check(deposited.state === "done" && a.collateral > before && a.onAddress === 0n, "deposit: what was on the address went into the pool", `${deposited.state} ${deposited.error ?? ""}, ${usd(before)} -> ${usd(a.collateral)}, ${secs()}`);

const mine = (o: PerpsOrder) => [opened.id, stop.id, limit.id, closed.id].includes(o.id);
console.log(`orders: ${a.orders.filter(mine).map((o) => `${o.kind} ${o.side} ${o.state}`).join(", ")}`);
console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures ? 1 : 0);
