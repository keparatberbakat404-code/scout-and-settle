import assert from "node:assert/strict";
import {
  DryRunPaymentGateway,
  createPaymentGateway,
  hbarToTinybar,
  matchIncomingPayment,
} from "../src/hedera/payments.js";
import { loadHederaConfig } from "../src/hedera/accounts.js";

// --- hbar -> tinybar, exact string math ---
assert.equal(hbarToTinybar("2"), 200_000_000n);
assert.equal(hbarToTinybar("0.5"), 50_000_000n);
assert.equal(hbarToTinybar("0.00000001"), 1n);
assert.equal(hbarToTinybar("1000.25"), 100_025_000_000n);
assert.throws(() => hbarToTinybar("1.000000001")); // > 8 decimals
assert.throws(() => hbarToTinybar("-1"));
assert.throws(() => hbarToTinybar("abc"));

// --- dry-run gateway: clearly simulated, no fabricated explorer link ---
const dry = new DryRunPaymentGateway("testnet");
assert.equal(dry.mode, "dry-run");
assert.equal(dry.keysReady, false);
const receipt = await dry.pay({
  fromAccountId: "0.0.111",
  toAccountId: "0.0.11695960",
  amountHbar: "2",
  memo: "hire test",
});
assert.equal(receipt.mode, "dry-run");
assert.equal(receipt.status, "simulated");
assert.ok(receipt.txId.startsWith("dry-run:"));
assert.equal(receipt.explorerUrl, null);
assert.equal(receipt.amountHbar, "2");

// --- factory: unprovisioned config -> dry-run; provisioned -> real ---
// (construction only: the real gateway parses keys lazily at pay time,
// so placeholder env values are fine here and nothing hits the network)
const unprovisioned = createPaymentGateway(loadHederaConfig({}));
assert.equal(unprovisioned.mode, "dry-run");
const provisioned = createPaymentGateway(
  loadHederaConfig({
    OPERATOR_HEDERA_PRIVATE_KEY: "x",
    SCOUT_HEDERA_PRIVATE_KEY: "y",
  }),
);
assert.equal(provisioned.mode, "real");
assert.equal(provisioned.keysReady, true);

// --- mirror payment matching ---
const scout = "0.0.11695960";
const goodTx = {
  transactions: [
    {
      transaction_id: "0.0.999999@1700000000.000000000",
      result: "SUCCESS",
      consensus_timestamp: "1700000001.000000000",
      transfers: [
        { account: "0.0.999999", amount: -200_000_200 },
        { account: scout, amount: 200_000_000 },
        { account: "0.0.98", amount: 200 },
      ],
    },
  ],
};
const match = matchIncomingPayment(goodTx, scout, "2");
assert.ok(match);
assert.equal(match.fromAccountId, "0.0.999999");
assert.equal(match.amountTinybar, 200_000_000);

// underpaid -> no match
assert.equal(matchIncomingPayment(goodTx, scout, "3"), null);
// wrong recipient -> no match
assert.equal(matchIncomingPayment(goodTx, "0.0.555", "1"), null);
// failed transaction -> no match
const failedTx = {
  transactions: [{ ...goodTx.transactions[0], result: "INSUFFICIENT_PAYER_BALANCE" }],
};
assert.equal(matchIncomingPayment(failedTx, scout, "2"), null);
// empty payload -> no match
assert.equal(matchIncomingPayment({}, scout, "2"), null);

console.log("payments tests: all passed");
