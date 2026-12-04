/**
 * End-to-end dry-run hire: the full flow with everything real except the
 * Hedera signature (keys not provisioned yet).
 *
 *   npm run demo:hire -- "Fed rate hike in 2026"
 *
 * - profile: the demo stand-in (our ENS name is not registered yet), but
 *   the price flows through the profile's price record as in production
 * - payment: dry-run gateway (simulated, tagged self-test, no ledger entry)
 * - brief: REAL — live Polymarket evidence + the Packet.ai LLM writer,
 *   with the deterministic template as fallback
 *
 * Data lands in ./data (gitignored): hires.json + briefs/<hireId>.md.
 */
import { join } from "node:path";
import { loadHederaConfig } from "../src/hedera/accounts.js";
import { createPaymentGateway } from "../src/hedera/payments.js";
import {
  TreasuryLog,
  TreasuryService,
  createTreasurySwapGateway,
  loadTreasuryConfig,
} from "../src/hedera/treasury.js";
import { Ledger } from "../src/market/ledger.js";
import { HireStore } from "../src/market/store.js";
import { HireService, StaticProfileProvider } from "../src/market/hire.js";
import { demoProfile } from "../src/dashboard/demoProfile.js";

async function main() {
  const topic = process.argv[2] ?? "Fed rate hike in 2026";
  const dataDir = process.env.DATA_DIR ?? "data";

  const ledger = new Ledger(join(dataDir, "ledger.local.json"));
  const store = new HireStore(join(dataDir, "hires.json"));
  await ledger.load();
  await store.load();

  const config = loadHederaConfig();
  const gateway = createPaymentGateway(config);
  const treasuryLog = new TreasuryLog(join(dataDir, "treasury.json"));
  await treasuryLog.load();
  const treasury = new TreasuryService({
    hedera: config,
    treasury: loadTreasuryConfig(config.network),
    gateway: createTreasurySwapGateway(config),
    log: treasuryLog,
    ledger,
  });
  const service = new HireService({
    profiles: new StaticProfileProvider(demoProfile()),
    gateway,
    ledger,
    store,
    dataDir,
    hederaNetwork: config.network,
    treasury,
  });

  const quote = await service.quote();
  console.log(`scout:   ${quote.profile.name}`);
  console.log(
    `price:   ${quote.price.amount} ${quote.price.asset} (from the profile's agent.price record)`,
  );
  console.log(
    `pays to: ${quote.profile.paymentAccount} on ${quote.profile.paymentChain}`,
  );
  console.log(`gateway: ${gateway.mode} (keys ready: ${gateway.keysReady})`);
  console.log(`topic:   ${topic}`);
  console.log("hiring… (brief production fetches live evidence + writes)");

  const rec = await service.hire({
    buyer: "demo-buyer (self-test rehearsal)",
    topic,
  });

  console.log("\n--- hire record ---");
  console.log(JSON.stringify(rec, null, 2));
  console.log("\n--- ledger after hire ---");
  console.log(`entries: ${ledger.all().length} (dry-run hires never enter the ledger)`);
  console.log(`third-party revenue entries: ${ledger.thirdPartyRevenue().length}`);
  console.log("\n--- treasury log ---");
  console.log(JSON.stringify(treasuryLog.all().at(-1) ?? null, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
