import { createHmac, timingSafeEqual } from "node:crypto";
import type { Api } from "./api.js";

/** coin.* events are public; the others reach only the webhooks of the account they are about. */
export type WebhookEvent = "coin.launched" | "coin.graduated" | "offer.received" | "deal.started" | "deal.funded" | "deal.sealed" | "deal.unwound" | "order.filled";

type Side = "seller" | "buyer";
/** role is the receiving account's side of the deal. */
export interface DealEventData {
  deal: string;
  block: string;
  mint: string;
  symbol: string;
  /** A part of a block sold in parts. */
  part: boolean;
  role: Side;
}

interface Envelope<T extends string, D> {
  id: string;
  type: T;
  /** Unix seconds. */
  created: number;
  data: D;
}

export interface CoinEventData {
  mint: string;
  name: string;
  symbol: string;
  image: string | null;
  venue: string | null;
  mode: string | null;
  pair: string | null;
  pairMint: string | null;
  url: string;
  pool: string | null;
  /** coin.launched: unix seconds. */
  launchedAt?: number;
  /** coin.graduated: unix seconds. */
  graduatedAt?: number;
}

/** Amounts in base units; SOL is So11111111111111111111111111111111111111112. */
export interface OrderEventData {
  order: string;
  kind: "limit" | "stop" | "dca" | "tpsl";
  inputMint: string;
  outputMint: string;
  amountIn: string;
  amountOut: string;
  rounds: number;
  /** tpsl only: the side that sold it. */
  fired?: "tp" | "sl";
}

/** A delivery's JSON body, by event type. */
export type WebhookPayload =
  | Envelope<"coin.launched" | "coin.graduated", CoinEventData>
  | Envelope<"offer.received", { kind: "offer" | "auction" | "answer"; block: string; mint: string; symbol: string; thread?: string; bids?: number }>
  | Envelope<"deal.started" | "deal.sealed", DealEventData>
  | Envelope<"deal.funded", DealEventData & { side: Side }>
  | Envelope<"deal.unwound", DealEventData & { status: "unwound" | "cancelled" }>
  | Envelope<"order.filled", OrderEventData>
  | Envelope<"ping", { hook: string }>;

export interface Webhook {
  id: string;
  url: string;
  events: WebhookEvent[];
  /** "off" once 15 events in a row couldn't be delivered; enable() turns it back on. */
  state: "on" | "off";
  createdAt: string;
}

export interface Delivery {
  eventId: string;
  type: string;
  /** pending (with nextAt for its next try), delivered or failed. */
  state: string;
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  deliveredAt: string | null;
  nextAt: string;
  createdAt: string;
}

/** The account's webhooks: new coins, and the account's own offers, deals and orders. Rings signs every delivery; check it with verifyWebhook. */
export class Webhooks {
  constructor(private readonly api: Api) {}

  async list(): Promise<Webhook[]> {
    return (await this.api.get<{ webhooks: Webhook[] }>("/api/v1/webhooks")).webhooks;
  }

  /** Adds a webhook (an https URL, 5 per account). Keep the secret: it is only in this answer. */
  create(url: string, events: WebhookEvent[]): Promise<Webhook & { secret: string }> {
    return this.api.post("/api/v1/webhooks", { url, events });
  }

  async remove(id: string): Promise<void> {
    await this.api.delete(`/api/v1/webhooks/${id}`);
  }

  /** The last 50 deliveries. */
  async deliveries(id: string): Promise<Delivery[]> {
    return (await this.api.get<{ deliveries: Delivery[] }>(`/api/v1/webhooks/${id}`)).deliveries;
  }

  /** Sends the webhook a "ping" event now. */
  async test(id: string): Promise<string> {
    return (await this.api.post<{ event: string }>(`/api/v1/webhooks/${id}/test`)).event;
  }

  async enable(id: string): Promise<void> {
    await this.api.post(`/api/v1/webhooks/${id}/enable`);
  }
}

/**
 * Whether a delivery comes from Rings: the rings-signature header against the raw request body, and not older than
 * `toleranceS` seconds.
 */
export function verifyWebhook(secret: string, rawBody: string, signatureHeader: string, toleranceS = 300): boolean {
  const parts = Object.fromEntries(signatureHeader.split(",").map((p) => p.split("=", 2) as [string, string]));
  const t = Number(parts.t);
  const got = parts.v1 ?? "";
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > toleranceS || !/^[0-9a-f]{64}$/.test(got)) return false;
  const want = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return timingSafeEqual(Buffer.from(got, "hex"), Buffer.from(want, "hex"));
}
