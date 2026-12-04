/**
 * First REAL signed transaction: operator -> scout, 1 HBAR, through the
 * Hedera Agent Kit's transfer_hbar_tool signed with the operator's
 * local key. This finalizes the operator's hollow account (first tx it
 * signs) and tops up the scout.
 *
 * Ledger treatment: our own money moving between our own accounts, so
 * the entry is a self-test cost entry, NEVER revenue. Verified against
 * the mirror node before and after.
 *
 *   HEDERA_KEYS_FILE=... npx tsx scripts/first-transfer.ts
 */
import { join } from "node:path";
import { loadHederaConfig } from "../src/hedera/accounts.js";
import { fetchAccount } from "../src/hedera/mirror.js";
import { kitTransferHbar } from "../src/hedera/kit.js";
import { Ledger, explorerUrlFor } from "../src/market/ledger.js";

async function main() {
  const config = loadHederaConfig();
  if (!config.keysProvisioned) {
    throw new Error("keys not provisioned (set HEDERA_KEYS_FILE)");
  }
  const operatorId = config.operatorAccountId;
  const scoutId = config.scoutAccountId;
  if (!operatorId || !scoutId) throw new Error("account ids missing from config");

  const beforeOp = await fetchAccount(config.network, operatorId);
  const beforeScout = await fetchAccount(config.network, scoutId);
  console.log(`before: operator ${operatorId} key=${beforeOp.keyType} balance=${beforeOp.balanceHbar} HBAR`);
  console.log(`before: scout    ${scoutId} key=${beforeScout.keyType} balance=${beforeScout.balanceHbar} HBAR`);

  const { txId, status } = await kitTransferHbar(
    config,
    "operator",
    [{ accountId: scoutId, amountHbar: 1 }],
    "scout-and-settle: first real transfer (finalize operator, fund scout)",
  );
  const network = `hedera-${config.network}`;
  console.log(`transfer: status=${status} tx=${txId}`);
  console.log(`hashscan: ${explorerUrlFor(network, txId)}`);

  const dataDir = process.env.DATA_DIR ?? "data";
  const ledger = new Ledger(join(dataDir, "ledger.local.json"));
  await ledger.load();
  const entry = await ledger.record({
    kind: "cost",
    counterparty: `scout agent ${scoutId}`,
    memo:
      "first real transfer: operator -> scout 1 HBAR (finalizes the " +
      "operator hollow account, tops up the scout). Internal move " +
      "between our own agent accounts: self-test, NOT revenue.",
    amount: "1",
    asset: "HBAR",
    network,
    txHash: txId,
    source: "self-test",
  });
  console.log(`ledger: recorded self-test entry (tx ${entry.txHash})`);

  const afterOp = await fetchAccount(config.network, operatorId);
  const afterScout = await fetchAccount(config.network, scoutId);
  console.log(`after:  operator ${operatorId} key=${afterOp.keyType} balance=${afterOp.balanceHbar} HBAR`);
  console.log(`after:  scout    ${scoutId} key=${afterScout.keyType} balance=${afterScout.balanceHbar} HBAR`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
