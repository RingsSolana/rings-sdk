import type { Api } from "./api.js";
import { SOL } from "./chain.js";
import type { Payer } from "./dex.js";

const WSOL = "So11111111111111111111111111111111111111112";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// What a position costs Rings to open, in SOL: network fees and the rent of its accounts (the rent comes back at close).
const MAX_COSTS = 150_000_000n;
const isSol = (m: string) => m === SOL || m === WSOL;

export type PoolKind = "dlmm" | "pro" | "damm" | "clmm" | "cpmm";

/** A pool a coin trades in, as Rings reads it from the chain. Prices are in the quote coin, per whole coin. */
export interface Pool {
  address: string;
  kind: PoolKind;
  quoteMint: string;
  quoteSymbol: string;
  binStep: number | null;
  tickSpacing: number | null;
  price: number;
  tokenReserve: number;
  quoteReserve: number;
  tokenFirst: boolean;
  decToken: number;
  decQuote: number;
  activeId: number | null;
  feePct?: number | null;
  tvlUsd?: number | null;
  [field: string]: unknown;
}

export interface Position {
  id: string;
  kind: string;
  poolKind: PoolKind;
  /** quoted, paid, funded, then open; closing, then done once everything is back in the private balance. */
  state: string;
  outcome: string | null;
  pool: string;
  mint: string;
  quoteMint: string;
  bins: number[] | null;
  tokenIn: string;
  quoteIn: string;
  /** A fee claim under way; null when there is none. */
  claimState: string | null;
  [field: string]: unknown;
}

export interface AddInput {
  pool: Pool;
  /** The coin of the pair (not the quote coin). */
  mint: string;
  tokenIn?: bigint;
  quoteIn?: bigint;
  /** DLMM, DLMM Pro and Raydium CLMM: the price range, in quote coin per whole coin. */
  range?: [number, number];
  /** DLMM and DLMM Pro: how the liquidity spreads over the range. */
  shape?: "spot" | "curve" | "bidask";
  /** DAMM v2 and CPMM: pay in the quote coin only, half swapped into the coin first. */
  zap?: boolean;
}

/** The bin (DLMM) or tick on the pool's spacing (DLMM Pro, Raydium CLMM) that a price falls in. */
export function binOf(pool: Pool, price: number): number {
  const ticks = pool.kind === "pro" || pool.kind === "clmm";
  const step = ticks ? Math.max(1, pool.tickSpacing ?? 1) : 1;
  const base = Math.log(ticks ? 1.0001 : 1 + (pool.binStep ?? 0) / 10_000);
  const raw = pool.tokenFirst ? Math.log(price / 10 ** (pool.decToken - pool.decQuote)) / base : -Math.log(price * 10 ** (pool.decQuote - pool.decToken)) / base;
  return Math.round(raw / step) * step;
}

export class Liquidity {
  constructor(
    private readonly api: Api,
    private readonly payer: Payer,
  ) {}

  /** The pools a coin trades in on Meteora and Raydium. */
  async pools(mint: string): Promise<Pool[]> {
    return (await this.api.get<{ pools?: Pool[] }>(`/api/dex/coin?mint=${mint}&part=facts`)).pools ?? [];
  }

  /** Adds liquidity to a pool, paid privately; waits until the position is open. Rings holds it for this account. */
  async add(input: AddInput, opts: { timeoutMs?: number } = {}): Promise<Position> {
    const { pool } = input;
    const tokenIn = input.tokenIn ?? 0n;
    const quoteIn = input.quoteIn ?? 0n;
    const ranged = pool.kind === "dlmm" || pool.kind === "pro" || pool.kind === "clmm";
    if (ranged && !input.range) throw new Error(`A ${pool.kind} position needs a price range.`);
    const bins = ranged ? [binOf(pool, input.range![0]), binOf(pool, input.range![1])].sort((a, b) => a - b) : [];
    const made = await this.api.post<{ id: string; payTo: string; payments: { mint: string; amount: string }[] }>("/api/dex/lp", {
      kind: "position",
      poolKind: pool.kind,
      pool: pool.address,
      mint: input.mint,
      strategy: pool.kind === "dlmm" || pool.kind === "pro" ? (input.shape ?? "spot") : undefined,
      bins,
      tokenIn,
      quoteIn,
      zapIn: input.zap === true,
      deliverTo: this.payer.address,
    });
    // The coin and the quote coin exactly as asked, and SOL for the costs.
    const total = new Map<string, bigint>();
    for (const p of made.payments) total.set(p.mint, (total.get(p.mint) ?? 0n) + BigInt(p.amount));
    const quoteSol = isSol(pool.quoteMint);
    const costs = (total.get(SOL) ?? 0n) - (quoteSol ? quoteIn : 0n);
    const coinOk = (total.get(input.mint) ?? 0n) === tokenIn && (quoteSol || (total.get(pool.quoteMint) ?? 0n) === quoteIn);
    const others = [...total.keys()].filter((m) => m !== SOL && m !== input.mint && m !== pool.quoteMint);
    if (!coinOk || others.length || costs < 0n || costs > MAX_COSTS) throw new Error("Rings asked for an unexpected payment. Nothing was paid.");
    const paid = await this.payAll(made.payTo, made.payments);
    await this.tell(`/api/dex/lp/${made.id}`, "paid", paid);
    return this.wait(made.id, (p) => ["open", "done", "failed"].includes(p.state), opts.timeoutMs);
  }

