/**
 * Run the dashboard locally.
 *
 *   npm run dashboard            # demo profile until SCOUT_ENS_NAME is set
 *   SCOUT_ENS_NAME=scout.<parent>.eth npm run dashboard   # live ENS profile
 *
 * Env: PORT (default 4020), DATA_DIR (default ./data),
 * ENS_NETWORK (sepolia|mainnet, default sepolia),
 * ENS_RPC_URL (optional RPC override; the built-in Sepolia default does
 * not serve Sepolia on its free plan, verified 2026-12-04),
 * BRIEF_LLM=off to force the deterministic brief template.
 */
import { join } from "node:path";
import { createEnsClient, type EnsNetwork } from "../src/ens/discovery.js";
import { loadHederaConfig } from "../src/hedera/accounts.js";
import { createPaymentGateway } from "../src/hedera/payments.js";
import { Ledger } from "../src/market/ledger.js";
import { HireStore } from "../src/market/store.js";
import {
  EnsProfileProvider,
  HireService,
  StaticProfileProvider,
  type ProfileProvider,
} from "../src/market/hire.js";
import { demoProfile } from "../src/dashboard/demoProfile.js";
import { createDashboardServer } from "../src/dashboard/server.js";

async function main() {
  const dataDir = process.env.DATA_DIR ?? "data";
  const ledger = new Ledger(join(dataDir, "ledger.local.json"));
  const store = new HireStore(join(dataDir, "hires.json"));
  await ledger.load();
  await store.load();

  const hederaConfig = loadHederaConfig();
  const gateway = createPaymentGateway(hederaConfig);

  const ensName = process.env.SCOUT_ENS_NAME;
  let profiles: ProfileProvider;
  let demoMode: boolean;
  if (ensName) {
    const network = (process.env.ENS_NETWORK ?? "sepolia") as EnsNetwork;
    profiles = new EnsProfileProvider(
      createEnsClient(network, process.env.ENS_RPC_URL),
      ensName,
    );
    demoMode = false;
  } else {
    profiles = new StaticProfileProvider(demoProfile());
    demoMode = true;
  }

  const service = new HireService({
    profiles,
    gateway,
    ledger,
    store,
    dataDir,
    hederaNetwork: hederaConfig.network,
    llm: process.env.BRIEF_LLM === "off" ? null : undefined,
  });

  const port = Number(process.env.PORT ?? 4020);
  const server = createDashboardServer({ service, profiles, store, ledger, demoMode });
  server.listen(port, () => {
    console.log(`Scout & Settle dashboard: http://localhost:${port}`);
    console.log(
      `profile: ${demoMode ? "DEMO (ENS name not registered yet)" : `live ENS ${ensName}`} | ` +
        `payments: ${gateway.mode} (keys ready: ${gateway.keysReady})`,
    );
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
