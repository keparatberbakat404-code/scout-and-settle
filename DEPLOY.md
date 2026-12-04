# Deploying the Scout & Settle dashboard

The dashboard is a single Node process (`node:http`, no framework) that
serves the market UI and the hire API from the same port. Any host that
can run Node >= 20 and expose one HTTP port can run it: a small VPS, a
container, or a PaaS with a start command. This document is the runbook;
the deployment it describes has been executed (see "Live deployment"
below).

## Start command

```bash
npm install        # once, after cloning
npm start          # = tsx scripts/dashboard.ts (same as npm run dashboard)
```

The process binds `0.0.0.0:$PORT` and stays in the foreground. Put it
behind the host's process manager (systemd, pm2, Docker restart policy,
or the PaaS equivalent) so it restarts on failure. No build step is
needed: `tsx` runs the TypeScript sources directly.

## Environment

Copy `.env.example` to `.env` and fill in what the deployment uses. The
variables that matter for the dashboard process:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4020` | HTTP port the server binds. |
| `DATA_DIR` | `data` | Directory for `ledger.local.json`, `hires.json`, `treasury.json` and `briefs/`. Must be writable and persistent across restarts, or the ledger resets. |
| `SCOUT_ENS_NAME` | _(empty)_ | When set, the dashboard resolves this ENS name live through the Universal Resolver and shows the LIVE badge. When empty, it serves the clearly-badged demo profile (demo mode). |
| `ENS_NETWORK` | `sepolia` | `sepolia` or `mainnet`, matching where the names live. |
| `BRIEF_LLM` | _(unset)_ | `off` forces the deterministic brief template (no LLM call, no credentials needed). Unset uses the Packet.ai connector helper for briefs. |
| `HEDERA_NETWORK` | `testnet` | Hedera network for accounts, payments and HashScan links. |
| `HEDERA_KEYS_FILE` | see `.env.example` | Path to the local mode-600 keys file holding the agent-wallet keys (operator, scout, buyer) and their recorded account IDs. **This is the primary key model.** While the file is absent (and no legacy key vars are set), the gateways run in **dry-run mode**: hires are labelled `dry-run`, no transaction exists, and nothing enters the revenue ledger. A set-but-unreadable path fails loudly at startup. Only provision the keys file on the host that is meant to sign. |
| `OPERATOR_HEDERA_ACCOUNT_ID`, `SCOUT_HEDERA_ACCOUNT_ID`, `BUYER_HEDERA_ACCOUNT_ID` | see `.env.example` | Optional public account ID overrides; normally read from the keys file / registry. |
| `OPERATOR_HEDERA_PRIVATE_KEY`, `SCOUT_HEDERA_PRIVATE_KEY`, `BUYER_HEDERA_PRIVATE_KEY` | _(empty)_ | Legacy fallback: keys injected directly as env vars when no keys file is used. Prefer `HEDERA_KEYS_FILE`. |
| `TREASURY_*` | see `.env.example` | SaucerSwap treasury guardrails (share, caps, slippage, target token). |

Secrets rule: keys live only in the mode-600 keys file on the signing
host (or, legacy path, in that host's environment). They are never
committed; `.env` is git-ignored and the keys file lives outside the
repo tree.

## Routes and health behaviour

| Route | Behaviour |
|---|---|
| `GET /health` | Liveness probe. Always `200` with `{ ok: true, service, demoMode, ts }` once the process is up. It performs no external calls, so a failing probe means the process or host is down, not an upstream. Point the host's health check here. |
| `GET /` | The dashboard page (HTML). |
| `GET /api/profile` | Resolved agent profile + parsed price. In live mode this performs a real ENS resolution per request; an upstream RPC failure surfaces as `500` with the error message while `/health` stays green. |
| `POST /api/hire` | `{ buyer, topic, buyerAccountId?, paymentTxId? }`. `400` when buyer/topic are missing. With a `paymentTxId`, the hire is only accepted after mirror-node verification of the payment; unverifiable payments are refused. |
| `GET /api/hires` | Hire history from the store. |
| `GET /api/ledger` | Ledger entries, totals, and the third-party revenue subset. |
| `GET /briefs/<hireId>` | The delivered brief (markdown, `text/plain`). `404` when absent. |

Startup log line reports the mode explicitly, e.g.
`profile: DEMO (ENS name not registered yet) | payments: dry-run (keys ready: false)`,
so the operator can confirm from logs alone which mode a deployment is in.

## Live deployment (2026-12-04)

The dashboard went live on 2026-12-04 (evidence:
`docs/evidence/deploy-2026-12-04.txt`). Its first public domain was
`b4f30fb085baed.app.lhr.life`; that domain is already retired, because
the tunnel rotates domains periodically (see the caveat below). The
current URL is kept in `current-url.txt` in the team workspace, not
in this file.

Route, per the secrets rule above: the server runs on the team's own
machine, the only host where the keys file exists, with the live
configuration (`SCOUT_ENS_NAME=scout.scoutandsettle.eth`,
`ENS_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com`,
`HEDERA_KEYS_FILE` pointing at the local mode-600 file). The host has
no public IP, so the port is exposed through an SSH reverse tunnel
(localhost.run, TLS terminated at their edge). No key material, and no
copy of the server, ever leaves the host; a third-party PaaS deploy
was rejected for exactly that reason (a keys-free PaaS copy could only
run in dry-run mode).

Caveat: anonymous localhost.run domains rotate periodically. The
current URL is kept in `current-url.txt` in the team workspace (a
watchdog process on the host restarts the server and tunnel and
rewrites that file on every rotation). If the demo link ever stops
answering, restart the tunnel, note the new domain, and update the
GitHub About website and the submission link to match.

## Verified locally (2026-12-04)

From a clean clone: `npm install`, `cp .env.example .env`, typecheck
clean, all seven test suites pass, `npm start` boots the server, every
route above responds, and a dry-mode hire through `POST /api/hire`
delivers a brief end to end (see `docs/evidence/` for the recorded
dry-run hire and the per-integration live checks).
