/**
 * Scout treasury step: the on-Hedera DeFi action (ARCHITECTURE.md,
 * design decision 1, "Smartest DeFi Agent" track).
 *
 * After each sale the scout converts a fixed share of its HBAR earnings
 * into a stable HTS token on SaucerSwap (Hedera testnet), keeping the
 * rest in HBAR for operating costs. The decision is rule-based over live
 * pool data (share of sale, per-swap cap, daily cap, minimum size, and a
 * price-impact band against the pool's spot rate), and EVERY decision,
 * swap or skip, is written to the treasury log. Real swaps additionally
 * land in the main ledger as cost entries with their HashScan link.
 *
 * Execution path, as recorded in ARCHITECTURE.md: the pinned Hedera
 * Agent Kit build (@hashgraph/hedera-agent-kit 4.2.0) ships NO native
 * SaucerSwap tool (verified 2026-12-04: zero "saucer" matches in the
 * package tarball; the SaucerSwap plugin that exists is a separate
 * community package, hak-saucerswap-plugin, not part of the kit). So the
 * swap is implemented as a custom tool over the SaucerSwap V1 router
 * contract, exactly the recorded fallback. The tool only BUILDS the
 * contract call; signing stays behind the same keys-presence isolation
 * as the payment gateway (payments.ts).
 *
 * Honesty rules, same as payments.ts:
 * - Unprovisioned config -> dry-run gateway: receipts labelled `dry-run:`,
 *   explorerUrl null, and dry-run swaps NEVER enter the main ledger.
 * - Provisioned config -> the real gateway below: an SDK contract call
 *   signed with the scout's local key (the kit ships no generic
 *   contract-call tool; see kit.ts), with the executed amount read back
 *   from the mirror node rather than trusting the quote.
 * - A HashScan link is only ever generated from a real transaction id.
 *
 * Verified testnet facts (2026-12-04, mirror node + SaucerSwap docs/API):
 * - V1 router (SaucerSwapV1RouterV3): 0.0.19264, EVM 0x...4b40
 * - V2 SwapRouter:                    0.0.1414040, EVM 0x...159398
 * - WHBAR token:                      0.0.15058, 8 decimals
 * - Treasury target (USDC):           0.0.5449, 6 decimals — the USDC leg
 *   of the live WHBAR pool (SaucerSwap pool #3; reserves at check time
 *   ~322,812.7 USDC against ~128,555.7 HBAR). Two other testnet tokens
 *   are also named "USD Coin" (0.0.429274, no SaucerSwap pool found) —
 *   the target is the one the DEX actually trades.
 */
import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  ContractExecuteTransaction,
  ContractFunctionParameters,
  Hbar,
  Status,
} from "@hiero-ledger/sdk";
import {
  accountByRole,
  mirrorNodeBaseUrl,
  tinybarToHbar,
  type HederaConfig,
  type HederaNetwork,
} from "./accounts.js";
import { hbarToTinybar } from "./payments.js";
import { clientForRole } from "./signing.js";
import {
  explorerUrlFor,
  type Ledger,
  type LedgerSource,
} from "../market/ledger.js";

// ---------------------------------------------------------------------------
// Verified SaucerSwap deployment constants
// ---------------------------------------------------------------------------

export interface SaucerSwapDeployment {
  /** SaucerSwapV1RouterV3 — the router the custom tool calls. */
  v1RouterContractId: string;
  /** SaucerSwapV2SwapRouter (recorded for the future V2 path). */
  v2RouterContractId: string;
  whbarTokenId: string;
  whbarDecimals: number;
  targetTokenId: string;
  targetTokenSymbol: string;
  targetTokenDecimals: number;
  /** REST data API base for live pool reads. */
  apiBaseUrl: string;
}

export const SAUCERSWAP_TESTNET: SaucerSwapDeployment = {
  v1RouterContractId: "0.0.19264",
  v2RouterContractId: "0.0.1414040",
  whbarTokenId: "0.0.15058",
  whbarDecimals: 8,
  targetTokenId: "0.0.5449",
  targetTokenSymbol: "USDC",
  targetTokenDecimals: 6,
  apiBaseUrl: "https://test-api.saucerswap.finance",
};

