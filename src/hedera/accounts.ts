/**
 * Hedera account registry and config.
 *
 * Two separate sets of accounts exist. Do not mix them up:
 *
 * 1. APP ACCOUNTS (HEDERA_ACCOUNTS below): agent-wallet keypairs generated
 *    locally by Kozo on 2026-12-04. The private keys live ONLY in the
 *    local mode-600 keys file (path via the HEDERA_KEYS_FILE env var,
 *    default ~/workspace/ethglobal-agentic-markets/hedera-keys.json) and
 *    are NEVER committed, printed, or shared. These are the accounts the
 *    app signs with.
 *    - operator / treasury: 0.0.11724186, EVM 0xc5e24B5215fE46235E08226581a9beCB8b896a33
 *    - scout agent:         0.0.11724190, EVM 0x1712aDE25a93E0E5e89b555C1397Ea34523aa406
 *    Both were auto-created on-chain on 2026-12-04 when Tama claimed the
 *    portal faucet to their EVM aliases (100 testnet HBAR each); the
 *    assigned IDs are recorded here and in the keys file, and
 *    loadHederaConfig picks them up from the keys file when present.
 *    They start "hollow" (alias, no key on record) and finalize on the
 *    first transaction signed with the local keys.
 *    See PROVISIONING.md in the parent workspace dir.
 *
 * 2. TAMA'S PORTAL ACCOUNTS (TAMA_PORTAL_ACCOUNTS below): created by Tama
 *    in his Hedera Portal on 2026-12-04 (operator 0.0.11695471, scout
 *    0.0.11695960, 1000 testnet HBAR each). Their keys stay in his portal,
 *    are never requested or read by us, and the app does NOT use these
 *    accounts. Kept here only so the two sets are never confused.
 *
 * The reference buyer account is created later, in code, from the operator.
 */
import { readFileSync } from "node:fs";

export type HederaNetwork = "testnet" | "mainnet";

export interface HederaAccountInfo {
  role: "operator" | "scout" | "buyer";
  /**
   * On-chain account ID (0.0.x), or null while the account has not been
   * created yet (then the EVM alias below is its only identifier).
   */
  accountId: string | null;
  /** Long-form EVM address (0x...), as reported by the mirror node. */
  evmAddress: string | null;
}

/** Accounts the app signs with (agent-wallet keys, local keys file). */
export const HEDERA_ACCOUNTS: HederaAccountInfo[] = [
  {
    role: "operator",
    accountId: "0.0.11724186",
    evmAddress: "0xc5e24B5215fE46235E08226581a9beCB8b896a33",
  },
  {
    role: "scout",
    accountId: "0.0.11724190",
    evmAddress: "0x1712aDE25a93E0E5e89b555C1397Ea34523aa406",
  },
];

/** Tama's personal portal accounts. NOT used by the app; keys stay in his portal. */
export const TAMA_PORTAL_ACCOUNTS: HederaAccountInfo[] = [
  {
    role: "operator",
    accountId: "0.0.11695471",
    evmAddress: "0xa3cf21fe8c64c4fa28b902b9dc10f1f4974fb19e",
  },
  {
    role: "scout",
    accountId: "0.0.11695960",
    evmAddress: "0x3605f9ee8da34f40b39ccb3a4f1c2c7169a2498d",
  },
];

export function accountByRole(
  role: HederaAccountInfo["role"],
): HederaAccountInfo {
  const found = HEDERA_ACCOUNTS.find((a) => a.role === role);
  if (!found) throw new Error(`no Hedera account registered for role ${role}`);
  return found;
}

export interface HederaConfig {
  network: HederaNetwork;
  /** 0.0.x ID, or null until the account exists on-chain. */
  operatorAccountId: string | null;
  /** 0.0.x ID, or null until the account exists on-chain. */
  scoutAccountId: string | null;
  buyerAccountId: string | null;
  /** Path of the local keys file when key loading is file-based, else null. */
  keysFile: string | null;
  /** True once private keys are available locally (keys file or env). */
  keysProvisioned: boolean;
}

interface KeysFileEntry {
  accountId?: string;
  privateKey?: string;
}

interface KeysFile {
  operator?: KeysFileEntry;
  scout?: KeysFileEntry;
  buyer?: KeysFileEntry;
}

/**
 * Load Hedera config from environment variables.
 *
 * Key presence (never the key values) resolves in this order:
 * 1. HEDERA_KEYS_FILE: path to the local mode-600 keys file. When set, the
 *    file MUST load: a set-but-unreadable path throws, so a typo can never
 *    silently disable signing. Account IDs recorded in the file (written
 *    there once the accounts are created on-chain) win over the registry.
 * 2. Legacy OPERATOR_HEDERA_PRIVATE_KEY / SCOUT_HEDERA_PRIVATE_KEY env
 *    vars (presence only), kept for deploys that inject keys directly.
 *
 * Registry EVM aliases are the fallback identity until account IDs exist.
 */
export function loadHederaConfig(
  env: NodeJS.ProcessEnv = process.env,
): HederaConfig {
  const network = (env.HEDERA_NETWORK ?? "testnet") as HederaNetwork;
  if (network !== "testnet" && network !== "mainnet") {
    throw new Error(`unsupported HEDERA_NETWORK: ${network}`);
  }

  let keysFile: string | null = null;
  let fileKeys: KeysFile | null = null;
  if (env.HEDERA_KEYS_FILE) {
    keysFile = env.HEDERA_KEYS_FILE;
    let raw: string;
    try {
      raw = readFileSync(keysFile, "utf8");
    } catch (err) {
      throw new Error(
        `HEDERA_KEYS_FILE is set but unreadable: ${keysFile} (${(err as Error).message})`,
      );
    }
    fileKeys = JSON.parse(raw) as KeysFile;
  }

  const keysProvisioned = fileKeys
    ? Boolean(fileKeys.operator?.privateKey && fileKeys.scout?.privateKey)
    : Boolean(
        env.OPERATOR_HEDERA_PRIVATE_KEY && env.SCOUT_HEDERA_PRIVATE_KEY,
      );

  return {
    network,
    operatorAccountId:
      env.OPERATOR_HEDERA_ACCOUNT_ID ??
      fileKeys?.operator?.accountId ??
      accountByRole("operator").accountId,
    scoutAccountId:
      env.SCOUT_HEDERA_ACCOUNT_ID ??
      fileKeys?.scout?.accountId ??
      accountByRole("scout").accountId,
    buyerAccountId:
      env.BUYER_HEDERA_ACCOUNT_ID ??
      fileKeys?.buyer?.accountId ??
      null,
    keysFile,
    keysProvisioned,
  };
}

export function mirrorNodeBaseUrl(network: HederaNetwork): string {
  return network === "mainnet"
    ? "https://mainnet-public.mirrornode.hedera.com"
    : "https://testnet.mirrornode.hedera.com";
}

/** HashScan account page, e.g. https://hashscan.io/testnet/account/0.0.123 */
export function hashscanAccountUrl(
  network: HederaNetwork,
  accountId: string,
): string {
  return `https://hashscan.io/${network}/account/${accountId}`;
}

/** 1 HBAR = 100,000,000 tinybar. Returns a decimal string (no float drift). */
export function tinybarToHbar(tinybar: number | bigint): string {
  const t = BigInt(tinybar);
  const whole = t / 100_000_000n;
  const frac = t % 100_000_000n;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(8, "0").replace(/0+$/, "");
  return `${whole}.${fracStr}`;
}
