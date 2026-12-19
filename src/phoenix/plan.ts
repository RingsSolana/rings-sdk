// order math before signing (size, margin, fees, liq price). no network, no keys
import type { Account, Book, Held, Market } from "./markets.js";

// isolated: default leverage
const ISOLATED_LEVERAGE = 5;
// isolated: extra margin as a fraction of the order value, so a fill slightly off the book still clears
const ISOLATED_ROOM = 0.001;
// prices move between plan and order, allow up to maxSize * SLACK before refusing
const SLACK = 1.015;

export interface Ask {
  isBuy: boolean;
  size: number;
  /** limit price, tif says what it does if it meets the book */
  limit?: number;
  tif?: "gtc" | "post" | "ioc";
  leverage?: number;
  margin: "cross" | "isolated";
  reduceOnly: boolean;
  takeProfit?: number;
  stopLoss?: number;
}

export interface Plan {
  price: number;
  /** rounded down to whole steps */
  size: number;
  /** notional, USD */
  value: number;
  isolated: boolean;
  /** null = phoenix opens a new one */
  sub: number | null;
  position: Held | null;
  leverage: number;
  margin: number;
  /** isolated: USD moved from the account into the position */
  transfer: number;
  fee: number;
  /** avg book price, null if the book can't fill it */
  fill: number | null;
  /** null if no price would */
  liquidation: number | null;
  maxSize: number;
  problem: string | null;
}

export const floorTo = (v: number, decimals: number) => Math.floor(v * 10 ** decimals + 1e-9) / 10 ** decimals;
const coins = (v: number, m: Market) => `${v.toLocaleString("en-US", { maximumFractionDigits: m.szDecimals })} ${m.coin}`;
const dollars = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// max leverage phoenix allows for a position this size
export const allowedAt = (m: Pick<Market, "tiers" | "maxLeverage">, size: number) => (m.tiers.find((t) => Math.abs(size) <= t.maxSize) ?? m.tiers.at(-1))?.maxLeverage ?? m.maxLeverage;

// how much of `size` the book fills and at what avg price
function walk(book: Book, isBuy: boolean, size: number) {
  let got = 0, cost = 0;
  for (const l of isBuy ? book.asks : book.bids) {
    const q = Math.min(size - got, l.sz);
    if (!(q > 0)) break;
    got += q;
    cost += q * l.px;
  }
  return { got, price: got > 0 ? cost / got : null };
}

// filling worse than mark is a loss from the start and phoenix wants margin for it. fraction of the order
function startGap(book: Book | null, isBuy: boolean, limit: number | undefined, mark: number, size: number): number {
  if (!book && limit === undefined) return 0.005;
  const at = limit ?? walk(book!, isBuy, size).price;
  return at === null ? 0 : Math.max(0, isBuy ? at / mark - 1 : 1 - at / mark);
}

// most coins `money` can open with 2% to spare, for margin + fees (`rate`, fraction of value) + the starting gap
function affordable(money: number, rate: number, price: number, gapAt: (size: number) => number): number {
  if (!(money > 0)) return 0;
  const room = money * 0.98;
  let lo = 0, hi = room / (rate * price);
  if (gapAt(hi) <= 0) return hi;
  for (let i = 0; i < 40; i++) {
    const c = (lo + hi) / 2;
    if (c * price * (rate + gapAt(c)) <= room) lo = c;
    else hi = c;
  }
  return lo;
}

// avg fill: on the book past the mark, never worse than the limit
function entryAt(book: Book | null, isBuy: boolean, limit: number | undefined, mark: number, size: number): number {
  const gap = startGap(book, isBuy, undefined, mark, size);
  const at = mark * (isBuy ? 1 + gap : 1 - gap);
  return limit === undefined ? at : isBuy ? Math.min(limit, at) : Math.max(limit, at);
}

// does a limit cross the book
export const crosses = (book: Book | null, isBuy: boolean, limit: number) => {
  const best = isBuy ? book?.asks[0] : book?.bids[0];
  return !!best && (isBuy ? best.px <= limit : best.px >= limit);
};

// where the backing hits maintenance: market's share of the initial margin at max leverage
export function liquidationAt(price: number, size: number, isBuy: boolean, backing: number, maxLeverage: number, share: number): number | null {
  const side = isBuy ? 1 : -1;
  const liq = (price - (side * backing) / size) / (1 - (side * share) / maxLeverage);
  return liq > 0 ? liq : null;
}

// subaccount for an isolated order: the one this market is in, else an idle one, else null
const isolatedSub = (a: Account, coin: string, held: Held | null): number | null => held?.sub ?? a.orders.find((o) => o.sub > 0 && o.coin === coin)?.sub ?? a.idle[0] ?? null;

