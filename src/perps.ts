import { secp256k1 } from "@noble/curves/secp256k1";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";
import { keccak_256 as keccak } from "@noble/hashes/sha3";
import { bytesToHex, concatBytes, hexToBytes, randomBytes } from "@noble/hashes/utils";
import type { Api } from "./api.js";
import { type BridgeQuote, payOut, quoteOf, type OutMade } from "./bridge.js";
import type { Network } from "./chain.js";
import { utf8 } from "./codec.js";
import type { Payer } from "./dex.js";

// Never change a byte: the DEX opens the same perps key from the wallet's signature of this text.
export const PERPS_KEY_MESSAGE =
  "Rings perps key v1\n\nSign to open your own Hyperliquid trading key in this browser. It costs nothing and sends nothing.\n\nOnly sign this on Rings.";

// Each network's pool account follows from the perps key and this salt.
const SALT: Record<number, string> = { 999: "rings/perps-pool/mainnet/v1", 998: "rings/perps-pool/testnet/v1" };
// The mainnet pool and USDC's signing domain on HyperEVM: nothing is signed for any other.
const MAINNET_POOL = "0x1443C50277414F3edB2eC4C4632750beB36F4eCa";
const MAINNET_USDC_DOMAIN = "0x70a72998ad787d1a9152a8f88ccfe0766b1cb293b6b4011b34523035da10b0a3";
const HYPEREVM_USDC = "0xb88339CB7199b77E23DB6E890353E22632Ba630f";
// The contract's cap on a cancel fee.
const MAX_CANCEL_FEE = 1_000_000n;
// Rings refuses deadlines past 30 days; an hour less covers clock drift.
const LONGEST = 30 * 86_400 - 3600;
const LIVE = ["waiting", "committed", "queued"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const micro = (v: number) => BigInt(Math.round(v * 1e6));
const usdc = (v: bigint) => (Number(v) / 1e6).toFixed(2);

export interface PerpsMarket {
  id: number;
  coin: string;
  /** Sizes go in steps of 10^-szDecimals coins. */
  szDecimals: number;
  maxLeverage: number;
  /** Only orders that shrink a position, for now. */
  closeOnly: boolean;
}

export interface PerpsInfo {
  /** HyperEVM: 999, or 998 for testnet. */
  chainId: number;
  pool: string;
  paused: boolean;
  /** Rings' fee on each fill, in millionths of its value. */
  feePpm: number;
  /** USDC, 6 decimals. */
  minDeposit: bigint;
  maxCollateral: bigint;
  minOrder: bigint;
  cancelFee: bigint;
  markets: PerpsMarket[];
}

export interface PerpsOrderInput {
  coin: string;
  /** buy opens or adds to a long, or shrinks a short. */
  side: "buy" | "sell";
  /** In coins. */
  size: number;
  /** "limit" waits at Rings for its price. An order with a trigger always waits. */
  kind?: "market" | "limit";
  /** A limit order's price, or the worst a market order may fill at (by default the mid moved by `slippage`). */
  price?: number;
  /** 0.05 by default. */
  slippage?: number;
  /** Sends the order once the price reaches this. A trigger order without a price fills up to 10% past it. */
  trigger?: number;
  /** Whether the trigger fires at or above its price; by default, on the side it is now. */
  triggerAbove?: boolean;
  reduceOnly?: boolean;
  /** Seconds a waiting order lasts: 30 days at most, the default. A market order lasts a minute. */
  life?: number;
}

export interface PerpsOrder {
  /** The account and the order's nonce. */
  id: string;
  coin: string;
  side: "buy" | "sell";
  kind: "market" | "limit";
  /** waiting, committed (in a batch on HyperEVM), then filled; or rejected, expired, cancelled. */
  state: string;
  reason: string | null;
  size: number;
  price: number;
  trigger: number | null;
  reduceOnly: boolean;
  /** fee and pnl in USDC, 6 decimals. */
  fill: { size: number; price: number; fee: bigint; pnl: bigint; tx: string } | null;
  createdAt: number;
  updatedAt: number;
}

export interface PerpsAction {
  id: string;
  kind: "deposit" | "withdraw" | "cancel";
  /** queued, then done or failed. */
  state: string;
  error: string | null;
  amount: bigint | null;
  tx: string | null;
  /** A mainnet withdrawal's way back to the private balance: follow it with `bridge.inStatus`. */
  bridge: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PerpsPosition {
  coin: string;
  /** In coins, below 0 when short. */
  size: number;
  entryPrice: number;
  markPrice: number;
  /** USDC, 6 decimals. */
  pnl: bigint;
  funding: bigint;
}

export interface PerpsAccount {
  /** The account's address on HyperEVM. */
  address: string;
  /** USDC, 6 decimals: what's in the pool, its value with open pnl, the margin positions take to open and to stay open, and their size. */
  collateral: bigint;
  equity: bigint;
  margin: bigint;
  maintenance: bigint;
  notional: bigint;
  /** USDC on the address and not in the pool yet. */
  onAddress: bigint;
  positions: PerpsPosition[];
  orders: PerpsOrder[];
  actions: PerpsAction[];
}

interface Pool {
  on: true;
  chainId: number;
  pool: string;
  usdcDomain: string;
  flags: { paused: boolean; shutdown: boolean };
  params: { feePpm: number; minDeposit: string; maxAccountCollateral: string };
  minOrderUsd: string;
  cancelFee: string;
  markets: PerpsMarket[];
}

interface RawOrder {
  id: string;
  kind: "market" | "limit";
  state: string;
  reason: string | null;
  order: Record<string, string | number | boolean>;
  fill: { lots: string; px: string; fee: string; realized: string; tx: string } | null;
  createdAt: number;
  updatedAt: number;
}

interface RawAccount {
  collateral: string;
  equity: string;
  im: string;
  mm: string;
  ntl: string;
  onAddress: string;
  positions: { market: number; lots: string; basis: string; markPx: string; upnl: string; fundingOwed: string }[];
  orders: RawOrder[] | null;
  actions: (Omit<PerpsAction, "amount" | "bridge"> & { amount: string | null; ref: string | null })[] | null;
}

// ---- keys and signatures

function derive(ikm: Uint8Array, salt: string, info: string): Uint8Array {
  for (let i = 0; ; i++) {
    const k = hkdf(sha256, ikm, utf8(salt), utf8(info + i), 32);
    if (secp256k1.utils.isValidPrivateKey(k)) return k;
  }
}

/** The perps key, from the wallet's signature of PERPS_KEY_MESSAGE. */
export const perpsKey = (signature: Uint8Array) => derive(signature, "rings/perps-key/v1", "hyperliquid/");

/** The pool account's key on one network. */
export function poolKey(perps: Uint8Array, chainId: number): Uint8Array {
  const salt = SALT[chainId];
  if (!salt) throw new Error(`No perps pool on chain ${chainId}.`);
  return derive(perps, salt, "account/0/");
}

export function addressOf(key: Uint8Array): string {
  const a = bytesToHex(keccak(secp256k1.getPublicKey(key, false).slice(1)).slice(-20));
  const h = bytesToHex(keccak(utf8(a)));
  return "0x" + [...a].map((c, i) => (parseInt(h[i]!, 16) >= 8 ? c.toUpperCase() : c)).join("");
}

// 65 bytes, r || s || v with v 27 or 28 and a low s: what the pool's ECDSA.recover takes.
export function sign(key: Uint8Array, digest: Uint8Array): string {
  const s = secp256k1.sign(digest, key, { lowS: true });
  return `0x${s.r.toString(16).padStart(64, "0")}${s.s.toString(16).padStart(64, "0")}${(27 + s.recovery).toString(16)}`;
}

// abi.encode of static values: bytes32 as is, addresses and numbers padded to 32 bytes.
const abi = (...xs: (Uint8Array | string | bigint | number | boolean)[]) =>
  concatBytes(...xs.map((x) => (x instanceof Uint8Array ? x : hexToBytes((typeof x === "string" ? x.slice(2) : BigInt(x).toString(16)).padStart(64, "0")))));
const typeHash = (s: string) => keccak(utf8(s));
const eip712 = (domain: Uint8Array, struct: Uint8Array) => keccak(concatBytes(new Uint8Array([0x19, 0x01]), domain, keccak(struct)));

const DOMAIN = typeHash("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
const ORDER = typeHash("Order(address account,uint32 market,bool isBuy,bool reduceOnly,uint64 lots,uint64 limitPx,uint64 triggerPx,bool triggerAbove,uint64 nonce,uint64 deadline)");
const CANCEL = typeHash("Cancel(address account,uint256 word,uint256 mask,uint64 fee,uint64 deadline)");
const WITHDRAW = typeHash("Withdraw(address account,uint64 amount,address to,uint64 nonce,uint64 deadline)");
const VIEW = typeHash("View(address account,uint64 expiry)");
const RECEIVE = typeHash("ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)");

type Domain = { chainId: number; pool: string };
export type SignedOrder = { account: string; market: number; isBuy: boolean; reduceOnly: boolean; lots: bigint; limitPx: bigint; triggerPx: bigint; triggerAbove: boolean; nonce: bigint; deadline: bigint };
export type Cancel = { account: string; word: bigint; mask: bigint; fee: bigint; deadline: bigint };
export type Withdraw = { account: string; amount: bigint; to: string; nonce: bigint; deadline: bigint };
export type Deposit = { account: string; salt: string; from: string; amount: bigint; validAfter: bigint; validBefore: bigint };

const typed = (p: Domain, ...struct: Parameters<typeof abi>) => eip712(keccak(abi(DOMAIN, typeHash("Rings Pool"), typeHash("1"), p.chainId, p.pool)), abi(...struct));

/** What the pool account signs, as the pool contract and Rings check it. */
export const digests = {
  order: (p: Domain, o: SignedOrder) => typed(p, ORDER, o.account, o.market, o.isBuy, o.reduceOnly, o.lots, o.limitPx, o.triggerPx, o.triggerAbove, o.nonce, o.deadline),
  cancel: (p: Domain, c: Cancel) => typed(p, CANCEL, c.account, c.word, c.mask, c.fee, c.deadline),
  withdraw: (p: Domain, w: Withdraw) => typed(p, WITHDRAW, w.account, w.amount, w.to, w.nonce, w.deadline),
  // Off chain only: lets Rings show the account its own orders.
  view: (p: Domain, account: string, expiry: bigint) => typed(p, VIEW, account, expiry),
  // A gasless USDC transfer from the address into the pool, under USDC's own domain; the nonce ties it to the account.
  deposit: (p: Domain & { usdcDomain: string }, d: Deposit) =>
    eip712(hexToBytes(p.usdcDomain.slice(2)), abi(RECEIVE, d.from, p.pool, d.amount, d.validAfter, d.validBefore, keccak(abi(typeHash("rings.pool.deposit"), d.account, d.salt)))),
};

/**
 * Perpetuals through the Rings pool on HyperEVM, which trades on Hyperliquid from one shared account. The pool account
 * is the one the wallet has on the DEX.
 */
export class Perps {
  private cached?: { at: number; pool: Pool };
  private own?: { chainId: number; key: Uint8Array; address: string };
  private viewing?: { pool: string; header: string; until: number };

  constructor(
    private readonly api: Api,
    private readonly network: Network,
    private readonly payer: Payer,
    private readonly perps: Uint8Array,
  ) {}

  /** The pool's limits and markets, or null while Rings has perps switched off. */
  async info(): Promise<PerpsInfo | null> {
    const p = await this.load(true);
    if (!p) return null;
    return {
      chainId: p.chainId,
      pool: p.pool,
      paused: p.flags.paused || p.flags.shutdown,
      feePpm: p.params.feePpm,
      minDeposit: BigInt(p.params.minDeposit),
      maxCollateral: BigInt(p.params.maxAccountCollateral),
      minOrder: BigInt(p.minOrderUsd),
      cancelFee: BigInt(p.cancelFee),
      markets: p.markets.map((m) => ({ id: m.id, coin: m.coin, szDecimals: m.szDecimals, maxLeverage: m.maxLeverage, closeOnly: m.closeOnly })),
    };
  }

  /** The pool account's address on HyperEVM. */
  async address(): Promise<string> {
    return this.key(await this.on()).address;
  }

  /** Hyperliquid's mid price for a market. */
  async price(coin: string): Promise<number> {
    const p = await this.on();
    const res = await fetch(`https://api.hyperliquid${p.chainId === 999 ? "" : "-testnet"}.xyz/info`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "allMids" }),
    });
    const px = res.ok ? Number(((await res.json()) as Record<string, string>)[coin]) : 0;
    if (!(px > 0)) throw new Error(`No price for ${coin} on Hyperliquid right now.`);
    return px;
  }

  async account(): Promise<PerpsAccount> {
    const p = await this.on();
    const { key, address } = this.key(p);
    const a = await this.api.get<RawAccount>(`/api/dex/perps/pool/account?a=${address}`, { "x-pool-view": this.view(p, key, address) });
    if (!a.orders || !a.actions) throw new Error("Rings didn't take the account's view signature.");
    const market = (id: number) => p.markets.find((m) => m.id === id);
    return {
      address,
      collateral: BigInt(a.collateral),
      equity: BigInt(a.equity),
      margin: BigInt(a.im),
      maintenance: BigInt(a.mm),
      notional: BigInt(a.ntl),
      onAddress: BigInt(a.onAddress),
      positions: a.positions.flatMap((x) => {
        const m = market(x.market);
        const size = m ? Number(x.lots) / 10 ** m.szDecimals : 0;
        if (!m || !size) return [];
        return [{ coin: m.coin, size, entryPrice: Number(x.basis) / 1e6 / size, markPrice: Number(x.markPx) / 1e6, pnl: BigInt(x.upnl), funding: BigInt(x.fundingOwed) }];
      }),
      orders: a.orders.map((x) => {
        const o = x.order;
        const m = market(Number(o.market));
        const step = 10 ** (m?.szDecimals ?? 0);
        return {
          id: x.id,
          coin: m?.coin ?? String(o.market),
          side: o.isBuy === true ? "buy" : "sell",
          kind: x.kind,
          state: x.state,
          reason: x.reason,
          size: Number(o.lots) / step,
          price: Number(o.limitPx) / 1e6,
          trigger: Number(o.triggerPx) > 0 ? Number(o.triggerPx) / 1e6 : null,
          reduceOnly: o.reduceOnly === true,
          fill: x.fill && { size: Math.abs(Number(x.fill.lots)) / step, price: Number(x.fill.px) / 1e6, fee: BigInt(x.fill.fee), pnl: BigInt(x.fill.realized), tx: x.fill.tx },
          createdAt: x.createdAt,
          updatedAt: x.updatedAt,
        };
      }),
      actions: a.actions.map(({ ref, amount, ...x }) => ({ ...x, amount: amount === null ? null : BigInt(amount), bridge: ref })),
    };
  }

  /** Signs and sends an order. A market order comes back filled or refused, or still under way after 3 minutes; the others come back waiting. */
  async order(o: PerpsOrderInput): Promise<PerpsOrder> {
    const p = await this.on();
    const m = p.markets.find((x) => x.coin === o.coin);
    if (!m) throw new Error(`The pool has no ${o.coin} market.`);
    const buy = o.side === "buy";
    const waits = o.kind === "limit" || o.trigger !== undefined;
    let price = o.price;
    if (price === undefined) {
      if (o.kind === "limit") throw new Error("A limit order needs a price.");
      const slip = o.trigger !== undefined ? 0.1 : (o.slippage ?? 0.05);
      price = (o.trigger ?? (await this.price(o.coin))) * (buy ? 1 + slip : 1 - slip);
    }
    const { key, address } = this.key(p);
    const order: SignedOrder = {
      account: address,
      market: m.id,
      isBuy: buy,
      reduceOnly: o.reduceOnly ?? false,
      lots: BigInt(Math.round(o.size * 10 ** m.szDecimals)),
      limitPx: micro(price),
      triggerPx: o.trigger === undefined ? 0n : micro(o.trigger),
      triggerAbove: o.trigger === undefined ? false : (o.triggerAbove ?? o.trigger > (await this.price(o.coin))),
      // milliseconds, and a random tail for two orders in the same one
      nonce: BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)),
      deadline: BigInt(now() + Math.min(o.life ?? (waits ? LONGEST : 60), LONGEST)),
    };
    if (order.lots <= 0n) throw new Error(`The size is under the ${o.coin} market's smallest step.`);
    const { id } = await this.api.post<{ id: string }>("/api/dex/perps/pool/orders", { kind: waits ? "limit" : "market", order, sig: sign(key, digests.order(p, order)) });
    return (await this.wait(id, waits ? 0 : 180_000)) as PerpsOrder;
  }

  /** Closes a whole position at the market, then cancels what still waits to shrink it. */
  async close(coin: string, opts: { slippage?: number } = {}): Promise<PerpsOrder> {
    const pos = (await this.account()).positions.find((x) => x.coin === coin);
    if (!pos) throw new Error(`No ${coin} position to close.`);
    const buy = pos.size < 0;
    const slip = opts.slippage ?? 0.05;
    const done = await this.order({ coin, side: buy ? "buy" : "sell", size: Math.abs(pos.size), reduceOnly: true, price: pos.markPrice * (buy ? 1 + slip : 1 - slip) });
    if (done.state !== "filled") return done;
    // Rings drops them itself as a rule; one left over would meet the next position in this market
    for (const o of (await this.account()).orders) {
      if (o.coin !== coin || !o.reduceOnly || o.state !== "waiting") continue;
      await this.cancel(o.id).catch((e: Error) => {
        if (e.message !== "order ended" && e.message !== "NonceUsed") throw new Error(`Closed, but order ${o.id} on it couldn't be cancelled: ${e.message}`);
      });
    }
    return done;
  }

  /** Cancels a waiting order. Rings sends the cancel on HyperEVM; its fee comes out of the account. Returns the cancel's id. */
  async cancel(id: string): Promise<string> {
    const p = await this.on();
    const { key, address } = this.key(p);
    const [owner, n] = id.split(":");
    if (!owner || !same(owner, address) || !/^\d+$/.test(n ?? "")) throw new Error(`${id} isn't an order of this account.`);
    const fee = BigInt(p.cancelFee);
    if (fee < 0n || fee > MAX_CANCEL_FEE) throw new Error("The pool asks an unusual cancel fee. Nothing was signed.");
    const nonce = BigInt(n!);
    const c: Cancel = { account: address, word: nonce >> 8n, mask: 1n << (nonce & 255n), fee, deadline: BigInt(now() + 600) };
    try {
      return (await this.api.post<{ id: string }>("/api/dex/perps/pool/cancel", { c, sig: sign(key, digests.cancel(p, c)) })).id;
    } catch (e) {
      // the next try reads and signs the new fee
      if ((e as Error).message === "cancel fee changed") this.cached = undefined;
      throw e;
    }
  }

  /** What funding the account with `amount` of the coin would land on its address. */
  async quoteFund(coin: "SOL" | "USDC", amount: bigint): Promise<BridgeQuote> {
    const to = await this.address();
    return quoteOf(await this.api.post("/api/dex/bridge/out/quote", { coin, amount, toChain: 999, toToken: HYPEREVM_USDC, toAddress: to, slippageBps: 50, pool: true }));
  }

  /**
   * Funds the account from the private balance (mainnet): a bridge-out of `amount` to the account's address, then a
   * deposit it signs, which Rings sends once the USDC lands. Without a deposit, `error` says why and the USDC waits on
   * the address for deposit(). Follow the bridge with `bridge.outStatus`.
   */
  async fund(coin: "SOL" | "USDC", amount: bigint): Promise<{ bridge: string; deposit: string | null; error?: string }> {
    const p = await this.on();
    const { address } = this.key(p);
    const { room } = this.room(await this.account(), p);
    const made = await this.api.post<OutMade & { quote: { toAmount: string; toAmountMin: string } }>("/api/dex/perps/pool/fund", {
      coin,
      amount,
      account: address,
      slippageBps: 50,
      deliverTo: this.payer.address,
    });
    if (BigInt(made.quote.toAmount) > room) throw new Error(`The account can take ${usdc(room)} USDC more. Nothing was paid.`);
    await payOut(this.api, this.network, this.payer, made, coin, amount);
    try {
      // what already waits on the address goes in with it, up to the account's cap
      const r = this.room(await this.account(), p);
      const want = r.there + BigInt(made.quote.toAmountMin);
      return { bridge: made.id, deposit: await this.deposit(want < r.room ? want : r.room) };
    } catch (e) {
      return { bridge: made.id, deposit: null, error: (e as Error).message };
    }
  }

  /** Moves USDC from the account's address into the pool, all that fits by default. Returns the deposit's id. */
  async deposit(amount?: bigint): Promise<string> {
    const p = await this.on();
    const { key, address } = this.key(p);
    if (amount === undefined) {
      const { room, there } = this.room(await this.account(), p);
      amount = there < room ? there : room;
    }
    if (amount < BigInt(p.params.minDeposit)) throw new Error(`A deposit is at least ${usdc(BigInt(p.params.minDeposit))} USDC, this one ${usdc(amount)}.`);
    const d: Deposit = { account: address, salt: "0x" + bytesToHex(randomBytes(32)), from: address, amount, validAfter: 0n, validBefore: BigInt(now() + 7200) };
    return (await this.api.post<{ id: string }>("/api/dex/perps/pool/deposit", { d: { ...d, sig: sign(key, digests.deposit(p, d)) } })).id;
  }

  /** What withdrawing `amount` USDC would bring back to the private balance. */
  async quoteWithdraw(amount: bigint): Promise<{ out: bigint; min: bigint; feesUsd: number; seconds: number }> {
    const q = await this.api.post<{ out: string; min: string; feesUsd: number; seconds: number }>("/api/dex/perps/pool/withdraw", { quote: true, amount, account: await this.address() });
    return { out: BigInt(q.out), min: BigInt(q.min), feesUsd: q.feesUsd, seconds: q.seconds };
  }

  /**
   * Sends USDC out of the pool: on mainnet back to the private balance through a bridge (follow it with
   * `bridge.inStatus`), on testnet to the account's address. Returns the withdrawal's id.
   */
  async withdraw(amount: bigint): Promise<{ id: string; bridge: string | null }> {
    const p = await this.on();
    const { key, address } = this.key(p);
    const prep = await this.api.post<{ bridge: string | null; to: string }>("/api/dex/perps/pool/withdraw", { prepare: true, amount, account: address, deliverTo: this.payer.address });
    const ok = p.chainId === 999 ? !!prep.bridge && !same(prep.to, address) : same(prep.to, address);
    if (!ok) throw new Error("Rings answered without a way back. Nothing was moved.");
    const w: Withdraw = { account: address, amount, to: prep.to, nonce: BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)), deadline: BigInt(now() + 600) };
    const made = await this.api.post<{ id: string }>("/api/dex/perps/pool/withdraw", { w, sig: sign(key, digests.withdraw(p, w)), bridge: prep.bridge });
    return { id: made.id, bridge: prep.bridge };
  }

  /** Reads the account until an order or a deposit, withdrawal or cancel has ended, or the time is up. */
  async wait(id: string, timeoutMs = 600_000): Promise<PerpsOrder | PerpsAction> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      // a read failing now and then doesn't end the wait
      const a = await this.account().catch((e: Error) => {
        if (Date.now() >= end) throw e;
        return null;
      });
      const x = a && (a.orders.find((o) => o.id === id) ?? a.actions.find((o) => o.id === id));
      if (x && (!LIVE.includes(x.state) || Date.now() >= end)) return x;
      if (a && !x && Date.now() >= end) throw new Error(`Rings shows nothing for ${id}.`);
      await sleep(1500);
    }
  }

  private async load(fresh = false): Promise<Pool | null> {
    if (!fresh && this.cached && Date.now() - this.cached.at < 60_000) return this.cached.pool;
    const p = await this.api.get<Pool | { on: false }>("/api/dex/perps/pool");
    if (!p.on) return null;
    if (p.chainId === 999 && (!same(p.pool, MAINNET_POOL) || !same(p.usdcDomain, MAINNET_USDC_DOMAIN))) throw new Error("Rings named a perps pool this SDK doesn't know. Nothing was signed.");
    this.cached = { at: Date.now(), pool: p };
    return p;
  }

  private async on(): Promise<Pool> {
    const p = await this.load();
    if (!p) throw new Error("Perps are switched off on this Rings right now.");
    return p;
  }

  private key(p: Pool) {
    if (this.own?.chainId !== p.chainId) {
      const key = poolKey(this.perps, p.chainId);
      this.own = { chainId: p.chainId, key, address: addressOf(key) };
    }
    return this.own;
  }

  // Signed for 3 hours, used for one.
  private view(p: Pool, key: Uint8Array, address: string): string {
    if (this.viewing?.pool === p.pool && this.viewing.until > Date.now()) return this.viewing.header;
    const expiry = BigInt(now() + 3 * 3600);
    const header = `${expiry}.${sign(key, digests.view(p, address, expiry))}`;
    this.viewing = { pool: p.pool, header, until: Date.now() + 3600_000 };
    return header;
  }

  // What deposits may still add before the account's cap, and the USDC on the address no waiting deposit claims.
  private room(a: PerpsAccount, p: Pool) {
    const queued = a.actions.filter((x) => x.kind === "deposit" && x.state === "queued").reduce((t, x) => t + (x.amount ?? 0n), 0n);
    const room = BigInt(p.params.maxAccountCollateral) - a.collateral - queued;
    const there = a.onAddress - queued;
    return { room: room > 0n ? room : 0n, there: there > 0n ? there : 0n };
  }
}
