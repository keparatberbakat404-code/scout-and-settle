/**
 * DEMO profile for the dashboard skeleton.
 *
 * Our own ENS name is not registered yet (STATUS.md step g), so there is
 * no live `scout.<parent>.eth` to resolve. Until then the dashboard runs
 * against this stand-in, which is shaped EXACTLY like the records we
 * will publish (see ARCHITECTURE.md, "ENS design") and uses the scout's
 * real Hedera payment account from the committed registry. The page
 * badges demo mode visibly; the moment SCOUT_ENS_NAME is set, the same
 * dashboard resolves the live name through the Universal Resolver and
 * this file drops out of the path.
 */
import type { AgentProfile } from "../ens/discovery.js";
import { accountByRole } from "../hedera/accounts.js";

export function demoProfile(): AgentProfile {
  const scout = accountByRole("scout");
  return {
    name: "scout.scoutandsettle.eth",
    address: scout.evmAddress as AgentProfile["address"],
    description:
      "Sells sourced evidence briefs on live prediction-market questions.",
    url: null,
    avatar: null,
    capabilities: "prediction-market research briefs, sourced evidence",
    endpoint: "/api/hire",
    price: "2 HBAR",
    paymentChain: "hedera-testnet",
    // The agent scout account's 0.0.x ID once it exists on-chain; until
    // then its EVM alias, which accepts HBAR transfers directly (a
    // transfer to the alias is also what auto-creates the account).
    paymentAccount: scout.accountId ?? (scout.evmAddress as string),
    registry: null,
  };
}
