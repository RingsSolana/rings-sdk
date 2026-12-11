import type { Api } from "./api.js";
import { SOL } from "./chain.js";
import type { Payer } from "./dex.js";

const WSOL = "So11111111111111111111111111111111111111112";
const DONE = ["done", "failed", "refunded"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Beyond the first buy and any shield fee, a launch costs the rent of the coin's accounts and its network fees.
const MAX_COSTS = 60_000_000n;

export interface LaunchInput {
  name: string;
  /** Letters and numbers, 10 at most. Its case is kept. */
  symbol: string;
  description?: string;
  website?: string;
  x?: string;
  telegram?: string;
  /** PNG, JPG or WebP, 1 MB at most. */
  image: Uint8Array;
  /** The coin it trades against, by ticker: SOL (the default), USDC, RINGS or another Rings Launch pair. */
  pair?: string;
  /** Meteora (the default) or Raydium LaunchLab. */
  venue?: "meteora" | "raydium";
  /** "liquidity" starts the curve deeper. */
  mode?: "standard" | "liquidity";
  /** SOL to buy the coin with as it launches; the coins go to the private balance. */
  firstBuy?: bigint;
  /**
   * Shares of Rings' trading fee, in whole percents as basis points, together at most 5000: the coin's holders, its
   * creator, and buyback-and-burn of the coin. A $RINGS pair takes none: all of it goes to the $RINGS flywheel.
   */
  holdersBps?: number;
  creatorBps?: number;
  burnBps?: number;
  /**
   * Pays the holders' share in these coins instead of SOL, one per payout round in turn: 2 to 10 mints from the
   * launch pairs (`data.board()`), not $RINGS and not the coin itself. Needs holdersBps.
   */
  basket?: string[];
  /** Launch even though another coin shields this ticker or name, paying the shield fee. */
  overShield?: boolean;
}

export interface LaunchState {
  id: string;
  /** quoted, paid, then launched and done; or failed, or refunded. */
  state: string;
  error: string | null;
  mint: string;
  /** The first buy's coins, delivered to the private balance. */
  tokens: bigint | null;
  launchSignature: string | null;
}

export interface Shield {
  /** The coin that shields the name or ticker now, if any; `until` in Unix seconds; `mint` and `until` are null while its launch is under way. */
  shield: { mint: string | null; symbol: string; name: string; venue: string; until: number | null; matched: string } | null;
  /** What launching over a shield costs, in lamports, all of it to the $RINGS flywheel. */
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

  /** Whether a coin launched on Rings in the last few days shields this name or ticker, and the fee to launch over it. */
  async shield(name: string, symbol: string): Promise<Shield> {
    const r = await this.api.get<{ shield: Shield["shield"]; fee: string; hours: number }>(`/api/launch/shield?name=${encodeURIComponent(name)}&symbol=${encodeURIComponent(symbol)}`);
    return { shield: r.shield, fee: BigInt(r.fee), hours: r.hours };
  }

  /** Launches a coin, paid privately, and waits until it trades. Rings launches it from a one-time key: nothing on chain names you. */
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

  /** Before the coin exists, a paid launch can be called off: the payment comes back to the private balance. */
  async refund(id: string): Promise<void> {
    await this.api.post(`/api/launch/jobs/${id}`, { action: "refund" });
  }

  /** The creator's share of a coin's fees, when this account launched it. Anyone else is only told it isn't theirs. */
  async rewards(mint: string): Promise<CreatorRewards> {
    const r = await this.api.get<Record<string, unknown> & { isCreator: boolean }>(`/api/launch/rewards/${mint}`);
    if (!r.isCreator) return { isCreator: false };
    const big = (k: string) => (typeof r[k] === "string" ? BigInt(r[k] as string) : undefined);
    return { ...r, claimable: big("claimable"), claiming: big("claiming"), claimed: big("claimed"), minClaim: big("minClaim") };
  }

  /** Asks for the creator's share; Rings pays it into the private balance kept at launch, within minutes. */
  async claim(mint: string): Promise<{ id: string; lamports: bigint }> {
    const r = await this.api.post<{ id: string; lamports: string }>(`/api/launch/rewards/${mint}`, { action: "claim" });
    return { id: r.id, lamports: BigInt(r.lamports) };
  }
}
