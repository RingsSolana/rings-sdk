import type { Address } from "@solana/kit";
import { secp256k1 } from "@noble/curves/secp256k1";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import type { Api } from "./api.js";
import { SOL, addressOf, type Sent } from "./chain.js";
import { fromB64, utf8 } from "./codec.js";
import type { Payer } from "./dex.js";
import { explain } from "./phoenix/errors.js";
import {
  accountOf,
  combineMarkets,
  feesOf,
  getter,
  readBook,
  readFills,
  readMarketList,
  readStats,
  readTrader,
  tradedBy,
  type Account,
  type Book,
  type Get,
  type Held,
  type Market,
  type Resting,
} from "./phoenix/markets.js";
import { crosses, floorTo, planOrder, type Plan } from "./phoenix/plan.js";
import { jsonRpc, steady, type Rpc } from "./phoenix/send.js";
import type { Trader } from "./phoenix/trade.js";

// DO NOT CHANGE this text. The DEX derives the same perps key from the wallet's signature of it (it still says
// Hyperliquid because that's where Rings perps started).
export const PERPS_KEY_MESSAGE =
  "Rings perps key v1\n\nSign to open your own Hyperliquid trading key in this browser. It costs nothing and sends nothing.\n\nOnly sign this on Rings.";

/** Perps key from the wallet's signature of PERPS_KEY_MESSAGE. */
export function perpsKey(signature: Uint8Array): Uint8Array {
  for (let i = 0; ; i++) {
    const k = hkdf(sha256, signature, utf8("rings/perps-key/v1"), utf8(`hyperliquid/${i}`), 32);
    if (secp256k1.utils.isValidPrivateKey(k)) return k;
  }
}

/** seed of the solana key that owns the Phoenix account */
export const phoenixSeed = (perps: Uint8Array): Uint8Array => hkdf(sha256, perps, utf8("rings/perps-phoenix/v1"), utf8("authority/0"), 32);

export interface Venue {
  rpc: string;
  api: string;
  usdc: string;
  /** Rings' builder on Phoenix, orders routed through it pay the Rings fee */
  builder: string;
}
export const phoenix = (rpc: string): Venue => ({
  rpc,
  api: "https://perp-api.phoenix.trade",
  usdc: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  builder: "A38XmbEVAyhECNxMJTJ5Mmfb1M3c86yKUGNBHL5qToEP",
});

export type PerpsCoin = "USDC" | "SOL";
export type PerpsMargin = "cross" | "isolated";

export interface PerpsMarket {
  coin: string;
  name: string | null;
  /** crypto, equities, commodities or currencies */
  kind: string;
  /** mark price */
  price: number;
  /** size step is 10^-szDecimals */
  szDecimals: number;
  maxLeverage: number;
  isolatedOnly: boolean;
  /** fraction of notional incl. Rings' fee (taker: fills right away, maker: waited on the book) */
  takerFee: number;
  makerFee: number;
  /** hourly, fraction of position value. positive = longs pay shorts */
  funding: number;
  /** USD */
  volume24h: number;
  openInterest: number;
}

export interface PerpsOrderInput {
  coin: string;
  side: "buy" | "sell";
  /** in coins, rounded down to the market's step */
  size: number;
  /** limit price, leave it out for a market order */
  price?: number;
  /** limit orders: gtc (default) rests until filled or cancelled, post only rests, ioc takes what's there and drops the rest */
  tif?: "gtc" | "post" | "ioc";
  /** market orders, max distance from the price as a fraction. 0.05 default, 0.2 max */
  slippage?: number;
  /** defaults to the open position's mode, else cross (whole account backs it). isolated only risks its own margin */
  margin?: PerpsMargin;
  /**
   * isolated: how much margin goes in, 5x by default.
   * cross: the order gets refused if all cross positions together would go past it. defaults to the market's max
   */
  leverage?: number;
  /** new positions only, closes the whole thing when hit */
  takeProfit?: number;
  stopLoss?: number;
  reduceOnly?: boolean;
}

export interface PerpsQuote {
  /** limit or mark price */
  price: number;
  size: number;
  /** market order's avg price on the book right now, null if the book can't fill all of it */
  fillPrice: number | null;
  leverage: number;
  /** where a new position would get liquidated. null if no price would, or if there's already a position in that market */
  liquidationPrice: number | null;
  /** max size the account can take */
  maxSize: number;
  /** USDC, 6 decimals. value, fee (Phoenix + Rings) and margin */
  value: bigint;
  fee: bigint;
  margin: bigint;
  /** why it can't go in, null if it can */
  problem: string | null;
}

export interface PerpsOrder {
  id: string;
  coin: string;
  side: "buy" | "sell";
  /** what's still resting, in coins */
  size: number;
  price: number;
  reduceOnly: boolean;
  margin: PerpsMargin;
}

export interface PerpsTrade {
  signature: string;
  /** what filled right away, at the avg price */
  filled: { size: number; price: number } | null;
  /** the part resting on the book */
  order: PerpsOrder | null;
  /** set when the order went in but its tp/sl didn't */
  exitsError: string | null;
}

