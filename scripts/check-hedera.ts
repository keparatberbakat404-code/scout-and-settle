/**
 * Live Hedera check: proves the mirror-node read path against the app's
 * real testnet accounts (agent accounts from the registry by default;
 * pass Tama's portal account IDs as args to inspect those instead).
 * Read-only, no credentials involved (balances are public). The ledger's
 * HashScan account links are printed alongside.
 *
 * Usage:
 *   npm run check:hedera                   # operator + scout from registry
 *   npx tsx scripts/check-hedera.ts 0.0.123
 */
import {
  HEDERA_ACCOUNTS,
  hashscanAccountUrl,
  loadHederaConfig,
} from "../src/hedera/accounts.js";
import { fetchAccount } from "../src/hedera/mirror.js";

async function main() {
  const cfg = loadHederaConfig();
  const extra = process.argv.slice(2);
  const targets: { role: string; idOrAlias: string }[] =
    extra.length > 0
      ? extra.map((accountId) => ({ role: "extra", idOrAlias: accountId }))
      : HEDERA_ACCOUNTS.map((a) => ({
          role: a.role,
          // Mirror node resolves 0.0.x IDs and EVM aliases alike; the
          // alias is the only identifier until the account is created.
          idOrAlias: a.accountId ?? (a.evmAddress as string),
        }));

  console.log(
    `network: ${cfg.network} | keys provisioned: ${cfg.keysProvisioned}` +
      (cfg.keysFile ? ` | keys file: ${cfg.keysFile}` : ""),
  );
  for (const t of targets) {
    try {
      var acct = await fetchAccount(cfg.network, t.idOrAlias);
    } catch (err) {
      console.log(`\n[${t.role}] ${t.idOrAlias}`);
      console.log(
        `  status:       not created on-chain yet (${(err as Error).message})`,
      );
      continue;
    }
    console.log(`\n[${t.role}] ${acct.accountId}`);
    console.log(`  evm address:  ${acct.evmAddress}`);
    console.log(`  key type:     ${acct.keyType}`);
    console.log(
      `  balance:      ${acct.balanceHbar} HBAR (${acct.balanceTinybar} tinybar)`,
    );
    console.log(
      `  hashscan:     ${hashscanAccountUrl(cfg.network, acct.accountId)}`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
