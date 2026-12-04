import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SAUCERSWAP_TESTNET,
  TreasuryLog,
  TreasuryService,
  accountIdToEvmAddress,
  buildSwapCall,
  createTreasurySwapGateway,
  extractReserves,
  fetchTreasuryQuote,
  formatBaseUnits,
  loadTreasuryConfig,
  planTreasurySwap,
  quoteV1Swap,
  saucerSwapTool,
  type SaucerSwapCall,
  type TreasuryQuote,
  type TreasurySwapGateway,
  type TreasurySwapReceipt,
} from "../src/hedera/treasury.js";
import { loadHederaConfig } from "../src/hedera/accounts.js";
import { Ledger } from "../src/market/ledger.js";

// Live pool reserves captured 2026-12-04 from the SaucerSwap testnet API
// (pool #3, WHBAR 0.0.15058 / USDC 0.0.5449).
const RESERVE_IN = 12855573286882n; // tinybar
const RESERVE_OUT = 322812718681n; // USDC base units

// --- id -> EVM address (long-zero form) ---
assert.equal(
  accountIdToEvmAddress("0.0.15058"),
  "0x0000000000000000000000000000000000003ad2",
);
assert.equal(
  accountIdToEvmAddress("0.0.5449"),
  "0x0000000000000000000000000000000000001549",
);
assert.equal(
  accountIdToEvmAddress("0.0.19264"),
  "0x0000000000000000000000000000000000004b40",
);
assert.throws(() => accountIdToEvmAddress("abc"));

// --- base-unit formatting ---
assert.equal(formatBaseUnits(1_000_000n, 6), "1");
assert.equal(formatBaseUnits(1_250_000n, 6), "1.25");
assert.equal(formatBaseUnits(1n, 6), "0.000001");
assert.equal(formatBaseUnits(0n, 6), "0");
assert.equal(formatBaseUnits(200_000_000n, 8), "2");

// --- config: defaults, env overrides, testnet-only ---
const config = loadTreasuryConfig("testnet", {});
assert.equal(config.shareBps, 2500);
assert.equal(config.deployment.targetTokenId, "0.0.5449");
assert.equal(config.deployment.v1RouterContractId, "0.0.19264");
assert.equal(
  loadTreasuryConfig("testnet", { TREASURY_SHARE_BPS: "5000" }).shareBps,
  5000,
);
assert.throws(() => loadTreasuryConfig("mainnet", {}), /testnet only/);
assert.equal(SAUCERSWAP_TESTNET.whbarTokenId, "0.0.15058");

// --- pool reserve extraction, both orientations ---
const pools = [
  {
    tokenA: { id: "0.0.15058" },
    tokenB: { id: "0.0.5449" },
    tokenReserveA: RESERVE_IN.toString(),
    tokenReserveB: RESERVE_OUT.toString(),
  },
  {
    tokenA: { id: "0.0.1183558" },
    tokenB: { id: "0.0.15058" },
    tokenReserveA: "1",
    tokenReserveB: "2",
  },
];
assert.deepEqual(extractReserves(pools, "0.0.15058", "0.0.5449"), {
  reserveIn: RESERVE_IN,
  reserveOut: RESERVE_OUT,
});
assert.deepEqual(extractReserves(pools, "0.0.5449", "0.0.15058"), {
  reserveIn: RESERVE_OUT,
  reserveOut: RESERVE_IN,
});
assert.equal(extractReserves(pools, "0.0.15058", "0.0.999999"), null);

// --- V1 quote math (exact values verified independently) ---
assert.equal(quoteV1Swap(50_000_000n, RESERVE_IN, RESERVE_OUT), 1251764n);
assert.equal(quoteV1Swap(0n, RESERVE_IN, RESERVE_OUT), 0n);
assert.equal(quoteV1Swap(50_000_000n, 0n, RESERVE_OUT), 0n);

// --- live-quote fetch over a stubbed transport ---
const stubFetch = (async (url: string) => {
  assert.ok(url.startsWith("https://test-api.saucerswap.finance"));
  return { ok: true, json: async () => pools };
}) as unknown as typeof fetch;
const quote = await fetchTreasuryQuote(config, "0.5", stubFetch);
assert.ok(quote);
assert.equal(quote.expectedOut, "1.251764");
assert.equal(quote.expectedOutBase, "1251764");
assert.equal(quote.spotOutBase, "1255536");
const deadFetch = (async () => ({
  ok: false,
  status: 503,
  json: async () => ({}),
})) as unknown as typeof fetch;
assert.equal(await fetchTreasuryQuote(config, "0.5", deadFetch), null);

