# Changelog

## 0.7.0

- Perps moved to Phoenix (Solana), same perps account as on dex.rings.run. Cross and isolated margin, market and limit
  orders, TP/SL. The API changed with it:
  - new `quote`, `setExits` and `fills()`
  - `order` takes `takeProfit`, `stopLoss`, `margin`, `leverage` and `tif`, and returns what `filled` plus the resting
    `order`. `kind` and `trigger` are gone
  - `cancel` returns the tx and how much of the order had `filled` before it
  - `account()` now has `value`, `free` and `withdrawable`
  - `withdraw` returns what reaches the private balance
  - removed `info`, `wait`, `quoteWithdraw` and the testnet
- The Hyperliquid pool 0.6.0 traded through is closed.
- Private payments keep working once mainnet starts checking prover signatures (0.6.0 and older can't pay after that).
- The same key can be used on mainnet and devnet in one process.
- More reliable balance reads.
- Needs Node 22.12+ (because of `@heliuslabs/spr`).
- `@heliuslabs/spr` 0.10.0-alpha, and `@ellipsis-labs/rise` 0.16.2 (Phoenix's SDK).

## 0.6.0

- `perps`: perpetuals through the Rings pool on HyperEVM (`info`, `price`, `account`, `order`, `close`, `cancel`,
  `wait`), funded from the private balance (`quoteFund`, `fund`, `deposit`) and back to it (`quoteWithdraw`,
  `withdraw`). The pool account is the one the wallet has on dex.rings.run.
- `launch.create` takes a `basket`: the holders' share paid in 2 to 10 coins, one per payout round in turn.
- `launch.create` no longer offers Pump.fun.
- `Shield`: `mint` and `until` are null while that coin's launch is still under way.
- A $RINGS pair takes no holders', creator or burn share: all of it goes to the $RINGS flywheel.
- `dex.order` prices the order for the route Jupiter takes at that moment, routes through other coins included, and
  looks again if the route moves before Rings takes the order.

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