export interface PerpsPosition {
  coin: string;
  /** in coins, negative when short */
  size: number;
  entryPrice: number;
  markPrice: number;
  liquidationPrice: number | null;
  margin: PerpsMargin;
  leverage: number;
  /** the closest to the price if there are more */
  takeProfit: number | null;
  stopLoss: number | null;
  /** USDC, 6 decimals. value, collateral, unrealized pnl and funding received (negative = paid) */
  value: bigint;
  collateral: bigint;
  pnl: bigint;
  funding: bigint;
}

export interface PerpsAccount {
  /** the perps key, owns the Phoenix account */
  address: string;
  /** false until the first funding */
  open: boolean;
  /** USDC, 6 decimals. value incl. open pnl, free margin for new orders, withdrawable */
  value: bigint;
  free: bigint;
  withdrawable: bigint;
  positions: PerpsPosition[];
  orders: PerpsOrder[];
  /** sitting on the key, not in the account yet: USDC, and SOL for rent + fees */
  onKey: { usdc: bigint; sol: bigint };
}

export interface PerpsFill {
  coin: string;
  side: "buy" | "sell";
  size: number;
  price: number;
  /** USDC, 6 decimals */
  fee: bigint;
  pnl: bigint;
  time: number;
  signature: string;
}

export class PerpsError extends Error {
  constructor(
    message: string,
    /** may have gone through (or did), read the account before retrying */
    readonly unsure = false,
    readonly signature: string | null = null,
  ) {
    super(message);
    this.name = "PerpsError";
  }
}

interface Key {
  sol: bigint;
  usdc: bigint;
  usdcAccount: boolean;
  open: boolean;
  exits: boolean;
}
interface Look {
  key: Key;
  account: Account | null;
  markets: Map<string, Market>;
}
type Lib = typeof import("./phoenix/trade.js");

// below this the key opens nothing more: solana refuses a tx that leaves its payer under the rent exempt minimum
const NETWORK_FEES = 1_000_000n;
// below this it can't close, cancel or withdraw either. orders stop earlier so there's always some left for those
const WAY_OUT = 500_000n;
// SOL asked for on top of rent: that minimum + network fees
const FEE_ROOM = 1_100_000n;
const SIGNATURE_FEE = 5000n;
// rent exempt minimum for a plain address (no data)
const RENT_FREE = 890_880n;
// phoenix keeps 0.50 USDC per withdrawal, on top of the amount
const WITHDRAW_FEE = 500_000n;
const WITHDRAW_MIN = 1_000_000n;
// max rings may keep for the network cost of one payment
const MOST_COST: Record<PerpsCoin, bigint> = { USDC: 500_000n, SOL: 2_000_000n };

const SLIPPAGE = 0.05;
const MOST_SLIPPAGE = 0.2;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const micro = (usd: number) => BigInt(Math.round(usd * 1e6));
const usdcText = (v: bigint) => `${(Number(v) / 1e6).toFixed(2)} USDC`;
const solText = (v: bigint) => `${Number(v) / 1e9} SOL`;
const lowSol = (key: Key, need: bigint) => `The perps key holds ${solText(key.sol)} and needs ${solText(need)} for rent and network fees: fund("SOL", ...) adds some.`;
const marginOf = (sub: number): PerpsMargin => (sub > 0 ? "isolated" : "cross");
const idOf = (o: Resting) => `${o.coin}-${o.seq}`;
const orderOf = (o: Resting): PerpsOrder => ({ id: idOf(o), coin: o.coin, side: o.isBuy ? "buy" : "sell", size: o.size, price: o.price, reduceOnly: o.reduceOnly, margin: marginOf(o.sub) });

function oneOf(name: string, value: string, ...all: string[]) {
  if (!all.includes(value)) throw new PerpsError(`\`${name}\` is ${all.map((x) => `"${x}"`).join(" or ")}, not ${JSON.stringify(value)}.`);
}
function slippageOf(v = SLIPPAGE): number {
  if (!(v >= 0 && v <= MOST_SLIPPAGE)) throw new PerpsError(`\`slippage\` is a share of the price, ${MOST_SLIPPAGE} at most: 0.05 is 5%.`);
  return v;
}

// same answer for `ms`, shared with everyone asking in the meantime
function kept<T>(ms: number, read: () => Promise<T>) {
  let at = 0;
  let last: Promise<T> | null = null;
  return (fresh = false): Promise<T> => {
    if (last && !fresh && Date.now() - at < ms) return last;
    const mine = read();
    at = Date.now();
    last = mine;
    mine.catch(() => {
      if (last === mine) last = null;
    });
    return mine;
  };
}

function inTurn() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const next = last.then(run);
    last = next.catch(() => undefined);
    return next;
  };
}

// SOL to send along with the USDC: a new account's rent, its first exits account's rent, or a fee top up
function solToSend(key: Key): bigint {
  const least = !key.open ? 25_000_000n : !key.exits ? 15_000_000n : 5_000_000n;
  if (key.sol >= least) return 0n;
  const send = key.open && key.exits ? 15_000_000n - key.sol : least - key.sol + 5_000_000n;
  return send < 10_000_000n ? 10_000_000n : send;
}

