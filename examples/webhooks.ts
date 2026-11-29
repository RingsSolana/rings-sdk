// Adds a webhook for new and graduated coins and serves it, checking every delivery against the webhook's secret.
//   WALLET_SECRET=... HELIUS_KEY=... HOOK_URL=https://your.server/rings [PORT=8080] npx tsx examples/webhooks.ts
import { createServer } from "node:http";
import { Rings, verifyWebhook } from "../src/index.js";

const rings = await Rings.connect({ secretKey: process.env.WALLET_SECRET!, heliusKey: process.env.HELIUS_KEY! });
const hook = await rings.webhooks.create(process.env.HOOK_URL!, ["coin.launched", "coin.graduated"]);
console.log(`webhook ${hook.id} added (Rings shows its secret only this once)`);

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    if (!verifyWebhook(hook.secret, body, String(req.headers["rings-signature"] ?? ""))) return void res.writeHead(401).end();
    const event = JSON.parse(body) as { id: string; type: string; data: { symbol?: string; mint?: string } };
    console.log(event.id, event.type, event.data.symbol ?? "", event.data.mint ?? "");
    res.writeHead(200).end();
  });
}).listen(Number(process.env.PORT ?? 8080));
