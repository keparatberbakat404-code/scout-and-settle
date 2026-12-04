/**
 * Associate the scout account with the treasury target token (USDC
 * 0.0.5449) through the Hedera Agent Kit's associate_token_tool, signed
 * with the scout's local key. This is also the first transaction the
 * scout signs, so it finalizes the scout's hollow account. Verified on
 * the mirror node afterwards.
 *
 *   HEDERA_KEYS_FILE=... npx tsx scripts/associate-scout-usdc.ts
 */
import {
  loadHederaConfig,
  mirrorNodeBaseUrl,
} from "../src/hedera/accounts.js";
import { fetchAccount } from "../src/hedera/mirror.js";
import { kitAssociateToken } from "../src/hedera/kit.js";
import { SAUCERSWAP_TESTNET } from "../src/hedera/treasury.js";
import { explorerUrlFor } from "../src/market/ledger.js";

async function tokenAssociations(
  network: "testnet" | "mainnet",
  accountId: string,
): Promise<string[]> {
  const res = await fetch(
    `${mirrorNodeBaseUrl(network)}/api/v1/accounts/${accountId}`,
  );
  if (!res.ok) throw new Error(`mirror account read -> HTTP ${res.status}`);
  const raw = (await res.json()) as {
    balance?: { tokens?: Array<{ token_id: string }> };
  };
  return (raw.balance?.tokens ?? []).map((t) => t.token_id);
}

async function main() {
  const config = loadHederaConfig();
  if (!config.keysProvisioned) {
    throw new Error("keys not provisioned (set HEDERA_KEYS_FILE)");
  }
  const scoutId = config.scoutAccountId;
  if (!scoutId) throw new Error("scout account id missing from config");
  const tokenId = SAUCERSWAP_TESTNET.targetTokenId;

  const before = await fetchAccount(config.network, scoutId);
  console.log(`before: scout ${scoutId} key=${before.keyType} balance=${before.balanceHbar} HBAR`);
  console.log(`before: token associations: ${(await tokenAssociations(config.network, scoutId)).join(", ") || "(none)"}`);

  const { txId, status } = await kitAssociateToken(config, "scout", scoutId, [tokenId]);
  console.log(`associate: status=${status} tx=${txId}`);
  console.log(`hashscan: ${explorerUrlFor(`hedera-${config.network}`, txId)}`);

  // The mirror lags consensus slightly; poll until the association shows.
  let tokens: string[] = [];
  for (let i = 0; i < 10; i++) {
    tokens = await tokenAssociations(config.network, scoutId);
    if (tokens.includes(tokenId)) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  const after = await fetchAccount(config.network, scoutId);
  console.log(`after:  scout ${scoutId} key=${after.keyType} balance=${after.balanceHbar} HBAR`);
  console.log(`after:  token associations: ${tokens.join(", ") || "(none)"}`);
  if (!tokens.includes(tokenId)) {
    throw new Error(`association not visible on the mirror node for ${tokenId}`);
  }
  console.log(`verified: scout is associated with ${tokenId}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