/** Long-zero EVM address for a Hedera account/contract/token id. */
export function accountIdToEvmAddress(id: string): string {
  const num = id.split(".").pop();
  if (!num || !/^[0-9]+$/.test(num)) {
    throw new Error(`not a Hedera id: ${id}`);
  }
  return `0x${BigInt(num).toString(16).padStart(40, "0")}`;
}

/** Format integer base units as a decimal string (no float drift). */
export function formatBaseUnits(value: bigint, decimals: number): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = abs % base;
  const sign = neg ? "-" : "";
  if (frac === 0n) return `${sign}${whole.toString()}`;
  const fracStr = frac
    .toString()
    .padStart(decimals, "0")
    .replace(/0+$/, "");
  return `${sign}${whole.toString()}.${fracStr}`;
}

// ---------------------------------------------------------------------------
// Config + guardrails
// ---------------------------------------------------------------------------

export interface TreasuryConfig {
  network: HederaNetwork;
  deployment: SaucerSwapDeployment;
  /** Share of each sale converted, in basis points (2500 = 25%). */
  shareBps: number;
  /** Guardrail: max HBAR converted in a single swap. */
  perSwapCapHbar: string;
  /** Guardrail: max HBAR converted per UTC day. */
  dailyCapHbar: string;
  /** Below this swap size the step skips (fees would dominate). */
  minSwapHbar: string;
  /** Min-out protection applied to the swap, in basis points. */
  slippageBps: number;
  /**
   * Decision band: if the pool quote for the planned amount lands more
   * than this far below the spot rate, the pool is too thin right now
   * and the step skips instead of eating the impact.
   */
  priceBandBps: number;
}

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`invalid ${key}: ${raw}`);
  }
  return n;
}

export function loadTreasuryConfig(
  network: HederaNetwork,
  env: NodeJS.ProcessEnv = process.env,
): TreasuryConfig {
  if (network !== "testnet") {
    throw new Error(
      `treasury deployment constants are verified for testnet only (got ${network})`,
    );
  }
  const deployment: SaucerSwapDeployment = {
    ...SAUCERSWAP_TESTNET,
    targetTokenId: env.TREASURY_TARGET_TOKEN_ID || SAUCERSWAP_TESTNET.targetTokenId,
  };
  return {
    network,
    deployment,
    shareBps: envInt(env, "TREASURY_SHARE_BPS", 2500),
    perSwapCapHbar: env.TREASURY_PER_SWAP_CAP_HBAR || "10",
    dailyCapHbar: env.TREASURY_DAILY_CAP_HBAR || "25",
    minSwapHbar: env.TREASURY_MIN_SWAP_HBAR || "0.5",
    slippageBps: envInt(env, "TREASURY_SLIPPAGE_BPS", 100),
    priceBandBps: envInt(env, "TREASURY_PRICE_BAND_BPS", 500),
  };
}

// ---------------------------------------------------------------------------
// Pool quotes (SaucerSwap V1 is a Uniswap-V2-style constant-product pool)
// ---------------------------------------------------------------------------

export interface SaucerPool {
  tokenA: { id: string };
  tokenB: { id: string };
  tokenReserveA: string;
  tokenReserveB: string;
}

/**
 * Find the pool for (tokenIn, tokenOut) in a SaucerSwap API pool list and
 * return its reserves oriented to the swap direction, in base units.
 */
export function extractReserves(
  pools: SaucerPool[],
  tokenInId: string,
  tokenOutId: string,
): { reserveIn: bigint; reserveOut: bigint } | null {
  for (const p of pools) {
    if (p.tokenA.id === tokenInId && p.tokenB.id === tokenOutId) {
      return {
        reserveIn: BigInt(p.tokenReserveA),
        reserveOut: BigInt(p.tokenReserveB),
      };
    }
    if (p.tokenB.id === tokenInId && p.tokenA.id === tokenOutId) {
      return {
        reserveIn: BigInt(p.tokenReserveB),
        reserveOut: BigInt(p.tokenReserveA),
      };
    }
  }
  return null;
}

