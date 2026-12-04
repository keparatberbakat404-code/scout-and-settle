/**
 * Register the project ENS name on Sepolia through ENSv2 and publish the
 * scout's agent records under it.
 *
 *   npm run register:ens:v2 -- --dry-run   # reads only: availability, price, balance, predicted proxies
 *   npm run register:ens:v2                # full ENSv2 flow (see below), then verify
 *   npm run register:ens:v2 -- --verify    # resolve our name through the discovery module only
 *
 * Why v2: the legacy v1 registration path on Sepolia is dead. The legacy
 * ETHRegistrarController (0xfb3c...f968) is no longer an authorized
 * controller on the Sepolia BaseRegistrar (controllers() == false,
 * verified on-chain 2026-12-04), so its register() reverts inside
 * base.register. ENS Docs list the Sepolia v1 stack as "Legacy"; new
 * registrations go through the ENSv2 ETHRegistrar. scripts/register-ens.ts
 * is kept as the record of the legacy attempt.
 *
 * ENSv2 flow (all addresses from the ENS Docs deployments page, verified
 * against Sourcify sources 2026-12-04):
 *   1. Mint the rent in MockUSDC (the v2 registrar takes ERC20 payment
 *      only; the mock's mint() is permissionless). Price quoted live.
 *   2. Deploy a UserRegistry proxy (our subregistry) and a
 *      PermissionedResolver proxy via the VerifiableFactory, initialized
 *      with root roles for the build wallet.
 *   3. Point the subregistry's parent at the ETHRegistry.
 *   4. Commit-reveal register `scoutandsettle.eth` (1 year) with our
 *      subregistry + resolver attached.
 *   5. Register `scout` inside our subregistry with the same resolver.
 *   6. Set the agent records on the resolver for the scout name: addr
 *      plus the exact text schema the market reads (AGENT_TEXT_KEYS),
 *      same values as the legacy script planned.
 *   7. Verify through the project's own discovery module (viem ->
 *      Universal Resolver), which resolves ENSv2 names on Sepolia.
 *
 * Signing: the Route A build wallet; its key lives ONLY in the mode-600
 * file outside the repo (default
 * ~/workspace/ethglobal-agentic-markets/sepolia-build-wallet.json). The
 * key is never printed. ETH is spent on gas only; the rent is paid in
 * minted MockUSDC, so the 0.05 ETH funding stays as buffer.
 */
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  encodeFunctionData,
  formatEther,
  formatUnits,
  keccak256,
  toBytes,
  bytesToHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { packetToBytes, labelhash } from "viem/ens";
import { createEnsClient, resolveAgent } from "../src/ens/discovery.js";
import { accountByRole } from "../src/hedera/accounts.js";

const LABEL = "scoutandsettle";
const PARENT = "scoutandsettle.eth";
const SCOUT_LABEL = "scout";
const SCOUT_NAME = "scout.scoutandsettle.eth";
const DURATION = 31_536_000n; // 1 year (v2 minimum is 28 days)
const ZERO_ADDR = "0x0000000000000000000000000000000000000000" as Address;
const ZERO32 = `0x${"00".repeat(32)}` as Hex;
const RPC_URL =
  process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const WALLET_FILE =
  process.env.SEPOLIA_BUILD_WALLET_FILE ??
  "/home/hatch/workspace/ethglobal-agentic-markets/sepolia-build-wallet.json";

// ENSv2 Sepolia deployments (ENS Docs deployments page, 2026-12-04).
const REGISTRAR = "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3" as Address;
const ETH_REGISTRY = "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4" as Address;
const FACTORY = "0xda70306c98e97ece36f997a21368e53298572991" as Address;
const USER_REGISTRY_IMPL = "0x9bd8a88719068d09ecee662f36c0e3856708366a" as Address;
const RESOLVER_IMPL = "0x115eb53f0c60696633855f90b138178fb40b2b2c" as Address;
const MOCK_USDC = "0x240b0316df57887dbbe58b586508b19e633a14aa" as Address;

