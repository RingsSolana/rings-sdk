// The first ten coins of the Rings Launch board. No account needed.
//   npx tsx examples/board.ts
import { data } from "../src/index.js";

const { tokens } = await data.board();
for (const t of tokens.slice(0, 10)) console.log(t.symbol.padEnd(12), t.name.padEnd(28), t.mint);