function freeUsdc(a: Account | null): bigint {
  const free = BigInt(Math.floor(Math.max(0, a?.withdrawable ?? 0) * 1e6 + 1e-6)) - WITHDRAW_FEE;
  return free > 0n ? free : 0n;
}

// the position an action is about: the only one there, or the one in the margin mode given
function held(l: Look, coin: string, margin?: PerpsMargin): Held {
  const there = (l.account?.positions ?? []).filter((p) => p.coin === coin && (!margin || marginOf(p.sub) === margin));
  if (!there.length) throw new PerpsError(`There's no open ${margin ? `${margin} ` : ""}${coin} position.`);
  if (there.length > 1) throw new PerpsError(`There's a cross and an isolated ${coin} position: name one with \`margin\`.`);
  return there[0]!;
}

/**
 * Perps on Phoenix (Solana), using the account the wallet has on dex.rings.run. That account is owned by a seperate
 * key. Trades are public, but money goes in and out through Rings so no tx has both the wallet and that key.
 */
export class Perps {
  readonly address: string;
  private readonly seed: Uint8Array;
  private readonly get: Get;
  private readonly rpc: Rpc;
  private readonly signing = inTurn();
  private readonly moving = inTurn();
  private readonly list = kept(60_000, () => readMarketList(this.get));
  private readonly stats = kept(8_000, () => readStats(this.get));
  // fall back to the registered fee if the chain doesn't answer
  private readonly bps = kept(3_600_000, async () => (await this.lib()).builderFee(this.rpc, this.on().builder).catch(() => 2));
  // rebuilt every 10 min, it only reads the market params once
  private readonly client = kept(600_000, async () => {
    const { rpc, api, builder } = this.on();
    return (await this.lib()).makeClient(rpc, api, builder, await this.bps());
  });

  constructor(
    private readonly api: Api,
    private readonly payer: Payer,
    perps: Uint8Array,
    private readonly venue: Venue | null,
  ) {
    this.seed = phoenixSeed(perps);
    this.address = addressOf(this.seed);
    this.get = getter(venue?.api ?? "");
    this.rpc = jsonRpc(venue?.rpc ?? "");
  }

  /** Phoenix markets, by 24h volume. */
  async markets(): Promise<PerpsMarket[]> {
    const [all, bps] = await Promise.all([this.read(), this.bps()]);
    return [...all.values()].filter((m) => m.open).map(({ open, tick, tiers, maintenance, ...m }) => ({ ...m, takerFee: m.takerFee + bps / 10_000, makerFee: m.makerFee + bps / 10_000 }));
  }

  /** Mark price. */
  async price(coin: string): Promise<number> {
    const { price } = this.market(await this.read(true), coin);
    if (!(price > 0)) throw new PerpsError(`Phoenix has no price for ${coin} right now.`);
    return price;
  }

  async account(): Promise<PerpsAccount> {
    const { key, account: a, markets } = await this.look(true);
    const exit = (p: Held, kind: "tp" | "sl") => {
      const at = (a?.exits ?? []).filter((x) => x.coin === p.coin && x.sub === p.sub && x.kind === kind).map((x) => x.price);
      return at.length ? (p.size > 0 === (kind === "tp") ? Math.min(...at) : Math.max(...at)) : null;
    };
    return {
      address: this.address,
      open: key.open,
      value: micro(a?.value ?? 0),
      free: micro(a?.free ?? 0),
      withdrawable: freeUsdc(a),
      positions: (a?.positions ?? []).map((p) => ({
        coin: p.coin,
        size: p.size,
        entryPrice: p.entry,
        markPrice: this.market(markets, p.coin).price,
        liquidationPrice: p.liquidation,
        margin: marginOf(p.sub),
        leverage: p.leverage,
        takeProfit: exit(p, "tp"),
        stopLoss: exit(p, "sl"),
        value: micro(p.value),
        collateral: micro(p.margin),
        pnl: micro(p.pnl),
        funding: micro(p.funding),
      })),
      orders: (a?.orders ?? []).map(orderOf),
      onKey: { usdc: key.usdc, sol: key.sol },
    };
  }

  /** Latest fills, newest first. */
  async fills(limit = 100): Promise<PerpsFill[]> {
    this.on();
    const [rows, bps] = await Promise.all([readFills(this.get, this.address, limit), this.bps()]);
    return rows.map((f) => {
      const delta = Number(f.baseLotsDelta);
      return { coin: f.marketSymbol, side: delta > 0 ? "buy" : "sell", size: Math.abs(delta), price: Number(f.price), fee: micro(feesOf(f, bps)), pnl: micro(Number(f.realizedPnl)), time: Date.parse(f.timestamp), signature: f.signature };
    });
  }

  /** What an order would come to right now (size, fees, margin, liq price, or why it can't go in). Doesn't send anything. */
  async quote(o: PerpsOrderInput): Promise<PerpsQuote> {
    const { plan: p } = await this.plan(o);
    return { price: p.price, size: p.size, fillPrice: p.fill, leverage: p.leverage, liquidationPrice: p.liquidation, maxSize: p.maxSize, value: micro(p.value), fee: micro(p.fee), margin: micro(p.margin), problem: p.problem };
  }

