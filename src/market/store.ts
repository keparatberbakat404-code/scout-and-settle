/**
 * Hire store: one record per hire, linking buyer, price, payment and the
 * delivered brief. Backed by a JSON file, same pattern as the ledger.
 * The store is the full hire history (including dry-run rehearsals); the
 * ledger only ever receives REAL payments.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { LedgerSource } from "./ledger.js";
import type { Brief } from "../agents/brief.js";

export type HireStatus = "delivered" | "failed";

export interface HireRecord {
  id: string;
  ts: string; // ISO timestamp
  buyer: string;
  buyerAccountId: string | null;
  topic: string;
  /** Price actually charged, taken from the scout's ENS price record. */
  priceAmount: string;
  priceAsset: string;
  /** Scout payment account the price was paid to (from ENS records). */
  paymentAccount: string;
  paymentChain: string | null;
  paymentMode: "real" | "dry-run";
  paymentStatus: "confirmed" | "simulated" | "verified";
  paymentTxId: string | null;
  /** HashScan link for real payments; null for dry-run. */
  explorerUrl: string | null;
  /**
   * `third-party` ONLY for mirror-verified payments from an external
   * buyer's own account. Everything we sign or simulate ourselves is
   * `self-test`. See ARCHITECTURE.md, design decision 2.
   */
  source: LedgerSource;
  status: HireStatus;
  briefId: string | null;
  briefPath: string | null;
  generator: "llm" | "template" | null;
  /** Post-sale treasury step outcome, when the treasury service is wired. */
  treasuryAction?: "swap" | "skip" | null;
  /** Treasury swap transaction id (real) or `dry-run:` id; null on skip. */
  treasuryTxId?: string | null;
}

export class HireStore {
  private records: HireRecord[] = [];

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      this.records = JSON.parse(raw) as HireRecord[];
    } catch {
      this.records = [];
    }
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(this.records, null, 2));
  }

  async record(rec: HireRecord): Promise<HireRecord> {
    this.records.push(rec);
    await this.persist();
    return rec;
  }

  /** Replace a stored record in place (e.g. annotating the treasury step). */
  async update(rec: HireRecord): Promise<void> {
    const i = this.records.findIndex((r) => r.id === rec.id);
    if (i < 0) throw new Error(`hire ${rec.id} not in store`);
    this.records[i] = rec;
    await this.persist();
  }

  all(): HireRecord[] {
    return [...this.records];
  }

  find(id: string): HireRecord | null {
    return this.records.find((r) => r.id === id) ?? null;
  }
}

/** Persist a brief as a markdown file under `<dataDir>/briefs/`. */
export async function saveBrief(
  dataDir: string,
  brief: Brief,
): Promise<string> {
  const dir = join(dataDir, "briefs");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${brief.hireId}.md`);
  const header = [
    `<!-- brief ${brief.id} | hire ${brief.hireId} | generator ${brief.generator}` +
      `${brief.model ? ` | model ${brief.model}` : ""} | ${brief.createdAt} -->`,
    "",
  ].join("\n");
  await writeFile(path, header + brief.markdown + "\n");
  return path;
}