// EAC role bitmaps, composed from RegistryRolesLib / PermissionedResolverLib
// (base role at nybble n, its admin at nybble n+32). Root grants for the
// build wallet so it can administer its own registry and resolver.
function bitmap(shifts: number[], extraAdminShifts: number[] = []): bigint {
  let b = 0n;
  for (const s of shifts) b |= (1n << BigInt(s)) | (1n << BigInt(s + 128));
  for (const s of extraAdminShifts) b |= 1n << BigInt(s + 128);
  return b;
}
// Registry roles: REGISTRAR 0, REGISTER_RESERVED 4, SET_PARENT 8,
// UNREGISTER 12, RENEW 16, SET_SUBREGISTRY 20, SET_RESOLVER 24,
// SET_URI 36, CAN_NAME 120, UPGRADE 124; CAN_TRANSFER_ADMIN is admin-only (28).
const REGISTRY_ROOT_ROLES = bitmap([0, 4, 8, 12, 16, 20, 24, 36, 120, 124], [28]);
// Resolver roles: SET_ADDRESS 0, SET_TEXT 4, SET_CONTENTHASH 8, SET_ABI 12,
// SET_INTERFACE 16, SET_NAME 20, SET_DATA 24, LINK 28, CAN_NAME 120, UPGRADE 124.
const RESOLVER_ROOT_ROLES = bitmap([0, 4, 8, 12, 16, 20, 24, 28, 120, 124]);
// Roles granted to the owner of an entry (mirrors the registrar's
// REGISTRATION_ROLE_BITMAP for the parent name).
const ENTRY_ROLES = bitmap([20, 24], [28]);

