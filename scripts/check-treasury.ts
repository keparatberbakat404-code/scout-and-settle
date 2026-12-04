/**
 * Live, key-free treasury verification:
 *
 *   npm run check:treasury
 *
 * - confirms the SaucerSwap testnet deployment on the mirror node (V1
 *   router, V2 router, WHBAR token, target USDC token)
 * - reads the live WHBAR/USDC pool from the SaucerSwap data API and
 *   quotes a sample conversion
 * - runs one dry-run treasury step against a scratch log and prints the
 *   logged decision (guardrails + quote + reasons)
 *
 * Nothing is signed and no real ledger is touched: the scratch files
 * live in a temp directory.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHederaConfig, accountByRole } from "../src/hedera/accounts.js";
import { fetchAccount } from "../src/hedera/mirror.js";
import {
  TreasuryLog,
  TreasuryService,
  createTreasurySwapGateway,
  extractReserves,
  fetchTreasuryQuote,
  loadTreasuryConfig,
} from "../src/hedera/treasury.js";
import { Ledger } from "../src/market/ledger.js";

async function tokenInfo(tokenId: string) {
  const res = await fetch(
    `https://testnet.mirrornode.hedera.com/api/v1/tokens/${tokenId}`,
  );
  if (!res.ok) throw new Error(`token ${tokenId} -> HTTP ${res.status}`);
  return (await res.json()) as {
    name: string;
    symbol: string;
    decimals: string;
  };
}

async function main() {
  const hedera = loadHederaConfig();
  const treasury = loadTreasuryConfig(hedera.network);
  const d = treasury.deployment;

  console.log("== SaucerSwap testnet deployment (mirror node) ==");
  for (const [label, id] of [
    ["V1 router", d.v1RouterContractId],
    ["V2 SwapRouter", d.v2RouterContractId],
  ] as const) {
    const res = await fetch(
      `https://testnet.mirrornode.hedera.com/api/v1/contracts/${id}`,
    );
    if (!res.ok) throw new Error(`contract ${id} -> HTTP ${res.status}`);
    const c = (await res.json()) as { evm_address: string };
    console.log(`${label}: ${id} (EVM ${c.evm_address})`);
  }
  for (const [label, id] of [
    ["WHBAR token", d.whbarTokenId],
    ["target token", d.targetTokenId],
  ] as const) {
    const t = await tokenInfo(id);
    console.log(`${label}: ${id} = ${t.name} (${t.symbol}), ${t.decimals} decimals`);
  }

  console.log("\n== live pool quote ==");
  const poolsRes = await fetch(`${d.apiBaseUrl}/pools/full`);
  if (!poolsRes.ok) throw new Error(`SaucerSwap API -> HTTP ${poolsRes.status}`);
  const pools = (await poolsRes.json()) as Parameters<typeof extractReserves>[0];
  const r = extractReserves(pools, d.whbarTokenId, d.targetTokenId);
  if (!r) throw new Error("WHBAR/target pool not found in the API list");
  console.log(
    `pool reserves: ${r.reserveIn.toString()} tinybar WHBAR / ${r.reserveOut.toString()} target base units`,
  );
  const sample = await fetchTreasuryQuote(treasury, "0.5");
  console.log(
    `quote for 0.5 HBAR: expected out ${sample?.expectedOut} ${d.targetTokenSymbol} ` +
      `(spot base ${sample?.spotOutBase})`,
  );

  console.log("\n== dry-run treasury step (scratch log) ==");
  const scoutReg = accountByRole("scout");
  const scout = await fetchAccount(
    hedera.network,
    scoutReg.accountId ?? (scoutReg.evmAddress as string),
  );
  console.log(`scout ${scout.accountId}: balance ${scout.balanceHbar} HBAR`);
  const dir = mkdtempSync(join(tmpdir(), "treasury-check-"));
  const log = new TreasuryLog(join(dir, "treasury.json"));
  const ledger = new Ledger(join(dir, "ledger.json"));
  await log.load();
  await ledger.load();
  const service = new TreasuryService({
    hedera,
    treasury,
    gateway: createTreasurySwapGateway(hedera),
    log,
    ledger,
  });
  const entry = await service.afterSale({
    hireId: "check",
    saleTxId: null,
    saleAmountHbar: "2",
    source: "self-test",
  });
  console.log(JSON.stringify(entry, null, 2));
  console.log(`main ledger entries after dry-run step: ${ledger.all().length}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