  /** Sign and send an order. A market order comes back filled, possibly less than its size if the book runs out within `slippage`. */
  order(o: PerpsOrderInput): Promise<PerpsTrade> {
    return this.sign("Nothing was traded.", async (t, lib) => {
      const { plan: p, look, book } = await this.plan(o);
      if (p.problem) throw new PerpsError(`${p.problem} Nothing was traded.`);
      await this.collect(t, look.account!);
      const { sub } = p;
      const isBuy = o.side === "buy";
      if (!p.position && sub !== null) await lib.clearExits(t, o.coin, sub).catch(() => null);
      const limit = o.price !== undefined;
      const tif = limit ? (o.tif ?? "gtc") : "ioc";
      const r = await lib.placeOrder(t, {
        coin: o.coin,
        isBuy,
        size: p.size,
        type: limit ? "limit" : "market",
        tif,
        price: p.price,
        slippage: slippageOf(o.slippage),
        reduceOnly: o.reduceOnly ?? false,
        takeProfit: o.takeProfit,
        stopLoss: o.stopLoss,
        isolated: p.isolated,
        sub,
        transfer: p.transfer,
        positions: look.account!.positions.length,
      });
      const done = await this.outcome(r.signature, look, { coin: o.coin, isBuy, size: p.size, isolated: p.isolated, waits: tif !== "ioc", takes: crosses(book, isBuy, p.price) });
      return { signature: r.signature, ...done, exitsError: r.exitsFailed ? explain(r.exitsFailed) : null };
    });
  }

  /** Market close, the whole position or `size` coins of it. */
  close(coin: string, o: { size?: number; slippage?: number; margin?: PerpsMargin } = {}): Promise<PerpsTrade> {
    return this.sign("Nothing was traded.", async (t, lib) => {
      const look = await this.look(true);
      const p = held(look, coin, o.margin);
      const { price, szDecimals } = this.market(look.markets, coin);
      if (!(price > 0)) throw new PerpsError(`Phoenix has no price for ${coin} right now. Nothing was traded.`);
      this.needSol(look.key, WAY_OUT);
      const whole = Math.abs(p.size), long = p.size > 0, isolated = p.sub > 0, slippage = slippageOf(o.slippage);
      const size = o.size === undefined ? whole : Math.min(whole, floorTo(o.size, szDecimals));
      if (!(size > 0)) throw new PerpsError(`The smallest ${coin} order is ${10 ** -szDecimals}. Nothing was traded.`);
      const { signature } =
        isolated && size === whole
          ? await lib.closeIsolated(t, coin, p.sub, size, long, price, slippage)
          : await lib.placeOrder(t, { coin, isBuy: !long, size, type: "market", tif: "ioc", price, slippage, reduceOnly: true, isolated, sub: p.sub, transfer: 0, positions: look.account!.positions.length });
      return { signature, ...(await this.outcome(signature, look, { coin, isBuy: !long, size, isolated, waits: false, takes: true })), exitsError: null };
    });
  }

  /** Cancel a resting order by its id from account(). `filled` is how much of it traded before the cancel got there. */
  cancel(id: string): Promise<{ signature: string; filled: number }> {
    return this.sign("Nothing was changed.", async (t, lib) => {
      const { account, key, markets } = await this.look(true);
      const o = account?.orders.find((x) => idOf(x) === id);
      if (!o) throw new PerpsError(`${id} isn't one of the account's waiting orders.`);
      const { szDecimals } = this.market(markets, o.coin);
      this.needSol(key, WAY_OUT);
      const was = account!.positions.find((p) => p.coin === o.coin && p.sub === o.sub)?.size ?? 0;
      const signature = await lib.cancelOrder(t, o);
      // phoenix quietly "cancels" an order that just filled, so check the position
      const now = await lib.heldOnChain(t, o.coin, o.sub).catch(() => {
        throw new PerpsError("The cancel went in, but Solana doesn't say whether some of the order had filled: read the account.", true, signature);
      });
      await this.until((a) => !a?.orders.some((x) => idOf(x) === id));
      const traded = Math.max(0, Math.min(o.size, (now - was) * (o.isBuy ? 1 : -1)));
      return { signature, filled: Math.round(traded * 10 ** szDecimals) / 10 ** szDecimals };
    });
  }

