/**
 * Create the reference buyer account, agent-wallet style:
 * 1. generate a fresh ECDSA keypair locally (viem),
 * 2. write it into the local mode-600 keys file under `buyer`
 *    (the private key goes to that file ONLY, never to stdout/logs),
 * 3. create the on-chain account through the Hedera Agent Kit's
 *    create_account_tool, paid by the operator with a 5 HBAR initial
 *    balance,
 * 4. record the assigned account id back into the keys file.
 *
 * The buyer is OUR rehearsal counterparty: its payments are self-test
 * by construction and are never claimed as third-party revenue.
 *
 *   HEDERA_KEYS_FILE=... npx tsx scripts/create-buyer.ts
 */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { PrivateKey } from "@hiero-ledger/sdk";
import { loadHederaConfig } from "../src/hedera/accounts.js";
import { fetchAccount } from "../src/hedera/mirror.js";
import { kitCreateAccount } from "../src/hedera/kit.js";
import { explorerUrlFor } from "../src/market/ledger.js";

interface KeysFileShape {
  buyer?: {
    keyType?: string;
    privateKeyFormat?: string;
    privateKey?: string;
    publicKey?: string;
    evmAddress?: string;
    accountId?: string;
  };
  [role: string]: unknown;
}

function writeKeys(path: string, keys: KeysFileShape): void {
  writeFileSync(path, JSON.stringify(keys, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}

async function main() {
  const config = loadHederaConfig();
  if (!config.keysFile) throw new Error("HEDERA_KEYS_FILE is not set");
  if (!config.keysProvisioned) throw new Error("operator/scout keys not provisioned");
  if (config.buyerAccountId) {
    throw new Error(`buyer already exists: ${config.buyerAccountId}`);
  }

  const keysPath = config.keysFile;
  const keys = JSON.parse(readFileSync(keysPath, "utf8")) as KeysFileShape;

  // Resumable: a previous run may have generated the keypair but failed
  // before the on-chain creation landed. Reuse that keypair; never
  // overwrite an existing buyer key.
  let privateKeyHex: `0x${string}`;
  if (keys.buyer?.privateKey) {
    privateKeyHex = keys.buyer.privateKey as `0x${string}`;
    console.log("reusing the buyer keypair already in the keys file (no account id yet)");
  } else {
    privateKeyHex = generatePrivateKey();
    const fresh = privateKeyToAccount(privateKeyHex);
    keys.buyer = {
      keyType: "ECDSA_SECP256K1",
      privateKeyFormat:
        "raw secp256k1 hex (32 bytes), accepted by @hiero-ledger/sdk PrivateKey.fromStringECDSA",
      privateKey: privateKeyHex,
      publicKey: fresh.publicKey,
      evmAddress: fresh.address,
    };
    writeKeys(keysPath, keys);
    console.log(`buyer keypair generated locally; evm address ${fresh.address}`);
    console.log("buyer private key written to the keys file only (never printed)");
  }

  // The kit's create_account_tool decodes the public key as DER; viem's
  // stored form is the raw uncompressed key, so hand the kit the DER
  // encoding produced by the SDK parser.
  const publicKeyDer = PrivateKey.fromStringECDSA(privateKeyHex).publicKey.toStringDer();

  const { txId, status, accountId } = await kitCreateAccount(config, "operator", {
    publicKeyHex: publicKeyDer,
    initialBalanceHbar: 5,
    memo: "Scout & Settle reference buyer (rehearsal only, self-test)",
  });
  if (!accountId) throw new Error("create_account_tool returned no account id");
  console.log(`create: status=${status} tx=${txId}`);
  console.log(`hashscan: ${explorerUrlFor(`hedera-${config.network}`, txId)}`);
  console.log(`buyer account id: ${accountId}`);

  keys.buyer.accountId = accountId;
  writeKeys(keysPath, keys);

  const onChain = await fetchAccount(config.network, accountId);
  console.log(
    `verified on mirror: ${onChain.accountId} key=${onChain.keyType} balance=${onChain.balanceHbar} HBAR evm=${onChain.evmAddress}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