/** V1 quote: constant product with the 0.3% pool fee, integer math. */
export function quoteV1Swap(
  amountIn: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const inWithFee = amountIn * 997n;
  return (inWithFee * reserveOut) / (reserveIn * 1000n + inWithFee);
}

export interface TreasuryQuote {
  /** Expected output for the planned amount, decimal string (token units). */
  expectedOut: string;
  /** Expected output in integer base units. */
  expectedOutBase: string;
  /** Output at the pool's spot rate (no impact), integer base units. */
  spotOutBase: string;
  reserveIn: string;
  reserveOut: string;
}

/**
 * Live quote for swapping `amountHbar` of HBAR into the target token,
 * from the SaucerSwap data API's pool reserves. Returns null when the
 * pool cannot be read (the decision then proceeds on guardrails alone
 * and says so in its reasons).
 */
export async function fetchTreasuryQuote(
  config: TreasuryConfig,
  amountHbar: string,
  fetchFn: typeof fetch = fetch,
): Promise<TreasuryQuote | null> {
  const d = config.deployment;
  const res = await fetchFn(`${d.apiBaseUrl}/pools/full`);
  if (!res.ok) return null;
  const pools = (await res.json()) as SaucerPool[];
  const r = extractReserves(pools, d.whbarTokenId, d.targetTokenId);
  if (!r) return null;
  const amountIn = hbarToTinybar(amountHbar);
  const expected = quoteV1Swap(amountIn, r.reserveIn, r.reserveOut);
  const spot = (amountIn * r.reserveOut) / r.reserveIn;
  return {
    expectedOut: formatBaseUnits(expected, d.targetTokenDecimals),
    expectedOutBase: expected.toString(),
    spotOutBase: spot.toString(),
    reserveIn: r.reserveIn.toString(),
    reserveOut: r.reserveOut.toString(),
  };
}

// ---------------------------------------------------------------------------
// The decision (pure, rule-based, fully logged by the service)
// ---------------------------------------------------------------------------

export interface TreasuryDecision {
  action: "swap" | "skip";
  /** HBAR to convert; "0" when the action is skip. */
  amountHbar: string;
  expectedOut: string | null;
  /** Min-out that will be set on the swap (after slippage protection). */
  minOut: string | null;
  minOutBase: string | null;
  reasons: string[];
}

