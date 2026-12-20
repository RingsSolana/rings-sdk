// opens a small long on phoenix with tp/sl, then closes it. fund the perps account first, e.g.
// rings.perps.fund("USDC", 20_000_000n) for 20 USDC. real money, phoenix is mainnet only
//   WALLET_SECRET=... HELIUS_KEY=... npx tsx examples/perps.ts [coin] [size]
import { Rings } from "../src/index.js";

const [coin = "SOL", size = "0.1"] = process.argv.slice(2);

const rings = await Rings.connect({ secretKey: process.env.WALLET_SECRET!, heliusKey: process.env.HELIUS_KEY! });
const account = await rings.perps.account();
console.log(`perps account ${account.address}: ${Number(account.value) / 1e6} USDC, ${account.positions.length} positions`);

const price = await rings.perps.price(coin);
const order = { coin, side: "buy" as const, size: Number(size), takeProfit: price * 1.1, stopLoss: price * 0.95 };
const quote = await rings.perps.quote(order);
if (quote.problem) throw new Error(quote.problem);
console.log(`${quote.size} ${coin} for about ${Number(quote.value) / 1e6} USDC, fee ${Number(quote.fee) / 1e6}, liquidated at ${quote.liquidationPrice}`);

const opened = await rings.perps.order(order);
console.log(`long ${opened.filled?.size} ${coin} at ${opened.filled?.price}`, opened.exitsError ?? "");

const closed = await rings.perps.close(coin);
console.log(`closed at ${closed.filled?.price}: https://solscan.io/tx/${closed.signature}`);
process.exit(0);
