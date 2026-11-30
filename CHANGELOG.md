# Changelog

## 0.5.0

- Webhooks for the account's own activity: `offer.received`, `deal.started`, `deal.funded`, `deal.sealed`, `deal.unwound` and `order.filled`, sent only to that account's webhooks.
- `WebhookPayload` types each event's body.

## 0.4.0

- `webhooks`: the account's webhooks for new and graduated Rings Launch coins (`create`, `list`, `remove`, `deliveries`, `test`, `enable`), and `verifyWebhook` to check a delivery's signature.
- Signing in through `api.rings.run` opens the same account as rings.run.

## 0.3.0

- `liquidity`: a coin's pools, positions on Meteora DLMM, DLMM Pro and DAMM v2 and on Raydium CLMM and CPMM (`add`, `positions`, `status`, `claim`, `close`), paid privately; `binOf` for price ranges.

## 0.2.0

- `launch`: launch a coin paid privately (`create`, `status`, `wait`, `refund`), the anti-vamp `shield` check, the creator's `rewards` and `claim`.
- `bridge`: `out` to other chains paid privately, `in` from EVM chains, NEAR or Zcash, with quotes and status.
- `withdraw` and `send` refuse an amount above the private balance before sending anything.
- The npm package is `@ringssol/sdk`.

## 0.1.0

- Sign in with a wallet's secret key: the same Rings account and private balance as on rings.run.
- Private balance: `balance`, `add`, `send`, `withdraw`, through your own Helius key.
- Private swaps (`dex.quote`, `dex.swap`) and orders (`dex.order`, `dex.orders`, `dex.orderStatus`, `dex.cancel`). Swaps and orders check the private balance covers every payment before paying any.
- Public data: the launch board, one coin, OTC blocks and buy requests, revenue.