const liveQuote: TreasuryQuote = quote;

// --- decision: the plain case (25% of a 2 HBAR sale) ---
{
  const d = planTreasurySwap(config, {
    saleAmountHbar: "2",
    swappedTodayHbar: "0",
    quote: liveQuote,
  });
  assert.equal(d.action, "swap");
  assert.equal(d.amountHbar, "0.5");
  assert.equal(d.expectedOut, "1.251764");
  assert.equal(d.minOut, "1.239246");
  assert.equal(d.minOutBase, "1239246");
}

// --- decision: per-swap cap binds ---
{
  const d = planTreasurySwap(config, {
    saleAmountHbar: "100",
    swappedTodayHbar: "0",
    quote: null,
  });
  assert.equal(d.action, "swap");
  assert.equal(d.amountHbar, "10");
  assert.ok(d.reasons.some((r) => r.includes("per-swap guardrail")));
  assert.equal(d.minOut, null); // no quote -> min-out unset, and it says so
  assert.ok(d.reasons.some((r) => r.includes("no live pool quote")));
}

// --- decision: daily cap trims, then exhausts ---
{
  const d = planTreasurySwap(config, {
    saleAmountHbar: "4",
    swappedTodayHbar: "24.4",
    quote: null,
  });
  assert.equal(d.action, "swap");
  assert.equal(d.amountHbar, "0.6");
  const exhausted = planTreasurySwap(config, {
    saleAmountHbar: "4",
    swappedTodayHbar: "25",
    quote: null,
  });
  assert.equal(exhausted.action, "skip");
  assert.ok(exhausted.reasons.some((r) => r.includes("daily guardrail exhausted")));
}

// --- decision: below the minimum size ---
{
  const d = planTreasurySwap(config, {
    saleAmountHbar: "1",
    swappedTodayHbar: "0",
    quote: null,
  });
  assert.equal(d.action, "skip");
  assert.equal(d.amountHbar, "0");
  assert.ok(d.reasons.some((r) => r.includes("minimum")));
}

// --- decision: quote beyond the price band -> skip ---
{
  const thinQuote: TreasuryQuote = {
    expectedOut: "0.6",
    expectedOutBase: "600000",
    spotOutBase: "1255536",
    reserveIn: RESERVE_IN.toString(),
    reserveOut: RESERVE_OUT.toString(),
  };
  const d = planTreasurySwap(config, {
    saleAmountHbar: "2",
    swappedTodayHbar: "0",
    quote: thinQuote,
  });
  assert.equal(d.action, "skip");
  assert.ok(d.reasons.some((r) => r.includes("pool too thin")));
}

// --- router call builder (the custom tool over the V1 router) ---
{
  const call = buildSwapCall(config, {
    amountHbar: "0.5",
    minOutBase: "1239246",
    toEvmAddress: "0x3605f9ee8da34f40b39ccb3a4f1c2c7169a2498d",
    deadline: 1700001200,
  });
  assert.equal(call.contractId, "0.0.19264");
  assert.equal(call.functionName, "swapExactETHForTokens");
  assert.deepEqual(call.path, [
    "0x0000000000000000000000000000000000003ad2",
    "0x0000000000000000000000000000000000001549",
  ]);
  assert.equal(call.payableTinybar, "50000000");
  assert.equal(call.amountOutMin, "1239246");
  assert.equal(call.deadline, 1700001200);
  assert.equal(saucerSwapTool.name, "saucerswap_swap_hbar_for_token");
  assert.equal(saucerSwapTool.buildCall, buildSwapCall);
}

