/**
 * Register the project ENS name on Sepolia (Route A, STATUS.md) and
 * publish the scout's agent records under it.
 *
 *   npm run register:ens -- --dry-run   # reads only: availability, price, balance
 *   npm run register:ens                # commit -> wait -> register -> subname -> records -> verify
 *   npm run register:ens -- --verify    # resolve our name through the discovery module only
 *
 * Names: parent `scoutandsettle.eth`, scout `scout.scoutandsettle.eth`.
 * The records set on the scout name are EXACTLY the schema the market
 * reads at runtime (src/ens/discovery.ts AGENT_TEXT_KEYS) with the values
 * the demo profile has been standing in for (src/dashboard/demoProfile.ts),
 * except the payment account, which is now the scout's real on-chain
 * Hedera account id from the committed registry.
 *
 * Signing: a fresh build wallet (Route A) whose key lives ONLY in a
 * mode-600 file outside the repo (default
 * ~/workspace/ethglobal-agentic-markets/sepolia-build-wallet.json,
 * override with SEPOLIA_BUILD_WALLET_FILE). The key is never printed.
 * RPC: SEPOLIA_RPC_URL, defaulting to a public Sepolia endpoint (the
 * discovery module's drpc default does not serve Sepolia on its free
 * plan, verified 2026-12-04).
 */
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  formatEther,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { namehash, labelhash } from "viem/ens";
import { createEnsClient, resolveAgent } from "../src/ens/discovery.js";
import { accountByRole } from "../src/hedera/accounts.js";

const LABEL = "scoutandsettle";
const PARENT = "scoutandsettle.eth";
const SCOUT_NAME = "scout.scoutandsettle.eth";
const DURATION = 31_536_000n; // 1 year
const RPC_URL =
  process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const WALLET_FILE =
  process.env.SEPOLIA_BUILD_WALLET_FILE ??
  "/home/hatch/workspace/ethglobal-agentic-markets/sepolia-build-wallet.json";

// Sepolia ENS deployments (registry value verified on-chain 2026-12-04:
// the registry itself points vitalik.eth's Sepolia node at this resolver).
const REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e" as Address;
const CONTROLLER = "0xfb3cE5D01e0f33f41DbB39035dB9745962F1f968" as Address;
const PUBLIC_RESOLVER = "0x8FADE66B79cC9f707aB26799354482EB93a5B7dD" as Address;

const controllerAbi = parseAbi([
  "function available(string label) view returns (bool)",
  "function rentPrice(string label, uint256 duration) view returns ((uint256 base, uint256 premium) price)",
  "function minCommitmentAge() view returns (uint256)",
  "function makeCommitment((string label, address owner, uint256 duration, bytes32 secret, address resolver, bytes[] data, uint8 reverseRecord, bytes32 referrer) registration) pure returns (bytes32)",
  "function commit(bytes32 commitment)",
  "function register((string label, address owner, uint256 duration, bytes32 secret, address resolver, bytes[] data, uint8 reverseRecord, bytes32 referrer) registration) payable",
]);
const registryAbi = parseAbi([
  "function owner(bytes32 node) view returns (address)",
  "function setSubnodeRecord(bytes32 node, bytes32 label, address owner, address resolver, uint64 ttl)",
]);
const nameWrapperAbi = parseAbi([
  "function ownerOf(uint256 id) view returns (address)",
  "function getData(uint256 id) view returns (address owner, uint32 fuses, uint64 expiry)",
  "function setSubnodeRecord(bytes32 parentNode, string label, address owner, address resolver, uint64 ttl, uint32 fuses, uint64 expiry)",
]);
const resolverAbi = parseAbi([
  "function setAddr(bytes32 node, address addr)",
  "function setText(bytes32 node, string key, string value)",
]);

interface Registration {
  label: string;
  owner: Address;
  duration: bigint;
  secret: Hex;
  resolver: Address;
  data: readonly Hex[];
  reverseRecord: number;
  referrer: Hex;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const verifyOnly = process.argv.includes("--verify");

  const pub = createPublicClient({ chain: sepolia, transport: http(RPC_URL) });

  if (verifyOnly) {
    const client = createEnsClient("sepolia", RPC_URL);
    const profile = await resolveAgent(client, SCOUT_NAME);
    console.log(JSON.stringify(profile, null, 2));
    return;
  }

  const walletJson = JSON.parse(readFileSync(WALLET_FILE, "utf8")) as {
    address: string;
    privateKey: Hex;
  };
  const account = privateKeyToAccount(walletJson.privateKey);
  console.log(`build wallet: ${account.address}`);
  const balance = await pub.getBalance({ address: account.address });
  console.log(`balance: ${formatEther(balance)} Sepolia ETH`);

  const available = await pub.readContract({
    address: CONTROLLER,
    abi: controllerAbi,
    functionName: "available",
    args: [LABEL],
  });
  const price = await pub.readContract({
    address: CONTROLLER,
    abi: controllerAbi,
    functionName: "rentPrice",
    args: [LABEL, DURATION],
  });
  const totalPrice = price.base + price.premium;
  console.log(
    `${LABEL}.eth available: ${available} | rent 1y: ${formatEther(totalPrice)} ETH`,
  );

  // Registration + ~10 record transactions of headroom.
  const needed = totalPrice + 20_000_000_000_000_000n; // +0.02 ETH gas reserve
  if (dryRun) {
    console.log(
      balance < needed
        ? `dry run: available, but the build wallet is underfunded ` +
            `(needs about ${formatEther(needed)} ETH incl. gas reserve). Nothing was signed.`
        : "dry run: funded and available; stopping before any signature.",
    );
    return;
  }
  if (balance < needed) {
    console.error(
      `INSUFFICIENT FUNDS: need about ${formatEther(needed)} ETH (rent + gas reserve), ` +
        `build wallet holds ${formatEther(balance)}. Fund ${account.address} on Sepolia ` +
        `(any testnet faucet) and re-run. Nothing was signed.`,
    );
    process.exit(2);
  }
  if (!available) {
    console.error(`${LABEL}.eth is no longer available on Sepolia. Nothing was signed.`);
    process.exit(3);
  }

