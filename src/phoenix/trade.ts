// phoenix ixs signed by the perps key. subaccount 0 is cross, an isolated position gets its own (1-100), funded
// from cross when it opens and swept back when it closes
import {
  MarginType,
  Side,
  baseUnitsToBaseLotsWithMarketParams,
  buildCancelConditionalOrder,
  buildCreateAssociatedTokenAccountIdempotent,
  buildTakeProfitStopLossTriggerOrders,
  createPhoenixClient,
  createPhoenixIxClient,
  createPhoenixPdaClient,
  decodeConditionalOrderCollection,
  decodeTrader,
  estimateOrderComputeUnitLimit,
  getPhoenixConditionalOrdersAddress,
  orderPriceUsdToTicksWithMarketParams,
  priceUsdToTicksWithMarketParams,
  type PhoenixClient,
} from "@ellipsis-labs/rise";
import { address, getAddressEncoder, getProgramDerivedAddress, type Address, type Instruction } from "@solana/kit";
import { fromB64 } from "../codec.js";
import { errorCode } from "./errors.js";
import { compileSigned, confirm, latestLifetime, sendIxs, type Rpc } from "./send.js";

const FLIGHT = address("F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W");
const PHOENIX = address("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
// micro-lamports per CU
const PRIORITY = 20_000n;
// rent of an isolated subaccount, and of the account holding a subaccount's tp/sl
const CHILD_RENT = 1_200_000n;
const EXITS_RENT = 10_000_000n;

export interface Trader {
  client: PhoenixClient;
  rpc: Rpc;
  seed: Uint8Array;
  authority: Address;
}

// rise client with orders routed through the rings builder on flight. bps 0 leaves the builder out
export function makeClient(rpcUrl: string, apiUrl: string, builder: string, bps: number): PhoenixClient {
  return createPhoenixClient({
    apiUrl,
    rpcUrl,
    ws: false,
    exchangeMetadata: { rpc: { pollIntervalMs: 0 } },
    ...(bps > 0 ? { flight: { builderAuthority: builder, builderPdaIndex: 0, builderSubaccountIndex: 0 } } : {}),
  } as never);
}

// builder fee in bps from chain, 0 if not active
export async function builderFee(rpc: Rpc, builder: string): Promise<number> {
  const enc = getAddressEncoder();
  const [state] = await getProgramDerivedAddress({ programAddress: FLIGHT, seeds: [enc.encode(PHOENIX), enc.encode(address(builder)), "builder_state"] });
  const { value } = await rpc<{ value: { owner: string; data: [string, string] } | null }>("getAccountInfo", [state, { encoding: "base64", commitment: "confirmed" }]);
  if (value?.owner !== FLIGHT) return 0;
  // 8 bytes of discriminant, authority, trader, status (bit 0: active), fee
  const data = fromB64(value.data[0]);
  if (data.length < 88) return 0;
  const v = new DataView(data.buffer, data.byteOffset);
  return (v.getBigUint64(72, true) & 1n) === 1n ? Number(v.getBigUint64(80, true)) : 0;
}

let pdas: ReturnType<typeof createPhoenixPdaClient> | undefined;
// the key's USDC account, its phoenix account and the cross tp/sl account
export async function keyAccounts(authority: string, mint: string): Promise<{ token: Address; trader: Address; exits: Address }> {
  pdas ??= createPhoenixPdaClient();
  const program = pdas.getProgramAddress();
  const trader = await pdas.getTraderAddress({ authority: authority as never, traderPdaIndex: 0, subaccountIndex: 0, phoenixProgramAddress: program });
  const token = await pdas.getTraderTokenAccountAddress({ authority: authority as never, mint: mint as never });
  const exits = await getPhoenixConditionalOrdersAddress({ traderAccount: trader, phoenixProgramAddress: program });
  return { token: token as Address, trader: trader as Address, exits: exits as Address };
}

interface Params {
  tickSize: bigint;
  baseLotsDecimals: number;
  assetId: number;
}
const auth = (t: Trader) => t.authority as never;
// rise takes plain decimals, no exponent
const plain = (n: number, dp = 12) => {
  const s = n.toFixed(dp);
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
};

async function paramsOf(t: Trader, coin: string): Promise<Params> {
  await t.client.exchange.ready();
  const m = t.client.exchange.market(coin);
  if (!m) throw new Error(`Phoenix has no ${coin} market.`);
  return { tickSize: BigInt(m.tickSize), baseLotsDecimals: m.baseLotsDecimals, assetId: m.assetId };
}
const lotsOf = (size: number, p: Params) => BigInt(baseUnitsToBaseLotsWithMarketParams(plain(size, p.baseLotsDecimals), p));
const triggerTicks = (usd: number, p: Params) => priceUsdToTicksWithMarketParams(plain(usd), p, "nearest");
const orderTicks = (usd: number, p: Params, side: Side) => orderPriceUsdToTicksWithMarketParams(plain(usd), p, side);

async function subaccount(t: Trader, sub: number): Promise<Address> {
  return (await t.client.pda.getTraderAddress({ authority: auth(t), traderPdaIndex: 0, subaccountIndex: sub, phoenixProgramAddress: t.client.pda.getProgramAddress() })) as Address;
}

async function exitsAccount(t: Trader, sub: number): Promise<{ address: Address; data: Uint8Array | null }> {
  const at = (await getPhoenixConditionalOrdersAddress({ traderAccount: (await subaccount(t, sub)) as never, phoenixProgramAddress: t.client.pda.getProgramAddress() })) as Address;
  const { value } = await t.rpc<{ value: { data: [string, string] } | null }>("getAccountInfo", [at, { encoding: "base64", commitment: "confirmed" }]);
  return { address: at, data: value && fromB64(value.data[0]) };
}

// rent for what the order or its tp/sl still have to open. subs = existing isolated subaccounts, crossExits = cross tp/sl account exists
export async function rentFor(t: () => Promise<Trader>, isolated: boolean, sub: number | null, exits: boolean, subs: number[], crossExits: boolean): Promise<bigint> {
  const child = isolated && (sub === null || !subs.includes(sub));
  const opens = exits && (!isolated ? !crossExits : child || !(await exitsAccount(await t(), sub!)).data);
  return (child ? CHILD_RENT : 0n) + (opens ? EXITS_RENT : 0n);
}

async function send(t: Trader, ixs: readonly unknown[], computeUnits = 400_000): Promise<string> {
  return sendIxs(t.rpc, t.seed, ixs as Instruction[], { computeUnits, microLamports: PRIORITY });
}

async function compute(t: Trader, positions: number, isolated = false): Promise<number> {
  await t.client.exchange.ready();
  const units = estimateOrderComputeUnitLimit({ activeMarketCount: t.client.exchange.snapshot().markets.length, positionCount: positions + 1 });
  // isolated orders also open/fund the subaccount and sweep it after
  return isolated ? Math.min(1_400_000, units + 300_000) : units;
}

export interface Order {
  coin: string;
  isBuy: boolean;
  size: number;
  type: "market" | "limit";
  tif: "gtc" | "post" | "ioc";
  /** limit price, or what a market order's slippage is measured from */
  price: number;
  slippage: number;
  reduceOnly: boolean;
  takeProfit?: number;
  stopLoss?: number;
  isolated: boolean;
  sub: number | null;
  transfer: number;
  /** open positions, more of them need more CU */
  positions: number;
}

const usdcUnits = (usd: number) => BigInt(Math.round(usd * 1e6));

function triggers(p: Params, side: Side, tp?: number, sl?: number) {
  if (tp === undefined && sl === undefined) return null;
  return buildTakeProfitStopLossTriggerOrders({ primarySide: side, takeProfitPrice: tp === undefined ? null : triggerTicks(tp, p), stopLossPrice: sl === undefined ? null : triggerTicks(sl, p) });
}

function placement(o: Order) {
  if (!o.isolated) return { marginType: MarginType.Cross, subaccountIndex: 0 };
  const transferAmount = usdcUnits(o.transfer);
  return {
    marginType: MarginType.Isolated,
    ...(o.sub === null ? {} : { subaccountIndex: o.sub, registerIfMissing: true }),
    ...(transferAmount > 0n ? { transferAmount } : {}),
  };
}

async function exitIxs(t: Trader, coin: string, sub: number, x: NonNullable<ReturnType<typeof triggers>>): Promise<unknown[]> {
  const open = (await exitsAccount(t, sub)).data !== null;
  return [
    ...(open ? [] : [await t.client.ixs.buildCreateConditionalOrdersAccount({ authority: auth(t), traderSubaccountIndex: sub })]),
    await t.client.ixs.buildPlacePositionConditionalOrder({
      authority: auth(t), symbol: coin as never, greaterTriggerOrder: x.greaterTriggerOrder, lessTriggerOrder: x.lessTriggerOrder, sizePercent: 100, traderSubaccountIndex: sub,
    }),
  ];
}

// order ixs, plus tp/sl ixs for an order that fills right away
async function orderIxs(t: Trader, o: Order): Promise<{ ixs: readonly unknown[]; after: unknown[] }> {
  const p = await paramsOf(t, o.coin);
  const side = o.isBuy ? Side.Bid : Side.Ask;
  const common = { authority: auth(t), symbol: o.coin as never, side, numBaseLots: lotsOf(o.size, p) as never, ...placement(o) };
  const x = triggers(p, side, o.takeProfit, o.stopLoss);
  if (o.type === "market" || o.tif === "ioc") {
    const worst = o.type === "market" ? o.price * (o.isBuy ? 1 + o.slippage : 1 - o.slippage) : o.price;
    const flow = await t.client.ixs.buildPlaceMarketOrderFlow({ ...common, priceInTicksLimit: orderTicks(worst, p, side), minBaseLotsToFill: 1n as never, isReduceOnly: o.reduceOnly });
    return { ixs: flow.instructions, after: x ? await exitIxs(t, o.coin, flow.subaccountIndex, x) : [] };
  }
  const limit = { ...common, priceInTicks: orderTicks(o.price, p, side), ...(o.tif === "post" ? { isPostOnly: true } : {}) };
  const flow = x
    ? await t.client.ixs.buildPlaceLimitOrderWithConditionalsFlow({ ...limit, greaterTriggerOrder: x.greaterTriggerOrder, lessTriggerOrder: x.lessTriggerOrder })
    : await t.client.ixs.buildPlaceLimitOrderFlow({ ...limit, isReduceOnly: o.reduceOnly });
  return { ixs: flow.instructions, after: [] };
}

const FEE_SHORT = "20484";
// the rings fee comes out of the account's USDC on top of the margin positions need. an order refused only for that
// (so nothing happened) is sent again without it
async function feeOrNot<R>(t: Trader, run: (t: Trader) => Promise<R>): Promise<R> {
  try {
    return await run(t);
  } catch (e) {
    if (errorCode(e) !== FEE_SHORT) throw e;
    const c = t.client;
    return run({ ...t, client: { ...c, ixs: createPhoenixIxClient({ exchange: c.exchange, pda: c.pda, orderPackets: c.orderPackets, rpc: c.rpc }) } });
  }
}

// exitsFailed: order is in but the tp/sl aren't (isolated ones go in a second tx)
export const placeOrder = (trader: Trader, o: Order): Promise<{ signature: string; exitsFailed?: unknown }> =>
  feeOrNot(trader, async (t) => {
    const { ixs, after } = await orderIxs(t, o);
    const units = await compute(t, o.positions, o.isolated);
    if (!after.length || !o.isolated) return { signature: await send(t, [...ixs, ...after], units) };
    const signature = await send(t, ixs, units);
    try {
      await send(t, after, await compute(t, 1));
      return { signature };
    } catch (exitsFailed) {
      return { signature, exitsFailed };
    }
  });

// book can't fill the order's minimum
const BOOK_SHORT = "24578";

/**
 * Market close of an isolated position, cancels its orders and sweeps the money back to cross. Cancelling everything
 * also drops the tp/sl, so that part only goes with a close that fills in full. Otherwise only what the book takes
 * gets closed and the rest keeps its tp/sl, orders and margin.
 */
export async function closeIsolated(t: Trader, coin: string, sub: number, size: number, isLong: boolean, price: number, slippage: number): Promise<{ signature: string }> {
  const p = await paramsOf(t, coin);
  const side = isLong ? Side.Ask : Side.Bid, lots = lotsOf(size, p) as never;
  try {
    return await feeOrNot(t, async (x) => {
      const flow = await x.client.ixs.buildCloseAndSweepIsolatedSubaccount({
        authority: auth(x),
        subaccountIndex: sub,
        close: { symbol: coin as never, side, numBaseLots: lots, minBaseLotsToFill: lots, priceInTicksLimit: orderTicks(price * (isLong ? 1 - slippage : 1 + slippage), p, side) },
        cancelAllSymbol: coin as never,
      });
      return { signature: await send(x, flow.instructions, await compute(x, 1, true)) };
    });
  } catch (e) {
    if (errorCode(e) !== BOOK_SHORT) throw e;
  }
  return placeOrder(t, { coin, isBuy: !isLong, size, type: "market", tif: "ioc", price, slippage, reduceOnly: true, isolated: true, sub, transfer: 0, positions: 1 });
}

// leftover money in an idle isolated subaccount back to cross
export async function sweep(t: Trader, sub: number): Promise<string> {
  const flow = await t.client.ixs.buildCloseAndSweepIsolatedSubaccount({ authority: auth(t), subaccountIndex: sub });
  return send(t, flow.instructions, 300_000);
}

// cancel a resting order. an isolated subaccount left with nothing open gets swept back to cross
export async function cancelOrder(t: Trader, o: { coin: string; sub: number; ticks: string; seq: string }): Promise<string> {
  const ix = await t.client.ixs.buildCancelOrdersById({ authority: auth(t), symbol: o.coin as never, orders: [{ priceInTicks: o.ticks, orderSequenceNumber: o.seq }] as never, traderSubaccountIndex: o.sub });
  if (o.sub === 0) return send(t, [ix]);
  const flow = await t.client.ixs.buildCloseAndSweepIsolatedSubaccount({ authority: auth(t), subaccountIndex: o.sub, cancelInstructions: [ix as never] });
  return send(t, flow.instructions, 600_000);
}

// tp and sl for the whole position
export async function setExits(t: Trader, coin: string, sub: number, isLong: boolean, positions: number, tp?: number, sl?: number): Promise<string> {
  const x = triggers(await paramsOf(t, coin), isLong ? Side.Bid : Side.Ask, tp, sl);
  return send(t, await exitIxs(t, coin, sub, x!), await compute(t, positions));
}

// one trigger of a slot from chain. own = a limit order's, which it placed itself
export interface Trigger {
  slot: number;
  kind: "tp" | "sl";
  greater: boolean;
  own: boolean;
}

// a subaccount's tp/sl in a market, from chain
export async function readExits(t: Trader, coin: string, sub: number, isLong: boolean): Promise<Trigger[]> {
  const { assetId } = await paramsOf(t, coin);
  const { data } = await exitsAccount(t, sub);
  if (!data) return [];
  return decodeConditionalOrderCollection(data).orders.flatMap((o, slot) => {
    // same as in markets.ts, a resting limit order's tp/sl don't count yet
    if (!o.isActive || o.assetId !== assetId || (o.orderId != null && BigInt(o.fillableSize) === 0n)) return [];
    return ([[true, o.greaterTriggerOrder], [false, o.lessTriggerOrder]] as const)
      .filter(([, trigger]) => trigger.isActive)
      .map(([greater]) => ({ slot, kind: greater === isLong ? ("tp" as const) : ("sl" as const), greater, own: o.orderId != null }));
  });
}

export async function cancelExits(t: Trader, coin: string, sub: number, exits: Trigger[]): Promise<string | null> {
  if (!exits.length) return null;
  const x = t.client.exchange.snapshot().exchange;
  const flow = {
    addresses: {
      phoenixProgramAddress: t.client.pda.getProgramAddress(),
      logAuthorityAddress: await t.client.pda.getLogAuthorityAddress(),
      globalConfigurationAddress: x.globalConfig,
      usdcMintAddress: x.usdcMint,
      emberStateAddress: await t.client.pda.getEmberStateAddress(),
    },
    exchange: t.client.exchange,
    fetchAccount: (a: Address) => t.client.rpc.accounts.fetchAccount(a as never),
  } as never;
  const ixs = [];
  for (const slot of new Set(exits.map((e) => e.slot))) {
    const has = (greater: boolean) => exits.some((e) => e.slot === slot && e.greater === greater);
    ixs.push(await buildCancelConditionalOrder({ authority: auth(t), symbol: coin as never, conditionalOrderIndex: slot, disableFirst: has(true), disableSecond: has(false) }, flow, 0, sub));
  }
  return send(t, ixs);
}

// position size from chain (negative = short). ahead of the api, but what resting orders filled only shows after the
// key's next tx
export async function heldOnChain(t: Trader, coin: string, sub: number): Promise<number> {
  const { assetId, baseLotsDecimals } = await paramsOf(t, coin);
  const { value } = await t.rpc<{ value: { data: [string, string] } | null }>("getAccountInfo", [await subaccount(t, sub), { encoding: "base64", commitment: "confirmed" }]);
  const entry = value && decodeTrader(fromB64(value.data[0])).positions.entries.find((e) => Number(e.key) === assetId);
  return entry ? Number(entry.value.baseLotPosition) / 10 ** baseLotsDecimals : 0;
}

// cancel what a manual close left behind, those never fire and would show up on the next postion
export async function clearExits(t: Trader, coin: string, sub: number): Promise<void> {
  const old = (await readExits(t, coin, sub, true)).filter((x) => !x.own);
  if (old.length && (await heldOnChain(t, coin, sub)) === 0) await cancelExits(t, coin, sub, old);
}

// the key's USDC account, opened with its own SOL
export const openUsdc = async (t: Trader, mint: string) => send(t, [await buildCreateAssociatedTokenAccountIdempotent({ payer: auth(t), owner: auth(t), mint: mint as never })], 60_000);

const ixsOf = (r: unknown) => (Array.isArray(r) ? r : (r as { instructions: unknown[] }).instructions);

export const deposit = async (t: Trader, units: bigint) => send(t, ixsOf(await t.client.ixs.buildDepositIxs({ authority: auth(t), amount: units })));
export const withdraw = async (t: Trader, units: bigint) => send(t, ixsOf(await t.client.ixs.buildWithdrawIxs({ authority: auth(t), amount: units, withFee: true })));

// open the phoenix account: key signs and pays the rent, phoenix co-signs and sends it
export async function register(t: Trader): Promise<void> {
  const who = { traderAuthority: t.authority, txFeePayer: t.authority, maxPositions: 32 } as never;
  const built = (await t.client.api.exchange().buildRegisterIxs(who)) as unknown as { instructions: { programId: string; data: number[]; keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[] }[] };
  const ixs = built.instructions.map((ix) => ({
    programAddress: address(ix.programId),
    accounts: ix.keys.map((k) => ({ address: address(k.pubkey), role: (k.isSigner ? 2 : 0) + (k.isWritable ? 1 : 0) })),
    data: Uint8Array.from(ix.data),
  }));
  const life = await latestLifetime(t.rpc);
  const { wire, signature } = compileSigned(t.seed, life, ixs);
  const sent = await t.client.api.exchange().sendRegisterIxs({ ...(who as object), transaction: wire } as never);
  await confirm(t.rpc, (sent as { signature?: string }).signature || signature, life);
}
