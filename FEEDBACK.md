# Uniswap Developer Feedback

Feedback from building Scout & Settle at ETHGlobal Agentic Markets
(December 2026), where a buyer agent acts on research briefs by executing a
swap through the Uniswap Trading API. Integration code:
`src/uniswap/client.ts`, live check: `scripts/check-uniswap.ts`, recorded
evidence: `docs/evidence/uniswap-check-2026-12-04.txt`.

## What worked well

- **Self-service API keys.** The key was created in the developer portal
  dashboard and worked on the first call, no approval wait. For a hackathon
  timeline this is exactly right.
- **The public OpenAPI spec.** `https://trade-api.gateway.uniswap.org/v1/api.json`
  is complete and machine readable. We generated our request and response
  types and the whole `check_approval` → `quote` → `swap` flow from it
  without guessing a single field.
- **`/quote` returns a ready `swapTransaction`** for CLASSIC routes, so the
  happy path from quote to signable transaction is one call shorter than
  expected.
- **`/check_approval` returns the reset (`cancel`) transaction** alongside
  the approval when a token needs its allowance zeroed first. That edge case
  is invisible until it breaks a live swap, so surfacing it in the same call
  is genuinely thoughtful API design.

## Friction we hit

- **Header validation is strict and the failure is opaque.** The API only
  accepts the exact value `application/json` for `Accept` and
  `Content-Type`. A standard client that appends a charset gets rejected,
  and the error does not name the offending header. Naming it in the error
  body would save every new integrator one debugging round.
- **Docs examples disagree on field types.** The quickstart sends numeric
  chain IDs (`tokenInChainId: 1`) while other reference pages show the same
  fields as strings. The OpenAPI example uses numbers and numbers worked,
  but a single canonical example per endpoint would remove the doubt.
- **Quote responses are very large.** A simple ETH to USDT quote returns
  the full route graph, gas strategy internals and multiple gas estimate
  objects. For agent consumers that pass responses through an LLM context,
  a `?compact=true` style option returning quote, route summary and
  transaction fields only would cut cost and latency.
- **No testnet rehearsal path.** The Trading API is mainnet centric, so a
  hackathon team can verify quotes and calldata for free but cannot rehearse
  the sign and broadcast step without mainnet funds. Even one supported
  testnet (Sepolia) behind the same gateway would make the integration far
  easier to demo safely.
- **Rate limit visibility.** The dashboard showed the default key at 6 RPS,
  which is plenty, but the limit itself only appears in the dashboard. A
  rate limit header on responses would let automated agents back off
  politely instead of discovering the limit from a 429.

## What we would love next

- A one-page agent quickstart that runs the full loop in order: create key,
  check approval, quote, sign the Permit2 payload when one is returned,
  build the swap, broadcast. Each step exists in the docs today, but they
  are spread across the quickstart, the FAQ and the spec.
- A worked Permit2 example for the CLASSIC flow: which fields of the quote
  response go into `/swap`, and where the signature is attached, shown with
  one real redacted request and response pair.

## Verdict

The Trading API was the fastest of the three sponsor integrations in this
project to take from zero to a verified live call. The spec-first design
carries it. The asks above are polish, not blockers.

## Addendum, 2026-12-04 (final build state)

The feedback above was written when the Uniswap leg was the first
integration to land. Since then the rest of the product was completed
around it: ENS discovery, the Hedera payment gateway, the hire flow, the
SaucerSwap treasury step, and the live dashboard. The client in
`src/uniswap/client.ts` needed **no changes** while all of that was
built, and its unit suite still passes unchanged. One honest limitation
of our final state, on us rather than the API: the swap leg is verified
to the unsigned-calldata step (real quote, real Universal Router
transaction built by `/swap`), because the Trading API has no testnet
rehearsal path and our demo funds are on Hedera testnet. That is exactly
the gap the "No testnet rehearsal path" item above is about; a funded
mainnet rehearsal remains possible with the same code path.
