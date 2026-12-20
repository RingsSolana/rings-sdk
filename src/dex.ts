import type { Api } from "./api.js";
import type { Network, Sent } from "./chain.js";
import { SOL } from "./chain.js";

const JUPITER = "https://lite-api.jup.ag/swap/v1/quote";
const WSOL = "So11111111111111111111111111111111111111112";
const DONE = ["done", "delivered", "refunded", "failed"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Quote {
  sell: string;
  buy: string;
  amount: bigint;
  /** expected output at the quoted price, before Rings' fee on a sale. 0n on devnet (no market there) */
  out: bigint;
  /** if the swap would give less, Rings refunds instead */
  minOut: bigint;
  slippageBps: number;
  route: string[];
  /** token accounts the route opens, their rent is in `costs` and comes back to the private balance */
  accounts: number;
  deliver: "private" | "wallet";
  /** deliver: "wallet" only */
  to?: string;
  /** Rings' network costs, lamports */
  costs: bigint;
  /** lamports. null when selling for SOL, then it comes out of the SOL you get */
  fee: bigint | null;
  feeBps: number;
}

export interface SwapState {
  id: string;
  state: string;
  error: string | null;
  /** what the swap gave, and what reached you after Rings' fee on a sale */
  out: bigint | null;
  received: bigint | null;
  swapSignature: string | null;
  deliverSignature: string | null;
}

export type OrderKind = "limit" | "stop" | "dca";

export interface OrderInput {
  kind: OrderKind;
  sell: string;
  buy: string;
  amount: bigint;
  /** limit: min output for the whole amount. stop: sells once it would give this much or less */
  targetOut?: bigint;
  /** dca: number of rounds and seconds between them */
  rounds?: number;
  every?: number;
  /** limit / stop: seconds until it expires */
  expiresIn?: number;
  slippageBps?: number;
  deliver?: "private" | "wallet";
  to?: string;
}

export interface Order {
  id: string;
  kind: OrderKind;
  /** open -> closing -> closed. unpaid if it was never paid for */
  state: string;
  /** once closing: filled, cancelled, expired or failed */
  outcome: string | null;
  inputMint: string;
  outputMint: string;
  amount: string;
  remaining: string;
  targetOut: string | null;
  filledIn: string | null;
  filledOut: string | null;
  expiresAt: string | null;
  error: string | null;
  [field: string]: unknown;
}

interface Made {
  id: string;
  payTo: string;
  payments: { mint: string; amount: string }[];
  fee?: string | null;
  feeBps?: number;
}

// what the product modules need from the account: refund address, balance, private payments
export interface Payer {
  address: string;
  wallet: string;
  holds(mint: string): Promise<bigint>;
  /** merges (pays nothing) until each coin's total fits one payment, throws if any can't be covered */
  ready(want: ReadonlyMap<string, bigint>): Promise<void>;
  /** on error, `maybe` means the payment may have gone out under that signature */
  pay(to: string, mint: string, amount: bigint): Promise<Sent>;
  /** another key's deposit into a private balance, signed but not sent */
  signDeposit(fromSeed: Uint8Array, to: string, mint: string, amount: bigint): Promise<string>;
}

export class Dex {
  constructor(
    private readonly api: Api,
    private readonly network: Network,
    private readonly payer: Payer,
  ) {}

  async quote(input: { sell: string; buy: string; amount: bigint; slippageBps?: number; deliver?: "private" | "wallet"; to?: string }): Promise<Quote> {
    const slippageBps = input.slippageBps ?? 50;
    const deliver = input.deliver ?? "private";
    const route = this.network === "mainnet" ? await jupiterQuote(input.sell, input.buy, input.amount, slippageBps) : { out: 0n, minOut: 1n, route: ["devnet"], accounts: 2 };
    const qs = new URLSearchParams({ in: feed(input.sell), out: feed(input.buy), deliver, accounts: String(route.accounts), amount: String(input.amount), minOut: String(route.minOut) });
    // a token with no usd price is priced from what the quote buys, not from minOut
    if (route.out > 0n) qs.set("outAmount", String(route.out));
    if (deliver === "wallet") qs.set("wallet", input.to ?? this.payer.wallet);
    const c = await this.api.get<{ price?: string; error?: string; feeBps?: number; fee?: string | null; feeError?: string | null }>(`/api/dex/costs?${qs}`);
    if (!c.price) throw new Error(c.error ?? "Rings couldn't price this swap");
    if (c.feeError) throw new Error(c.feeError);
    return { sell: input.sell, buy: input.buy, amount: input.amount, slippageBps, deliver, to: input.to, ...route, costs: BigInt(c.price), fee: c.fee ? BigInt(c.fee) : null, feeBps: c.feeBps ?? 0 };
  }

  /** Pays for the swap privately and waits until Rings delivers it (or refunds). */
  async swap(q: Quote, opts: { timeoutMs?: number } = {}): Promise<SwapState> {
    const made = await this.api.post<Made>("/api/dex/swaps", {
      inputMint: feed(q.sell),
      outputMint: feed(q.buy),
      amount: q.amount,
      minOut: q.minOut,
      slippageBps: q.slippageBps,
      routeAccounts: q.accounts,
      deliver: q.deliver,
      wallet: q.deliver === "wallet" ? (q.to ?? this.payer.wallet) : undefined,
      deliverTo: this.payer.address,
    });
    checkAsked(made, q);
    const paid = await this.payAll(made);
    await this.tell(`/api/dex/swaps/${made.id}`, paid);
    return this.wait(made.id, opts.timeoutMs);
  }

  async swapStatus(id: string): Promise<SwapState> {
    const s = await this.api.get<{ state: string; error: string | null; outAmount: string | null; received: string | null; swapSig: string | null; deliverSig: string | null }>(`/api/dex/swaps/${id}`);
    const big = (v: string | null) => (v == null ? null : BigInt(v));
    return { id, state: s.state, error: s.error, out: big(s.outAmount), received: big(s.received), swapSignature: s.swapSig, deliverSignature: s.deliverSig };
  }

  async wait(id: string, timeoutMs = 300_000): Promise<SwapState> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const s = await this.swapStatus(id);
      if (DONE.includes(s.state) || Date.now() > end) return s;
      await sleep(3000);
    }
  }

  /** Limit, stop or DCA order, paid privately up front. Whatever it doesn't use goes back to the private balance. */
  async order(o: OrderInput): Promise<Order> {
    const deliver = o.deliver ?? "private";
    const slippageBps = o.slippageBps ?? 100;
    const place = (routeAccounts: number) =>
      this.api.post<Made & { costs: string }>("/api/dex/orders", {
        kind: o.kind,
        inputMint: feed(o.sell),
        outputMint: feed(o.buy),
        amount: o.amount,
        targetOut: o.targetOut,
        slippageBps,
        rounds: o.rounds,
        intervalS: o.every,
        expiresS: o.expiresIn,
        routeAccounts,
        deliver,
        wallet: deliver === "wallet" ? (o.to ?? this.payer.wallet) : undefined,
        deliverTo: this.payer.address,
      });
    // rings refuses (409, nothing paid) an order priced for fewer token accounts than the route it finds. dca is routed
    // one round at a time. after a 409 look again and ask for at least one more, rings may have seen a longer route
    const first = o.kind === "dca" && o.rounds ? o.amount / BigInt(o.rounds) : o.amount;
    let accounts = 0;
    let made: Made & { costs: string };
    for (let i = 1; ; i++) {
      const seen = this.network === "mainnet" ? await jupiterQuote(o.sell, o.buy, first, slippageBps).then((r) => r.accounts, () => 2) : 2;
      accounts = Math.min(8, Math.max(seen, accounts + 1));
      try {
        made = await place(accounts);
        break;
      } catch (e) {
        if ((e as { status?: number }).status !== 409 || i >= 3) throw e;
      }
    }
    const coin = made.payments.filter((p) => p.mint !== SOL).reduce((t, p) => t + BigInt(p.amount), 0n);
    if (o.sell !== SOL && coin !== o.amount) throw new Error("Rings asked for an unexpected payment. Nothing was paid.");
    const paid = await this.payAll(made);
    await this.tell(`/api/dex/orders/${made.id}`, paid);
    return this.orderStatus(made.id);
  }

  /** Open orders. A closed order isn't linked to the account anymore, keep its id if you want to look it up. */
  async orders(): Promise<Order[]> {
    return (await this.api.get<{ orders: Order[] }>("/api/dex/orders")).orders;
  }

  async orderStatus(id: string): Promise<Order> {
    return this.api.get<Order>(`/api/dex/orders/${id}`);
  }

  /** Cancels an open order, what's left goes back to the private balance. */
  async cancel(id: string): Promise<void> {
    await this.api.post(`/api/dex/orders/${id}`, { action: "cancel" });
  }

  // check and merge every coin before paying anything, then pay SOL first so a failed token payment only strands the SOL part
  private async payAll(made: Made) {
    const want = new Map<string, bigint>();
    for (const p of made.payments) want.set(p.mint, (want.get(p.mint) ?? 0n) + BigInt(p.amount));
    for (const [mint, amount] of want) {
      const have = await this.payer.holds(mint);
      if (have < amount) throw new Error(`The private balance holds ${have} of ${mint}, the payment needs ${amount}. Nothing was paid.`);
    }
    await this.payer.ready(want);
    const paid: { signature: string; slot: string }[] = [];
    for (const p of [...made.payments].sort((a, b) => Number(b.mint === SOL) - Number(a.mint === SOL))) {
      const sent = await this.payer.pay(made.payTo, p.mint, BigInt(p.amount));
      paid.push({ signature: sent.signature, slot: String(sent.slot) });
    }
    return paid;
  }

  // 409 until rings' node has seen the payments
  private async tell(path: string, payments: { signature: string; slot: string }[]) {
    for (let i = 1; ; i++) {
      try {
        return await this.api.post(path, { action: "paid", payments });
      } catch (e) {
        if ((e as { status?: number }).status !== 409 || i >= 30) throw e;
        await sleep(1500);
      }
    }
  }
}

