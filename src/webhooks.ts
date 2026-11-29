import { createHmac, timingSafeEqual } from "node:crypto";
import type { Api } from "./api.js";

export type WebhookEvent = "coin.launched" | "coin.graduated";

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

/** The account's webhooks for public Rings events. Rings signs every delivery; check it with verifyWebhook. */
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
