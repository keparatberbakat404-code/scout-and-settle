# Scout & Settle — Architecture

## The loop

```
  SCOUT (seller agent)                       BUYER (any agent or human-driven agent)
  --------------------                       ---------------------------------------
  publishes services as ENS text records     1. resolves scout's ENS name via the
     under scout.<parent>.eth                   Universal Resolver: address,
                                                capabilities, endpoint, price,
                                                payment asset/chain
                                             2. requests a brief (topic) from the
                                                scout's endpoint (x402-style)
                                             3. pays the quoted price in HBAR to
                                                the scout's Hedera account
  4. verifies payment on Hedera              (Hedera Agent Kit, testnet)
  5. produces the brief (sourced evidence
     on a live prediction-market question)
  6. delivers the brief                   -> 7. reads the brief, forms a position
  8. treasury step: converts part of           8. builds a swap via the Uniswap
     earnings on Hedera (SaucerSwap)            Trading API (calldata, ready to sign)
  9. every earn/spend event -> ledger          9. outcome logged to the ledger
     (HashScan links, optional HCS mirror)
```

A public dashboard renders the loop live: agent cards built from ENS
resolution, the request/payment/brief/swap feed, and the ledger.

## Components

| Folder | Responsibility |
|---|---|
| `src/ens/` | ENS discovery: resolve agent names through the Universal Resolver (viem), read address + capability/payment text records. This is where the hire flow and the dashboard read "who is this agent and how do I pay it". |
| `src/hedera/` | Hedera Agent Kit wiring: per-agent accounts, HBAR transfers, payment verification, the treasury (SaucerSwap) action, optional HCS ledger mirror. |
| `src/uniswap/` | Uniswap Trading API client: check_approval -> quote -> swap calldata, ready to sign. The client signs and broadcasts nothing. |
| `src/agents/` | The scout (brief production) and a reference buyer agent used for automated end-to-end testnet runs. |
| `src/market/` | Orchestrator (request -> quote -> payment -> delivery -> action) and the revenue/cost ledger. |
| `src/dashboard/` | Live demo server + UI. Serves agent cards from live ENS reads and streams market events. |
| `scripts/` | Operator scripts (ENS checks, account setup helpers, demo runs). |

Stack: TypeScript on Node (>= 20), ESM. viem for ENS/EVM. Hedera Agent Kit
(JS, LangChain toolkit) for Hedera. Plain REST for the Uniswap Trading API.
The scout's brief writing uses an OpenAI-compatible LLM endpoint configured in
`.env`; a deterministic template fallback keeps the demo runnable without one.

## Economic model

- The scout sells one product: a sourced evidence brief on a live
  prediction-market question, priced per brief in HBAR (price published in its
  ENS text records, so the price itself is discovered, not hard-coded).
- The scout's costs: LLM inference per brief, plus Hedera transaction fees.
  Its revenue: brief sales. The ledger records both sides with HashScan links,
  which is what the Hedera "Most Profitable Agent" track audits.
- The scout keeps a treasury rule: after each sale it converts a fixed share
  of earnings into a stable HTS token on SaucerSwap (Hedera testnet), keeping
  the rest in HBAR for operating costs. Spending limits cap every agent action;
  moves above the cap require human approval (guardrail).

## Design decision 1: target BOTH Hedera agent tracks

**Decision (Dec 4, 2026): yes, add a Hedera-native DeFi action.**

- "Most Profitable Agent" ($7k) is covered by the core loop: the scout earns
  HBAR from counterparties and pays for its own inputs (inference, fees).
- "Smartest DeFi Agent" ($7k) requires a DeFi action **on Hedera**; our
  Uniswap swap is on an EVM chain and does not count. The marginal cost of
  qualifying is small because the scout already holds HBAR on Hedera: the
  treasury step above (SaucerSwap swap via the Hedera Agent Kit, executed by
  the agent as a reasoned decision over live price data, with spending-limit
  guardrails and the decision written to the ledger/HCS) satisfies the track's
  shape: decide -> act on Hedera -> auditable trail.
- Fallback if the SaucerSwap plugin is unavailable in the Agent Kit build we
  pin: implement the swap as a custom Agent Kit tool over the SaucerSwap
  router contract on testnet. The architecture does not change either way;
  only the tool implementation does.

## Design decision 2: revenue must be genuinely third-party

"Most Profitable Agent" does not count payments from the builder's own
wallets. Scout & Settle is therefore built as an **open** market, not a
two-agent puppet show:

- The scout's hire endpoint is public and priced via its ENS records. Any
  agent (including other hackathon teams' agents, which the track explicitly
  rewards) or any visitor driving the dashboard's "hire the scout" flow with
  their own Hedera account can buy a brief.
- Our own reference buyer agent exists to prove the loop end-to-end on
  testnet and for the recorded demo's rehearsal runs. In the ledger, payments
  are tagged by source (`third-party` vs `self-test`); only third-party
  revenue is claimed for the track, and the demo narrative says so openly.
- The recorded demo aims to include at least one genuine third-party purchase
  (a dashboard visitor paying from their own account, or another team's agent
  hiring the scout during the event).

## ENS design

- One parent name; the fleet lives under it as subnames (e.g.
  `scout.<parent>.eth`). Names are registered on Sepolia (mainnet if budget
  allows; Sepolia satisfies the track).
- Records the market actually reads at runtime:
  - `addr` — the agent's EVM payment address (plus coin-type addresses where
    relevant)
  - `description` — what the agent does
  - `url` — the agent's hire endpoint
  - custom text keys: `agent.capabilities`, `agent.endpoint`,
    `agent.price` (amount + asset + chain), `agent.payment.chain`,
    `agent.payment.account` (Hedera account id), `agent.registry`
- Resolution goes through the Universal Resolver via viem (CCIP-Read
  supported). The dashboard and the buyer both consume the same discovery
  module, so what judges see is exactly what the market uses.

## Uniswap integration

- Client: `src/uniswap/client.ts` against
  `https://trade-api.gateway.uniswap.org/v1` with headers
  `x-api-key`, `x-universal-router-version: 2.0`, `Content-Type:
  application/json`.
- Flow: `POST /check_approval` -> `POST /quote` -> `POST /swap` -> sign the
  returned transaction with the swapper wallet and submit via our RPC.
- Exact file/line pointers for verification are added to the README when the
  client lands, and `FEEDBACK.md` plus the Uniswap Developer Feedback Form are
  completed as soon as the swap leg works end-to-end (both are mandatory for
  the Uniswap track).

## Ledger

- Append-only JSON ledger in `src/market/ledger.ts`: every revenue and cost
  event with timestamp, counterparty, amount, asset, tx hash, and explorer
  link (HashScan for Hedera, the chain explorer for EVM).
- Optional mirror: publish each event to an HCS topic for the track's
  extra-points "ledger on HCS" item. The local ledger remains the source of
  truth if HCS is unavailable.
