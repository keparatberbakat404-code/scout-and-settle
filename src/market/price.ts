/**
 * Parse the scout's published price record ("agent.price" text record).
 * Accepted shapes: "2 HBAR", "0.5 USDC", "10" (asset defaults to HBAR).
 * Returns null for anything unparseable so the market fails loudly instead
 * of guessing a price.
 */
export interface ParsedPrice {
  amount: number;
  asset: string;
}

export function parsePrice(raw: string | null): ParsedPrice | null {
  if (!raw) return null;
  const m = raw.trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]{2,10})?$/);
  if (!m) return null;
  const amount = Number(m[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return { amount, asset: (m[2] ?? "HBAR").toUpperCase() };
}