// --- gateway factory: dry-run until keys, real signing gateway after ---
{
  const gw = createTreasurySwapGateway(loadHederaConfig({}));
  assert.equal(gw.mode, "dry-run");
  assert.equal(gw.keysReady, false);
  const receipt = await gw.swap({
    call: buildSwapCall(config, {
      amountHbar: "0.5",
      minOutBase: null,
      toEvmAddress: "0x3605f9ee8da34f40b39ccb3a4f1c2c7169a2498d",
      deadline: 1700001200,
    }),
    expectedOut: "1.251764",
    tokenId: "0.0.5449",
  });
  assert.equal(receipt.mode, "dry-run");
  assert.equal(receipt.status, "simulated");
  assert.ok(receipt.txId.startsWith("dry-run:"));
  assert.equal(receipt.explorerUrl, null);
  assert.equal(receipt.amountOut, "1.251764");
  // provisioned config -> the real signing gateway (construction only;
  // keys are parsed lazily at swap time, nothing hits the network here)
  const realGw = createTreasurySwapGateway(
    loadHederaConfig({
      OPERATOR_HEDERA_PRIVATE_KEY: "x",
      SCOUT_HEDERA_PRIVATE_KEY: "y",
    }),
  );
  assert.equal(realGw.mode, "real");
  assert.equal(realGw.keysReady, true);
}

// --- service: dry-run swap is logged, never ledgered; skip is logged ---
async function makeService(gateway: TreasurySwapGateway) {
  const dir = mkdtempSync(join(tmpdir(), "treasury-"));
  const log = new TreasuryLog(join(dir, "treasury.json"));
  const ledger = new Ledger(join(dir, "ledger.json"));
  await log.load();
  await ledger.load();
  const service = new TreasuryService({
    hedera: loadHederaConfig({}),
    treasury: config,
    gateway,
    log,
    ledger,
    quoteProvider: async () => liveQuote,
    now: () => new Date("2026-12-04T05:00:00.000Z"),
  });
  return { service, log, ledger };
}

{
  const gw = createTreasurySwapGateway(loadHederaConfig({}));
  const { service, log, ledger } = await makeService(gw);
  const entry = await service.afterSale({
    hireId: "hire-1",
    saleTxId: null,
    saleAmountHbar: "2",
    source: "self-test",
  });
  assert.equal(entry.action, "swap");
  assert.equal(entry.mode, "dry-run");
  assert.equal(entry.amountHbar, "0.5");
  assert.equal(entry.expectedOut, "1.251764");
  assert.ok(entry.txId?.startsWith("dry-run:"));
  assert.equal(entry.explorerUrl, null);
  assert.equal(log.all().length, 1);
  assert.equal(ledger.all().length, 0); // dry-run never reaches the ledger
  assert.equal(log.swappedTodayHbar("2026-12-04", "dry-run"), "0.5");
  assert.equal(log.swappedTodayHbar("2026-12-04", "real"), "0");

  const skip = await service.afterSale({
    hireId: "hire-2",
    saleTxId: null,
    saleAmountHbar: "1",
    source: "self-test",
  });
  assert.equal(skip.action, "skip");
  assert.equal(skip.txId, null);
  assert.equal(log.all().length, 2);
  assert.equal(ledger.all().length, 0);
}

// --- service: a REAL swap lands in the ledger as a self-test cost ---
{
  const realGateway: TreasurySwapGateway = {
    mode: "real",
    keysReady: true,
    async swap(req: {
      call: SaucerSwapCall;
      expectedOut: string | null;
      tokenId: string;
    }): Promise<TreasurySwapReceipt> {
      return {
        mode: "real",
        status: "confirmed",
        txId: "0.0.11695960@1700000000.000000000",
        network: "hedera-testnet",
        explorerUrl:
          "https://hashscan.io/testnet/transaction/0.0.11695960@1700000000.000000000",
        amountHbar: "0.5",
        amountOut: req.expectedOut,
        tokenId: req.tokenId,
      };
    },
  };
  const { service, log, ledger } = await makeService(realGateway);
  const entry = await service.afterSale({
    hireId: "hire-3",
    saleTxId: "0.0.999999@1700000000.000000000",
    saleAmountHbar: "2",
    source: "third-party",
  });
  assert.equal(entry.action, "swap");
  assert.equal(entry.mode, "real");
  assert.equal(
    entry.explorerUrl,
    "https://hashscan.io/testnet/transaction/0.0.11695960@1700000000.000000000",
  );
  const entries = ledger.all();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "cost");
  assert.equal(entries[0].source, "self-test"); // treasury moves are our own money
  assert.equal(entries[0].asset, "HBAR");
  assert.equal(entries[0].amount, "0.5");
  assert.equal(entries[0].txHash, "0.0.11695960@1700000000.000000000");
  assert.ok(entries[0].memo.includes("SaucerSwap"));
  assert.equal(log.swappedTodayHbar("2026-12-04", "real"), "0.5");
}

console.log("treasury tests: all passed");
