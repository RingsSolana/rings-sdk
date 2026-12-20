# @ringssol/sdk

Node SDK for [Rings](https://rings.run): private balance, swaps, perps, coin launches, bridging, liquidity and webhooks.

A Rings account keeps funds in a private balance, so what it holds and what it pays isn't visible on chain. The SDK
signs in with a wallet secret key and gives you the same account that wallet has on rings.run.

```
npm install @ringssol/sdk
```

You need Node 22.12+ and a [Helius](https://www.helius.dev) API key (the private balance is read and proven through
it).

Mainnet is going to start checking a signature on every private payment. 0.6.0 and older can't pay once that happens,
0.7.0 works before and after.

```ts
import { Rings, SOL } from "@ringssol/sdk";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const rings = await Rings.connect({ secretKey: process.env.WALLET_SECRET!, heliusKey: process.env.HELIUS_KEY! });

await rings.add(SOL, 100_000_000n); // 0.1 SOL from the wallet into the private balance
const quote = await rings.dex.quote({ sell: SOL, buy: USDC, amount: 50_000_000n });
const swap = await rings.dex.swap(quote); // paid from the private balance, delivered to it
console.log(swap.state, await rings.balance([USDC]));
```

Amounts are bigints in base units (lamports for SOL).

## What's in it

- `Rings.connect` signs in. You get the same account and private balance as the wallet has on rings.run.
- `balance`, `add`, `send`, `withdraw` for the private balance. `add` and `withdraw` are public on chain (there's no
  way around that), `send` pays another Rings account and nothing links the two.
- `dex.quote`, `dex.swap`: swaps over Jupiter routes, paid and delivered privately. The quote includes Rings' network
  costs and the 0.25% fee.
- `dex.order`, `dex.orders`, `dex.cancel`: limit, stop and DCA orders, run by Rings.
- `launch.create` launches a coin on Rings Launch (Meteora or Raydium LaunchLab) from a one-time key, paid privately.
  The first buy goes to your private balance, and the holders' share of the fees can be paid in a basket of coins.
  `launch.shield` checks a name and ticker first, `launch.rewards` and `launch.claim` are for the creator share.
- `bridge.out` sends SOL or USDC from the private balance to another chain. `bridge.in` brings funds in from EVM
  chains, NEAR or Zcash (you send the tx on the other chain yourself, Rings does the rest).
- `liquidity.pools`, `liquidity.add`, `liquidity.close`, `liquidity.claim`: positions on Meteora (DLMM, DLMM Pro,
  DAMM v2) and Raydium (CLMM, CPMM) pools. Paid privately and held by Rings for your account, closing or claiming pays
  back into the private balance. Ranges are prices, `binOf` turns a price into the pool's bin or tick.
- `perps.order`, `perps.close`, `perps.setExits`, `perps.cancel`, `perps.account`: perps on Phoenix (Solana) for
  crypto, stocks, commodities and currencies. `perps.fund` moves USDC in from the private balance and
  `perps.withdraw` sends it back.
- `webhooks.create`, `webhooks.list`, `webhooks.remove`, `webhooks.deliveries`, `webhooks.test`, `webhooks.enable`
  for new and graduated Rings Launch coins and for your own offers, deals and orders. `verifyWebhook` checks that a
  delivery came from Rings.
- `data`: public reads, no account needed (the launch board, a single coin, OTC blocks and buy requests). The same
  data is served as JSON at https://api.rings.run/v1 (OpenAPI spec at `/v1/openapi.json`).

OTC desk support comes in a later version.

## Webhooks

Each event is POSTed as JSON to the webhook's https URL with a `rings-signature` header, `t=<unix time>,v1=<hex>`.
`v1` is an HMAC-SHA256 of `<t>.<body>` with the webhook secret, which `webhooks.create` only returns once.

```ts
import { verifyWebhook } from "@ringssol/sdk";

// rawBody = the request body exactly as received
if (!verifyWebhook(secret, rawBody, String(req.headers["rings-signature"] ?? ""))) return res.writeHead(401).end();
```

Events:

- `coin.launched`, `coin.graduated`: Rings Launch coins, sent to everyone
- `offer.received`: a first offer on one of your blocks, bidding closed on your sealed-bid auction, or an answer to
  your buy request
- `deal.started`, `deal.funded`, `deal.sealed`, `deal.unwound` (called off or unwound): your OTC deals, with your `role`
  in each
- `order.filled`: one of your DEX or terminal orders filled

Offer, deal and order events only go to the webhooks of the account they're about and never name the other side.
`WebhookPayload` has the type of each body.

Answer with a 2xx within 8 seconds. Failed deliveries are retried for about a day, and a webhook whose deliveries fail
15 events in a row turns off until you call `webhooks.enable`. You might recieve the same event twice, its `id` (also
in the `rings-event-id` header) tells them apart. Events never say who launched, traded or dealt. `examples/webhooks.ts`
is a full receiver.

## Perps

Perps trade on [Phoenix](https://phoenix.trade) with USDC as collateral, from the same perps account the wallet has on
dex.rings.run. That account is owned by its own key, derived from the wallet's signature of a fixed message. Sizes are
in coins, prices in USD, USDC amounts are bigints with 6 decimals.

```ts
await rings.perps.fund("USDC", 50_000_000n); // 50 USDC from the private balance, the first funding opens the account
const price = await rings.perps.price("SOL");
const order = { coin: "SOL", side: "buy", size: 0.5, stopLoss: price * 0.9 } as const;
console.log(await rings.perps.quote(order)); // value, fee, margin, liquidation price, or why it can't go in
const { filled } = await rings.perps.order(order);
await rings.perps.setExits("SOL", { takeProfit: price * 1.2 });
console.log(filled, await rings.perps.account());
await rings.perps.close("SOL");
await rings.perps.withdraw("USDC"); // all of it, back to the private balance
```

- **Orders.** No `price` means a market order, filled at most 5% from the mark (`slippage`). With a `price` it rests on
  Phoenix's book until it fills or `perps.cancel(id)` takes it off (cancel also tells you how much had `filled` by
  then). `tif: "post"` never takes and `"ioc"` never rests. `takeProfit` and `stopLoss` go with a new position, use
  `perps.setExits` to change them later.
- **Margin.** Positions are cross by default: the whole account backs them, and `leverage` caps all of them together.
  `margin: "isolated"` only puts that position's margin at risk, 5x unless you pass `leverage`. Some markets are
  isolated only.
- **Fees.** Phoenix's fee (0.035% taker / 0.005% maker on most markets) plus 0.02% for Rings. `perps.markets()` lists
  both for each market.
- **Money.** The perps key pays its own rent and network fees, so `fund` sends it SOL from the private balance when it
  runs low (0.03 SOL the first time). `quoteFund` tells you what a funding will take. Withdrawals cost Phoenix's 0.50
  USDC fee, and `withdraw("SOL")` brings the key's SOL back.
- **Privacy.** What the account holds and trades is public on chain, whose it is isn't. Money goes in and out through
  Rings and no transaction has both the account and your wallet in it.
- A `PerpsError` with `unsure` set means Solana or Phoenix didn't answer in time. The action may have gone through, so
  check `perps.account()` before you try again.

Phoenix has no devnet, so perps are mainnet only. The Rings pool on Hyperliquid that 0.6.0 used is closed.

## Keys

The secret key never leaves your process. The account keys are derived locally from the wallet's signature of a fixed
message, and the perps key from its signature of another one. Rings only ever gets public keys. Keep the secret key
safe and never sign either message anywhere else: anyone with those signatures can spend the private balance and the
perps account.

## License

MIT
