import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export type LedgerKind = "revenue" | "cost";
export type LedgerSource = "third-party" | "self-test";

export interface LedgerEntry {
  ts: string; // ISO timestamp
  kind: LedgerKind;
  /** Who the money moved with (agent name, account id, or address). */
  counterparty: string;
  /** What happened, e.g. "brief sale: SOL price outlook". */
  memo: string;
  amount: string; // decimal string, in `asset` units
  asset: string; // HBAR, USDC, ...
  network: string; // hedera-testnet, sepolia, ...
  txHash: string;
  /** Explorer URL where the transaction can be verified (HashScan etc.). */
  explorerUrl: string;
  /**
   * Whether this counts toward the Hedera "Most Profitable Agent" revenue
   * claim. Self-test payments (our own wallets/agents) NEVER count.
   */
  source: LedgerSource;
}

const EXPLORERS: Record<string, (txHash: string) => string> = {
  "hedera-testnet": (h) => `https://hashscan.io/testnet/transaction/${h}`,
  "hedera-mainnet": (h) => `https://hashscan.io/mainnet/transaction/${h}`,
  sepolia: (h) => `https://sepolia.etherscan.io/tx/${h}`,
  mainnet: (h) => `https://etherscan.io/tx/${h}`,
};

export function explorerUrlFor(network: string, txHash: string): string {
  const make = EXPLORERS[network];
  return make ? make(txHash) : txHash;
}

/** Append-only ledger backed by a JSON file. The file is the source of truth. */
export class Ledger {
  private entries: LedgerEntry[] = [];

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      this.entries = JSON.parse(raw) as LedgerEntry[];
    } catch {
      this.entries = [];
    }
  }

  async record(
    entry: Omit<LedgerEntry, "ts" | "explorerUrl"> & { ts?: string },
  ): Promise<LedgerEntry> {
    const full: LedgerEntry = {
      ...entry,
      ts: entry.ts ?? new Date().toISOString(),
      explorerUrl: explorerUrlFor(entry.network, entry.txHash),
    };
    this.entries.push(full);
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(this.entries, null, 2));
    return full;
  }

  all(): LedgerEntry[] {
    return [...this.entries];
  }

  /** Revenue that counts for the Most Profitable Agent claim. */
  thirdPartyRevenue(): LedgerEntry[] {
    return this.entries.filter(
      (e) => e.kind === "revenue" && e.source === "third-party",
    );
  }

  totals(): { revenue: number; costs: number; byAsset: Record<string, number> } {
    const byAsset: Record<string, number> = {};
    let revenue = 0;
    let costs = 0;
    for (const e of this.entries) {
      const amt = Number(e.amount);
      if (!Number.isFinite(amt)) continue;
      const signed = e.kind === "revenue" ? amt : -amt;
      byAsset[e.asset] = (byAsset[e.asset] ?? 0) + signed;
      if (e.kind === "revenue") revenue += amt;
      else costs += amt;
    }
    return { revenue, costs, byAsset };
  }
}
