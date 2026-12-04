/**
 * Live market research for the scout's briefs.
 *
 * Evidence comes from Polymarket's public Gamma API (no key required):
 * the scout sells briefs on live prediction-market questions, so the
 * brief is grounded in a real market's question, prices, volume and
 * resolution rules — fetched at hire time, never hard-coded.
 */

export interface MarketEvidence {
  question: string;
  slug: string;
  url: string;
  outcomes: string[];
  /** Outcome prices in [0, 1], aligned with `outcomes`. */
  prices: number[];
  volume: number;
  liquidity: number;
  endDate: string | null;
  /** Resolution criteria text, trimmed. */
  description: string;
  fetchedAt: string;
}

const GAMMA_BASE = "https://gamma-api.polymarket.com";

interface GammaMarket {
  question?: string;
  slug?: string;
  outcomes?: string; // JSON-encoded string array
  outcomePrices?: string; // JSON-encoded string array
  volume?: string | number;
  liquidity?: string | number;
  endDate?: string | null;
  description?: string;
  active?: boolean;
  closed?: boolean;
}

function parseStringArray(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function toEvidence(
  m: GammaMarket,
  fetchedAt: string,
): MarketEvidence | null {
  if (!m.question || !m.slug) return null;
  const outcomes = parseStringArray(m.outcomes);
  const prices = parseStringArray(m.outcomePrices).map(Number);
  if (outcomes.length === 0 || outcomes.length !== prices.length) return null;
  if (prices.some((p) => !Number.isFinite(p))) return null;
  return {
    question: m.question,
    slug: m.slug,
    url: `https://polymarket.com/market/${m.slug}`,
    outcomes,
    prices,
    volume: Number(m.volume ?? 0),
    liquidity: Number(m.liquidity ?? 0),
    endDate: m.endDate ?? null,
    description: (m.description ?? "").slice(0, 1500),
    fetchedAt,
  };
}

function pickFromMarkets(
  markets: GammaMarket[],
  fetchedAt: string,
): MarketEvidence | null {
  for (const m of markets) {
    if (m.closed) continue;
    const ev = toEvidence(m, fetchedAt);
    if (ev) return ev;
  }
  return null;
}

/**
 * Find the live market that best matches a buyer's topic. Tries the
 * search endpoint first (relevance ranked, events carry nested markets),
 * then falls back to keyword overlap over the highest-volume markets.
 * Returns null when nothing plausible is live — the brief then says so
 * instead of inventing a market.
 */
export async function fetchMarketEvidence(
  topic: string,
  fetchFn: typeof fetch = fetch,
): Promise<MarketEvidence | null> {
  const fetchedAt = new Date().toISOString();

  try {
    const url = `${GAMMA_BASE}/public-search?q=${encodeURIComponent(topic)}`;
    const res = await fetchFn(url);
    if (res.ok) {
      const body = (await res.json()) as {
        events?: Array<{ markets?: GammaMarket[] }>;
      };
      const nested: GammaMarket[] = [];
      for (const ev of body.events ?? []) {
        for (const m of ev.markets ?? []) nested.push(m);
      }
      const picked = pickFromMarkets(nested, fetchedAt);
      if (picked) return picked;
    }
  } catch {
    // fall through to the volume scan
  }

  try {
    const url =
      `${GAMMA_BASE}/markets?active=true&closed=false` +
      `&order=volume&ascending=false&limit=100`;
    const res = await fetchFn(url);
    if (res.ok) {
      const markets = (await res.json()) as GammaMarket[];
      const words = topic
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 3);
      let best: GammaMarket | null = null;
      let bestScore = 0;
      for (const m of markets) {
        const q = (m.question ?? "").toLowerCase();
        const score = words.filter((w) => q.includes(w)).length;
        if (score > bestScore) {
          bestScore = score;
          best = m;
        }
      }
      if (best && bestScore > 0) return toEvidence(best, fetchedAt);
    }
  } catch {
    // no evidence available; the brief producer handles null
  }

  return null;
}
