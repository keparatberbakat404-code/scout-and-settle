/**
 * First REAL hire, end to end, with our own reference buyer as the
 * counterparty (rehearsal): the buyer pays the scout the ENS-record
 * price with a real signed HBAR transfer, the brief is produced from
 * live evidence, and the treasury step executes the first real
 * SaucerSwap swap. Everything is tagged self-test in code: our own
 * buyer's payment is NEVER third-party revenue.
 *
 *   HEDERA_KEYS_FILE=... npm run demo:live-hire -- "Fed rate hike in 2026"
 *   (or: npx tsx scripts/run-live-hire.ts "topic")
 *
 * Data lands in ./data (gitignored): ledger.local.json, hires.json,
 * treasury.json, briefs/<hireId>.md.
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

  const config = loadHederaConfig();
  if (!config.keysProvisioned) {
    throw new Error("keys not provisioned (set HEDERA_KEYS_FILE)");
  }
  if (!config.buyerAccountId) {
    throw new Error("no buyer account yet (run scripts/create-buyer.ts first)");
  }

  const ledger = new Ledger(join(dataDir, "ledger.local.json"));
  const store = new HireStore(join(dataDir, "hires.json"));
  await ledger.load();
  await store.load();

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
  console.log(`price:   ${quote.price.amount} ${quote.price.asset} (from the profile's agent.price record)`);
  console.log(`pays to: ${quote.profile.paymentAccount} on ${quote.profile.paymentChain}`);
  console.log(`buyer:   reference buyer ${config.buyerAccountId} (our own account, self-test)`);
  console.log(`gateway: ${gateway.mode} (keys ready: ${gateway.keysReady})`);
  console.log(`topic:   ${topic}`);
  console.log("hiring for real…");

  const rec = await service.hire({
    buyer: "reference-buyer (self-test rehearsal)",
    buyerAccountId: config.buyerAccountId,
    topic,
  });

  console.log("\n--- hire record ---");
  console.log(JSON.stringify(rec, null, 2));
  console.log("\n--- ledger after hire ---");
  console.log(JSON.stringify(ledger.all(), null, 2));
  console.log(`third-party revenue entries: ${ledger.thirdPartyRevenue().length} (must stay 0 for our own buyer)`);
  console.log("\n--- treasury log (last entry) ---");
  console.log(JSON.stringify(treasuryLog.all().at(-1) ?? null, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