const registrarAbi = parseAbi([
  "function MIN_COMMITMENT_AGE() view returns (uint64)",
  "function isAvailable(string label) view returns (bool)",
  "function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)",
  "function makeCommitment(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, bytes32 referrer) pure returns (bytes32)",
  "function commit(bytes32 commitment)",
  "function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer) returns (uint256 tokenId)",
]);
const erc20Abi = parseAbi([
  "function decimals() view returns (uint8)",
  "function balanceOf(address account) view returns (uint256)",
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const factoryAbi = parseAbi([
  "function deployProxy(address implementation, uint256 salt, bytes data) returns (address proxy)",
  "function predictProxyAddress(address deployer, uint256 salt) view returns (address proxy)",
]);
const userRegistryAbi = parseAbi([
  "function initialize((address account, uint256 roleBitmap)[] grants)",
  "function setParent(address registry, string label)",
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256 tokenId)",
]);
const resolverAbi = parseAbi([
  "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
  "function setAddress(bytes name, uint256 coinType, bytes value)",
  "function setText(bytes name, string key, string value)",
]);
const ethRegistryAbi = parseAbi([
  "function getState(uint256 anyId) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource) state)",
  "function getResolver(string label) view returns (address)",
  "function getSubregistry(string label) view returns (address)",
]);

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
  const me = account.address;
  console.log(`build wallet: ${me}`);
  const balance = await pub.getBalance({ address: me });
  console.log(`balance: ${formatEther(balance)} Sepolia ETH`);

  const available = await pub.readContract({
    address: REGISTRAR, abi: registrarAbi, functionName: "isAvailable", args: [LABEL],
  });
  // Resume support: if a previous run already registered the name to us,
  // skip the price quote (the registrar reverts it for taken names) and
  // the whole commit/register block below.
  const labelId = BigInt(labelhash(LABEL));
  let alreadyOurs = false;
  if (!available) {
    const state = (await pub.readContract({
      address: ETH_REGISTRY, abi: ethRegistryAbi, functionName: "getState", args: [labelId],
    })) as { latestOwner: Address };
    alreadyOurs = state.latestOwner.toLowerCase() === me.toLowerCase();
    if (!alreadyOurs && !dryRun) {
      console.error(`${LABEL}.eth is registered to ${state.latestOwner}, not to us. Nothing was signed.`);
      process.exit(3);
    }
    if (alreadyOurs) console.log(`${LABEL}.eth already registered to the build wallet; resuming.`);
  }
  const totalPrice = alreadyOurs
    ? 0n
    : await (async () => {
        const price = (await pub.readContract({
          address: REGISTRAR, abi: registrarAbi, functionName: "getRegisterPrice",
          args: [LABEL, DURATION, MOCK_USDC],
        })) as readonly bigint[];
        return price[0] + price[1];
      })();
  const usdcBal = await pub.readContract({
    address: MOCK_USDC, abi: erc20Abi, functionName: "balanceOf", args: [me],
  });
  console.log(
    `${LABEL}.eth available (ENSv2): ${available} | rent 1y: ${formatUnits(totalPrice, 6)} MockUSDC ` +
      `(wallet holds ${formatUnits(usdcBal, 6)})`,
  );

  const saltRegistry = BigInt(keccak256(toBytes("scoutandsettle/user-registry/v1")));
  const saltResolver = BigInt(keccak256(toBytes("scoutandsettle/resolver/v1")));
  const userRegistry = await pub.readContract({
    address: FACTORY, abi: factoryAbi, functionName: "predictProxyAddress", args: [me, saltRegistry],
  });
  const resolver = await pub.readContract({
    address: FACTORY, abi: factoryAbi, functionName: "predictProxyAddress", args: [me, saltResolver],
  });
  console.log(`user registry proxy (predicted): ${userRegistry}`);
  console.log(`resolver proxy (predicted): ${resolver}`);

  if (dryRun) {
    console.log("dry run: stopping before any signature.");
    return;
  }

  const wallet = createWalletClient({ account, chain: sepolia, transport: http(RPC_URL) });
  const send = async (label: string, params: Parameters<typeof wallet.writeContract>[0]) => {
    const hash = await wallet.writeContract(params);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${label} reverted: ${hash}`);
    console.log(`${label} tx: ${hash}`);
    return hash;
  };

  // 1. Mint the rent (MockUSDC mint is permissionless; mint 100 for headroom).
  if (usdcBal < totalPrice * 2n) {
    await send("mint MockUSDC", {
      address: MOCK_USDC, abi: erc20Abi, functionName: "mint", args: [me, 100_000_000n],
    });
  }

  // 2. Deploy the subregistry and resolver proxies (skip if already deployed).
  const hasCode = async (a: Address) => ((await pub.getCode({ address: a })) ?? "0x") !== "0x";
  if (!(await hasCode(userRegistry))) {
    const initData = encodeFunctionData({
      abi: userRegistryAbi, functionName: "initialize",
      args: [[{ account: me, roleBitmap: REGISTRY_ROOT_ROLES }]],
    });
    await send("deploy UserRegistry proxy", {
      address: FACTORY, abi: factoryAbi, functionName: "deployProxy",
      args: [USER_REGISTRY_IMPL, saltRegistry, initData],
    });
  } else console.log("user registry proxy already deployed, reusing");
  if (!(await hasCode(resolver))) {
    const initData = encodeFunctionData({
      abi: resolverAbi, functionName: "initialize",
      args: [[{ account: me, roleBitmap: RESOLVER_ROOT_ROLES }], []],
    });
    await send("deploy PermissionedResolver proxy", {
      address: FACTORY, abi: factoryAbi, functionName: "deployProxy",
      args: [RESOLVER_IMPL, saltResolver, initData],
    });
  } else console.log("resolver proxy already deployed, reusing");

  // 3. Link the subregistry into the tree under scoutandsettle.eth.
  try {
    await send("subregistry setParent", {
      address: userRegistry, abi: userRegistryAbi, functionName: "setParent",
      args: [ETH_REGISTRY, LABEL],
    });
  } catch (e) {
    console.log(`setParent skipped/failed (may already be set): ${(e as Error).message.slice(0, 120)}`);
  }

  // 4. Commit, wait out the commitment age (polled on chain time), register.
  if (!alreadyOurs) {
    await send("approve MockUSDC to registrar", {
      address: MOCK_USDC, abi: erc20Abi, functionName: "approve",
      args: [REGISTRAR, (totalPrice * 11n) / 10n],
    });
    const secret = `0x${randomBytes(32).toString("hex")}` as Hex;
    const commitment = await pub.readContract({
      address: REGISTRAR, abi: registrarAbi, functionName: "makeCommitment",
      args: [LABEL, me, secret, userRegistry, resolver, DURATION, ZERO32],
    });
    const commitTx = await wallet.writeContract({
      address: REGISTRAR, abi: registrarAbi, functionName: "commit", args: [commitment],
    });
    const commitReceipt = await pub.waitForTransactionReceipt({ hash: commitTx });
    if (commitReceipt.status !== "success") throw new Error(`v2 commit reverted: ${commitTx}`);
    console.log(`commit tx: ${commitTx}`);
    const commitBlock = await pub.getBlock({ blockNumber: commitReceipt.blockNumber });
    const minAge = await pub.readContract({
      address: REGISTRAR, abi: registrarAbi, functionName: "MIN_COMMITMENT_AGE",
    });
    const readyAt = Number(commitBlock.timestamp) + Number(minAge) + 10;
    for (;;) {
      const latest = await pub.getBlock();
      if (Number(latest.timestamp) >= readyAt) break;
      console.log(`commitment age ${Number(latest.timestamp) - Number(commitBlock.timestamp)}s, waiting for ${readyAt - Number(latest.timestamp)}s more...`);
      await sleep(10_000);
    }
    await send("register scoutandsettle.eth (ENSv2)", {
      address: REGISTRAR, abi: registrarAbi, functionName: "register",
      args: [LABEL, me, secret, userRegistry, resolver, DURATION, MOCK_USDC, ZERO32],
    });
  }

  // Sanity: the ETHRegistry must now point at our subregistry + resolver.
  const onChainResolver = await pub.readContract({
    address: ETH_REGISTRY, abi: ethRegistryAbi, functionName: "getResolver", args: [LABEL],
  });
  const onChainSub = await pub.readContract({
    address: ETH_REGISTRY, abi: ethRegistryAbi, functionName: "getSubregistry", args: [LABEL],
  });
  console.log(`ETHRegistry entry: resolver=${onChainResolver} subregistry=${onChainSub}`);
  const parentState = (await pub.readContract({
    address: ETH_REGISTRY, abi: ethRegistryAbi, functionName: "getState", args: [labelId],
  })) as { expiry: bigint };

  // 5. Register the scout subname in our own subregistry (skip if present).
  const scoutState = (await pub.readContract({
    address: userRegistry, abi: ethRegistryAbi, functionName: "getState",
    args: [BigInt(labelhash(SCOUT_LABEL))],
  })) as { latestOwner: Address };
  if (scoutState.latestOwner.toLowerCase() === me.toLowerCase()) {
    console.log("scout subname already registered to us, skipping");
  } else {
    await send("register scout in subregistry", {
      address: userRegistry, abi: userRegistryAbi, functionName: "register",
      args: [SCOUT_LABEL, me, ZERO_ADDR, resolver, ENTRY_ROLES, parentState.expiry],
    });
  }

  // 6. Publish the records on the resolver for the scout name.
  const scout = accountByRole("scout");
  const dnsName = bytesToHex(packetToBytes(SCOUT_NAME));
  await send("setAddress (coinType 60)", {
    address: resolver, abi: resolverAbi, functionName: "setAddress",
    args: [dnsName, 60n, scout.evmAddress as Hex],
  });
  const texts: Array<[string, string]> = [
    ["description", "Sells sourced evidence briefs on live prediction-market questions."],
    ["agent.capabilities", "prediction-market research briefs, sourced evidence"],
    ["agent.endpoint", "/api/hire"],
    ["agent.price", "2 HBAR"],
    ["agent.payment.chain", "hedera-testnet"],
    ["agent.payment.account", scout.accountId ?? (scout.evmAddress as string)],
  ];
  for (const [key, value] of texts) {
    await send(`setText ${key}`, {
      address: resolver, abi: resolverAbi, functionName: "setText",
      args: [dnsName, key, value],
    });
  }

  // 7. Verify through the same Universal Resolver path the market uses.
  const client = createEnsClient("sepolia", RPC_URL);
  const profile = await resolveAgent(client, SCOUT_NAME);
  console.log("\nlive resolution of our own name:");
  console.log(JSON.stringify(profile, null, 2));

  const finalBalance = await pub.getBalance({ address: me });
  console.log(`final build wallet balance: ${formatEther(finalBalance)} Sepolia ETH`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