export function planTreasurySwap(
  config: TreasuryConfig,
  input: {
    saleAmountHbar: string;
    swappedTodayHbar: string;
    quote: TreasuryQuote | null;
  },
): TreasuryDecision {
  const reasons: string[] = [];
  const skip = (amountHbar: string): TreasuryDecision => ({
    action: "skip",
    amountHbar: "0",
    expectedOut: null,
    minOut: null,
    minOutBase: null,
    reasons: [...reasons, `skip: planned amount was ${amountHbar} HBAR`],
  });

  const saleTiny = hbarToTinybar(input.saleAmountHbar);
  let amountTiny = (saleTiny * BigInt(config.shareBps)) / 10_000n;
  reasons.push(
    `share: ${config.shareBps} bps of the ${input.saleAmountHbar} HBAR sale = ${tinybarToHbar(amountTiny)} HBAR`,
  );
  if (amountTiny <= 0n) {
    reasons.push("share rounds to zero");
    return skip("0");
  }

  const perSwapCapTiny = hbarToTinybar(config.perSwapCapHbar);
  if (amountTiny > perSwapCapTiny) {
    amountTiny = perSwapCapTiny;
    reasons.push(`capped by per-swap guardrail at ${config.perSwapCapHbar} HBAR`);
  }

  const dailyCapTiny = hbarToTinybar(config.dailyCapHbar);
  const swappedTiny = hbarToTinybar(input.swappedTodayHbar);
  const remainingDaily = dailyCapTiny - swappedTiny;
  if (remainingDaily <= 0n) {
    reasons.push(
      `daily guardrail exhausted (${input.swappedTodayHbar} of ${config.dailyCapHbar} HBAR already converted today)`,
    );
    return skip(tinybarToHbar(amountTiny));
  }
  if (amountTiny > remainingDaily) {
    amountTiny = remainingDaily;
    reasons.push(
      `capped by remaining daily guardrail at ${tinybarToHbar(remainingDaily)} HBAR`,
    );
  }

  if (amountTiny < hbarToTinybar(config.minSwapHbar)) {
    reasons.push(
      `below the ${config.minSwapHbar} HBAR minimum (fees would dominate)`,
    );
    return skip(tinybarToHbar(amountTiny));
  }

  const amountHbar = tinybarToHbar(amountTiny);
  let expectedOut: string | null = null;
  let minOut: string | null = null;
  let minOutBase: string | null = null;

  if (input.quote) {
    const expected = BigInt(input.quote.expectedOutBase);
    const spot = BigInt(input.quote.spotOutBase);
    const bandFloor =
      (spot * BigInt(10_000 - config.priceBandBps)) / 10_000n;
    if (expected < bandFloor) {
      reasons.push(
        `pool quote ${input.quote.expectedOut} ${config.deployment.targetTokenSymbol} is more than ` +
          `${config.priceBandBps} bps below the spot rate for ${amountHbar} HBAR; pool too thin right now`,
      );
      return skip(amountHbar);
    }
    const minOutBaseBig =
      (expected * BigInt(10_000 - config.slippageBps)) / 10_000n;
    expectedOut = input.quote.expectedOut;
    minOutBase = minOutBaseBig.toString();
    minOut = formatBaseUnits(minOutBaseBig, config.deployment.targetTokenDecimals);
    reasons.push(
      `live pool quote: ${amountHbar} HBAR -> ${expectedOut} ${config.deployment.targetTokenSymbol} ` +
        `(min-out ${minOut} after ${config.slippageBps} bps slippage protection)`,
    );
  } else {
    reasons.push(
      "no live pool quote available; proceeding on guardrails alone, min-out unset",
    );
  }

  reasons.push("decision: swap");
  return { action: "swap", amountHbar, expectedOut, minOut, minOutBase, reasons };
}

// ---------------------------------------------------------------------------
// Custom tool over the SaucerSwap V1 router (the recorded fallback)
// ---------------------------------------------------------------------------

export interface SaucerSwapCall {
  /** Router contract that will execute the swap. */
  contractId: string;
  /** V1 router function (Uniswap-V2-style; "ETH" is HBAR on Hedera). */
  functionName: "swapExactETHForTokens";
  /** Min target-token output, integer base units (0 = unset). */
  amountOutMin: string;
  /** Swap path as EVM addresses: [WHBAR, target token]. */
  path: string[];
  /** Recipient EVM address (the scout). */
  to: string;
  /** Unix seconds; the swap reverts after this. */
  deadline: number;
  /** HBAR sent with the call, in tinybar. */
  payableTinybar: string;
}

export function buildSwapCall(
  config: TreasuryConfig,
  args: {
    amountHbar: string;
    minOutBase: string | null;
    toEvmAddress: string;
    deadline: number;
  },
): SaucerSwapCall {
  const d = config.deployment;
  return {
    contractId: d.v1RouterContractId,
    functionName: "swapExactETHForTokens",
    amountOutMin: args.minOutBase ?? "0",
    path: [
      accountIdToEvmAddress(d.whbarTokenId),
      accountIdToEvmAddress(d.targetTokenId),
    ],
    to: args.toEvmAddress,
    deadline: args.deadline,
    payableTinybar: hbarToTinybar(args.amountHbar).toString(),
  };
}

/**
 * The treasury swap expressed as an Agent-Kit-style tool (name,
 * description, buildCall), so it can be registered with the Hedera Agent
 * Kit when the signing layer is wired. The kit executes contract calls;
 * this tool's job is to build the exact call, which is the part that is
 * fully testable without keys.
 */
export const saucerSwapTool = {
  name: "saucerswap_swap_hbar_for_token",
  description:
    "Swap HBAR into a stable HTS token on SaucerSwap (V1 router) for the " +
    "scout's treasury step. Builds a swapExactETHForTokens call with the " +
    "path [WHBAR, target] and the HBAR amount as the payable value.",
  buildCall: buildSwapCall,
} as const;

