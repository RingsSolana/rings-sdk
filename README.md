# @ringsrun/sdk

Private balances and private swaps on [Rings](https://rings.run), from Node.

A Rings account keeps coins in a private balance: what it holds and what it pays can't be read from the chain. This
package signs in with a wallet's secret key and opens the same account that wallet has on rings.run.

```
npm install @ringsrun/sdk
```

Node 20 or later, and a [Helius](https://www.helius.dev) API key: the private balance is read and proven through it.

```ts
import { Rings, SOL } from "@ringsrun/sdk";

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
- `data`: public reads, no account needed: the Rings Launch board, one coin, the OTC desk's blocks and buy requests.

More (launching coins, liquidity, bridging, the OTC desk) comes in later versions.

## Keys

The secret key never leaves your process. Signing in derives the account's keys locally from the wallet's signature
over a fixed message; Rings only receives public keys. Keep that secret key safe, and never sign the Rings key
message anywhere else: whoever has the signature can spend the private balance.

## License

MIT
