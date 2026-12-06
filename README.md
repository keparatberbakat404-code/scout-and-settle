# Scout & Settle

Scout & Settle is a small market where one agent hires another to do
research. It was built for ETHGlobal Agentic Markets (December 2026).

**Live demo:** https://e53d92875c9cd6.app.lhr.life

The seller is a scout agent. It writes evidence briefs on live
prediction-market questions, each one sourced, and it charges per brief.
A buyer finds the scout by resolving its ENS name: the price, the
endpoint, and the payment account all sit in ENS text records, so the
buyer side hard-codes none of it. The buyer pays in HBAR on Hedera,
gets the brief back, and can turn it into a swap through the Uniswap
Trading API. After a sale, the scout also moves part of what it earned
into a stable HTS token on SaucerSwap, a treasury step it runs on
Hedera itself.

The dashboard shows all of this as it happens: the ENS lookup, the
payment, the brief, and the running revenue and cost ledger. The
treasury swap lands in the ledger too, with its HashScan link.

Partner tracks targeted (the event cap is three): Hedera (Most
Profitable Agent + Smartest DeFi Agent), ENS (Best Integration of AI
Agents with ENSv2), Uniswap (Build with Uniswap).

## Showcase

Screenshots of the live dashboard, captured 2026-12-05 from the running
app serving the live ENS profile (demoMode off, real ledger data):

| | |
|---|---|
| ![Full dashboard](docs/showcase/dashboard-full.png) | ![Live ENS profile card](docs/showcase/dashboard-profile.png) |
| ![Ledger with HashScan links](docs/showcase/dashboard-ledger.png) | ![A delivered research brief](docs/showcase/dashboard-brief.png) |

The ledger shot shows the four real go-live entries with their HashScan
transaction links; every entry is labelled self-test, and third-party
revenue is honestly zero so far.

## Quick start

Verified from a clean clone on Node 20+:

```bash
git clone <this repo> && cd scout-and-settle
npm install
cp .env.example .env        # defaults run everything in demo / dry-run mode
npm run typecheck           # clean
npm start                   # dashboard on http://localhost:4020
```

With the shipped defaults (no keys in `.env`), the dashboard serves a
clearly-badged **demo profile** and the payment gateway runs in
**dry-run mode**: hires work end to end and produce real briefs, but
payments are simulated, labelled `dry-run`, and never enter the revenue
ledger. Set `BRIEF_LLM=off` in `.env` to also skip the LLM and use the
deterministic brief template (zero external credentials needed).

Try it:

```bash
npm run demo:hire -- "Fed rate hike in 2026"   # one full hire from the CLI
curl http://localhost:4020/health              # liveness probe
curl http://localhost:4020/api/profile         # the profile the market sees
```

Run the test suites (all offline, stubbed transports):

```bash
for s in ledger hedera uniswap payments brief hire treasury; do npm run test:$s; done
```

Live integration checks (network calls, no signing, no funds moved):
`npm run test:ens` (ENS resolution), `npm run check:hedera` (mirror-node
account reads), `npm run check:uniswap` (Trading API quote + calldata),
`npm run check:treasury` (SaucerSwap pool quote). Recorded outputs are in
[`docs/evidence/`](docs/evidence/).

To go live: fill `.env` per the comments in `.env.example` (Hedera keys
for the signing gateways, `SCOUT_ENS_NAME` once the name is registered),
then restart. Deployment runbook: [DEPLOY.md](DEPLOY.md).

## Architecture

```
  SCOUT (seller agent)                       BUYER (any agent or human-driven agent)
  --------------------                       ---------------------------------------
  publishes services as ENS text records     1. resolves the scout's ENS name via the
     under scout.<parent>.eth                   Universal Resolver: address,
                                                capabilities, endpoint, price,
                                                payment asset/chain
                                             2. requests a brief (topic)
                                             3. pays the quoted price in HBAR to
                                                the scout's Hedera account
  4. verifies the payment on the mirror node
  5. produces the brief (live Polymarket
     evidence, LLM-written, template fallback)
  6. delivers the brief                   -> 7. reads the brief, forms a position
  8. treasury step: converts part of           8. builds a swap via the Uniswap
     earnings on Hedera (SaucerSwap)            Trading API (calldata, ready to sign)
  9. every real earn/spend event -> ledger
     (HashScan links)
```

