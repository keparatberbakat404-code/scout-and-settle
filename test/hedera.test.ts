import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TAMA_PORTAL_ACCOUNTS,
  accountByRole,
  hashscanAccountUrl,
  loadHederaConfig,
  mirrorNodeBaseUrl,
  tinybarToHbar,
} from "../src/hedera/accounts.js";
import { parseMirrorAccount } from "../src/hedera/mirror.js";

// committed registry: the APP accounts are the locally generated
// agent-wallet keypairs (2026-12-04), auto-created on-chain the same day
// by Tama's portal faucet claims to their EVM aliases.
assert.equal(accountByRole("operator").accountId, "0.0.11724186");
assert.equal(accountByRole("scout").accountId, "0.0.11724190");
assert.equal(
  accountByRole("operator").evmAddress,
  "0xc5e24B5215fE46235E08226581a9beCB8b896a33",
);
assert.equal(
  accountByRole("scout").evmAddress,
  "0x1712aDE25a93E0E5e89b555C1397Ea34523aa406",
);

// Tama's portal accounts are recorded separately and are NOT the app's
// accounts (his keys stay in his portal, never read by us).
assert.equal(TAMA_PORTAL_ACCOUNTS[0].accountId, "0.0.11695471");
assert.equal(TAMA_PORTAL_ACCOUNTS[1].accountId, "0.0.11695960");
assert.equal(
  TAMA_PORTAL_ACCOUNTS[0].evmAddress,
  "0xa3cf21fe8c64c4fa28b902b9dc10f1f4974fb19e",
);
assert.equal(
  TAMA_PORTAL_ACCOUNTS[1].evmAddress,
  "0x3605f9ee8da34f40b39ccb3a4f1c2c7169a2498d",
);

// config: registry fallback, env override, keys presence flag only
const cfg = loadHederaConfig({});
assert.equal(cfg.network, "testnet");
assert.equal(cfg.operatorAccountId, "0.0.11724186");
assert.equal(cfg.scoutAccountId, "0.0.11724190");
assert.equal(cfg.buyerAccountId, null);
assert.equal(cfg.keysFile, null);
assert.equal(cfg.keysProvisioned, false);
const cfgEnvOverride = loadHederaConfig({
  OPERATOR_HEDERA_ACCOUNT_ID: "0.0.999",
});
assert.equal(cfgEnvOverride.operatorAccountId, "0.0.999");
const cfg2 = loadHederaConfig({
  OPERATOR_HEDERA_PRIVATE_KEY: "x",
  SCOUT_HEDERA_PRIVATE_KEY: "y",
});
assert.equal(cfg2.keysProvisioned, true);

// config: keys file (presence + recorded account IDs, values never read
// beyond presence). Fixture keys are placeholders, not real key material.
const dir = mkdtempSync(join(tmpdir(), "hedera-keys-test-"));
const keysPath = join(dir, "hedera-keys.json");
writeFileSync(
  keysPath,
  JSON.stringify({
    operator: { privateKey: "fixture", accountId: "0.0.777001" },
    scout: { privateKey: "fixture", accountId: "0.0.777002" },
  }),
);
const cfgFile = loadHederaConfig({ HEDERA_KEYS_FILE: keysPath });
assert.equal(cfgFile.keysProvisioned, true);
assert.equal(cfgFile.keysFile, keysPath);
assert.equal(cfgFile.operatorAccountId, "0.0.777001");
assert.equal(cfgFile.scoutAccountId, "0.0.777002");
// a set-but-unreadable keys file path must fail loudly, never silently
assert.throws(
  () => loadHederaConfig({ HEDERA_KEYS_FILE: join(dir, "missing.json") }),
  /HEDERA_KEYS_FILE is set but unreadable/,
);

// tinybar conversion (1 HBAR = 1e8 tinybar), exact strings
assert.equal(tinybarToHbar(100_000_000_000), "1000");
assert.equal(tinybarToHbar(150_000_000), "1.5");
assert.equal(tinybarToHbar(1), "0.00000001");
assert.equal(tinybarToHbar(0), "0");

// links
assert.equal(
  mirrorNodeBaseUrl("testnet"),
  "https://testnet.mirrornode.hedera.com",
);
assert.equal(
  hashscanAccountUrl("testnet", "0.0.11695471"),
  "https://hashscan.io/testnet/account/0.0.11695471",
);

// mirror response parsing, fixture shaped like the live 2026-12-04 response
const parsed = parseMirrorAccount({
  account: "0.0.11695471",
  evm_address: "0xa3cf21fe8c64c4fa28b902b9dc10f1f4974fb19e",
  key: { _type: "ECDSA_SECP256K1" },
  balance: { balance: 100000000000 },
  deleted: false,
});
assert.equal(parsed.accountId, "0.0.11695471");
assert.equal(parsed.balanceHbar, "1000");
assert.equal(parsed.keyType, "ECDSA_SECP256K1");
assert.equal(parsed.deleted, false);

console.log("hedera accounts + mirror tests: all passed");