// ---------------------------------------------------------------------------
// Swap gateway: signing isolated behind the keys-presence flag (payments.ts)
// ---------------------------------------------------------------------------

export interface TreasurySwapReceipt {
  mode: "real" | "dry-run";
  status: "confirmed" | "simulated";
  /** Real Hedera transaction id, or `dry-run:<uuid>` in dry-run mode. */
  txId: string;
  network: string;
  /** HashScan URL for real swaps; null for dry-run (never fabricated). */
  explorerUrl: string | null;
  amountHbar: string;
  /** Target-token amount received (real) or expected (simulated). */
  amountOut: string | null;
  tokenId: string;
}

export interface TreasurySwapGateway {
  readonly mode: "real" | "dry-run";
  readonly keysReady: boolean;
  swap(req: {
    call: SaucerSwapCall;
    expectedOut: string | null;
    tokenId: string;
  }): Promise<TreasurySwapReceipt>;
}

export class DryRunTreasurySwapGateway implements TreasurySwapGateway {
  readonly mode = "dry-run" as const;
  readonly keysReady = false;

  constructor(private readonly network: HederaNetwork) {}

  async swap(req: {
    call: SaucerSwapCall;
    expectedOut: string | null;
    tokenId: string;
  }): Promise<TreasurySwapReceipt> {
    return {
      mode: "dry-run",
      status: "simulated",
      txId: `dry-run:${randomUUID()}`,
      network: `hedera-${this.network}`,
      explorerUrl: null,
      amountHbar: tinybarToHbar(BigInt(req.call.payableTinybar)),
      amountOut: req.expectedOut,
      tokenId: req.tokenId,
    };
  }
}

interface MirrorSwapTxResponse {
  transactions?: Array<{
    result?: string;
    token_transfers?: Array<{ token_id: string; account: string; amount: number }>;
  }>;
}

/**
 * Read the executed swap output back from the mirror node: the credit of
 * `tokenId` into `accountId` in transaction `txId`, formatted in token
 * units. Polls briefly (the mirror lags consensus by a few seconds) and
 * returns null when the credit cannot be confirmed.
 */
export async function fetchSwapAmountOut(
  network: HederaNetwork,
  txId: string,
  accountId: string,
  tokenId: string,
  decimals: number,
  fetchFn: typeof fetch = fetch,
  attempts = 10,
): Promise<string | null> {
  const url = `${mirrorNodeBaseUrl(network)}/api/v1/transactions/${encodeURIComponent(txId)}`;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchFn(url);
      if (res.ok) {
        const raw = (await res.json()) as MirrorSwapTxResponse;
        const tx = raw.transactions?.[0];
        const credit = tx?.token_transfers?.find(
          (t) => t.token_id === tokenId && t.account === accountId && t.amount > 0,
        );
        if (tx?.result === "SUCCESS" && credit) {
          return formatBaseUnits(BigInt(credit.amount), decimals);
        }
      }
    } catch {
      // mirror lag or transient error: keep polling
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}

/**
 * Real gateway: executes the built SaucerSwap V1 call as an SDK contract
 * call signed with the scout's local key, then reads the actual received
 * amount back from the mirror node (falling back to the quote's expected
 * output only if the mirror read cannot confirm it).
 */
export class SdkTreasurySwapGateway implements TreasurySwapGateway {
  readonly mode = "real" as const;
  readonly keysReady = true;

  constructor(private readonly config: HederaConfig) {}