const feed = (mint: string) => (mint === SOL ? WSOL : mint);

async function jupiterQuote(sell: string, buy: string, amount: bigint, slippageBps: number) {
  const res = await fetch(`${JUPITER}?inputMint=${feed(sell)}&outputMint=${feed(buy)}&amount=${amount}&slippageBps=${slippageBps}&restrictIntermediateTokens=false`);
  const q = (await res.json().catch(() => ({}))) as { outAmount?: string; otherAmountThreshold?: string; error?: string; routePlan?: { swapInfo?: { label?: string; inputMint?: string; outputMint?: string } }[] };
  if (!q.outAmount || !q.otherAmountThreshold) throw new Error(q.error ? `No route: ${q.error}` : "No route for this swap right now");
  const hops = (q.routePlan ?? []).map((p) => p.swapInfo ?? {});
  // every token account on the route except the one sold from is opened for the swap and closed after (wsol too)
  const mints = new Set(hops.flatMap((h) => [h.inputMint, h.outputMint]).filter((m): m is string => Boolean(m)));
  if (feed(sell) !== WSOL) mints.delete(sell);
  return {
    out: BigInt(q.outAmount),
    minOut: BigInt(q.otherAmountThreshold),
    route: [...new Set(hops.map((h) => h.label).filter((l): l is string => Boolean(l)))],
    accounts: Math.min(8, Math.max(1, mints.size)),
  };
}

// rings can only ask for exactly the coin sold, plus SOL for costs and fee as quoted (a bit of room on costs)
function checkAsked(made: Made, q: Quote) {
  const total = new Map<string, bigint>();
  for (const p of made.payments) total.set(p.mint, (total.get(p.mint) ?? 0n) + BigInt(p.amount));
  const fee = made.fee ? BigInt(made.fee) : 0n;
  const quoted = q.fee ?? 0n;
  // a two-coin swap's fee is priced again when it's made, so allow 50% over the quote for the market moving
  const room = q.costs + q.costs / 4n + 1_000_000n + fee;
  const sol = total.get(SOL) ?? 0n;
  const ok =
    fee <= quoted + quoted / 2n + 10_000n &&
    (q.sell === SOL ? total.size === 1 && sol > q.amount && sol <= q.amount + room : total.size === 2 && total.get(q.sell) === q.amount && sol > 0n && sol <= room);
  if (!ok) throw new Error("Rings asked for more than the quote. Nothing was paid.");
}
