import assert from "node:assert/strict";
import { fetchMarketEvidence, toEvidence } from "../src/agents/research.js";
import { produceBrief, templateBrief } from "../src/agents/brief.js";

const MARKET = {
  question: "Another Fed rate hike in 2026?",
  slug: "another-fed-rate-hike-in-2026",
  outcomes: '["Yes", "No"]',
  outcomePrices: '["0.18", "0.82"]',
  volume: "123456.78",
  liquidity: "45678.9",
  endDate: "2026-12-10T04:59:00Z",
  description: "Resolves Yes if the Fed raises rates in 2026.",
  active: true,
  closed: false,
};

// --- evidence parsing ---
const ev = toEvidence(MARKET, "2026-12-04T00:00:00.000Z");
assert.ok(ev);
assert.equal(ev.question, MARKET.question);
assert.deepEqual(ev.outcomes, ["Yes", "No"]);
assert.deepEqual(ev.prices, [0.18, 0.82]);
assert.equal(ev.url, "https://polymarket.com/market/another-fed-rate-hike-in-2026");
assert.equal(toEvidence({ ...MARKET, outcomePrices: '["x", "0.82"]' }, "t"), null);
assert.equal(toEvidence({ ...MARKET, question: undefined }, "t"), null);

// --- research: search endpoint shape (events with nested markets) ---
const searchFetch = (async (url: string) => {
  if (url.includes("public-search")) {
    return { ok: true, json: async () => ({ events: [{ markets: [MARKET] }] }) };
  }
  throw new Error("unexpected url " + url);
}) as unknown as typeof fetch;
const found = await fetchMarketEvidence("Fed rate hike", searchFetch);
assert.ok(found);
assert.equal(found.slug, MARKET.slug);

// --- research: nothing live -> null, never invented ---
const emptyFetch = (async () =>
  ({ ok: true, json: async () => ({ events: [] }) }) as unknown) as typeof fetch;
const volumeFetch = (async (url: string) => {
  if (url.includes("public-search")) {
    return { ok: true, json: async () => ({ events: [] }) };
  }
  return { ok: true, json: async () => [] };
}) as unknown as typeof fetch;
assert.equal(await fetchMarketEvidence("obscure topic", volumeFetch), null);
void emptyFetch;

// --- template brief: cites the evidence, no invented numbers ---
const input = { hireId: "abc123", topic: "Fed rate hike in 2026", buyer: "tester.eth" };
const tpl = templateBrief(input, ev, "2026-12-04T00:00:00.000Z");
assert.ok(tpl.includes("Yes 18.0%"));
assert.ok(tpl.includes(ev.url));
const tplNoEv = templateBrief(input, null, "2026-12-04T00:00:00.000Z");
assert.ok(tplNoEv.includes("No live prediction market matched"));

// --- produceBrief: template fallback when LLM is off ---
const briefTpl = await produceBrief(input, { llm: null, fetchFn: searchFetch });
assert.equal(briefTpl.generator, "template");
assert.equal(briefTpl.model, null);
assert.ok(briefTpl.evidence);
assert.equal(briefTpl.evidence.slug, MARKET.slug);

// --- produceBrief: LLM path uses the transport's text verbatim ---
const briefLlm = await produceBrief(input, {
  llm: async () => "## The question\nLLM-written brief body.",
  fetchFn: searchFetch,
});
assert.equal(briefLlm.generator, "llm");
assert.ok(briefLlm.markdown.includes("LLM-written brief body."));
assert.ok(briefLlm.model);

// --- produceBrief: empty LLM reply falls back to the template ---
const briefFallback = await produceBrief(input, {
  llm: async () => null,
  fetchFn: searchFetch,
});
assert.equal(briefFallback.generator, "template");

console.log("brief tests: all passed");
