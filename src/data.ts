// Public Rings data: no account, no keys.

const BASE = "https://rings.run";

async function get<T>(path: string, base = BASE): Promise<T> {
  const res = await fetch(base + path);
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `Rings answered ${res.status}`);
  return data;
}

export interface LaunchCoin {
  mint: string;
  name: string;
  symbol: string;
  [field: string]: unknown;
}

/** Rings Launch's board: every coin launched there, with its pair and market data. */
export async function board(opts: { api?: string } = {}) {
  return get<{ tokens: LaunchCoin[]; pairs: unknown[]; usd: Record<string, number | null>; feeBps: number }>("/api/launch/tokens", opts.api);
}

/** One launched coin. */
export async function coin(mint: string, opts: { api?: string } = {}) {
  return get<Record<string, unknown>>(`/api/launch/tokens/${mint}`, opts.api);
}

/** Open blocks on the OTC desk. The sellers are never named. */
export async function blocks(opts: { api?: string } = {}) {
  return get<Record<string, unknown>>("/api/blocks", opts.api);
}

/** Open buy requests on the OTC desk. */
export async function requests(opts: { api?: string } = {}) {
  return get<Record<string, unknown>>("/api/requests", opts.api);
}

/** What Rings has earned, by product. */
export async function revenue(opts: { api?: string } = {}) {
  return get<Record<string, unknown>>("/api/revenue", opts.api);
}
