import type { Api } from "./api.js";
import { SOL, type Network } from "./chain.js";
import type { Payer } from "./dex.js";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// A bridge-out's own costs on Solana (its accounts and fees); what they don't use comes back.
const MAX_COSTS = 50_000_000n;

export interface BridgeOutInput {
  /** What leaves the private balance. */
  coin: "SOL" | "USDC";
  amount: bigint;
  /** The chain it goes to, as listed by routes(). */
  toChain: number | string;
  /** The coin it arrives as, by its address on that chain. */
  toToken: string;
  /** Your address on that chain. */
  to: string;
  slippageBps?: number;
}

export interface BridgeInInput {
  /** The chain it comes from, as listed by routes(). */
  fromChain: number | string;
  fromToken: string;
  amount: bigint;
  /** EVM chains: the wallet that sends it. */
  from?: string;
  /** NEAR and Zcash: where it goes back if the bridge can't deliver. */
  refundTo?: string;
  /** What arrives in the private balance. */
  arrive: "SOL" | "USDC";
  slippageBps?: number;
}

export interface BridgeQuote {
  toAmount: bigint;
  toAmountMin?: bigint;
  seconds: number | null;
  feesUsd: number;
  gasUsd: number;
  tool?: string;
}

export interface BridgeIn {
  id: string;
  /** The one-time Solana key the coins arrive at before Rings moves them into the private balance. */
  key: string;
  /** EVM chains: the transaction for your wallet there to send, after the approval when the coin needs one. */
  tx?: unknown;
  approval?: unknown;
  /** NEAR and Zcash: send exactly this, to this address, before the deadline. */
  deposit?: { address: string; memo?: string | null; amount: string; symbol: string; decimals: number; deadline: string };
  quote: BridgeQuote;
}

export interface BridgeState {
  id: string;
  state: string;
  error: string | null;
  [field: string]: unknown;
}

export const quoteOf = (q: { toAmount?: string; toAmountMin?: string; durationS?: number; feesUsd?: number; gasUsd?: number; tool?: string }): BridgeQuote => ({
  toAmount: BigInt(q.toAmount ?? "0"),
  toAmountMin: q.toAmountMin ? BigInt(q.toAmountMin) : undefined,
  seconds: q.durationS ?? null,
  feesUsd: q.feesUsd ?? 0,
  gasUsd: q.gasUsd ?? 0,
  tool: q.tool,
});

export interface OutMade {
  id: string;
  payTo: string;
  payments: { mint: string; amount: string }[];
  fee?: string;
}

/** Pays a bridge-out Rings made, once sure it asks for `amount` of the coin and Solana costs only. */
export async function payOut(api: Api, network: Network, payer: Payer, made: OutMade, coin: "SOL" | "USDC", amount: bigint): Promise<void> {
  const total = new Map<string, bigint>();
  for (const p of made.payments) total.set(p.mint, (total.get(p.mint) ?? 0n) + BigInt(p.amount));
  const costs = (total.get(SOL) ?? 0n) - (coin === "SOL" ? amount : 0n);
  const fee = BigInt(made.fee ?? "0");
  // USDC: the one coin besides SOL, exactly the amount (devnet's USDC is a test mint of its own).
  const coins = [...total.keys()].filter((m) => m !== SOL);
  const coinOk = coin === "SOL" ? coins.length === 0 : coins.length === 1 && total.get(coins[0]!) === amount && (network !== "mainnet" || coins[0] === USDC);
  if (!coinOk || costs < 0n || costs > fee + MAX_COSTS) throw new Error("Rings asked for an unexpected payment. Nothing was paid.");
  for (const [m, want] of total) {
    const have = await payer.holds(m);
    if (have < want) throw new Error(`The private balance holds ${have} of ${m}, the payment needs ${want}. Nothing was paid.`);
  }
  await payer.ready(total);
  const paid: { signature: string; slot: string }[] = [];
  for (const p of [...made.payments].sort((a, b) => Number(b.mint === SOL) - Number(a.mint === SOL))) {
    const sent = await payer.pay(made.payTo, p.mint, BigInt(p.amount));
    paid.push({ signature: sent.signature, slot: String(sent.slot) });
  }
  for (let i = 1; ; i++) {
    try {
      await api.post(`/api/dex/bridge/out/${made.id}`, { action: "paid", payments: paid });
      return;
    } catch (e) {
      if ((e as { status?: number }).status !== 409 || i >= 30) throw e;
      await sleep(1500);
    }
  }
}

