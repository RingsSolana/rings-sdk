// phoenix http api: markets and trader accounts. positions in coins (negative = short), money in USD
export type Get = <T>(path: string) => Promise<T>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function getter(base: string): Get {
  const ask = (path: string) => fetch(base + path, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  return async <T>(path: string) => {
    let res = await ask(path);
    // 429, wait as long as it says
    for (let n = 1; res.status === 429 && n <= 4; n++) {
      const told = Number(res.headers.get("retry-after"));
      await sleep(Math.min(told > 0 ? told * 1000 : n * 1500, 10_000) + Math.random() * 500);
      res = await ask(path);
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw Object.assign(new Error(body?.error || `Phoenix answered ${res.status}`), { status: res.status });
    }
    return (await res.json()) as T;
  };
}

interface RawMarket {
  symbol: string;
  marketStatus: string;
  tickSize: number | string;
  baseLotsDecimals: number;
  takerFee: number;
  makerFee: number;
  leverageTiers: { maxLeverage: number; maxSizeBaseLots: number | string }[];
  riskFactors?: { maintenanceBps?: number };
  isolatedOnly: boolean;
  metadata?: { name?: string; assetClass?: string | null } | null;
}
interface RawStats {
  symbol: string;
  mark_price: number;
  open_interest: number;
  day_volume_usd: number;
  current_funding_rate: number;
}

export interface Market {
  coin: string;
  name: string | null;
  kind: string;
  open: boolean;
  price: number;
  szDecimals: number;
  maxLeverage: number;
  isolatedOnly: boolean;
  takerFee: number;
  makerFee: number;
  funding: number;
  volume24h: number;
  openInterest: number;
  /** USD */
  tick: number;
  /** max leverage by position size (coins) */
  tiers: { maxLeverage: number; maxSize: number }[];
  /** maintenance margin as a fraction of initial */
  maintenance: number;
}

export const readMarketList = (get: Get) => get<RawMarket[]>("/v1/view/exchange/markets");
export const readStats = async (get: Get) => (await get<{ markets: RawStats[] }>("/v1/markets/stats/latest")).markets;

// by 24h volume. skips markets whose size step is more than one coin
export function combineMarkets(list: RawMarket[], stats: RawStats[]): Market[] {
  const now = new Map(stats.map((s) => [s.symbol, s]));
  return list
    .flatMap((m) => {
      const s = now.get(m.symbol);
      if (!s || m.baseLotsDecimals < 0) return [];
      const scale = 10 ** m.baseLotsDecimals;
      return [{
        coin: m.symbol,
        name: m.metadata?.name ?? null,
        kind: m.metadata?.assetClass ?? "currencies",
        open: m.marketStatus === "active",
        price: s.mark_price,
        szDecimals: m.baseLotsDecimals,
        maxLeverage: Math.max(1, ...m.leverageTiers.map((t) => t.maxLeverage)),
        isolatedOnly: m.isolatedOnly,
        takerFee: m.takerFee,
        makerFee: m.makerFee,
        // percent per hour
        funding: s.current_funding_rate / 100,
        volume24h: s.day_volume_usd,
        openInterest: s.open_interest * s.mark_price,
        // tickSize is in millionths of a dollar per base lot
        tick: (Number(m.tickSize) * scale) / 1e6,
        tiers: m.leverageTiers.map((t) => ({ maxLeverage: t.maxLeverage, maxSize: Number(t.maxSizeBaseLots) / scale })),
        maintenance: (m.riskFactors?.maintenanceBps || 5000) / 10_000,
      }];
    })
    .sort((a, b) => b.volume24h - a.volume24h);
}

export interface Level {
  px: number;
  sz: number;
}
export interface Book {
  bids: Level[];
  asks: Level[];
}

export async function readBook(get: Get, coin: string): Promise<Book> {
  const b = await get<{ bids: [number, number][]; asks: [number, number][] }>(`/v1/view/orderbook/${encodeURIComponent(coin)}`);
  const levels = (rows: [number, number][]) => rows.map(([px, sz]) => ({ px, sz }));
  return { bids: levels(b.bids), asks: levels(b.asks) };
}

interface Ui {
  ui: string;
}
const num = (v: Ui | null | undefined) => (v ? Number(v.ui) : 0);

interface RawTrigger {
  trigger: { triggerPriceTicks: string; attachedOrderSequenceNumber?: string | null; fillableSizeLots?: string };
  status: string;
}
interface RawPosition {
  symbol: string;
  basePositionLots: string;
  entryPriceUsd?: string;
  entryPriceTicks: string;
  virtualQuotePositionLots: string;
  unsettledFundingQuoteLots: string;
  accumulatedFundingQuoteLots: string;
  takeProfitTriggers?: RawTrigger[];
  stopLossTriggers?: RawTrigger[];
  conditionalTakeProfitTriggers?: RawTrigger[];
  conditionalStopLossTriggers?: RawTrigger[];
}
interface RawOrder {
  orderSequenceNumber: string;
  side: "bid" | "ask";
  priceTicks: string;
  priceUsd: string;
  sizeRemainingLots: string;
  reduceOnly: boolean;
  status: string;
}
interface RawSub {
  subaccountIndex: number;
  collateral: string;
  spotCollaterals?: { balance: string }[];
  margin?: {
    portfolioValue: Ui;
    effectiveCollateral: Ui;
    withdrawableQuoteCollateral: Ui;
    maintenanceMargin: Ui;
    initialMargin: Ui;
    positions?: Record<string, { liquidationPrice: Ui }>;
  };
  positions?: RawPosition[];
  orders?: { symbol: string; orders?: RawOrder[] }[];
}
export interface RawTrader {
  snapshot?: { capabilities?: { state?: string }; subaccounts?: RawSub[] };
}

/** sub 0 is the cross account, each isolated position has its own (1-100) */
export interface Held {
  coin: string;
  sub: number;
  size: number;
  entry: number;
  value: number;
  pnl: number;
  funding: number;
  liquidation: number | null;
  margin: number;
  leverage: number;
}
export interface Resting {
  coin: string;
  sub: number;
  isBuy: boolean;
  price: number;
  size: number;
  reduceOnly: boolean;
  seq: string;
  ticks: string;
}
export interface Exit {
  coin: string;
  sub: number;
  kind: "tp" | "sl";
  price: number;
}
/** Leftover money in a closed isolated position's subaccount counts as cross, it gets moved there before it's used. */
export interface Account {
  /** everything, incl. isolated */
  value: number;
  /** free margin in the cross account */
  free: number;
  withdrawable: number;
  cross: { value: number; positions: number; maintenance: number };
  positions: Held[];
  orders: Resting[];
  exits: Exit[];
  /** isolated subaccounts the key has. idle = no position or orders, left = has money left over */
  subs: number[];
  idle: number[];
  left: number[];
}

// the api can still list just closed stuff for a moment
const EXIT_GONE = /cancel|execut|trigger|fill|expire|inactive|closed|done/i;
const ORDER_GONE = /^(cancell?ed|filled|closed|expired)$/i;

function readSub(sub: RawSub, markets: ReadonlyMap<string, Market>) {
  const positions: Held[] = [], orders: Resting[] = [], exits: Exit[] = [];
  const i = sub.subaccountIndex;
  for (const p of sub.positions ?? []) {
    const m = markets.get(p.symbol);
    const lots = Number(p.basePositionLots);
    if (!m || lots === 0) continue;
    const size = lots / 10 ** m.szDecimals;
    const liquidation = num(sub.margin?.positions?.[p.symbol]?.liquidationPrice);
    positions.push({
      coin: p.symbol,
      sub: i,
      size,
      entry: p.entryPriceUsd != null ? Number(p.entryPriceUsd) : Number(p.entryPriceTicks) * m.tick,
      value: Math.abs(size) * m.price,
      pnl: size * m.price + Number(p.virtualQuotePositionLots) / 1e6,
      funding: (Number(p.accumulatedFundingQuoteLots) + Number(p.unsettledFundingQuoteLots)) / 1e6,
      liquidation: liquidation > 0 ? liquidation : null,
      margin: 0,
      leverage: 0,
    });
    const add = (kind: Exit["kind"], rows: RawTrigger[]) => {
      for (const { trigger: t, status } of rows) {
        // tp/sl attached to a resting limit order don't count untill it fills
        if (EXIT_GONE.test(status) || (t.attachedOrderSequenceNumber != null && Number(t.fillableSizeLots ?? 0) === 0)) continue;
        exits.push({ coin: p.symbol, sub: i, kind, price: Number(t.triggerPriceTicks) * m.tick });
      }
    };
    add("tp", [...(p.takeProfitTriggers ?? []), ...(p.conditionalTakeProfitTriggers ?? [])]);
    add("sl", [...(p.stopLossTriggers ?? []), ...(p.conditionalStopLossTriggers ?? [])]);
  }
  for (const group of sub.orders ?? []) {
    const m = markets.get(group.symbol);
    for (const o of group.orders ?? []) {
      if (!m || ORDER_GONE.test(o.status)) continue;
      orders.push({ coin: group.symbol, sub: i, isBuy: o.side === "bid", price: Number(o.priceUsd), size: Number(o.sizeRemainingLots) / 10 ** m.szDecimals, reduceOnly: o.reduceOnly, seq: o.orderSequenceNumber, ticks: o.priceTicks });
    }
  }
  const cash = Number(sub.collateral) / 1e6;
  const equity = sub.margin ? num(sub.margin.portfolioValue) : cash + positions.reduce((a, p) => a + p.pnl, 0);
  return { positions, orders, exits, cash, equity };
}

// null while the key has no account. note phoenix leaves empty lists out
export function accountOf(raw: RawTrader | null, markets: ReadonlyMap<string, Market>): Account | null {
  const subs = raw?.snapshot?.subaccounts ?? [];
  const state = raw?.snapshot?.capabilities?.state ?? (subs.length ? "active" : "uninitialized");
  if (state === "uninitialized") return null;
  const main = subs.find((x) => x.subaccountIndex === 0) ?? { subaccountIndex: 0, collateral: "0" };
  const cross = readSub(main, markets);
  const ntl = cross.positions.reduce((a, p) => a + p.value, 0);
  // account money backs each cross position by its share of their value
  for (const p of cross.positions) {
    p.margin = cross.cash > 0 && ntl > 0 ? (cross.cash * p.value) / ntl : 0;
    p.leverage = cross.equity > 0 ? ntl / cross.equity : 0;
  }
  const isolated = subs
    .filter((x) => x.subaccountIndex > 0)
    .sort((a, b) => a.subaccountIndex - b.subaccountIndex)
    .map((x) => ({ sub: x.subaccountIndex, ...readSub(x, markets) }));
  for (const x of isolated)
    for (const p of x.positions) {
      p.margin = Math.max(0, x.equity);
      p.leverage = x.equity > 0 ? p.value / x.equity : 0;
    }
  const idle = isolated.filter((x) => !x.positions.length && !x.orders.length);
  const left = idle.filter((x) => x.cash > 0), leftover = left.reduce((a, x) => a + x.cash, 0);
  const mg = main.margin, all = [cross, ...isolated];
  const free = mg ? Math.max(0, num(mg.effectiveCollateral) - num(mg.initialMargin)) : cross.cash;
  // non-USDC collateral counts for margin but doesn't back new orders
  const other = main.spotCollaterals?.some((x) => Number(x.balance) > 0);
  return {
    value: all.reduce((a, x) => a + x.equity, 0),
    free: (other ? Math.min(free, num(mg?.withdrawableQuoteCollateral)) : free) + leftover,
    withdrawable: num(mg?.withdrawableQuoteCollateral) + leftover,
    cross: { value: cross.equity + leftover, positions: ntl, maintenance: num(mg?.maintenanceMargin) },
    positions: all.flatMap((x) => x.positions),
    orders: all.flatMap((x) => x.orders),
    exits: all.flatMap((x) => x.exits),
    subs: isolated.map((x) => x.sub),
    idle: idle.map((x) => x.sub),
    left: left.map((x) => x.sub),
  };
}

export const readTrader = (get: Get, authority: string) =>
  get<RawTrader>(`/v1/trader/state/${authority}`).catch((e: { status?: number }) => {
    if (e.status === 404) return null;
    throw e;
  });

export interface RawFill {
  marketSymbol: string;
  signature: string;
  timestamp: string;
  baseLotsDelta: string;
  price: string;
  realizedPnl: string;
  fees: string;
  liquidity?: string;
  instructionType?: string;
}

export const readFills = async (get: Get, authority: string, limit: number) => (await get<{ data: RawFill[] }>(`/v1/trader/${authority}/trades-history?limit=${limit}`)).data;

// orders before this didn't go through the rings builder
const BUILDER_SINCE = Date.UTC(2026, 11, 18, 18);

// fill fees in USD. taker fills of our own orders also paid the rings fee, phoenix's number leaves that out
export function feesOf(f: RawFill, ringsBps: number): number {
  const fee = Number(f.fees);
  if (f.liquidity !== "taker" || !/^Place(Market|Limit)Order/.test(f.instructionType ?? "") || Date.parse(f.timestamp) < BUILDER_SINCE) return fee;
  const delta = Number(f.baseLotsDelta);
  const quote = Math.abs(delta) * Number(f.price) + (delta > 0 ? fee : -fee);
  return fee + Math.floor(quote * ringsBps * 100 + 1e-6) / 1e6;
}

// size and avg price a tx traded. history lags the chain a bit, null if it's not there after `tries` secs
export async function tradedBy(get: Get, authority: string, signature: string, tries: number): Promise<{ size: number; price: number } | null> {
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(1000);
    const rows = (await readFills(get, authority, 20).catch(() => [])).filter((f) => f.signature === signature);
    const size = rows.reduce((a, f) => a + Math.abs(Number(f.baseLotsDelta)), 0);
    if (size > 0) return { size, price: rows.reduce((a, f) => a + Math.abs(Number(f.baseLotsDelta)) * Number(f.price), 0) / size };
  }
  return null;
}
