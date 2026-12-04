import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HireService, StaticProfileProvider } from "../src/market/hire.js";
import { HireStore } from "../src/market/store.js";
import { Ledger } from "../src/market/ledger.js";
import { DryRunPaymentGateway } from "../src/hedera/payments.js";
import type { AgentProfile } from "../src/ens/discovery.js";

const SCOUT_ACCOUNT = "0.0.11695960";
const PAYER = "0.0.999999";
const TX_ID = `${PAYER}@1700000000.000000000`;

const profile: AgentProfile = {
  name: "scout.test.eth",
  address: "0x3605f9ee8da34f40b39ccb3a4f1c2c7169a2498d",
  description: "test scout",
  url: null,
  avatar: null,
  capabilities: "briefs",
  endpoint: "/api/hire",
  price: "2 HBAR",
  paymentChain: "hedera-testnet",
  paymentAccount: SCOUT_ACCOUNT,
  registry: null,
};

/** Fetch stub: Gamma finds nothing; the mirror node is programmable. */
function makeFetch(mirrorMode: "paid" | "missing") {
  return (async (url: string) => {
    if (url.includes("gamma-api.polymarket.com")) {
      if (url.includes("public-search")) {
        return { ok: true, json: async () => ({ events: [] }) };
      }
      return { ok: true, json: async () => [] };
    }
    if (url.includes("mirrornode")) {
      if (mirrorMode === "missing") {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      return {
        ok: true,
        json: async () => ({
          transactions: [
            {
              transaction_id: TX_ID,
              result: "SUCCESS",
              consensus_timestamp: "1700000001.000000000",
              transfers: [
                { account: PAYER, amount: -200_000_200 },
                { account: SCOUT_ACCOUNT, amount: 200_000_000 },
                { account: "0.0.98", amount: 200 },
              ],
            },
          ],
        }),
      };
    }
    throw new Error("unexpected url " + url);
  }) as unknown as typeof fetch;
}

async function makeService(mirrorMode: "paid" | "missing") {
  const dir = mkdtempSync(join(tmpdir(), "hire-"));
  const ledger = new Ledger(join(dir, "ledger.json"));
  const store = new HireStore(join(dir, "hires.json"));
  await ledger.load();
  await store.load();
  const service = new HireService({
    profiles: new StaticProfileProvider(profile),
    gateway: new DryRunPaymentGateway("testnet"),
    ledger,
    store,
    dataDir: dir,
    hederaNetwork: "testnet",
    llm: null, // deterministic template briefs in tests
    fetchFn: makeFetch(mirrorMode),
  });
  return { service, ledger, store, dir };
}

// --- quote comes from the profile's price record ---
{
  const { service } = await makeService("paid");
  const quote = await service.quote();
  assert.equal(quote.price.amount, 2);
  assert.equal(quote.price.asset, "HBAR");
  assert.equal(quote.profile.paymentAccount, SCOUT_ACCOUNT);
}

// --- dry-run hire: delivered, self-test, brief on disk, ledger untouched ---
{
  const { service, ledger, store } = await makeService("paid");
  const rec = await service.hire({ buyer: "tester.eth", topic: "Fed rates" });
  assert.equal(rec.status, "delivered");
  assert.equal(rec.source, "self-test");
  assert.equal(rec.paymentMode, "dry-run");
  assert.equal(rec.paymentStatus, "simulated");
  assert.ok(rec.paymentTxId?.startsWith("dry-run:"));
  assert.equal(rec.explorerUrl, null);
  assert.equal(rec.priceAmount, "2");
  assert.equal(rec.generator, "template");
  assert.ok(rec.briefPath && existsSync(rec.briefPath));
  assert.equal(store.all().length, 1);
  assert.equal(ledger.all().length, 0); // dry-run never reaches the ledger
  assert.equal(ledger.thirdPartyRevenue().length, 0);
}

// --- verified external payment: third-party, ledger entry with HashScan ---
{
  const { service, ledger, store } = await makeService("paid");
  const rec = await service.hire({
    buyer: "external.eth",
    topic: "Fed rates",
    paymentTxId: TX_ID,
  });
  assert.equal(rec.source, "third-party");
  assert.equal(rec.paymentMode, "real");
  assert.equal(rec.paymentStatus, "verified");
  assert.equal(rec.buyerAccountId, PAYER); // payer read from the mirror tx
  assert.equal(
    rec.explorerUrl,
    `https://hashscan.io/testnet/transaction/${TX_ID}`,
  );
  assert.equal(store.all().length, 1);
  const entries = ledger.all();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "revenue");
  assert.equal(entries[0].source, "third-party");
  assert.equal(entries[0].txHash, TX_ID);
  assert.equal(ledger.thirdPartyRevenue().length, 1);
}

// --- unverifiable payment claim: hire refused, nothing recorded ---
{
  const { service, ledger, store } = await makeService("missing");
  await assert.rejects(
    () =>
      service.hire({
        buyer: "external.eth",
        topic: "Fed rates",
        paymentTxId: TX_ID,
      }),
    /did not verify/,
  );
  assert.equal(store.all().length, 0);
  assert.equal(ledger.all().length, 0);
}

// --- a scout with no price record cannot be hired (fails loudly) ---
{
  const { store, dir } = await makeService("paid");
  const broken = new HireService({
    profiles: new StaticProfileProvider({ ...profile, price: null }),
    gateway: new DryRunPaymentGateway("testnet"),
    ledger: new Ledger(join(dir, "ledger2.json")),
    store,
    dataDir: dir,
    hederaNetwork: "testnet",
    llm: null,
    fetchFn: makeFetch("paid"),
  });
  await assert.rejects(() => broken.quote(), /no parseable agent.price/);
}

console.log("hire tests: all passed");
