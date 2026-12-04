/**
 * Signing layer: the only module that touches private key material.
 *
 * Keys resolve from the local mode-600 keys file (HEDERA_KEYS_FILE) or,
 * as a legacy fallback, from the *_HEDERA_PRIVATE_KEY env vars. Values
 * are parsed into SDK PrivateKey objects in memory and are NEVER
 * printed, logged, serialized, or returned as strings anywhere in this
 * codebase. If you are about to log a key, stop: log the account id.
 *
 * The executors built on this layer (payments.ts, treasury.ts) submit
 * transactions through the Hedera Agent Kit's tool layer / the SDK
 * client it wraps; this module is where the kit's client gets its
 * operator identity from.
 */
import { readFileSync } from "node:fs";
import { AccountId, Client, PrivateKey } from "@hiero-ledger/sdk";
import type { HederaConfig } from "./accounts.js";

export type SignerRole = "operator" | "scout" | "buyer";

export interface RoleKey {
  accountId: string;
  privateKey: PrivateKey;
}

const ENV_KEY_VAR: Record<SignerRole, string> = {
  operator: "OPERATOR_HEDERA_PRIVATE_KEY",
  scout: "SCOUT_HEDERA_PRIVATE_KEY",
  buyer: "BUYER_HEDERA_PRIVATE_KEY",
};

const ENV_ACCOUNT_VAR: Record<SignerRole, string> = {
  operator: "OPERATOR_HEDERA_ACCOUNT_ID",
  scout: "SCOUT_HEDERA_ACCOUNT_ID",
  buyer: "BUYER_HEDERA_ACCOUNT_ID",
};

interface KeysFileEntry {
  accountId?: string;
  privateKey?: string;
}

function readKeysFile(config: HederaConfig): Record<string, KeysFileEntry> {
  if (!config.keysFile) return {};
  // loadHederaConfig already proved the file readable when the config
  // was built from the same env; re-read here for the key material.
  return JSON.parse(readFileSync(config.keysFile, "utf8")) as Record<
    string,
    KeysFileEntry
  >;
}

export function accountIdForRole(
  config: HederaConfig,
  role: SignerRole,
): string | null {
  switch (role) {
    case "operator":
      return config.operatorAccountId;
    case "scout":
      return config.scoutAccountId;
    case "buyer":
      return config.buyerAccountId;
  }
}

/**
 * Load one role's signing key. Throws (without ever echoing key
 * material) when the account id or the key is unavailable.
 */
export function loadRoleKey(
  config: HederaConfig,
  role: SignerRole,
  env: NodeJS.ProcessEnv = process.env,
): RoleKey {
  const accountId = accountIdForRole(config, role) ?? env[ENV_ACCOUNT_VAR[role]];
  if (!accountId) {
    throw new Error(`no Hedera account id known for role ${role}`);
  }
  let raw: string | undefined;
  if (config.keysFile) {
    raw = readKeysFile(config)[role]?.privateKey;
  }
  if (!raw) raw = env[ENV_KEY_VAR[role]];
  if (!raw) {
    throw new Error(
      `no private key available for role ${role} (looked in the keys file and ${ENV_KEY_VAR[role]})`,
    );
  }
  return { accountId, privateKey: PrivateKey.fromStringECDSA(raw) };
}

/** Which of our roles owns this account id, if any. */
export function roleForAccountId(
  config: HederaConfig,
  accountId: string,
): SignerRole | null {
  const roles: SignerRole[] = ["operator", "scout", "buyer"];
  for (const role of roles) {
    if (accountIdForRole(config, role) === accountId) return role;
  }
  return null;
}

/**
 * An SDK client whose operator is the given role. This is also the
 * client shape the Hedera Agent Kit executes its tools against.
 * Callers own the client and must close() it.
 */
export function clientForRole(
  config: HederaConfig,
  role: SignerRole,
  env: NodeJS.ProcessEnv = process.env,
): Client {
  const { accountId, privateKey } = loadRoleKey(config, role, env);
  const client =
    config.network === "mainnet" ? Client.forMainnet() : Client.forTestnet();
  client.setOperator(AccountId.fromString(accountId), privateKey);
  return client;
}
