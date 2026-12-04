/**
 * The hire service: the scout's public endpoint logic.
 *
 * quote -> pay -> produce -> deliver, with the price ALWAYS read live
 * from the scout's ENS profile (never hard-coded) and the payment leg
 * behind the Hedera gateway interface, so the flow runs end to end in
 * dry-run mode today and only the signature waits on key provisioning.
 *
 * Source tagging (ARCHITECTURE.md, design decision 2):
 * - A hire is `third-party` ONLY when the buyer supplies a real Hedera
 *   transaction id and the mirror node verifies it paid the quoted price
 *   into the scout's ENS-published payment account.
 * - Payments through our own gateway (our keys) and all dry-run payments
 *   are `self-test`, and dry-run payments never reach the revenue ledger.
 */
import { randomUUID } from "node:crypto";
import type { PublicClient } from "viem";
import { resolveAgent, type AgentProfile } from "../ens/discovery.js";
import { parsePrice, type ParsedPrice } from "./price.js";
import { Ledger, type LedgerSource } from "./ledger.js";
import { HireStore, saveBrief, type HireRecord } from "./store.js";
import {
  produceBrief,
  type LlmTransport,
} from "../agents/brief.js";
import {
  verifyIncomingPayment,
  type PaymentGateway,
} from "../hedera/payments.js";
import type { HederaNetwork } from "../hedera/accounts.js";

export interface ProfileProvider {
  getProfile(): Promise<AgentProfile>;
}

/** Production provider: resolves the scout's ENS name live. */
export class EnsProfileProvider implements ProfileProvider {
  constructor(
    private readonly client: PublicClient,
    private readonly name: string,
  ) {}

  getProfile(): Promise<AgentProfile> {
    return resolveAgent(this.client, this.name);
  }
}

/**
 * Fixed-profile provider for tests and for the dashboard's demo mode
 * (used until our own ENS name is registered). The profile is shaped
 * exactly like live ENS output; the hire logic cannot tell the
 * difference, which is the point: pricing always flows through the
 * profile's records.
 */
export class StaticProfileProvider implements ProfileProvider {
  constructor(private readonly profile: AgentProfile) {}

  async getProfile(): Promise<AgentProfile> {
    return this.profile;
  }
}

export interface HireRequest {
  /** Buyer label (ENS name, account label, or free text). */
  buyer: string;
  /** Buyer's Hedera account id, when known. */
  buyerAccountId?: string;
  topic: string;
  /**
   * A real Hedera transaction id proving the buyer already paid from
   * their own account. Verified against the mirror node; the only route
   * to a `third-party` tag.
   */
  paymentTxId?: string;
}

export interface Quote {
  profile: AgentProfile;
  price: ParsedPrice;
}

/**
 * The post-sale treasury step (SaucerSwap conversion), wired optionally:
 * the hire flow works without it, and with it every delivered hire runs
 * the step and the hire record is annotated with the outcome.
 */
export interface TreasuryStep {
  afterSale(input: {
    hireId: string;
    saleTxId: string | null;
    saleAmountHbar: string;
    source: LedgerSource;
  }): Promise<{ action: "swap" | "skip"; txId: string | null }>;
}

export interface HireServiceDeps {
  profiles: ProfileProvider;
  gateway: PaymentGateway;
  ledger: Ledger;
  store: HireStore;
  dataDir: string;
  hederaNetwork: HederaNetwork;
  llm?: LlmTransport | null;
  fetchFn?: typeof fetch;
  treasury?: TreasuryStep;
}

export class HireService {
  constructor(private readonly deps: HireServiceDeps) {}

  /** Live quote: resolve the profile and parse its published price. */
  async quote(): Promise<Quote> {
    const profile = await this.deps.profiles.getProfile();
    const price = parsePrice(profile.price);
    if (!price) {
      throw new Error(
        `scout ${profile.name} has no parseable agent.price record ` +
          `(got: ${JSON.stringify(profile.price)})`,
      );
    }
    if (!profile.paymentAccount) {
      throw new Error(
        `scout ${profile.name} has no agent.payment.account record`,
      );
    }
    return { profile, price };
  }

  async hire(req: HireRequest): Promise<HireRecord> {
    const { profile, price } = await this.quote();
    const id = randomUUID().slice(0, 8);
    const priceAmount = String(price.amount);
    const paymentAccount = profile.paymentAccount as string;

    let paymentMode: HireRecord["paymentMode"];
    let paymentStatus: HireRecord["paymentStatus"];
    let paymentTxId: string | null;
    let explorerUrl: string | null;
    let source: HireRecord["source"];
    let payerAccount = req.buyerAccountId ?? "external-buyer";

    if (req.paymentTxId) {
      // External buyer claiming they paid: verify or refuse the hire.
      const verified = await verifyIncomingPayment(
        this.deps.hederaNetwork,
        req.paymentTxId,
        paymentAccount,
        priceAmount,
        this.deps.fetchFn,
      );
      if (!verified) {
        throw new Error(
          `payment ${req.paymentTxId} did not verify as >= ${priceAmount} ` +
            `${price.asset} into ${paymentAccount}; hire refused`,
        );
      }
      paymentMode = "real";
      paymentStatus = "verified";
      paymentTxId = verified.txId;
      explorerUrl = verified.explorerUrl;
      source = "third-party";
      payerAccount = verified.fromAccountId;
    } else {
      const receipt = await this.deps.gateway.pay({
        fromAccountId: payerAccount,
        toAccountId: paymentAccount,
        amountHbar: priceAmount,
        memo: `hire ${id}`,
      });
      paymentMode = receipt.mode;
      paymentStatus = receipt.status;
      paymentTxId = receipt.txId;
      explorerUrl = receipt.explorerUrl;
      // Gateway payments are signed (or simulated) by us: self-test.
      source = "self-test";
    }

    const brief = await produceBrief(
      { hireId: id, topic: req.topic, buyer: req.buyer },
      { llm: this.deps.llm, fetchFn: this.deps.fetchFn },
    );
    const briefPath = await saveBrief(this.deps.dataDir, brief);

    const record: HireRecord = {
      id,
      ts: new Date().toISOString(),
      buyer: req.buyer,
      buyerAccountId: payerAccount,
      topic: req.topic,
      priceAmount,
      priceAsset: price.asset,
      paymentAccount,
      paymentChain: profile.paymentChain,
      paymentMode,
      paymentStatus,
      paymentTxId,
      explorerUrl,
      source,
      status: "delivered",
      briefId: brief.id,
      briefPath,
      generator: brief.generator,
    };
    await this.deps.store.record(record);

    // Only REAL payments enter the revenue ledger. Dry-run rehearsals
    // live in the hire store only, so the ledger stays auditable.
    if (paymentMode === "real" && paymentTxId) {
      await this.deps.ledger.record({
        kind: "revenue",
        counterparty: req.buyer,
        memo: `brief sale: ${req.topic}`,
        amount: priceAmount,
        asset: price.asset,
        network: `hedera-${this.deps.hederaNetwork}`,
        txHash: paymentTxId,
        source,
      });
    }

    // Post-sale treasury step (SaucerSwap conversion of a fixed share of
    // the earnings). Runs in whatever mode the treasury gateway is in;
    // dry-run outcomes annotate the hire record but never the ledger.
    if (this.deps.treasury) {
      const step = await this.deps.treasury.afterSale({
        hireId: id,
        saleTxId: paymentMode === "real" ? paymentTxId : null,
        saleAmountHbar: priceAmount,
        source,
      });
      record.treasuryAction = step.action;
      record.treasuryTxId = step.txId;
      await this.deps.store.update(record);
    }

    return record;
  }
}
