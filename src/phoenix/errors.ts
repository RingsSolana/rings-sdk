// readable messages for phoenix and solana errors
const WORDS: Record<string, string> = {
  "20481": "Not enough free margin for this order.",
  "20482": "That would leave the account short of margin.",
  "20484": "That's more than is free to withdraw right now.",
  "24577": "A post-only order would trade at once at this price, so Phoenix refused it.",
  "24578": "The book couldn't fill this order within its price.",
  "24579": "Too many open orders in this market.",
  "24580": "A reduce-only order needs an open position the other way.",
  "24581": "This market is at its open-interest cap right now.",
  "24582": "That price is too far from the mark.",
  "24585": "It would trade against your own resting order.",
  "24586": "This market's order book is full right now: a price closer to the market's may fit.",
  "24588": "A reduce-only order needs an open position the other way.",
  "24589": "That price is outside the band Phoenix allows for this market right now.",
  "24590": "This market is outside its trading hours and its book is outside Phoenix's price band.",
  "16385": "Phoenix doesn't allow this account to do that right now.",
  "16386": "The Phoenix account isn't open yet: fund it first.",
  "16387": "There's no open position in that market.",
  "16388": "This account holds as many positions as it can.",
  "16390": "This market trades with isolated margin only.",
  "16391": "This market trades with isolated margin only.",
  "16392": "That isolated account already holds a position in another market.",
  "16418": "This account can only reduce positions right now.",
  "8193": "Phoenix isn't taking this action right now.",
  "8449": "This market isn't taking this action right now.",
  "8201": "Phoenix can't pay this withdrawal right now.",
  "12289": "Phoenix's price for this market is stale.",
  "12305": "Phoenix's price for this market is stale.",
};

const raw = (e: unknown) => `${(e as Error)?.message ?? String(e)} ${JSON.stringify((e as { data?: unknown })?.data ?? (e as { err?: unknown })?.err ?? "")}`;

// the program's custom error code from a failed tx, or null
export function errorCode(e: unknown): string | null {
  const text = raw(e);
  const hex = /custom program error: 0x([0-9a-f]+)/i.exec(text)?.[1];
  return /"Custom":\s*(\d+)/.exec(text)?.[1] ?? (hex ? String(parseInt(hex, 16)) : null);
}

export function explain(e: unknown): string {
  const text = raw(e);
  if (/insufficient lamports|InsufficientFundsForRent|insufficient funds for fee|Attempt to debit an account but found no record/i.test(text)) return "The perps key needs more SOL for network costs.";
  const code = errorCode(e);
  // flight takes the rings fee like a withdrawal, so its margin error is really the order's
  if (code === "20484" && /F1ightu9/.test(text)) return WORDS["20481"]!;
  if (code === "20481" && /CollateralWithdraw/.test(text)) return WORDS["20484"]!;
  if (code && WORDS[code]) return WORDS[code]!;
  const http = /failed with HTTP (\d{3})/.exec(text)?.[1];
  if (http === "429") return "Phoenix is taking too many requests from this address just now.";
  if (http) return `Phoenix answered ${http}.`;
  if (/expired before landing|blockhash not found/i.test(text)) return "The network didn't take it in time.";
  if (/not confirmed in time/i.test(text)) return "The network hasn't confirmed it yet, so it may still go through.";
  return ((e as Error)?.message ?? String(e)).replace(/\s+/g, " ").trim().slice(0, 300) || "It didn't go through.";
}