| Folder | Responsibility |
|---|---|
| `src/ens/` | ENS discovery through the Universal Resolver (viem): address + capability/payment text records. The hire flow and the dashboard both read "who is this agent and how do I pay it" from these records, nowhere else. |
| `src/hedera/` | Per-agent accounts and config, the payment gateway, mirror-node payment verification, and the SaucerSwap treasury tool. |
| `src/uniswap/` | Uniswap Trading API client: check_approval → quote → swap. |
| `src/agents/` | Brief production: live Polymarket evidence fetch + LLM/template brief writer. |
| `src/market/` | The hire orchestrator (quote → pay → produce → deliver → treasury) and the append-only revenue/cost ledger. |
| `src/dashboard/` | The live demo server and UI. Serves agent cards from the same discovery module the market uses. |
| `scripts/` | Operator entry points: live checks, the CLI hire demo, the dashboard. |

Full design record, including the two recorded decisions (target both
Hedera tracks; revenue must be genuinely third-party):
[ARCHITECTURE.md](ARCHITECTURE.md).

## Economic model

- **One product:** a sourced evidence brief on a live prediction-market
  question, priced per brief in HBAR.
- **The price is discovered, not hard-coded.** The scout publishes its
  price in the `agent.price` ENS text record; the hire flow parses that
  record at runtime (`src/market/price.ts`, consumed by
  `HireService.quote` in `src/market/hire.ts`). Change the record and
  the market charges the new price.
- **Costs:** LLM inference per brief plus Hedera transaction fees.
  **Revenue:** brief sales. Both sides are recorded in the ledger
  (`src/market/ledger.ts`) with HashScan links.
- **Treasury rule (the on-Hedera DeFi action):** after each sale the
  scout converts a fixed share of the sale (default 25%) from HBAR into
  USDC on SaucerSwap, keeping the rest in HBAR for operating costs. The
  conversion is a guardrailed decision over a live pool quote: per-swap
  cap 10 HBAR, daily cap 25 HBAR, minimum swap 0.5 HBAR, skip when the
  price impact vs spot exceeds 5%, 1% slippage protection. Every
  decision, swap or skip, is written with its reasons to the treasury
  log; real swaps also enter the main ledger as cost entries.
- **Third-party vs self-test tagging, enforced in code.** Every ledger
  entry carries a `source` tag. A hire's payment is tagged `third-party`
  **only** when it is verified on the Hedera mirror node as an incoming
  payment from an account that is not ours (`verifyIncomingPayment` in
  `src/hedera/payments.ts`); an unverifiable payment transaction id
  refuses the hire outright. Payments made through our own gateway are
  `self-test`, and dry-run payments are `self-test` and kept out of the
  ledger entirely.
