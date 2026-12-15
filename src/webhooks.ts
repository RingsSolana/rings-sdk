import { createHmac, timingSafeEqual } from "node:crypto";
import type { Api } from "./api.js";

// coin.* events go to everyone, the rest only to the account they're about
export type WebhookEvent = "coin.launched" | "coin.graduated" | "offer.received" | "deal.started" | "deal.funded" | "deal.sealed" | "deal.unwound" | "order.filled";

type Side = "seller" | "buyer";
/** `role` is your side of the deal */
export interface DealEventData {
  deal: string;
  block: string;
  mint: string;
  symbol: string;
  /** part of a block sold in parts */
  part: boolean;
  role: Side;
}

interface Envelope<T extends string, D> {
  id: string;
  type: T;
  /** unix secs */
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
  /** coin.launched, unix secs */
  launchedAt?: number;
  /** coin.graduated, unix secs */
  graduatedAt?: number;
}

/** Amounts in base units. SOL is So11111111111111111111111111111111111111112 here (not the SOL export). */
export interface OrderEventData {
  order: string;
  kind: "limit" | "stop" | "dca" | "tpsl";
  inputMint: string;
  outputMint: string;
  amountIn: string;
  amountOut: string;
  rounds: number;
  /** tpsl only, which side fired */
  fired?: "tp" | "sl";
}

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
  /** turns "off" after 15 events in a row fail, enable() turns it back on */
  state: "on" | "off";
  createdAt: string;
}

export interface Delivery {
  eventId: string;
  type: string;
  /** pending (see nextAt), delivered or failed */
  state: string;
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  deliveredAt: string | null;
  nextAt: string;
  createdAt: string;
}

/** Webhooks for new coins and the account's own offers, deals and orders. Every delivery is signed, check it with verifyWebhook. */
export class Webhooks {
  constructor(private readonly api: Api) {}

  async list(): Promise<Webhook[]> {
    return (await this.api.get<{ webhooks: Webhook[] }>("/api/v1/webhooks")).webhooks;
  }

  /** https url, max 5 per account. The secret is only returned here so save it. */
  create(url: string, events: WebhookEvent[]): Promise<Webhook & { secret: string }> {
    return this.api.post("/api/v1/webhooks", { url, events });
  }

  async remove(id: string): Promise<void> {
    await this.api.delete(`/api/v1/webhooks/${id}`);
  }

  /** last 50 deliveries */
  async deliveries(id: string): Promise<Delivery[]> {
    return (await this.api.get<{ deliveries: Delivery[] }>(`/api/v1/webhooks/${id}`)).deliveries;
  }

  /** sends a "ping" event right away */
  async test(id: string): Promise<string> {
    return (await this.api.post<{ event: string }>(`/api/v1/webhooks/${id}/test`)).event;
  }

  async enable(id: string): Promise<void> {
    await this.api.post(`/api/v1/webhooks/${id}/enable`);
  }
}

/** Checks the rings-signature header against the raw body and rejects it if older than `toleranceS` seconds. */
export function verifyWebhook(secret: string, rawBody: string, signatureHeader: string, toleranceS = 300): boolean {
  const parts = Object.fromEntries(signatureHeader.split(",").map((p) => p.split("=", 2) as [string, string]));
  const t = Number(parts.t);
  const got = parts.v1 ?? "";
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > toleranceS || !/^[0-9a-f]{64}$/.test(got)) return false;
  const want = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return timingSafeEqual(Buffer.from(got, "hex"), Buffer.from(want, "hex"));
}