  /** Replace a position's tp/sl. null removes one, leaving it out keeps it. */
  setExits(coin: string, o: { takeProfit?: number | null; stopLoss?: number | null; margin?: PerpsMargin }): Promise<void> {
    return this.sign("Nothing was changed.", async (t, lib) => {
      const look = await this.look(true);
      const p = held(look, coin, o.margin);
      const { price } = this.market(look.markets, coin);
      const long = p.size > 0, count = look.account!.positions.length;
      const tp = o.takeProfit ?? undefined, sl = o.stopLoss ?? undefined;
      for (const [x, name, above] of [[tp, "take-profit", long], [sl, "stop-loss", !long]] as const)
        if (x !== undefined && (!(x > 0) || (above ? x <= price : x >= price))) throw new PerpsError(`The ${name} of a ${long ? "long" : "short"} goes ${above ? "above" : "below"} the price now (${price}). Nothing was changed.`);
      const old = (await lib.readExits(t, coin, p.sub, long)).filter((x) => (x.kind === "tp" ? o.takeProfit : o.stopLoss) !== undefined);
      const sets = tp !== undefined || sl !== undefined;
      if (sets) {
        const rent = await lib.rentFor(async () => t, p.sub > 0, p.sub, true, look.account!.subs, look.key.exits);
        this.needSol(look.key, rent > 0n ? rent + FEE_ROOM : WAY_OUT);
        await lib.setExits(t, coin, p.sub, long, count, tp, sl);
      }
      try {
        await lib.cancelExits(t, coin, p.sub, old);
      } catch (e) {
        if (sets) throw new PerpsError(`They are set, but the ones they replace couldn't be removed: ${explain(e)}`);
        throw e;
      }
      const at = (a: Account | null, kind: "tp" | "sl") => (a?.exits ?? []).filter((x) => x.coin === coin && x.sub === p.sub && x.kind === kind).length;
      await this.until((a) => (o.takeProfit === undefined || at(a, "tp") === (tp ? 1 : 0)) && (o.stopLoss === undefined || at(a, "sl") === (sl ? 1 : 0)));
    });
  }

  /** What fund() would take from the private balance, incl. Rings' network costs. */
  async quoteFund(coin: PerpsCoin, amount: bigint): Promise<{ usdc: bigint; sol: bigint }> {
    const { want } = await this.planFund(coin, amount);
    return { usdc: want.get(this.on().usdc) ?? 0n, sol: want.get(SOL) ?? 0n };
  }

  /**
   * Fund perps from the private balance. USDC goes into the Phoenix account (the first funding opens it), counting
   * what's already on the perps key, and SOL for rent and fees is sent along when the key runs low. SOL on its own
   * just stays on the key. Returns what went in.
   */
  fund(coin: PerpsCoin, amount: bigint): Promise<bigint> {
    return this.moving(async () => {
      const { key, sol, usdc, costs, want } = await this.planFund(coin, amount);
      if (want.size) await this.payer.ready(want);
      if (sol > 0n) await this.payIn("SOL", sol, costs.SOL);
      if (coin === "SOL") return sol;
      if (usdc > 0n) {
        if (!key.usdcAccount) await this.sign("The USDC wasn't paid.", (t, lib) => lib.openUsdc(t, this.on().usdc));
        await this.payIn("USDC", usdc, costs.USDC);
      }
      return this.putIn(amount);
    });
  }

  /** Deposit the USDC sitting on the perps key into the Phoenix account. Returns the amount. */
  deposit(): Promise<bigint> {
    return this.moving(() => this.putIn());
  }

  /**
   * Withdraw USDC to the private balance, everything that can come out by default. Takes what's on the perps key first,
   * then from the Phoenix account (Phoenix keeps 0.50 USDC on top). With "SOL" it takes back the key's SOL, the key
   * can't trade without it after that. Returns what reaches the private balance.
   */
  withdraw(coin: PerpsCoin, amount?: bigint): Promise<bigint> {
    return this.moving(async () => {
      this.on();
      oneOf("coin", coin, "USDC", "SOL");
      const terms = await this.api.get<{ on: boolean; payTo?: string } & Record<"sol" | "usdc", { cost: string; min: string }>>("/api/terminal/payout");
      if (!terms.on || !terms.payTo) throw new PerpsError("Rings can't move it right now. Nothing was moved.");
      const { cost, min } = coin === "SOL" ? terms.sol : terms.usdc;
      const units = coin === "SOL" ? await this.solOut(amount) : await this.usdcOut(amount, BigInt(min));
      if (units < BigInt(min)) throw new PerpsError(`There's no ${coin} to withdraw.`);
      await this.payHome(coin, terms.payTo, units);
      return units - BigInt(cost);
    });
  }

  private on(): Venue {
    if (!this.venue) throw new PerpsError("Perps run on mainnet only: Phoenix has no devnet.");
    return this.venue;
  }

  // rise is big, load it on first use
  private async lib(): Promise<Lib> {
    this.on();
    return import("./phoenix/trade.js");
  }

  private async read(fresh = false): Promise<Map<string, Market>> {
    this.on();
    const [list, stats] = await Promise.all([this.list(), this.stats(fresh)]);
    return new Map(combineMarkets(list, stats).map((m) => [m.coin, m]));
  }

  private market(all: Map<string, Market>, coin: string): Market {
    const m = all.get(coin);
    if (!m) throw new PerpsError(`Phoenix has no ${coin} market.`);
    return m;
  }

