// Adds a webhook for new coins and for the account's own deals and orders, and serves it, checking every delivery
// against the webhook's secret.
//   WALLET_SECRET=... HELIUS_KEY=... HOOK_URL=https://your.server/rings [PORT=8080] npx tsx examples/webhooks.ts
import { createServer } from "node:http";
import { Rings, verifyWebhook, type WebhookPayload } from "../src/index.js";

const rings = await Rings.connect({ secretKey: process.env.WALLET_SECRET!, heliusKey: process.env.HELIUS_KEY! });
const hook = await rings.webhooks.create(process.env.HOOK_URL!, ["coin.launched", "offer.received", "deal.sealed", "order.filled"]);
console.log(`webhook ${hook.id} added (Rings shows its secret only this once)`);

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    if (!verifyWebhook(hook.secret, body, String(req.headers["rings-signature"] ?? ""))) return void res.writeHead(401).end();
    const event = JSON.parse(body) as WebhookPayload;
    switch (event.type) {
      case "coin.launched":
        console.log(event.id, "new coin", event.data.symbol, event.data.mint);
        break;
      case "offer.received":
        console.log(event.id, `${event.data.kind} on ${event.data.symbol}`, event.data.block);
        break;
      case "deal.sealed":
        console.log(event.id, `sealed as ${event.data.role}`, event.data.deal);
        break;
      case "order.filled":
        console.log(event.id, `${event.data.kind} order filled: ${event.data.amountIn} in, ${event.data.amountOut} out`);
        break;
      default:
        console.log(event.id, event.type);
    }
    res.writeHead(200).end();
  });
}).listen(Number(process.env.PORT ?? 8080));
