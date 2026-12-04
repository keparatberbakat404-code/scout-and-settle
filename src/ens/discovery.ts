import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { mainnet, sepolia } from "viem/chains";
import { normalize } from "viem/ens";

export type EnsNetwork = "mainnet" | "sepolia";

/**
 * Text-record keys the market reads at runtime. The first three are standard
 * ENS keys; the `agent.*` keys are Scout & Settle's published schema (see
 * ARCHITECTURE.md, "ENS design"). Nothing about an agent is hard-coded in
 * this codebase: if it is not in the records, the market does not know it.
 */
export const AGENT_TEXT_KEYS = {
  description: "description",
  url: "url",
  avatar: "avatar",
  capabilities: "agent.capabilities",
  endpoint: "agent.endpoint",
  price: "agent.price",
  paymentChain: "agent.payment.chain",
  paymentAccount: "agent.payment.account",
  registry: "agent.registry",
} as const;

export interface AgentProfile {
  name: string;
  address: Address | null;
  description: string | null;
  url: string | null;
  avatar: string | null;
  capabilities: string | null;
  endpoint: string | null;
  /** Raw price record, e.g. "2 HBAR" — parsed by the market layer. */
  price: string | null;
  paymentChain: string | null;
  /** Hedera account id (0.0.x) or EVM address, per paymentChain. */
  paymentAccount: string | null;
  registry: string | null;
}

const DEFAULT_RPC: Record<EnsNetwork, string> = {
  mainnet: "https://eth.drpc.org",
  sepolia: "https://sepolia.drpc.org",
};

export function createEnsClient(
  network: EnsNetwork,
  rpcUrl?: string,
): PublicClient {
  const chain = network === "mainnet" ? mainnet : sepolia;
  return createPublicClient({
    chain,
    transport: http(rpcUrl ?? DEFAULT_RPC[network]),
  });
}

async function text(
  client: PublicClient,
  name: string,
  key: string,
): Promise<string | null> {
  try {
    return await client.getEnsText({ name, key });
  } catch {
    return null;
  }
}

/**
 * Resolve one agent name through the Universal Resolver (viem routes ENS
 * reads through it and handles CCIP-Read for offchain names).
 */
export async function resolveAgent(
  client: PublicClient,
  rawName: string,
): Promise<AgentProfile> {
  const name = normalize(rawName);
  const address = await client.getEnsAddress({ name }).catch(() => null);
  const [
    description,
    url,
    avatar,
    capabilities,
    endpoint,
    price,
    paymentChain,
    paymentAccount,
    registry,
  ] = await Promise.all([
    text(client, name, AGENT_TEXT_KEYS.description),
    text(client, name, AGENT_TEXT_KEYS.url),
    text(client, name, AGENT_TEXT_KEYS.avatar),
    text(client, name, AGENT_TEXT_KEYS.capabilities),
    text(client, name, AGENT_TEXT_KEYS.endpoint),
    text(client, name, AGENT_TEXT_KEYS.price),
    text(client, name, AGENT_TEXT_KEYS.paymentChain),
    text(client, name, AGENT_TEXT_KEYS.paymentAccount),
    text(client, name, AGENT_TEXT_KEYS.registry),
  ]);
  return {
    name,
    address,
    description,
    url,
    avatar,
    capabilities,
    endpoint,
    price,
    paymentChain,
    paymentAccount,
    registry,
  };
}

/** Resolve a whole fleet of subnames under one parent name. */
export async function discoverFleet(
  client: PublicClient,
  parentName: string,
  subLabels: string[],
): Promise<AgentProfile[]> {
  const parent = normalize(parentName);
  return Promise.all(
    subLabels.map((label) => resolveAgent(client, `${label}.${parent}`)),
  );
}