  private async key(): Promise<Key> {
    const a = await (await this.lib()).keyAccounts(this.address, this.on().usdc);
    const { value } = await steady(this.rpc).rpc<{ value: ({ lamports: number; data: [string, string] } | null)[] }>("getMultipleAccounts", [
      [this.address, a.token, a.trader, a.exits],
      { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 72 } },
    ]);
    const [me, token, trader, exits] = value;
    const data = token && fromB64(token.data[0]);
    // token account amount is the u64 at offset 64
    return { sol: BigInt(me?.lamports ?? 0), usdc: data ? new DataView(data.buffer).getBigUint64(64, true) : 0n, usdcAccount: !!token, open: !!trader, exits: !!exits };
  }

  private async look(fresh = false): Promise<Look> {
    const [markets, key, raw] = await Promise.all([this.read(fresh), this.key(), readTrader(this.get, this.address)]);
    return { key, markets, account: accountOf(raw, markets) };
  }

  // phoenix's api is a few secs behind the chain. TODO: use their ws feed instead of polling
  private async until(ok: (a: Account | null) => boolean, tries = 6): Promise<void> {
    for (let i = 0; i < tries; i++) {
      if (i) await sleep(1000);
      const seen = await Promise.all([readTrader(this.get, this.address), this.read()]).then(([raw, markets]) => ok(accountOf(raw, markets)), () => false);
      if (seen) return;
    }
  }

  private async plan(o: PerpsOrderInput): Promise<{ plan: Plan; look: Look; book: Book | null }> {
    oneOf("side", o.side, "buy", "sell");
    oneOf("margin", o.margin ?? "cross", "cross", "isolated");
    oneOf("tif", o.tif ?? "gtc", "gtc", "post", "ioc");
    slippageOf(o.slippage);
    const [look, book, bps] = await Promise.all([this.look(true), readBook(this.get, o.coin).catch(() => null), this.bps()]);
    const m = this.market(look.markets, o.coin);
    const there = look.account?.positions.filter((p) => p.coin === o.coin) ?? [];
    const margin = o.margin ?? (there.length === 1 ? marginOf(there[0]!.sub) : "cross");
    const ask = { isBuy: o.side === "buy", size: o.size, limit: o.price, tif: o.tif, leverage: o.leverage, margin, reduceOnly: o.reduceOnly ?? false, takeProfit: o.takeProfit, stopLoss: o.stopLoss };
    const plan = planOrder(m, look.account, book, ask, bps / 10_000);
    if (!plan.problem) {
      const exits = o.takeProfit !== undefined || o.stopLoss !== undefined;
      const rent = await (await this.lib()).rentFor(() => this.trader(steady(this.rpc).rpc), plan.isolated, plan.sub, exits, look.account!.subs, look.key.exits);
      const need = rent > 0n ? rent + FEE_ROOM : o.reduceOnly ? WAY_OUT : NETWORK_FEES;
      if (look.key.sol < need) plan.problem = lowSol(look.key, need);
    }
    return { plan, look, book };
  }

  // what an order did, once the api shows it. `takes` = the book had something for it
  private async outcome(signature: string, was: Look, o: { coin: string; isBuy: boolean; size: number; isolated: boolean; waits: boolean; takes: boolean }): Promise<Pick<PerpsTrade, "filled" | "order">> {
    const before = new Set(was.account?.orders.map(idOf));
    const sizeIn = (a: Account | null) => a?.positions.find((p) => p.coin === o.coin && p.sub > 0 === o.isolated)?.size ?? 0;
    const start = sizeIn(was.account), nearly = o.size - 10 ** -this.market(was.markets, o.coin).szDecimals / 2;
    let filled: PerpsTrade["filled"] = null, order: PerpsOrder | null = null;
    for (let i = 0; i < 15; i++) {
      if (i) await sleep(1000);
      if (!o.waits || o.takes || i >= 2) filled ??= await tradedBy(this.get, this.address, signature, 1);
      const raw = await readTrader(this.get, this.address).catch(() => null);
      const a = raw && accountOf(raw, was.markets);
      if (o.waits) {
        const mine = a?.orders.find((x) => x.coin === o.coin && x.isBuy === o.isBuy && !before.has(idOf(x)));
        if (a) order = mine ? orderOf(mine) : null;
        // less resting than was sent means the rest traded, it shows in the fills a moment later
        const untouched = order !== null && order.size >= nearly;
        if ((filled && (order || filled.size >= nearly)) || (untouched && (!o.takes || i >= 3))) break;
      } else if (filled && ((a && Math.abs(sizeIn(a) - start) > 1e-12) || i >= 5)) break;
    }
    if (!filled && !order) throw new PerpsError("The order went in, but Phoenix doesn't show what it did yet: read the account before the next one.", true, signature);
    return { filled, order };
  }

  private async trader(rpc: Rpc): Promise<Trader> {
    return { client: await this.client(), rpc, seed: this.seed, authority: this.address as Address };
  }

  // runs actions the perps key signs, one at a time. `nothing` is the message for when nothing changed
  private sign<T>(nothing: string, run: (t: Trader, lib: Lib) => Promise<T>): Promise<T> {
    return this.signing(async () => {
      const wire = steady(this.rpc);
      try {
        return await run(await this.trader(wire.rpc), await this.lib());
      } catch (e) {
        if (e instanceof PerpsError) throw e;
        const { message = "", signature } = e as Error & { signature?: string };
        const sent = wire.open();
        if (sent && !/expired before landing/i.test(message)) throw new PerpsError("Solana hasn't confirmed it yet, so it may still go through: read the account before trying again.", true, sent);
        throw new PerpsError(`${explain(e)} ${nothing}`, false, signature ?? null);
      }
    });
  }

  // sweep what closed isolated positions left behind back into the account
  private async collect(t: Trader, a: Account): Promise<void> {
    for (const sub of a.left) await (await this.lib()).sweep(t, sub);
  }

  private needSol(key: Key, need: bigint) {
    if (key.sol < need) throw new PerpsError(lowSol(key, need));
  }

  private async planFund(coin: PerpsCoin, amount: bigint) {
    this.on();
    oneOf("coin", coin, "USDC", "SOL");
    if (amount <= 0n) throw new PerpsError("The amount must be above 0.");
    const terms = await this.api.get<{ on: boolean; cost: string; min: string; usdc: { cost: string; min: string } }>("/api/terminal/fund");
    if (!terms.on) throw new PerpsError("Rings' private funding is switched off right now. Nothing was paid.");
    const costs = { SOL: BigInt(terms.cost), USDC: BigInt(terms.usdc.cost) };
    if (costs.SOL > MOST_COST.SOL || costs.USDC > MOST_COST.USDC) throw new PerpsError("Rings asks an unusual network cost. Nothing was paid.");
    const key = await this.key();
    const sol = coin === "SOL" ? amount : solToSend(key);
    const usdc = coin === "USDC" && amount > key.usdc ? amount - key.usdc : 0n;
    if (coin === "SOL" && sol < BigInt(terms.min)) throw new PerpsError(`Fund at least ${solText(BigInt(terms.min))}.`);
    if (usdc > 0n && usdc < BigInt(terms.usdc.min)) throw new PerpsError(`Fund at least ${usdcText(BigInt(terms.usdc.min) + key.usdc)}.`);
    const want = new Map<string, bigint>();
    if (sol > 0n) want.set(SOL, sol + costs.SOL);
    if (usdc > 0n) want.set(this.on().usdc, usdc + costs.USDC);
    return { key, sol, usdc, costs, want };
  }

  // private payment to rings, which then pays the perps key
  private async payIn(coin: PerpsCoin, amount: bigint, cost: bigint): Promise<void> {
    const made = await this.api.post<{ id: string; payTo: string; price: string }>("/api/terminal/fund", {
      to: this.address,
      kind: "phoenix",
      deliverTo: this.payer.address,
      ...(coin === "SOL" ? { lamports: amount } : { mint: "usdc", amount }),
    });
    if (BigInt(made.price) !== amount + cost) throw new PerpsError("Rings asked for an unexpected payment. Nothing was paid.");
    const path = `/api/terminal/fund/${made.id}`;
    const { signature, slot } = await this.payer.pay(made.payTo, coin === "SOL" ? SOL : this.on().usdc, amount + cost).catch((e: Error & { maybe?: string }) => {
      if (!e.maybe) throw e;
      return this.landed(e.maybe, coin);
    });
    for (let i = 1; ; i++) {
      try {
        await this.api.post(path, { action: "paid", signature, slot: String(slot) });
        break;
      } catch (e) {
        // 409 until rings' node has seen the payment, reporting it twice is fine
        const { status, message } = e as { status?: number; message: string };
        const again = !status || status === 409 || status === 429 || status >= 500;
        if (!again || i >= 60) throw new PerpsError(`The ${coin} is paid, but Rings didn't take it in (${message}). It's Rings' to send back: give it this transaction.`, true, signature);
        await sleep(i < 20 ? 2000 : 5000);
      }
    }
    for (const end = Date.now() + 400_000; Date.now() < end; await sleep(2500)) {
      const s = await this.api.get<{ state: string; error: string | null }>(path).catch(() => null);
      if (s?.state === "done") return;
      if (s?.state === "refunded") throw new PerpsError(`Rings couldn't send the ${coin}, so the payment went back to the private balance.`);
      if (s?.state === "failed") throw new PerpsError(s.error ?? `The ${coin} funding failed.`);
    }
    throw new PerpsError(`The ${coin} is taking longer than usual. It reaches the perps key or comes back: look at both in a few minutes.`, true, signature);
  }

  // find where a payment landed when its confirmation got lost
  private async landed(signature: string, coin: PerpsCoin): Promise<Sent> {
    const { rpc } = steady(this.rpc);
    for (let i = 0; ; i++) {
      const st = await rpc<{ value: ({ slot: number; err: unknown; confirmationStatus?: string } | null)[] }>("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]).then((r) => r.value[0], () => undefined);
      if (st?.err) throw new PerpsError(`Solana refused the ${coin} payment. Nothing was paid.`, false, signature);
      if (st && st.confirmationStatus !== "processed") return { signature, slot: BigInt(st.slot) };
      // blockhash is too old by now, it can't land anymore
      if (i >= 50) throw st === null ? new PerpsError(`The ${coin} payment didn't reach Solana. Nothing was paid.`, false, signature) : new PerpsError(`Solana doesn't say whether the ${coin} payment went through: look at this transaction before paying again.`, true, signature);
      await sleep(2000);
    }
  }

  // deposit all the USDC on the key. `paid` = how much should be there once the payment shows (waits for it)
  private async putIn(paid = 0n): Promise<bigint> {
    let key = await this.key();
    for (let i = 0; i < 20 && key.usdc < paid; i++) {
      await sleep(1500);
      key = await this.key().catch(() => key);
    }
    if (key.usdc < paid) throw new PerpsError("The USDC is paid, but Solana doesn't show it on the perps key yet: deposit() puts it in once it does.", true);
    if (key.usdc <= 0n) throw new PerpsError("There's no USDC on the perps key.");
    const was = key.open ? await this.look().then((l) => l.account?.cross.value ?? 0, () => 0) : 0;
    await this.sign("The USDC is on the perps key: deposit() puts it in.", async (t, lib) => {
      if (!key.open) await lib.register(t);
      await lib.deposit(t, key.usdc);
    });
    await this.until((a) => (a?.cross.value ?? 0) >= was + (Number(key.usdc) / 1e6) * 0.9, 10);
    return key.usdc;
  }

  private async solOut(amount?: bigint): Promise<bigint> {
    const { sol } = await this.key();
    const units = amount ?? sol - SIGNATURE_FEE;
    const rest = sol - SIGNATURE_FEE - units;
    if (sol > 0n && (rest < 0n || (rest > 0n && rest < RENT_FREE))) throw new PerpsError(`The perps key holds ${solText(sol)}: take all of it, or leave ${solText(RENT_FREE + SIGNATURE_FEE)} or more. Nothing was moved.`);
    return units;
  }

  // gets the USDC that goes home onto the perps key, returns the amount
  private async usdcOut(amount: bigint | undefined, min: bigint): Promise<bigint> {
    const { key, account } = await this.look(true);
    const waiting = key.usdc >= min ? key.usdc : 0n;
    const free = freeUsdc(account);
    const units = amount ?? waiting + (free >= WITHDRAW_MIN ? free : 0n);
    const out = units > waiting ? units - waiting : 0n;
    if (out === 0n) return units;
    if (out > free) throw new PerpsError(`${usdcText(waiting + free)} can come out now, with Phoenix's ${usdcText(WITHDRAW_FEE)} on top. Nothing was moved.`);
    if (out < WITHDRAW_MIN) throw new PerpsError(`Phoenix pays out ${usdcText(WITHDRAW_MIN)} or more${waiting > 0n ? `, and ${usdcText(waiting)} is on the perps key already` : ""}. Nothing was moved.`);
    this.needSol(key, WAY_OUT);
    const signature = await this.sign("Nothing was moved.", async (t, lib) => {
      await this.collect(t, account!);
      return lib.withdraw(t, out);
    });
    for (let i = 0; i < 20; i++) {
      await sleep(1500);
      const now = await this.key().catch(() => null);
      if (now && now.usdc >= key.usdc + out) return units;
    }
    throw new PerpsError("Phoenix hasn't paid it out to the perps key yet: withdraw again in a minute to send it on.", true, signature);
  }

  // key pays rings, rings pays the private balance
  private async payHome(coin: PerpsCoin, payTo: string, amount: bigint): Promise<void> {
    const mint = coin === "SOL" ? SOL : this.on().usdc;
    for (let round = 1; ; round++) {
      const tx = await this.payer.signDeposit(this.seed, payTo, mint, amount);
      const failed = await this.handOver({ tx, mint: coin === "SOL" ? "sol" : "usdc", amount });
      if (!failed) return;
      if (round >= 3) throw new PerpsError(`${failed} The ${coin} is still on the perps key.`);
      await sleep(2000);
    }
  }

  // null once the private balance has it, otherwise why nothing left the key
  private async handOver(payment: { tx: string; mint: string; amount: bigint }): Promise<string | null> {
    const id = bytesToHex(randomBytes(16));
    const body = { id, ...payment, deliverTo: this.payer.address, wallet: this.payer.wallet };
    let taken = false;
    for (let i = 0; i < 5 && !taken; i++) {
      if (i) await sleep(3000);
      try {
        await this.api.post("/api/terminal/payout", body);
        taken = true;
      } catch (e) {
        // no answer, sending the same payment again only counts once
        const { status, message } = e as { status?: number; message: string };
        if (status && status < 500 && status !== 429) return message;
      }
    }
    // rings might have one it never answered for
    for (let i = 0, unknown = 0; i < 240; i++) {
      const s = await this.api.get<{ state: string; error: string | null }>(`/api/terminal/payout/${id}`).catch((e: { status?: number }) => {
        unknown = e.status === 404 ? unknown + 1 : 0;
        return null;
      });
      if (s) taken = true;
      if (s?.state === "done") return null;
      if (s?.state === "failed") return s.error ?? "It didn't go through.";
      if (!taken && unknown >= 8) return "Rings couldn't be reached.";
      await sleep(1500);
    }
    throw new PerpsError(taken ? "Rings has it, but paying the private balance is taking longer than usual: look at it again in a few minutes." : "Rings can't be reached, and the payment may still go through: look at the private balance in a few minutes before trying again.", true);
  }
}
