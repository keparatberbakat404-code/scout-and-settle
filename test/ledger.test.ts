import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, explorerUrlFor } from "../src/market/ledger.js";
import { parsePrice } from "../src/market/price.js";

// price parsing
assert.deepEqual(parsePrice("2 HBAR"), { amount: 2, asset: "HBAR" });
assert.deepEqual(parsePrice("0.5 usdc"), { amount: 0.5, asset: "USDC" });
assert.deepEqual(parsePrice("10"), { amount: 10, asset: "HBAR" });
assert.equal(parsePrice("free"), null);
assert.equal(parsePrice("-3 HBAR"), null);
assert.equal(parsePrice(null), null);

// explorer links
assert.equal(
  explorerUrlFor("hedera-testnet", "0.0.123@1700000000.000000000"),
  "https://hashscan.io/testnet/transaction/0.0.123@1700000000.000000000",
);

// ledger: self-test revenue must NOT count toward the third-party claim
const dir = mkdtempSync(join(tmpdir(), "ledger-"));
const ledger = new Ledger(join(dir, "ledger.json"));
await ledger.load();
await ledger.record({
  kind: "revenue",
  counterparty: "buyer.example.eth",
  memo: "brief sale",
  amount: "2",
  asset: "HBAR",
  network: "hedera-testnet",
  txHash: "0.0.123@1700000000.000000000",
  source: "third-party",
});
await ledger.record({
  kind: "revenue",
  counterparty: "our-buyer-agent",
  memo: "rehearsal run",
  amount: "2",
  asset: "HBAR",
  network: "hedera-testnet",
  txHash: "0.0.124@1700000001.000000000",
  source: "self-test",
});
await ledger.record({
  kind: "cost",
  counterparty: "llm-provider",
  memo: "inference for brief",
  amount: "0.3",
  asset: "HBAR",
  network: "hedera-testnet",
  txHash: "0.0.125@1700000002.000000000",
  source: "self-test",
});
assert.equal(ledger.all().length, 3);
assert.equal(ledger.thirdPartyRevenue().length, 1);
const totals = ledger.totals();
assert.equal(totals.revenue, 4);
assert.equal(totals.costs, 0.3);
assert.equal(totals.byAsset.HBAR, 3.7);

// persistence: a fresh instance reads back the same entries
const again = new Ledger(join(dir, "ledger.json"));
await again.load();
assert.equal(again.all().length, 3);

console.log("ledger + price tests: all passed");