  async swap(req: {
    call: SaucerSwapCall;
    expectedOut: string | null;
    tokenId: string;
  }): Promise<TreasurySwapReceipt> {
    const scoutAccountId =
      this.config.scoutAccountId ?? accountByRole("scout").accountId;
    if (!scoutAccountId) {
      throw new Error("scout account id unknown; cannot sign the treasury swap");
    }
    const client = clientForRole(this.config, "scout");
    try {
      const params = new ContractFunctionParameters()
        .addUint256(Number(req.call.amountOutMin))
        .addAddressArray(req.call.path)
        .addAddress(req.call.to)
        .addUint256(req.call.deadline);
      const tx = new ContractExecuteTransaction()
        .setContractId(req.call.contractId)
        .setGas(400_000)
        .setPayableAmount(Hbar.fromTinybars(req.call.payableTinybar))
        .setFunction(req.call.functionName, params);
      const response = await tx.execute(client);
      const receipt = await response.getReceipt(client);
      if (receipt.status !== Status.Success) {
        throw new Error(
          `treasury swap failed on-chain: ${receipt.status.toString()} (tx ${response.transactionId.toString()})`,
        );
      }
      const txId = response.transactionId.toString();
      const network = `hedera-${this.config.network}`;
      const decimals =
        req.tokenId === SAUCERSWAP_TESTNET.targetTokenId
          ? SAUCERSWAP_TESTNET.targetTokenDecimals
          : 0;
      const confirmed =
        decimals > 0
          ? await fetchSwapAmountOut(
              this.config.network,
              txId,
              scoutAccountId,
              req.tokenId,
              decimals,
            )
          : null;
      return {
        mode: "real",
        status: "confirmed",
        txId,
        network,
        explorerUrl: explorerUrlFor(network, txId),
        amountHbar: tinybarToHbar(BigInt(req.call.payableTinybar)),
        amountOut: confirmed ?? req.expectedOut,
        tokenId: req.tokenId,
      };
    } finally {
      client.close();
    }
  }
}

/**
 * Pick the treasury gateway for the current config. Same contract as the
 * payment gateway: dry-run while keys are unprovisioned, the real
 * signing gateway once they are.
 */
export function createTreasurySwapGateway(
  config: HederaConfig,
): TreasurySwapGateway {
  if (!config.keysProvisioned) {
    return new DryRunTreasurySwapGateway(config.network);
  }
  return new SdkTreasurySwapGateway(config);
}

// ---------------------------------------------------------------------------
// Treasury log: every decision, appended, with its reasons
// ---------------------------------------------------------------------------

export interface TreasuryLogEntry {
  ts: string; // ISO timestamp
  hireId: string | null;
  saleTxId: string | null;
  saleAmountHbar: string;
  action: "swap" | "skip";
  /** Gateway mode the step ran in; dry-run entries never reach the ledger. */
  mode: "real" | "dry-run";
  amountHbar: string;
  tokenId: string;
  tokenSymbol: string;
  expectedOut: string | null;
  minOut: string | null;
  txId: string | null;
  /** HashScan URL for real swaps; null otherwise. */
  explorerUrl: string | null;
  reasons: string[];
}

export class TreasuryLog {
  private entries: TreasuryLogEntry[] = [];

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      this.entries = JSON.parse(raw) as TreasuryLogEntry[];
    } catch {
      this.entries = [];
    }
  }

  async record(
    entry: Omit<TreasuryLogEntry, "ts"> & { ts?: string },
  ): Promise<TreasuryLogEntry> {
    const full: TreasuryLogEntry = {
      ...entry,
      ts: entry.ts ?? new Date().toISOString(),
    };
    this.entries.push(full);
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(this.entries, null, 2));
    return full;
  }

  all(): TreasuryLogEntry[] {
    return [...this.entries];
  }

  /**
   * HBAR converted on a UTC day (`YYYY-MM-DD`) in the given mode. Modes
   * are counted separately so dry-run rehearsals exercise the same
   * guardrail arithmetic without consuming the real daily cap.
   */
  swappedTodayHbar(utcDay: string, mode: "real" | "dry-run"): string {
    let total = 0n;
    for (const e of this.entries) {
      if (e.action !== "swap" || e.mode !== mode) continue;
      if (!e.ts.startsWith(utcDay)) continue;
      total += hbarToTinybar(e.amountHbar);
    }
    return tinybarToHbar(total);
  }
}

// ---------------------------------------------------------------------------
// The service: plan -> (maybe) swap -> log the decision -> ledger if real
// ---------------------------------------------------------------------------

export interface TreasuryServiceDeps {
  hedera: HederaConfig;
  treasury: TreasuryConfig;
  gateway: TreasurySwapGateway;
  log: TreasuryLog;
  ledger: Ledger;
  /** Live quote source; defaults to the SaucerSwap API read. */
  quoteProvider?: (
    amountHbar: string,
  ) => Promise<TreasuryQuote | null>;
  now?: () => Date;
  fetchFn?: typeof fetch;
}

