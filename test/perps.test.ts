import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { bytesToHex } from "@noble/hashes/utils";
import { SOL, addressOf } from "../src/chain.js";
import type { Api } from "../src/api.js";
import type { Payer } from "../src/dex.js";
import { Perps, PerpsError, perpsKey, phoenix, phoenixSeed } from "../src/perps.js";
import { errorCode, explain } from "../src/phoenix/errors.js";
import { accountOf, combineMarkets, feesOf, getter, type Account, type Book, type Market } from "../src/phoenix/markets.js";
import { liquidationAt, planOrder, type Ask } from "../src/phoenix/plan.js";
import { confirm, jsonRpc, steady, type Rpc } from "../src/phoenix/send.js";

const near = (a: number | null, b: number, eps = 1e-9) => assert.ok(a !== null && Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} is not ${b}`);

test("perps key + phoenix account match the dex", () => {
  const perps = perpsKey(Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + 3) & 0xff));
  assert.equal(bytesToHex(perps), "f3569758927a723bc418cc42061ead08457ef262d2af809c299781dfb689c482");
  assert.equal(addressOf(phoenixSeed(perps)), "FuHiTEQWdXcwEwREuvixxmDh4pzuGCHvywAdCNLEnaq8");
});

const sol: Market = {
  coin: "SOL", name: "Solana", kind: "crypto", open: true, price: 100, szDecimals: 2, maxLeverage: 25, isolatedOnly: false, takerFee: 0.00035, makerFee: 0.00005,
  funding: 0, volume24h: 0, openInterest: 0, tick: 0.01, tiers: [{ maxLeverage: 25, maxSize: 1000 }, { maxLeverage: 10, maxSize: 10_000 }], maintenance: 0.5,
};
const flat: Account = { value: 1000, free: 1000, withdrawable: 1000, cross: { value: 1000, positions: 0, maintenance: 0 }, positions: [], orders: [], exits: [], subs: [], idle: [], left: [] };
const book: Book = { bids: [{ px: 99.9, sz: 5000 }], asks: [{ px: 100.1, sz: 10 }, { px: 100.3, sz: 5000 }] };
const held = (size: number, sub = 0) => ({ coin: "SOL", sub, size, entry: 100, value: Math.abs(size) * 100, pnl: 0, funding: 0, liquidation: null, margin: 0, leverage: 0 });
const ask = (o: Partial<Ask>): Ask => ({ isBuy: true, size: 1, margin: "cross", reduceOnly: false, ...o });
const plan = (o: Partial<Ask>, a: Account | null = flat, m = sol, b: Book | null = book) => planOrder(m, a, b, ask(o), 0.0002);

test("market order: rounded to step, walks the book, both fees", () => {
  const p = plan({ size: 20.009 });
  assert.equal(p.size, 20);
  assert.equal(p.value, 2000);
  near(p.fill, (10 * 100.1 + 10 * 100.3) / 20);
  near(p.fee, 2000 * 0.00055);
  assert.equal(p.margin, 80);
  assert.equal(p.problem, null);
  assert.equal(plan({ size: 9000 }).fill, null);
});

test("limit fee: maker while resting, taker when it crosses", () => {
  near(plan({ size: 5, limit: 95 }).fee, 475 * 0.00025);
  near(plan({ size: 5, limit: 101 }).fee, 505 * 0.00055);
  near(plan({ size: 5, limit: 101, tif: "post" }).fee, 505 * 0.00025);
  near(plan({ size: 5, limit: 95, tif: "ioc" }).fee, 475 * 0.00055);
  near(plan({ size: 5, limit: 99, isBuy: false }).fee, 500 * 0.00055);
  near(plan({ size: 5, limit: 101 }, flat, sol, null).fee, 505 * 0.00025);
});

test("sell limit below mark is valued at the sell price", () => {
  const p = plan({ size: 2, limit: 90, isBuy: false });
  assert.deepEqual([p.price, p.value, p.margin], [90, 200, 8]);
  assert.equal(plan({ size: 2, limit: 110, isBuy: false }).value, 220);
  assert.equal(plan({ size: 2, limit: 90 }).value, 180);
});

test("sizes no market takes", () => {
  for (const size of [0, -1, 0.004, NaN, Infinity]) assert.match(plan({ size }).problem!, /smallest SOL order is 0.01 SOL/);
  assert.match(plan({ limit: 0 }).problem!, /above 0/);
  assert.match(plan({}, null).problem!, /fund it first/);
  assert.match(plan({}, flat, { ...sol, open: false }).problem!, /isn't taking orders/);
  assert.match(plan({}, flat, { ...sol, price: 0 }).problem!, /no price/);
});

test("max size", () => {
  const p = plan({ size: 1 });
  // 2% spare for margin, fees and the gap
  assert.ok(p.maxSize > 200 && p.maxSize < 1000 / (100 / 25), String(p.maxSize));
  assert.match(plan({ size: p.maxSize * 1.1 }).problem!, /can take .* SOL at 25x/);
  // leverage counts everything open in the account
  assert.equal(plan({ size: 1, leverage: 2 }).maxSize, 19.5);
  const long = { ...flat, cross: { value: 1000, positions: 1500, maintenance: 30 }, positions: [held(15)] };
  assert.equal(plan({ leverage: 2 }, long).maxSize, 5);
  // opposite side closes the existing position first
  assert.equal(plan({ leverage: 2, isBuy: false }, long).maxSize, 34.53);
  assert.match(plan({ size: 6, leverage: 2 }, long).problem!, /5 SOL at 2x/);
  assert.match(plan({ leverage: 30 }).problem!, /up to 25x/);
  assert.match(plan({ size: 2000, leverage: 20 }).problem!, /up to 10x/);
  assert.match(plan({ leverage: 0.5 }).problem!, /starts at 1/);
  assert.match(plan({}, { ...flat, free: 0 }).problem!, /no room/);
});

test("isolated: own margin, 5x default, idle subaccount", () => {
  const p = plan({ size: 10, margin: "isolated" });
  assert.equal(p.leverage, 5);
  // margin + 1%, fees, the gap and a little room
  near(p.transfer, Math.ceil((200 * 1.01 + 1000 * (0.00055 + 0.001 + 0.001)) * 100) / 100);
  assert.equal(p.margin, p.transfer);
  assert.equal(p.sub, null);
  // from the fill price: 10 @ 100.1
  near(p.liquidation, (100.1 - (p.transfer - p.fee) / 10) / (1 - 0.5 / 25));
  assert.equal(plan({ margin: "isolated" }, { ...flat, subs: [1, 2, 3], idle: [2, 3] }).sub, 2);
  assert.equal(plan({ margin: "isolated" }, { ...flat, subs: [1, 2], idle: [2], positions: [held(1, 1)] }).sub, 1);
  const waits = { coin: "SOL", sub: 1, isBuy: true, price: 90, size: 1, reduceOnly: false, seq: "1", ticks: "9000" };
  assert.equal(plan({ margin: "isolated" }, { ...flat, subs: [1, 2], idle: [2], orders: [waits] }).sub, 1);
  assert.equal(plan({ size: 10 }, flat, { ...sol, isolatedOnly: true }).isolated, true);
  assert.match(plan({ size: 60, margin: "isolated" }).problem!, /in an isolated position/);
});

test("liq price from the fill, never worse than the limit", () => {
  const at = (entry: number, isBuy: boolean, p: ReturnType<typeof plan>) => near(p.liquidation, liquidationAt(entry, p.size, isBuy, 1000 - p.fee, 25, 0.5)!);
  at((10 * 100.1 + 40 * 100.3) / 50, true, plan({ size: 50 }));
  at(99.9, false, plan({ size: 50, isBuy: false }));
  at(95, true, plan({ size: 50, limit: 95 }));
  at((10 * 100.1 + 40 * 100.3) / 50, true, plan({ size: 50, limit: 105 }));
  at(99.9, false, plan({ size: 50, limit: 90, isBuy: false }));
});

test("maintenance margin", () => {
  near(liquidationAt(100, 1, true, 10, 25, 0.5), 90 / 0.98);
  near(liquidationAt(100, 1, false, 10, 25, 0.5), 110 / 1.02);
  near(liquidationAt(150, 2, false, 101.69 - 0.21, 20, 0.67), (150 + (101.69 - 0.21) / 2) / (1 + 0.67 / 20));
  assert.equal(liquidationAt(100, 1, true, 150, 25, 0.5), null);
});

test("tp, sl and reduce only", () => {
  assert.equal(plan({ takeProfit: 120, stopLoss: 90 }).problem, null);
  assert.match(plan({ takeProfit: 99 }).problem!, /take-profit of a long goes above/);
  assert.match(plan({ stopLoss: 101 }).problem!, /stop-loss of a long goes below/);
  assert.match(plan({ isBuy: false, takeProfit: 101 }).problem!, /take-profit of a short goes below/);
  assert.match(plan({ limit: 95, stopLoss: 97 }).problem!, /below its price \(95\)/);
  // limit above mark, a sl in between would fire immediatly
  assert.match(plan({ limit: 105, stopLoss: 102 }).problem!, /stop-loss of a long goes below the price now \(100\)/);
  assert.match(plan({ isBuy: false, limit: 95, stopLoss: 98 }).problem!, /stop-loss of a short goes above the price now \(100\)/);
  assert.equal(plan({ limit: 105, stopLoss: 99 }).problem, null);
  const long = { ...flat, cross: { value: 1000, positions: 200, maintenance: 4 }, positions: [held(2)] };
  assert.match(plan({ stopLoss: 90 }, long).problem!, /use setExits on the whole position/);
  assert.match(plan({ isBuy: false, stopLoss: 110 }, long).problem!, /only closes/);
  assert.match(plan({ reduceOnly: true }, long).problem!, /no SOL short to reduce/);
  assert.match(plan({ reduceOnly: true, isBuy: false, size: 3 }, long).problem!, /at most 2 SOL/);
  assert.equal(plan({ reduceOnly: true, isBuy: false, size: 2 }, long).problem, null);
  assert.equal(plan({ isBuy: false, size: 2 }, { ...long, free: 0 }).problem, null);
});

const raw = { symbol: "SOL", marketStatus: "active", tickSize: "100", baseLotsDecimals: 2, takerFee: 0.00035, makerFee: 0.00005, leverageTiers: [{ maxLeverage: 25, maxSizeBaseLots: "100000" }], riskFactors: { maintenanceBps: 5000 }, isolatedOnly: false, metadata: { name: "Solana", assetClass: "crypto" } };
const stats = { symbol: "SOL", mark_price: 100, open_interest: 50, day_volume_usd: 1, current_funding_rate: 0.00125 };

test("markets", () => {
  const all = combineMarkets([raw, { ...raw, symbol: "EUR", metadata: null }, { ...raw, symbol: "kBONK", baseLotsDecimals: -1 }, { ...raw, symbol: "GONE" }], [stats, { ...stats, symbol: "EUR", day_volume_usd: 2 }, { ...stats, symbol: "kBONK" }]);
  assert.deepEqual(all.map((m) => [m.coin, m.kind]), [["EUR", "currencies"], ["SOL", "crypto"]]);
  const m = all[1]!;
  assert.deepEqual([m.szDecimals, m.maxLeverage, m.tiers[0]!.maxSize, m.openInterest, m.maintenance], [2, 25, 1000, 5000, 0.5]);
  near(m.tick, 0.01);
  near(m.funding, 0.0000125);
});

const ui = (v: number) => ({ ui: String(v) });
const trigger = (ticks: number, status = "active", more = {}) => ({ trigger: { triggerPriceTicks: String(ticks), ...more }, status });
const position = (lots: number, more = {}) => ({ symbol: "SOL", basePositionLots: String(lots), entryPriceUsd: "90", entryPriceTicks: "9000", virtualQuotePositionLots: String(-lots * 900_000), unsettledFundingQuoteLots: "-100000", accumulatedFundingQuoteLots: "300000", ...more });
const order = (seq: string, status: string, side: "bid" | "ask" = "bid") => ({ orderSequenceNumber: seq, side, priceTicks: "9500", priceUsd: "95", sizeRemainingLots: "150", reduceOnly: false, status });
const margin = (value: number, more = {}) => ({ portfolioValue: ui(value), effectiveCollateral: ui(value), withdrawableQuoteCollateral: ui(value - 100), maintenanceMargin: ui(10), initialMargin: ui(40), ...more });

test("account", () => {
  const markets = new Map(combineMarkets([raw], [stats]).map((m) => [m.coin, m]));
  const a = accountOf(
    {
      snapshot: {
        capabilities: { state: "active" },
        subaccounts: [
          { subaccountIndex: 3, collateral: "25000000" },
          {
            subaccountIndex: 0,
            collateral: "980000000",
            margin: margin(1000, { positions: { SOL: { liquidationPrice: ui(12.5) } } }),
            positions: [
              position(200, {
                // tp/sl of an unfilled limit order don't count
                takeProfitTriggers: [trigger(12_000), trigger(13_000, "cancelled"), trigger(11_000, "active", { attachedOrderSequenceNumber: "7", fillableSizeLots: "0" })],
                conditionalStopLossTriggers: [trigger(8_000), trigger(8_500, "executed")],
              }),
            ],
            orders: [{ symbol: "SOL", orders: [order("1", "open"), order("2", "partiallyFilled", "ask"), order("3", "filled"), order("4", "cancelled")] }],
          },
          { subaccountIndex: 1, collateral: "50000000", margin: margin(60, { positions: { SOL: { liquidationPrice: ui(-1) } } }), positions: [position(-100)] },
          { subaccountIndex: 2, collateral: "0" },
        ],
      },
    },
    markets,
  )!;
  // the 25 USDC left in sub 3 counts as the account's
  assert.deepEqual([a.value, a.free, a.withdrawable, a.cross.value], [1085, 985, 925, 1025]);
  assert.deepEqual([a.subs, a.idle, a.left], [[1, 2, 3], [2, 3], [3]]);
  assert.deepEqual(a.exits, [{ coin: "SOL", sub: 0, kind: "tp", price: 120 }, { coin: "SOL", sub: 0, kind: "sl", price: 80 }]);
  assert.deepEqual(a.orders.map((o) => [o.seq, o.isBuy, o.size, o.price]), [["1", true, 1.5, 95], ["2", false, 1.5, 95]]);
  const [cross, isolated] = a.positions as [Account["positions"][0], Account["positions"][0]];
  assert.deepEqual([cross.size, cross.entry, cross.value, cross.pnl, cross.liquidation, cross.margin], [2, 90, 200, 20, 12.5, 980]);
  near(cross.funding, 0.2);
  assert.deepEqual([isolated.sub, isolated.size, isolated.pnl, isolated.margin, isolated.liquidation], [1, -1, -10, 60, null]);
  near(isolated.leverage, 100 / 60);
});

test("key with no account", () => {
  assert.equal(accountOf(null, new Map()), null);
  assert.equal(accountOf({ snapshot: { subaccounts: [] } }, new Map()), null);
  assert.equal(accountOf({ snapshot: { capabilities: { state: "active" }, subaccounts: [{ subaccountIndex: 0, collateral: "0" }] } }, new Map())!.value, 0);
});

test("fill fees add the rings part on taker fills", () => {
  const fill = { marketSymbol: "SOL", signature: "s", timestamp: "2026-12-20T05:00:00Z", baseLotsDelta: "2", price: "100", realizedPnl: "0", fees: "0.07", liquidity: "taker", instructionType: "PlaceMarketOrder" };
  near(feesOf(fill, 2), 0.07 + 0.040014);
  near(feesOf({ ...fill, baseLotsDelta: "-2" }, 2), 0.07 + 0.039986);
  assert.equal(feesOf({ ...fill, liquidity: "maker" }, 2), 0.07);
  assert.equal(feesOf({ ...fill, instructionType: "ExecuteTrigger" }, 2), 0.07);
});

test("error messages", () => {
  const data = (code: number, logs = "") => Object.assign(new Error(`Transaction simulation failed: custom program error: 0x${code.toString(16)}`), { data: { err: { InstructionError: [2, { Custom: code }] }, logs: [logs] } });
  assert.equal(errorCode(data(24577)), "24577");
  assert.equal(errorCode(new Error("Error: custom program error: 0x5001")), "20481");
  assert.match(explain(data(24577)), /post-only/);
  assert.match(explain(data(20484)), /free to withdraw/);
  assert.match(explain(data(20484, "Program F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W failed")), /Not enough free margin/);
  assert.match(explain(data(24588)), /needs an open position the other way/);
  assert.match(explain(new Error("Transaction expired before landing")), /didn't take it in time/);
  assert.match(explain(new Error("Transaction not confirmed in time")), /may still go through/);
  assert.equal(explain(new Error("something  else")), "something else");
});

const fake = (answers: ((params: unknown[]) => unknown)[]) => {
  const sent: string[] = [];
  const rpc: Rpc = async <T>(method: string, params: unknown[]) => {
    sent.push(method);
    const next = answers.shift();
    if (!next) throw new Error(`unexpected ${method}`);
    return (await next(params)) as T;
  };
  return { rpc, sent };
};
const drop = () => Promise.reject(new TypeError("fetch failed"));
const status = (code: number) => () => Promise.reject(Object.assign(new Error(`RPC failed (${code})`), { status: code }));
const refuse = () => Promise.reject(Object.assign(new Error("Transaction simulation failed"), { data: { err: "x" } }));
// run with every wait cut short
async function quick<T>(run: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ["setTimeout"] });
  let over = false;
  const p = run().finally(() => (over = true));
  p.catch(() => undefined);
  while (!over) {
    mock.timers.tick(1000);
    await new Promise((r) => setImmediate(r));
  }
  mock.timers.reset();
  return p;
}
afterEach(() => mock.reset());

const wire = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 5), Buffer.from([1, 2, 3])]).toString("base64");

test("resends when there's no answer, not when rejected", async () => {
  const a = fake([drop, () => "ok"]), w = steady(a.rpc);
  const signature = await quick(() => w.rpc<string>("sendTransaction", [wire]));
  assert.equal(a.sent.length, 2);
  assert.equal(w.open(), signature);
  // rejected right away, nothing open
  const b = fake([refuse]), no = steady(b.rpc);
  await assert.rejects(no.rpc("sendTransaction", [wire]), /simulation failed/);
  assert.equal(no.open(), null);
  // rejected after a try with no answer, so it may have landed
  const c = fake([drop, refuse]), maybe = steady(c.rpc);
  assert.equal(await quick(() => maybe.rpc("sendTransaction", [wire])), signature);
  assert.equal(maybe.open(), signature);
  // 429 three times, never reached the chain
  await assert.rejects(quick(() => steady(fake([status(429), status(429), status(429)]).rpc).rpc("sendTransaction", [wire])), /429/);
});

test("confirm outlasts a node that stops answering", async () => {
  const at = (confirmationStatus: string, err: unknown = null) => () => ({ value: [{ confirmationStatus, err, slot: 5 }] });
  const life = { blockhash: "x", lastValidBlockHeight: 100n };
  const a = fake([status(503), () => 90, at("processed"), at("confirmed")]);
  await quick(() => confirm(a.rpc, "s", life));
  assert.deepEqual(a.sent, ["getSignatureStatuses", "getBlockHeight", "getSignatureStatuses", "getSignatureStatuses"]);
  await assert.rejects(quick(() => confirm(fake([at("processed", { Custom: 1 })]).rpc, "s", life)), /Transaction failed/);
  await assert.rejects(quick(() => confirm(fake([refuse]).rpc, "s", life)), /simulation failed/);
});

test("expired only after two more empty looks past the last block", async () => {
  const none = () => ({ value: [null] }), landed = () => ({ value: [{ confirmationStatus: "confirmed", err: null }] });
  const life = { blockhash: "x", lastValidBlockHeight: 100n };
  // one node a few blocks ahead of the one that has the tx
  await quick(() => confirm(fake([none, () => 110, none, () => 111, none, () => 121, none, () => 122, landed]).rpc, "s", life));
  const gone = fake([none, () => 121, none, () => 122, none]);
  await assert.rejects(quick(() => confirm(gone.rpc, "s", life)), /expired before landing/);
  assert.equal(gone.sent.length, 5);
  // no answer != not found
  await quick(() => confirm(fake([none, () => 121, none, () => 122, drop, () => 123, landed]).rpc, "s", life));
});

test("phoenix rate limit", async () => {
  const answers = [new Response("{}", { status: 429, headers: { "retry-after": "2" } }), Response.json({ ok: 1 }), Response.json({ error: "no such market" }, { status: 404 })];
  mock.method(globalThis, "fetch", async () => answers.shift()!);
  const get = getter("https://phoenix.test");
  assert.deepEqual(await quick(() => get("/x")), { ok: 1 });
  await assert.rejects(get("/y"), (e: Error & { status?: number }) => e.message === "no such market" && e.status === 404);
});

// money in: fund() with SOL, the shortest path through it

const PRICE = 12_050_000n;
function funding(o: { pay?: () => Promise<{ signature: string; slot: bigint }>; posts?: (() => unknown)[]; states?: string[]; statuses?: unknown[]; price?: bigint }) {
  const calls: { path: string; body: any }[] = [], paid: bigint[] = [], states = o.states ?? ["sending", "done"], posts = o.posts ?? [];
  const api = {
    get: async (path: string) => (path.endsWith("/fund") ? { on: true, cost: "50000", min: "10000000", usdc: { cost: "10000", min: "5000000" } } : { state: states.shift(), error: null }),
    post: async (path: string, body: any) => {
      calls.push({ path, body });
      if (path.endsWith("/fund")) return { id: "f1", payTo: "rings", price: String(o.price ?? PRICE) };
      return posts.shift()?.() ?? { ok: true };
    },
  } as unknown as Api;
  const payer = {
    address: "private", wallet: "wallet", holds: async () => 0n, ready: async () => undefined,
    pay: async (_to: string, mint: string, amount: bigint) => {
      assert.equal(mint, SOL);
      paid.push(amount);
      return o.pay ? o.pay() : { signature: "paid1", slot: 7n };
    },
    signDeposit: async () => "",
  } satisfies Payer;
  mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    const { method } = JSON.parse(init.body) as { method: string };
    const statuses = o.statuses ?? [];
    return Response.json({ result: { value: method === "getMultipleAccounts" ? [null, null, null, null] : [statuses.length > 1 ? statuses.shift() : statuses[0] ?? null] } });
  });
  const perps = new Perps(api, payer, perpsKey(new Uint8Array(64).fill(9)), phoenix("https://rpc.test"));
  return { perps, calls, paid };
}
const lost = () => Promise.reject(Object.assign(new TypeError("fetch failed"), { maybe: "paid1" }));
const told = (calls: { path: string; body: any }[]) => calls.filter((c) => c.path.endsWith("/f1")).map((c) => c.body);

test("funding is paid once and reported until rings takes it", async () => {
  const no = (code?: number) => () => Promise.reject(Object.assign(new Error("not yet"), { status: code }));
  const f = funding({ posts: [no(409), no(), no(502), no(429)] });
  assert.equal(await quick(() => f.perps.fund("SOL", 12_000_000n)), 12_000_000n);
  assert.deepEqual(f.paid, [PRICE]);
  assert.deepEqual(f.calls[0]!.body, { to: f.perps.address, kind: "phoenix", deliverTo: "private", lamports: 12_000_000n });
  assert.equal(told(f.calls).length, 5);
  assert.deepEqual(told(f.calls)[4], { action: "paid", signature: "paid1", slot: "7" });
});

test("lost confirmation: payment is looked up, not made again", async () => {
  const f = funding({ pay: lost, statuses: [null, { slot: 11, err: null, confirmationStatus: "confirmed" }] });
  assert.equal(await quick(() => f.perps.fund("SOL", 12_000_000n)), 12_000_000n);
  assert.deepEqual([f.paid.length, told(f.calls)], [1, [{ action: "paid", signature: "paid1", slot: "11" }]]);
  const never = funding({ pay: lost });
  await assert.rejects(quick(() => never.perps.fund("SOL", 12_000_000n)), (e: PerpsError) => /didn't reach Solana. Nothing was paid/.test(e.message) && !e.unsure && e.signature === "paid1");
  assert.equal(told(never.calls).length, 0);
  const failed = funding({ pay: lost, statuses: [{ slot: 11, err: { Custom: 1 }, confirmationStatus: "confirmed" }] });
  await assert.rejects(quick(() => failed.perps.fund("SOL", 12_000_000n)), /refused the SOL payment. Nothing was paid/);
});

test("fundings that stop", async () => {
  await assert.rejects(quick(() => funding({ price: PRICE + 1n }).perps.fund("SOL", 12_000_000n)), /unexpected payment. Nothing was paid/);
  await assert.rejects(quick(() => funding({ states: ["refunding", "refunded"] }).perps.fund("SOL", 12_000_000n)), /went back to the private balance/);
  const refused = funding({ posts: [() => Promise.reject(Object.assign(new Error("doesn't match"), { status: 400 }))] });
  await assert.rejects(quick(() => refused.perps.fund("SOL", 12_000_000n)), (e: PerpsError) => e.unsure && e.signature === "paid1" && /didn't take it in \(doesn't match\)/.test(e.message));
  await assert.rejects(funding({}).perps.fund("SOL", 1_000n), /at least 0.01 SOL/);
  await assert.rejects(funding({}).perps.fund("SOL", 0n), /above 0/);
});

// money out: same with withdraw()

function payout(o: { posts?: (() => unknown)[]; looks: ((id: string) => unknown)[] }) {
  const posts: any[] = [], answers = o.posts ?? [], looks = o.looks;
  const api = {
    get: async (path: string) => {
      if (path.endsWith("/payout")) return { on: true, payTo: "rings", sol: { cost: "50000", min: "100000" }, usdc: { cost: "10000", min: "20000" } };
      const next = looks.length > 1 ? looks.shift()! : looks[0]!;
      return next(path.split("/").at(-1)!);
    },
    post: async (_path: string, body: any) => {
      posts.push(body);
      return answers.length ? answers.shift()!() : { state: "sent" };
    },
  } as unknown as Api;
  const payer = { address: "private", wallet: "wallet", holds: async () => 0n, ready: async () => undefined, pay: async () => ({ signature: "", slot: 0n }), signDeposit: async () => `tx${posts.length}` } satisfies Payer;
  mock.method(globalThis, "fetch", async () => Response.json({ result: { value: [{ lamports: 20_000_000, data: ["", "base64"] }, null, null, null] } }));
  return { perps: new Perps(api, payer, perpsKey(new Uint8Array(64).fill(9)), phoenix("https://rpc.test")), posts };
}
const is = (state: string, error: string | null = null) => () => ({ state, error });
const unknown = () => Promise.reject(Object.assign(new Error("No such payout."), { status: 404 }));

test("unanswered withdrawal is looked up, not made again", async () => {
  const w = payout({ posts: [drop, drop, drop, drop, drop], looks: [unknown, is("sent"), is("paid"), is("done")] });
  assert.equal(await quick(() => w.perps.withdraw("SOL")), 20_000_000n - 5000n - 50_000n);
  // same payment, same id, every time
  assert.deepEqual([w.posts.length, new Set(w.posts.map((b) => `${b.id} ${b.tx}`)).size], [5, 1]);
});

test("withdrawal rings never heard of stays on the key", async () => {
  const w = payout({ posts: Array.from({ length: 15 }, () => drop), looks: [unknown] });
  await assert.rejects(quick(() => w.perps.withdraw("SOL")), (e: PerpsError) => /couldn't be reached. The SOL is still on the perps key/.test(e.message) && !e.unsure);
  assert.equal(new Set(w.posts.map((b) => b.id)).size, 3);
});

test("withdrawal nobody can confirm is unsure, made once", async () => {
  const w = payout({ posts: [drop, drop, drop, drop, drop], looks: [drop] });
  await assert.rejects(quick(() => w.perps.withdraw("SOL")), (e: PerpsError) => /may still go through/.test(e.message) && e.unsure);
  assert.equal(w.posts.length, 5);
  const slow = payout({ looks: [is("paid")] });
  await assert.rejects(quick(() => slow.perps.withdraw("SOL")), (e: PerpsError) => /Rings has it/.test(e.message) && e.unsure);
  const refused = payout({ posts: [status(400), status(400), status(400)], looks: [unknown] });
  await assert.rejects(quick(() => refused.perps.withdraw("SOL")), /still on the perps key/);
});

test("argument checks", async () => {
  const { perps } = funding({});
  const bad = (o: object) => perps.quote({ coin: "SOL", side: "buy", size: 1, ...o } as never);
  await assert.rejects(bad({ side: "long" }), /`side` is "buy" or "sell", not "long"/);
  await assert.rejects(bad({ side: undefined }), /`side` is/);
  await assert.rejects(bad({ margin: "Isolated" }), /`margin` is "cross" or "isolated"/);
  await assert.rejects(bad({ tif: "IOC" }), /`tif` is "gtc" or "post" or "ioc"/);
  for (const slippage of [5, 0.21, -0.01, NaN]) await assert.rejects(bad({ slippage }), /0.05 is 5%/);
  await assert.rejects(perps.fund("usdc" as never, 10_000_000n), /`coin` is "USDC" or "SOL"/);
  await assert.rejects(perps.withdraw("sol" as never), /`coin` is/);
});

test("mainnet only", async () => {
  const perps = new Perps({} as Api, {} as Payer, perpsKey(new Uint8Array(64)), null);
  for (const run of [() => perps.markets(), () => perps.account(), () => perps.order({ coin: "SOL", side: "buy", size: 1 }), () => perps.fund("USDC", 10_000_000n), () => perps.withdraw("USDC")])
    await assert.rejects(run, /mainnet only/);
});

test("rpc error keeps message and data", async () => {
  mock.method(globalThis, "fetch", async () => Response.json({ error: { message: "bad params", data: { logs: [] } } }));
  await assert.rejects(jsonRpc("https://rpc.test")("x", []), (e: Error & { data?: unknown }) => e.message === "bad params" && !!e.data);
});