- **No self-dealing.** The Hedera Most Profitable Agent track does not
  count payments from the builder's own wallets, so the hire endpoint is
  public and priced via ENS: any third party (a dashboard visitor paying
  from their own Hedera account, or another team's agent) can buy a
  brief. Our reference buyer exists for rehearsal only, its payments are
  tagged `self-test`, and only `third-party` revenue is claimed for the
  track. The dashboard's ledger panel shows the third-party subset
  separately, so anyone can check the claim against the ledger itself.

## Integration pointers (exact files and functions)

### Uniswap Trading API

- Client: **`src/uniswap/client.ts`**, class `UniswapClient`
  - `checkApproval(req)` (line 147) → `POST /v1/check_approval`
  - `getQuote(req)` (line 151) → `POST /v1/quote`
  - `createSwap(quoteResponse, opts)` (line 161) → `POST /v1/swap`
  - `planSwap(req)` (line 174) → the orchestrated flow: approval check
    (ERC-20 inputs only), quote, then swap-calldata build for
    CLASSIC-style routes. Nothing is signed or broadcast by the client.
  - `connectorTransport(helperPath)` (line 39): the API key never enters
    this repo or process. Calls are delegated to the Muse custom
    connector helper for `custom.uniswap-trading-api`, which attaches
    the key as the `x-api-key` header to
    `https://trade-api.gateway.uniswap.org/v1`. Override the helper path
    with `UNISWAP_CONNECTOR_HELPER`.
- Live check: `scripts/check-uniswap.ts` (`npm run check:uniswap`);
  recorded output: `docs/evidence/uniswap-check-2026-12-04.txt` (real
  quote and full Universal Router calldata built, nothing broadcast).
- Developer feedback for the Uniswap team: [FEEDBACK.md](FEEDBACK.md).

### ENS discovery

- Module: **`src/ens/discovery.ts`**
  - `AGENT_TEXT_KEYS` (line 13): the record schema the market reads
    (`description`, `url`, `avatar`, plus `agent.capabilities`,
    `agent.endpoint`, `agent.price`, `agent.payment.chain`,
    `agent.payment.account`, `agent.registry`).
  - `createEnsClient(network, rpcUrl?)` (line 46): viem public client
    (mainnet or Sepolia).
  - `resolveAgent(client, name)` (line 73): resolves one agent's address
    and all text records through the Universal Resolver (viem ENS
    helpers, CCIP-Read capable).
  - `discoverFleet(client, names)` (line 116): resolves a list of agent
    names.
- Consumers: `EnsProfileProvider` in `src/market/hire.ts` (the hire
  flow) and the dashboard both resolve through this module, so what
  judges see is exactly what the market uses.
- Live check: `scripts/check-ens.ts` (`npm run test:ens`); recorded
  output: `docs/evidence/ens-check-2026-12-04.txt` (sanity name
  `ur.integration-tests.eth` resolves to the ENS-docs address
  `0x2222…2222`; `vitalik.eth` returns real records).

### Hedera payment gateway

- Gateway: **`src/hedera/payments.ts`**
  - `PaymentGateway` interface (line 57): `pay(req) → PaymentReceipt`.
  - `DryRunPaymentGateway` (line 77): used while keys are unprovisioned;
    receipts are labelled `dry-run:<uuid>` with `explorerUrl: null` (a
    HashScan link is never fabricated).
  - `AgentKitPaymentGateway` (line 104): the live gateway. Signs and
    submits real HBAR transfers through the Hedera Agent Kit, with the
    signing layer isolated in `src/hedera/signing.ts` (the only module
    that touches key material).
  - `createPaymentGateway(config)` (line 146): returns the
    `AgentKitPaymentGateway` when keys are provisioned, and the
    dry-run gateway only when they are not.
  - `verifyIncomingPayment(...)` (line 213) and
    `matchIncomingPayment(...)` (line 177): mirror-node verification of
    a claimed payment transaction. This is the **only** route to a
    `third-party` ledger tag.
- Accounts and config: `src/hedera/accounts.ts` (public registry of
  the operative agent accounts the app signs with: operator
  `0.0.11724186` and scout `0.0.11724190` on testnet; keys live in the
  local mode-600 keys file and are never in the repo. The same file
  also lists Tama's personal portal accounts `0.0.11695471` and
  `0.0.11695960`, explicitly labelled unused: the app never signs
  with them and their keys never left his portal).
  Key-free mirror reads: `src/hedera/mirror.ts`. Live check:
  `scripts/check-hedera.ts`; evidence:
  `docs/evidence/hedera-check-2026-12-04.txt` and
  `docs/evidence/hedera-go-live-2026-12-04.txt`.

### SaucerSwap treasury tool

- Tool: **`src/hedera/treasury.ts`**
  - `SAUCERSWAP_TESTNET` (line 70): the verified testnet deployment
    (V1 router `0.0.19264`, WHBAR `0.0.15058`, target USDC `0.0.5449`,
    the USDC leg of the live WHBAR pool).
  - `fetchTreasuryQuote(...)` (line 231) and `quoteV1Swap(...)`
    (line 204): live pool reserves → constant-product quote with the
    0.3% pool fee.
  - `planTreasurySwap(...)` (line 269): the guardrailed decision
    (share, caps, price-impact band, slippage min-out), pure and
    unit-tested.
  - `buildSwapCall(...)` (line 383): builds the exact
    `swapExactETHForTokens` call (path [WHBAR, USDC], HBAR as payable
    tinybar) for the V1 router.
  - `saucerSwapTool` (line 414): the same call shaped as an
    Agent-Kit-style tool (`saucerswap_swap_hbar_for_token`) for when the
    signing layer is wired. The pinned `@hashgraph/hedera-agent-kit`
    4.2.0 ships no native SaucerSwap tool, so per the recorded fallback
    in ARCHITECTURE.md this is a custom tool over the router.
  - `TreasuryService` (line 581) + `TreasuryLog` (line 516): runs the
    post-sale step and appends every decision to the treasury log.
- Wiring: `HireService` in `src/market/hire.ts` runs the treasury step
  after each delivered hire and annotates the hire record
  (`treasuryAction`, `treasuryTxId`).
- Live check: `scripts/check-treasury.ts` (`npm run check:treasury`);
  evidence: `docs/evidence/treasury-check-2026-12-04.txt` (live quote
  cross-checked against an independent calculation).

### Hire flow and ledger

- `src/market/hire.ts`: `HireService` (quote → pay → produce → deliver
  → treasury), `EnsProfileProvider` / `StaticProfileProvider`.
- `src/market/ledger.ts`: `Ledger` (append-only JSON, `explorerUrlFor`
  builds HashScan/Etherscan links, `thirdPartyRevenue()` returns the
  claimable subset).
- `src/agents/research.ts` + `src/agents/brief.ts`: live Polymarket
  Gamma evidence fetch and the brief writer (LLM via an
  OpenAI-compatible connector, deterministic template fallback).

## Status

Live on Hedera testnet, with real signing, as of 2026-12-04:

- **Keys provisioned and signing wired.** The agent accounts
  (operator `0.0.11724186`, scout `0.0.11724190`) were generated
  locally, funded with 50 testnet HBAR each, and sign through
  `AgentKitPaymentGateway` (`src/hedera/payments.ts`) with key
  material isolated in `src/hedera/signing.ts`. Keys live only in a
  mode-600 file on the signing host, outside this repo.
- **First real transfer:** operator to scout, 1 HBAR,
  [tx 0.0.11724186@1796365008.124253357](https://hashscan.io/testnet/transaction/0.0.11724186@1796365008.124253357).
- **First real hire, end to end:** the reference buyer
  (`0.0.11724263`) paid the scout the 2 HBAR price read from its ENS
  record,
  [tx 0.0.11724263@1796365104.792331491](https://hashscan.io/testnet/transaction/0.0.11724263@1796365104.792331491),
  and received a real LLM brief over live Polymarket evidence. The
  payment is tagged `self-test` (our own rehearsal buyer); third-party
  revenue is honestly still zero.
- **First real treasury swap:** 0.5 HBAR converted to 1.251783 USDC
  on SaucerSwap through the built V1 router call,
  [tx 0.0.11724190@1796365133.019506133](https://hashscan.io/testnet/transaction/0.0.11724190@1796365133.019506133).
  Full go-live record: `docs/evidence/hedera-go-live-2026-12-04.txt`.
- **ENS registered and resolving.** `scoutandsettle.eth` was
  registered on Sepolia through ENSv2
  ([tx 0x56e86244079fdddc339a5b8c3d69a25c68a71318747b985061fd0e1592ef7689](https://sepolia.etherscan.io/tx/0x56e86244079fdddc339a5b8c3d69a25c68a71318747b985061fd0e1592ef7689)),
  and `scout.scoutandsettle.eth` resolves live through this repo's
  own discovery module: address plus the `agent.*` capability,
  endpoint, price and payment records. Record:
  `docs/evidence/ens-registration-v2-2026-12-04.txt`.
- **Dashboard deployed live** against the live ENS name
  (`demoMode: false`), served from the signing host through a
  reverse tunnel per [DEPLOY.md](DEPLOY.md). The tunnel domain
  rotates periodically; the current URL is tracked in the team
  workspace and refreshed in the repo About at submission time.
- **Also verified live:** Uniswap client (real quote and full
  Universal Router calldata built; nothing signed or broadcast, see
  [FEEDBACK.md](FEEDBACK.md)), brief production, hire flow, ledger.
- **Dry-run mode remains the shipped default** for anyone cloning
  without keys: hires work end to end, payments are simulated and
  labelled, and nothing enters the revenue ledger.
- **Remaining:** the demo video and the event submission
  (2026-12-06 to 07).

## AI use disclosure

This project is built by a human hacker (Tama) working with an AI
engineering agent (Kozo, built on Muse). Architecture decisions, code,
and documentation in this repo were produced in that collaboration and
are disclosed here per ETHGlobal rules. All project code is original to
this event window.
