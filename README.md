# @ringssol/sdk

Private balances, swaps, perps, coin launches, bridging, liquidity and webhooks on [Rings](https://rings.run), from Node.

A Rings account keeps coins in a private balance: what it holds and what it pays can't be read from the chain. This
package signs in with a wallet's secret key and opens the same account that wallet has on rings.run.

```
npm install @ringssol/sdk
```

Node 20 or later, and a [Helius](https://www.helius.dev) API key: the private balance is read and proven through it.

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

## What it covers

- `Rings.connect`: signs in. The account and its private balance are the ones the wallet has on rings.run.
- `balance`, `add`, `send`, `withdraw`: the private balance. `add` and `withdraw` are public on chain by nature;
  `send` pays another Rings account and nothing links the two.
- `dex.quote`, `dex.swap`: swaps over Jupiter's routes, paid and delivered privately. The quote shows Rings' network
  costs and its fee (0.25%).
- `dex.order`, `dex.orders`, `dex.cancel`: limit, stop and DCA orders, run by Rings.
- `launch.create`: launches a coin on Rings Launch (Meteora or Raydium LaunchLab) from a one-time key, paid
  privately; the first buy lands in the private balance, and the holders' share of the fees can be paid in a basket of
  coins. `launch.shield` checks a name and ticker first, `launch.rewards` and `launch.claim` cover the creator's
  share of the fees.
- `bridge.out` sends SOL or USDC from the private balance to another chain; `bridge.in` brings coins in from EVM
  chains, NEAR or Zcash (you send the other chain's transaction yourself, Rings does the rest).
- `liquidity.pools`, `liquidity.add`, `liquidity.close`, `liquidity.claim`: positions on Meteora (DLMM, DLMM Pro,
  DAMM v2) and Raydium (CLMM, CPMM) pools, paid privately and held by Rings for the account; closing or claiming
  pays back into the private balance. Ranges are given as prices; `binOf` turns a price into the pool's bin or tick.
- `perps.order`, `perps.close`, `perps.cancel`, `perps.account`: perpetuals through the Rings pool on HyperEVM,
  which trades on Hyperliquid from one shared account. `perps.fund` brings USDC in from the private balance and
  `perps.withdraw` sends it back.
- `webhooks.create`, `webhooks.list`, `webhooks.remove`, `webhooks.deliveries`, `webhooks.test`, `webhooks.enable`:
  the account's webhooks for new and graduated Rings Launch coins and for its own offers, deals and orders;
  `verifyWebhook` checks a delivery came from Rings.
- `data`: public reads, no account needed: the Rings Launch board, one coin, the OTC desk's blocks and buy requests.
  The same reads are served as JSON at https://api.rings.run/v1 (OpenAPI spec at `/v1/openapi.json`).

The OTC desk comes in a later version.

## Webhooks

Rings posts each event as JSON to the webhook's https URL with a `rings-signature` header, `t=<unix time>,v1=<hex>`:
an HMAC-SHA256 of `<t>.<body>` with the webhook's secret, which `webhooks.create` returns once.

```ts
import { verifyWebhook } from "@ringssol/sdk";

// rawBody: the request body exactly as received
if (!verifyWebhook(secret, rawBody, String(req.headers["rings-signature"] ?? ""))) return res.writeHead(401).end();
```

Events:

- `coin.launched`, `coin.graduated`: Rings Launch coins, for everyone.
- `offer.received`: a first offer on one of your blocks, bidding closed on your sealed-bid auction, or an answer to
  your buy request.
- `deal.started`, `deal.funded`, `deal.sealed`, `deal.unwound` (called off or unwound): your OTC deals, with your
  `role` in each.
- `order.filled`: one of your DEX or terminal orders filled.

Events about offers, deals and orders go only to the webhooks of the account they are about, and never name the other
side. `WebhookPayload` types each event's body.

Answer with a 2xx within 8 seconds. A delivery that fails is tried again for about a day, and a webhook whose
deliveries fail 15 events in a row turns off until `webhooks.enable`. An event can arrive twice: its `id` (also in the
`rings-event-id` header) tells them apart. Events never name who launched, traded or dealt. `examples/webhooks.ts` is a
complete receiver.

## Perps

The pool account is the one the wallet has on dex.rings.run: its key comes from the wallet's signature of the same
fixed message. Sizes are in coins and prices in dollars; USDC amounts are bigints with 6 decimals.

```ts
await rings.perps.fund("USDC", 25_000_000n); // 25 USDC from the private balance, deposited once it lands
const long = await rings.perps.order({ coin: "SOL", side: "buy", size: 0.5 });
await rings.perps.order({ coin: "SOL", side: "sell", size: 0.5, trigger: long.fill!.price * 0.9, reduceOnly: true }); // stop-loss
console.log(await rings.perps.account());
await rings.perps.close("SOL");
```

A market order goes into the pool's next batch and comes back filled or refused, at most 5% past Hyperliquid's mid
unless `price` or `slippage` says otherwise. Orders with a `price` and `kind: "limit"`, or with a `trigger`, wait
at Rings for up to 30 days. Cancelling one costs the pool's cancel fee, listed with its markets and limits in
`perps.info()`. Funding from the private balance is mainnet only: on testnet, send test USDC to the account's address
and call `perps.deposit()`. Testnet withdrawals pay that address.

## Keys

The secret key never leaves your process. Signing in derives the account's keys locally from the wallet's signature
over a fixed message, and the perps key from its signature of another; Rings only receives public keys. Keep that secret key safe, and never sign the Rings key
message anywhere else: whoever has the signature can spend the private balance.

## License

MIT