export class Bridge {
  constructor(
    private readonly api: Api,
    private readonly network: Network,
    private readonly payer: Payer,
  ) {}

  /** The chains and coins Rings bridges from and to. */
  routes(): Promise<{ chains: unknown[]; dests: string[] }> {
    return this.api.get("/api/dex/bridge");
  }

  async quoteOut(o: BridgeOutInput): Promise<BridgeQuote> {
    return quoteOf(await this.api.post("/api/dex/bridge/out/quote", this.outBody(o)));
  }

  /** Sends coins from the private balance to another chain, paid privately, and waits until they're delivered there. */
  async out(o: BridgeOutInput, opts: { timeoutMs?: number } = {}): Promise<BridgeState> {
    const made = await this.api.post<OutMade>("/api/dex/bridge/out", { ...this.outBody(o), deliverTo: this.payer.address });
    await payOut(this.api, this.network, this.payer, made, o.coin, o.amount);
    return this.wait(`/api/dex/bridge/out/${made.id}`, ["done", "delivered", "refunded", "failed", "expired"], opts.timeoutMs);
  }

  outStatus(id: string): Promise<BridgeState> {
    return this.api.get<BridgeState>(`/api/dex/bridge/out/${id}`).then((s) => ({ ...s, id }));
  }

  /**
   * Starts bringing coins in from another chain. Nothing moves yet: send `tx` from your wallet on that chain (or the
   * deposit, from NEAR or Zcash), then call sent() with its hash.
   */
  async in(i: BridgeInInput): Promise<BridgeIn> {
    const r = await this.api.post<BridgeIn & { quote: Parameters<typeof quoteOf>[0] }>("/api/dex/bridge", {
      fromChain: i.fromChain,
      fromToken: i.fromToken,
      amount: i.amount,
      fromAddress: i.from,
      refundTo: i.refundTo,
      dest: i.arrive,
      slippageBps: i.slippageBps ?? 50,
      deliverTo: this.payer.address,
    });
    return { ...r, quote: quoteOf(r.quote) };
  }

  /** Tells Rings the source chain's transaction went out, so it follows it. */
  async sent(id: string, txHash: string): Promise<void> {
    await this.api.post(`/api/dex/bridge/${id}`, { action: "sent", txHash });
  }

  inStatus(id: string): Promise<BridgeState> {
    return this.api.get<BridgeState>(`/api/dex/bridge/${id}`);
  }

  /** Waits until a bridge-in has reached the private balance, or ended otherwise. */
  waitIn(id: string, timeoutMs?: number): Promise<BridgeState> {
    return this.wait(`/api/dex/bridge/${id}`, ["done", "failed", "refunded", "expired"], timeoutMs);
  }

  private outBody(o: BridgeOutInput) {
    return { coin: o.coin, amount: o.amount, toChain: o.toChain, toToken: o.toToken, toAddress: o.to, slippageBps: o.slippageBps ?? 50 };
  }

  private async wait(path: string, done: string[], timeoutMs = 900_000): Promise<BridgeState> {
    const end = Date.now() + timeoutMs;
    const id = path.split("/").pop()!;
    for (;;) {
      const s = { ...(await this.api.get<BridgeState>(path)), id };
      if (done.includes(s.state) || Date.now() > end) return s;
      await sleep(5000);
    }
  }
}