  /** This account's positions, and any asked for by id. */
  async positions(ids: string[] = []): Promise<Position[]> {
    return (await this.api.get<{ items: Position[] }>(`/api/dex/lp${ids.length ? `?ids=${ids.join(",")}` : ""}`)).items;
  }

  status(id: string): Promise<Position> {
    return this.api.get<Position>(`/api/dex/lp/${id}`);
  }

  /** Closes a position: what it holds, fees included, comes back to the private balance. */
  async close(id: string, opts: { timeoutMs?: number } = {}): Promise<Position> {
    await this.api.post(`/api/dex/lp/${id}`, { action: "close" });
    return this.wait(id, (p) => ["done", "failed"].includes(p.state), opts.timeoutMs);
  }

  /** Takes a position's fees into the private balance and leaves it open. Rings first says what the claim costs. */
  async claim(id: string, opts: { timeoutMs?: number } = {}): Promise<Position> {
    const asked = await this.api.post<{ payTo: string; payments: { mint: string; amount: string }[] }>(`/api/dex/lp/${id}`, { action: "claim" });
    const sol = asked.payments.reduce((t, p) => t + (p.mint === SOL ? BigInt(p.amount) : 0n), 0n);
    if (asked.payments.some((p) => p.mint !== SOL) || sol > MAX_COSTS) throw new Error("Rings asked for an unexpected payment. Nothing was paid.");
    const paid = await this.payAll(asked.payTo, asked.payments);
    await this.tell(`/api/dex/lp/${id}`, "claimpaid", paid);
    return this.wait(id, (p) => p.claimState === null, opts.timeoutMs);
  }

  // Every coin is checked and merged first, then SOL is paid first: a failed coin payment strands only the small SOL part.
  private async payAll(payTo: string, payments: { mint: string; amount: string }[]) {
    const want = new Map<string, bigint>();
    for (const p of payments) want.set(p.mint, (want.get(p.mint) ?? 0n) + BigInt(p.amount));
    for (const [mint, amount] of want) {
      const have = await this.payer.holds(mint);
      if (have < amount) throw new Error(`The private balance holds ${have} of ${mint}, the payment needs ${amount}. Nothing was paid.`);
    }
    await this.payer.ready(want);
    const paid: { signature: string; slot: string }[] = [];
    for (const p of [...payments].sort((a, b) => Number(b.mint === SOL) - Number(a.mint === SOL))) {
      const sent = await this.payer.pay(payTo, p.mint, BigInt(p.amount));
      paid.push({ signature: sent.signature, slot: String(sent.slot) });
    }
    return paid;
  }

  // Rings answers 409 until its node has seen the payments.
  private async tell(path: string, action: string, payments: { signature: string; slot: string }[]) {
    for (let i = 1; ; i++) {
      try {
        return await this.api.post(path, { action, payments });
      } catch (e) {
        if ((e as { status?: number }).status !== 409 || i >= 30) throw e;
        await sleep(1500);
      }
    }
  }

  private async wait(id: string, done: (p: Position) => boolean, timeoutMs = 600_000): Promise<Position> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const p = await this.status(id);
      if (done(p) || Date.now() > end) return p;
      await sleep(4000);
    }
  }
}