  const wallet = createWalletClient({
    account,
    chain: sepolia,
    transport: http(RPC_URL),
  });

  const registration: Registration = {
    label: LABEL,
    owner: account.address,
    duration: DURATION,
    secret: `0x${randomBytes(32).toString("hex")}` as Hex,
    resolver: PUBLIC_RESOLVER,
    data: [],
    reverseRecord: 0,
    referrer: `0x${"00".repeat(32)}` as Hex,
  };

  const commitment = await pub.readContract({
    address: CONTROLLER,
    abi: controllerAbi,
    functionName: "makeCommitment",
    args: [registration],
  });
  const commitTx = await wallet.writeContract({
    address: CONTROLLER,
    abi: controllerAbi,
    functionName: "commit",
    args: [commitment],
  });
  console.log(`commit tx: ${commitTx}`);
  const commitReceipt = await pub.waitForTransactionReceipt({ hash: commitTx });
  const commitBlock = await pub.getBlock({ blockNumber: commitReceipt.blockNumber });
  const minAge = await pub.readContract({
    address: CONTROLLER,
    abi: controllerAbi,
    functionName: "minCommitmentAge",
  });
  const waitUntil = Number(commitBlock.timestamp) + Number(minAge) + 5;
  const waitSecs = Math.max(0, waitUntil - Math.floor(Date.now() / 1000));
  console.log(`waiting ${waitSecs}s for the commitment to age...`);
  await sleep(waitSecs * 1000);

  // Re-quote immediately before registering; add a 3% buffer for oracle drift.
  const fresh = await pub.readContract({
    address: CONTROLLER,
    abi: controllerAbi,
    functionName: "rentPrice",
    args: [LABEL, DURATION],
  });
  const value = ((fresh.base + fresh.premium) * 103n) / 100n;
  const registerTx = await wallet.writeContract({
    address: CONTROLLER,
    abi: controllerAbi,
    functionName: "register",
    args: [registration],
    value,
  });
  console.log(`register tx: ${registerTx} (paid ${formatEther(value)} ETH)`);
  await pub.waitForTransactionReceipt({ hash: registerTx });

  const parentNode = namehash(PARENT);
  const regOwner = await pub.readContract({
    address: REGISTRY,
    abi: registryAbi,
    functionName: "owner",
    args: [parentNode],
  });
  console.log(`registry owner of ${PARENT}: ${regOwner}`);

  // Create scout.<parent>: unwrapped names go through the registry; wrapped
  // names (owner == NameWrapper) go through the wrapper, detected at runtime.
  if (regOwner.toLowerCase() === account.address.toLowerCase()) {
    const tx = await wallet.writeContract({
      address: REGISTRY,
      abi: registryAbi,
      functionName: "setSubnodeRecord",
      args: [parentNode, labelhash("scout"), account.address, PUBLIC_RESOLVER, 0n],
    });
    console.log(`subname tx (registry): ${tx}`);
    await pub.waitForTransactionReceipt({ hash: tx });
  } else {
    const wrapper = regOwner;
    const tokenId = BigInt(parentNode);
    const data = await pub.readContract({
      address: wrapper,
      abi: nameWrapperAbi,
      functionName: "getData",
      args: [tokenId],
    });
    const tx = await wallet.writeContract({
      address: wrapper,
      abi: nameWrapperAbi,
      functionName: "setSubnodeRecord",
      args: [parentNode, "scout", account.address, PUBLIC_RESOLVER, 0n, 0, data[2]],
    });
    console.log(`subname tx (NameWrapper ${wrapper}): ${tx}`);
    await pub.waitForTransactionReceipt({ hash: tx });
  }

  // Publish the scout's records: exactly the runtime schema + demo values,
  // with the real on-chain payment account.
  const scout = accountByRole("scout");
  const scoutNode = namehash(SCOUT_NAME);
  const texts: Array<[string, string]> = [
    ["description", "Sells sourced evidence briefs on live prediction-market questions."],
    ["agent.capabilities", "prediction-market research briefs, sourced evidence"],
    ["agent.endpoint", "/api/hire"],
    ["agent.price", "2 HBAR"],
    ["agent.payment.chain", "hedera-testnet"],
    ["agent.payment.account", scout.accountId ?? (scout.evmAddress as string)],
  ];
  const addrTx = await wallet.writeContract({
    address: PUBLIC_RESOLVER,
    abi: resolverAbi,
    functionName: "setAddr",
    args: [scoutNode, scout.evmAddress as Address],
  });
  console.log(`setAddr tx: ${addrTx}`);
  await pub.waitForTransactionReceipt({ hash: addrTx });
  for (const [key, value] of texts) {
    const tx = await wallet.writeContract({
      address: PUBLIC_RESOLVER,
      abi: resolverAbi,
      functionName: "setText",
      args: [scoutNode, key, value],
    });
    console.log(`setText ${key} tx: ${tx}`);
    await pub.waitForTransactionReceipt({ hash: tx });
  }

  // Verify through the same Universal Resolver path the market uses.
  const client = createEnsClient("sepolia", RPC_URL);
  const profile = await resolveAgent(client, SCOUT_NAME);
  console.log("\nlive resolution of our own name:");
  console.log(JSON.stringify(profile, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
