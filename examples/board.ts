// first 10 coins on the Rings Launch board, no account needed
//   npx tsx examples/board.ts
import { data } from "../src/index.js";

const { tokens } = await data.board();
for (const t of tokens.slice(0, 10)) console.log(t.symbol.padEnd(12), t.name.padEnd(28), t.mint);
