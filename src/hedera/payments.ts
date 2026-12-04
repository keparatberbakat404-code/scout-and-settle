/**
 * Hedera payment gateway for the hire flow.
 *
 * The signing step is isolated behind this interface: while no keys are
 * provisioned, `createPaymentGateway` returns the dry-run gateway so the
 * whole hire flow runs end to end without a signature. Once the local
 * keys file exists (agent-wallet provisioning, 2026-12-04), the factory
 * returns the real gateway, which executes the transfer through the
 * Hedera Agent Kit's transfer_hbar_tool signed with the payer role's
 * local key (kit.ts / signing.ts). Tama's portal accounts are never
 * used by either gateway.
 *
 * Honesty rules baked in here:
 * - A dry-run receipt is labelled `dry-run:` and carries NO explorer URL.
 *   Nothing in this codebase ever fabricates a HashScan link.
 * - Payments signed with our own keys are our own money moving, so the
 *   hire service tags them `self-test`. The only path to a `third-party`
 *   tag is a real transaction id supplied by an external buyer and
 *   verified against the mirror node (see verifyIncomingPayment).
 */
import { randomUUID } from "node:crypto";
import {
  mirrorNodeBaseUrl,
  tinybarToHbar,
  type HederaConfig,
  type HederaNetwork,
} from "./accounts.js";
import { kitTransferHbar } from "./kit.js";
import { roleForAccountId } from "./signing.js";
import { explorerUrlFor } from "../market/ledger.js";

export interface PaymentRequest {
  /** Payer account id (the buyer's own account for third-party hires). */
  fromAccountId: string;
  /** Scout payment account, read from the scout's ENS records. */
  toAccountId: string;
  /** Decimal string in HBAR, e.g. "2" or "0.5". */
  amountHbar: string;
  /** Memo attached to the transfer (the hire id). */
  memo: string;
}

export interface PaymentReceipt {
  mode: "real" | "dry-run";
  status: "confirmed" | "simulated";
  /** Real Hedera transaction id, or `dry-run:<uuid>` in dry-run mode. */
  txId: string;
  /** Ledger network tag, e.g. "hedera-testnet". */
  network: string;
  /** HashScan URL for real payments; null for dry-run (never fabricated). */
  explorerUrl: string | null;
  amountHbar: string;
  fromAccountId: string;
  toAccountId: string;
}

export interface PaymentGateway {
  readonly mode: "real" | "dry-run";
  /** True only when the gateway can actually sign (keys provisioned). */
  readonly keysReady: boolean;
  pay(req: PaymentRequest): Promise<PaymentReceipt>;
}

/** Exact decimal-string HBAR -> tinybar conversion (no float drift). */
export function hbarToTinybar(amountHbar: string): bigint {
  const m = amountHbar.trim().match(/^([0-9]+)(?:\.([0-9]{1,8}))?$/);
  if (!m) throw new Error(`invalid HBAR amount: ${amountHbar}`);
  const whole = BigInt(m[1]);
  const frac = BigInt((m[2] ?? "").padEnd(8, "0") || "0");
  return whole * 100_000_000n + frac;
}

/**
 * Dry-run gateway: simulates the payment leg so the hire flow can run end
 * to end before key provisioning. Receipts are unmistakably simulated.
 */
export class DryRunPaymentGateway implements PaymentGateway {
  readonly mode = "dry-run" as const;
  readonly keysReady = false;

  constructor(private readonly network: HederaNetwork) {}

  async pay(req: PaymentRequest): Promise<PaymentReceipt> {
    return {
      mode: "dry-run",
      status: "simulated",
      txId: `dry-run:${randomUUID()}`,
      network: `hedera-${this.network}`,
      explorerUrl: null,
      amountHbar: req.amountHbar,
      fromAccountId: req.fromAccountId,
      toAccountId: req.toAccountId,
    };
  }
}

/**
 * Real gateway: signs with OUR keys via the Hedera Agent Kit. It can
 * only pay FROM one of our own role accounts (the payer's key must be
 * local); an unknown payer is refused, because an external buyer pays
 * from their own account and proves it with a transaction id instead
 * (the verifyIncomingPayment path in the hire service).
 */
export class AgentKitPaymentGateway implements PaymentGateway {
  readonly mode = "real" as const;
  readonly keysReady = true;