export class TreasuryService {
  constructor(private readonly deps: TreasuryServiceDeps) {}

  /**
   * Run the treasury step for one delivered sale. Always returns the
   * logged decision; never throws for a skip.
   */
  async afterSale(input: {
    hireId: string | null;
    saleTxId: string | null;
    saleAmountHbar: string;
    source: LedgerSource;
  }): Promise<TreasuryLogEntry> {
    const { treasury, gateway, log, ledger } = this.deps;
    const now = this.deps.now ? this.deps.now() : new Date();
    const utcDay = now.toISOString().slice(0, 10);
    const swappedToday = log.swappedTodayHbar(utcDay, gateway.mode);

    // The decision needs a quote for the PLANNED amount, which depends on
    // the share and caps; plan once without a quote to size it, fetch the
    // quote for that size, then plan for real.
    const sizing = planTreasurySwap(treasury, {
      saleAmountHbar: input.saleAmountHbar,
      swappedTodayHbar: swappedToday,
      quote: null,
    });
    let quote: TreasuryQuote | null = null;
    if (sizing.action === "swap") {
      const provider =
        this.deps.quoteProvider ??
        ((amountHbar: string) =>
          fetchTreasuryQuote(treasury, amountHbar, this.deps.fetchFn));
      try {
        quote = await provider(sizing.amountHbar);
      } catch {
        quote = null; // decision proceeds on guardrails alone, and says so
      }
    }
    const decision =
      quote === null
        ? sizing
        : planTreasurySwap(treasury, {
            saleAmountHbar: input.saleAmountHbar,
            swappedTodayHbar: swappedToday,
            quote,
          });

    const base = {
      hireId: input.hireId,
      saleTxId: input.saleTxId,
      saleAmountHbar: input.saleAmountHbar,
      tokenId: treasury.deployment.targetTokenId,
      tokenSymbol: treasury.deployment.targetTokenSymbol,
    };

    if (decision.action === "skip") {
      return log.record({
        ...base,
        action: "skip",
        mode: gateway.mode,
        amountHbar: "0",
        expectedOut: null,
        minOut: null,
        txId: null,
        explorerUrl: null,
        reasons: decision.reasons,
      });
    }

    const scout = accountByRole("scout");
    if (!scout.evmAddress) {
      throw new Error("scout account has no EVM address in the registry");
    }
    const call = buildSwapCall(treasury, {
      amountHbar: decision.amountHbar,
      minOutBase: decision.minOutBase,
      toEvmAddress: scout.evmAddress,
      deadline: Math.floor(now.getTime() / 1000) + 1200,
    });
    const receipt = await gateway.swap({
      call,
      expectedOut: decision.expectedOut,
      tokenId: treasury.deployment.targetTokenId,
    });

    const entry = await log.record({
      ...base,
      action: "swap",
      mode: receipt.mode,
      amountHbar: decision.amountHbar,
      expectedOut: decision.expectedOut,
      minOut: decision.minOut,
      txId: receipt.txId,
      explorerUrl: receipt.explorerUrl,
      reasons: decision.reasons,
    });

    // Only REAL swaps enter the main ledger: a treasury conversion is our
    // own money moving, recorded as a cost-side entry so the HashScan
    // trail the DeFi track audits sits next to revenue. Dry-run swaps
    // live in the treasury log only.
    if (receipt.mode === "real") {
      await ledger.record({
        kind: "cost",
        counterparty: "SaucerSwap (treasury)",
        memo:
          `treasury: converted ${decision.amountHbar} HBAR to ` +
          `${receipt.amountOut ?? decision.expectedOut ?? "?"} ` +
          `${treasury.deployment.targetTokenSymbol} via SaucerSwap V1 router ` +
          `${treasury.deployment.v1RouterContractId}`,
        amount: decision.amountHbar,
        asset: "HBAR",
        network: `hedera-${this.deps.hedera.network}`,
        txHash: receipt.txId,
        source: "self-test",
      });
    }

    return entry;
  }
}