/** `ringsFee` is Rings' share of the trade */
export function planOrder(m: Market, a: Account | null, book: Book | null, o: Ask, ringsFee: number): Plan {
  const isolated = m.isolatedOnly || o.margin === "isolated";
  const price = o.limit ?? m.price;
  // a sell limit under the mark still opens at about the mark
  const at = o.limit !== undefined && o.limit > 0 && !o.isBuy ? Math.max(o.limit, m.price) : price;
  const size = o.size > 0 && Number.isFinite(o.size) ? floorTo(o.size, m.szDecimals) : 0;
  const value = size * at;
  const position = a?.positions.find((p) => p.coin === m.coin && (isolated ? p.sub > 0 : p.sub === 0)) ?? null;
  const held = position?.size ?? 0;
  const against = held !== 0 && held > 0 !== o.isBuy;
  const closing = against ? Math.abs(held) : 0;
  const reducing = against && size <= closing + 1e-12;
  const opening = Math.max(0, size - closing);
  const allowed = allowedAt(m, held + (o.isBuy ? size : -size));
  const leverage = Math.max(1, Math.min(o.leverage ?? (isolated ? ISOLATED_LEVERAGE : allowed), allowed));
  const taker = m.takerFee + ringsFee;
  const gapAt = (c: number) => startGap(book, o.isBuy, o.limit, m.price, c);
  const margin = (opening * at) / leverage;
  const transfer = isolated && !o.reduceOnly && opening > 0 ? Math.ceil((margin * 1.01 + value * (taker + gapAt(size) + ISOLATED_ROOM)) * 100) / 100 : 0;
  const free = !a ? 0 : isolated ? Math.min(a.free, a.withdrawable) : a.free;
  const takes = o.limit === undefined || o.tif === "ioc" || (o.tif !== "post" && crosses(book, o.isBuy, o.limit));
  const fee = value * ((takes ? m.takerFee : m.makerFee) + ringsFee);

  let maxSize = closing;
  if (a && !o.reduceOnly && price > 0 && m.price > 0) {
    maxSize += affordable(free, (isolated ? 1.01 : 1) / leverage + taker + (isolated ? ISOLATED_ROOM : 0), at, gapAt);
    if (!isolated) {
      // leverage applies to all cross positions together
      const others = a.cross.positions - (position?.value ?? 0);
      const room = Math.max(0, (a.cross.value * leverage - others) / at);
      const along = o.isBuy ? held : -held;
      maxSize = Math.min(maxSize, along < 0 ? -along + room : Math.max(0, room - along));
    }
  }
  maxSize = floorTo(maxSize, m.szDecimals);

  const walked = book && size > 0 ? walk(book, o.isBuy, size) : null;
  const backing = !a ? 0 : isolated ? transfer - fee : a.cross.value - a.cross.maintenance - fee;

  const problem = (): string | null => {
    if (!(m.price > 0)) return `Phoenix has no price for ${m.coin} right now.`;
    if (!m.open) return `Phoenix isn't taking orders in ${m.coin} right now.`;
    if (o.limit !== undefined && !(o.limit > 0)) return "A limit order needs a price above 0.";
    if (!(size > 0)) return `The smallest ${m.coin} order is ${coins(10 ** -m.szDecimals, m)}.`;
    if (!a) return "The Phoenix account isn't open yet: fund it first.";
    if (o.reduceOnly && !against) return `There's no ${isolated ? "isolated " : ""}${m.coin} ${o.isBuy ? "short" : "long"} to reduce.`;
    if (o.reduceOnly && !reducing) return `A reduce-only order takes at most ${coins(closing, m)} here.`;
    const exits = [o.takeProfit, o.stopLoss];
    if (o.reduceOnly || reducing) return exits.some((x) => x !== undefined) ? "An order that only closes can't carry a take-profit or stop-loss: use setExits." : null;
    if (position && !against && exits.some((x) => x !== undefined)) return `There's a ${m.coin} ${o.isBuy ? "long" : "short"} already: add to it without them, then use setExits on the whole position.`;
    if (o.leverage !== undefined && !(o.leverage >= 1)) return "Leverage starts at 1.";
    if (o.leverage !== undefined && o.leverage > allowed) return `Phoenix allows ${m.coin} up to ${allowed}x at that size.`;
    if (size > maxSize * SLACK) return maxSize > 0 ? `The account can take ${coins(maxSize, m)} at ${leverage}x${isolated ? " in an isolated position" : ""}.` : `The account has no room for it at ${leverage}x: ${dollars(free)} is free.`;
    if (transfer > free + 1e-9) return `This isolated position needs ${dollars(transfer)}, the account has ${dollars(free)} free to move.`;
    // a stop-loss on the wrong side of mark would fire right after the fill
    const stop = o.isBuy ? Math.min(price, m.price) : Math.max(price, m.price);
    for (const [x, name, above, than] of [[o.takeProfit, "take-profit", o.isBuy, price], [o.stopLoss, "stop-loss", !o.isBuy, stop]] as const)
      if (x !== undefined && (!(x > 0) || (above ? x <= than : x >= than))) return `The ${name} of a ${o.isBuy ? "long" : "short"} goes ${above ? "above" : "below"} ${than === price ? "its price" : "the price now"} (${than}).`;
    return null;
  };

  return {
    price, size, value, isolated, position, leverage, margin: isolated ? transfer : margin, transfer, fee, maxSize,
    sub: !isolated ? 0 : a ? isolatedSub(a, m.coin, position) : null,
    fill: o.limit !== undefined ? null : walked && walked.got >= size - 1e-12 ? walked.price : null,
    liquidation: !a || position || o.reduceOnly || !(size > 0) || !(price > 0) ? null : liquidationAt(entryAt(book, o.isBuy, o.limit, m.price, size), size, o.isBuy, backing, allowed, m.maintenance),
    problem: problem(),
  };
}