  constructor(private readonly config: HederaConfig) {}

  async pay(req: PaymentRequest): Promise<PaymentReceipt> {
    const role = roleForAccountId(this.config, req.fromAccountId);
    if (!role) {
      throw new Error(
        `payment gateway signs only for our own accounts; payer ${req.fromAccountId} ` +
          "is not one of them (external buyers pay from their own account and supply the tx id)",
      );
    }
    const amount = Number(req.amountHbar);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`invalid payment amount: ${req.amountHbar}`);
    }
    const { txId } = await kitTransferHbar(
      this.config,
      role,
      [{ accountId: req.toAccountId, amountHbar: amount }],
      req.memo,
    );
    const network = `hedera-${this.config.network}`;
    return {
      mode: "real",
      status: "confirmed",
      txId,
      network,
      explorerUrl: explorerUrlFor(network, txId),
      amountHbar: req.amountHbar,
      fromAccountId: req.fromAccountId,
      toAccountId: req.toAccountId,
    };
  }
}

/**
 * Pick the gateway for the current config: dry-run while keys are
 * unprovisioned, the Agent Kit signing gateway once they are.
 */
export function createPaymentGateway(config: HederaConfig): PaymentGateway {
  if (!config.keysProvisioned) {
    return new DryRunPaymentGateway(config.network);
  }
  return new AgentKitPaymentGateway(config);
}

export interface VerifiedPayment {
  txId: string;
  fromAccountId: string;
  toAccountId: string;
  amountHbar: string;
  consensusTimestamp: string;
  network: string;
  explorerUrl: string;
}

interface MirrorTxResponse {
  transactions?: Array<{
    transaction_id: string;
    result?: string;
    consensus_timestamp?: string;
    transfers?: Array<{ account: string; amount: number }>;
  }>;
}

/**
 * Pure check over a mirror-node transaction payload: the transaction must
 * have succeeded and must contain a transfer INTO `expectedTo` of at least
 * `minAmountHbar`. Returns the largest matching credit, or null.
 */
export function matchIncomingPayment(
  raw: MirrorTxResponse,
  expectedTo: string,
  minAmountHbar: string,
): { fromAccountId: string; amountTinybar: number; consensusTimestamp: string } | null {
  const tx = raw.transactions?.[0];
  if (!tx || tx.result !== "SUCCESS" || !tx.transfers) return null;
  const minTiny = hbarToTinybar(minAmountHbar);
  let best: { amount: number } | null = null;
  for (const t of tx.transfers) {
    if (t.account === expectedTo && BigInt(t.amount) >= minTiny) {
      if (!best || t.amount > best.amount) best = { amount: t.amount };
    }
  }
  if (!best) return null;
  // The payer is the largest debit in the same transaction.
  let payer = "";
  let biggestDebit = 0;
  for (const t of tx.transfers) {
    if (t.amount < biggestDebit) {
      biggestDebit = t.amount;
      payer = t.account;
    }
  }
  return {
    fromAccountId: payer,
    amountTinybar: best.amount,
    consensusTimestamp: tx.consensus_timestamp ?? "",
  };
}

/**
 * Verify, against the public mirror node, that transaction `txId` really
 * paid at least `minAmountHbar` into the scout's account. This is the ONLY
 * route by which a hire can be tagged `third-party`.
 */
export async function verifyIncomingPayment(
  network: HederaNetwork,
  txId: string,
  expectedTo: string,
  minAmountHbar: string,
  fetchFn: typeof fetch = fetch,
): Promise<VerifiedPayment | null> {
  const url = `${mirrorNodeBaseUrl(network)}/api/v1/transactions/${encodeURIComponent(txId)}`;
  const res = await fetchFn(url);
  if (!res.ok) return null;
  const raw = (await res.json()) as MirrorTxResponse;
  const match = matchIncomingPayment(raw, expectedTo, minAmountHbar);
  if (!match) return null;
  const networkTag = `hedera-${network}`;
  return {
    txId,
    fromAccountId: match.fromAccountId,
    toAccountId: expectedTo,
    amountHbar: tinybarToHbar(match.amountTinybar),
    consensusTimestamp: match.consensusTimestamp,
    network: networkTag,
    explorerUrl: explorerUrlFor(networkTag, txId),
  };
}
