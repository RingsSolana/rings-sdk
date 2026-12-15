import type { Api } from "./api.js";
import { SOL } from "./chain.js";
import type { Payer } from "./dex.js";

const WSOL = "So11111111111111111111111111111111111111112";
const DONE = ["done", "failed", "refunded"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// rent + network fees for the coin's accounts, on top of the first buy and any shield fee
const MAX_COSTS = 60_000_000n;

export interface LaunchInput {
  name: string;
  /** letters and numbers, max 10. case is kept */
  symbol: string;
  description?: string;
  website?: string;
  x?: string;
  telegram?: string;
  /** png, jpg or webp, max 1 MB */
  image: Uint8Array;
  /** quote coin by ticker: SOL (default), USDC, RINGS or another Rings Launch pair */
  pair?: string;
  /** meteora by default */
  venue?: "meteora" | "raydium";
  /** "liquidity" starts with a deeper curve */
  mode?: "standard" | "liquidity";
  /** lamports to buy with at launch, the tokens go to the private balance */
  firstBuy?: bigint;
  /**
   * Split of Rings' trading fee for the coin's holders, its creator and buyback + burn, in bps (whole percents only,
   * 5000 max combined). A $RINGS pair can't take any, all of it goes to the $RINGS flywheel.
   */
  holdersBps?: number;
  creatorBps?: number;
  burnBps?: number;
  /**
   * Pay the holders' share in these coins instead of SOL, one per payout round in turn. 2-10 mints from the launch
   * pairs (data.board()), not $RINGS and not the coin itself. Needs holdersBps.
   */
  basket?: string[];
  /** launch anyway if another coin shields the name or ticker (pays the shield fee) */
  overShield?: boolean;
}

export interface LaunchState {
  id: string;
  /** quoted -> paid -> launched -> done, or failed / refunded */
  state: string;
  error: string | null;
  mint: string;
  /** first buy tokens, delivered to the private balance */
  tokens: bigint | null;
  launchSignature: string | null;
}

export interface Shield {
  /**
   * Coin currently shielding the name/ticker, if any. `until` is unix seconds, `mint` and `until` are null while that
   * launch is still in progress.
   */
  shield: { mint: string | null; symbol: string; name: string; venue: string; until: number | null; matched: string } | null;
  /** lamports, all of it goes to the $RINGS flywheel */
  fee: bigint;
  hours: number;
}

export interface CreatorRewards {
  isCreator: boolean;
  claimable?: bigint;
  claiming?: bigint;
  claimed?: bigint;
  minClaim?: bigint;
  [field: string]: unknown;
}

const lamportsText = (v: bigint) => `${v / 1_000_000_000n}.${(v % 1_000_000_000n).toString().padStart(9, "0")}`;

export class Launch {
  constructor(
    private readonly api: Api,
    private readonly payer: Payer,
  ) {}

  /** Checks whether a recent Rings launch shields this name or ticker, and the fee to launch over it. */
  async shield(name: string, symbol: string): Promise<Shield> {
    const r = await this.api.get<{ shield: Shield["shield"]; fee: string; hours: number }>(`/api/launch/shield?name=${encodeURIComponent(name)}&symbol=${encodeURIComponent(symbol)}`);
    return { shield: r.shield, fee: BigInt(r.fee), hours: r.hours };
  }

  /** Launch a coin, paid privately. Resolves once it trades. Rings launches it from a one-time key so nothing on chain points to you. */
  async create(input: LaunchInput, opts: { timeoutMs?: number } = {}): Promise<LaunchState> {
    const firstBuy = input.firstBuy ?? 0n;
    const made = await this.api.post<{ id: string; price: string; payTo: string; mint: string }>("/api/launch/jobs", {
      mode: input.mode ?? "standard",
      name: input.name,
      symbol: input.symbol,
      description: input.description ?? "",
      website: input.website ?? "",
      x: input.x ?? "",
      telegram: input.telegram ?? "",
      image: Buffer.from(input.image).toString("base64"),
      pair: input.pair ?? "SOL",
      venue: input.venue ?? "meteora",
      firstBuy: lamportsText(firstBuy),
      deliverTo: this.payer.address,
      holdersBps: input.holdersBps ?? 0,
      creatorBps: input.creatorBps ?? 0,
      burnBps: input.burnBps ?? 0,
      overShield: input.overShield ?? false,
      ...(input.basket && { basket: input.basket.map((mint) => ({ mint: mint === SOL ? WSOL : mint })) }),
    });
    const price = BigInt(made.price);
    const shield = input.overShield ? (await this.shield(input.name, input.symbol)).fee : 0n;
    if (price < firstBuy || price > firstBuy + shield + MAX_COSTS) throw new Error(`Rings asked ${price} lamports for this launch, more than expected. Nothing was paid.`);
    const have = await this.payer.holds(SOL);
    if (have < price) throw new Error(`The private balance holds ${have} lamports, the launch costs ${price}. Nothing was paid.`);
    const sent = await this.payer.pay(made.payTo, SOL, price);
    for (let i = 1; ; i++) {
      try {
        await this.api.post(`/api/launch/jobs/${made.id}`, { action: "paid", signature: sent.signature, slot: String(sent.slot) });
        break;
      } catch (e) {
        if ((e as { status?: number }).status !== 409 || i >= 30) throw e;
        await sleep(1500);
      }
    }
    return this.wait(made.id, opts.timeoutMs);
  }

  async status(id: string): Promise<LaunchState> {
    const j = await this.api.get<{ state: string; error: string | null; mint: string; tokens: string | null; launchSig: string | null }>(`/api/launch/jobs/${id}`);
    return { id, state: j.state, error: j.error, mint: j.mint, tokens: j.tokens == null ? null : BigInt(j.tokens), launchSignature: j.launchSig };
  }

  async wait(id: string, timeoutMs = 300_000): Promise<LaunchState> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const s = await this.status(id);
      if (DONE.includes(s.state) || Date.now() > end) return s;
      await sleep(3000);
    }
  }

  /** Cancels a paid launch before the coin exists, the payment goes back to the private balance. */
  async refund(id: string): Promise<void> {
    await this.api.post(`/api/launch/jobs/${id}`, { action: "refund" });
  }

  /** Creator share of a coin's fees, if this account launched it. */
  async rewards(mint: string): Promise<CreatorRewards> {
    const r = await this.api.get<Record<string, unknown> & { isCreator: boolean }>(`/api/launch/rewards/${mint}`);
    if (!r.isCreator) return { isCreator: false };
    const big = (k: string) => (typeof r[k] === "string" ? BigInt(r[k] as string) : undefined);
    return { ...r, claimable: big("claimable"), claiming: big("claiming"), claimed: big("claimed"), minClaim: big("minClaim") };
  }

  /** Claim the creator share, Rings pays it to the private balance within a few minutes. */
  async claim(mint: string): Promise<{ id: string; lamports: bigint }> {
    const r = await this.api.post<{ id: string; lamports: string }>(`/api/launch/rewards/${mint}`, { action: "claim" });
    return { id: r.id, lamports: BigInt(r.lamports) };
  }
}
