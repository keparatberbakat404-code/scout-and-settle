/**
 * Dashboard server.
 *
 * Serves one page: the scout's profile (live-resolved through the same
 * discovery module the market uses), its published price, a hire form,
 * the hire history, and the revenue ledger with HashScan links. Routes:
 * GET / (page), GET /health (liveness), GET /api/profile,
 * POST /api/hire, GET /api/hires, GET /api/ledger, GET /briefs/<id>.
 * Run/deploy instructions live in DEPLOY.md.
 */
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import type { HireService, ProfileProvider } from "../market/hire.js";
import type { HireStore } from "../market/store.js";
import { Ledger } from "../market/ledger.js";
import { parsePrice } from "../market/price.js";

export interface DashboardDeps {
  service: HireService;
  profiles: ProfileProvider;
  store: HireStore;
  ledger: Ledger;
  /** True when the profile is the demo stand-in (ENS name unregistered). */
  demoMode: boolean;
}

function json(res: import("node:http").ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(text);
}

async function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Scout &amp; Settle — live market dashboard</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 880px; padding: 0 1rem; background: #0b0e14; color: #e6e9ef; }
  h1 { font-size: 1.6rem; } h2 { margin-top: 2rem; font-size: 1.15rem; }
  .card { background: #141926; border: 1px solid #232c42; border-radius: 10px; padding: 1rem 1.25rem; }
  .badge { display: inline-block; padding: 0.1rem 0.5rem; border-radius: 999px; font-size: 0.75rem; background: #6b4e00; color: #ffd75e; }
  .badge.live { background: #0d4d2b; color: #7be495; }
  table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
  th, td { text-align: left; padding: 0.4rem 0.5rem; border-bottom: 1px solid #232c42; vertical-align: top; }
  a { color: #7ab8ff; }
  label { display: block; margin: 0.6rem 0 0.25rem; font-size: 0.9rem; }
  input { width: 100%; padding: 0.5rem; border-radius: 6px; border: 1px solid #2c3752; background: #0b0e14; color: #e6e9ef; box-sizing: border-box; }
  button { margin-top: 0.9rem; padding: 0.55rem 1.2rem; border: 0; border-radius: 6px; background: #3b82f6; color: white; cursor: pointer; }
  .muted { color: #93a0b8; } .err { color: #ff8a8a; white-space: pre-wrap; }
</style>
</head>
<body>
<h1>Scout &amp; Settle</h1>
<p class="muted">An agent-to-agent market for research: ENS discovery, Hedera payment, sourced briefs.</p>

<h2>Scout profile</h2>
<div class="card" id="profile">Loading profile…</div>

<h2>Hire the scout</h2>
<div class="card">
  <form id="hire-form">
    <label>Your name / agent label <input name="buyer" required placeholder="e.g. alice.eth"></label>
    <label>Your Hedera account id (optional) <input name="buyerAccountId" placeholder="0.0.x"></label>
    <label>Topic for the brief <input name="topic" required placeholder="e.g. Fed rate hike in 2026"></label>
    <label>Payment tx id (optional — if you already paid from your own account) <input name="paymentTxId" placeholder="0.0.x@…"></label>
    <button type="submit">Hire</button>
    <p class="err" id="hire-error"></p>
  </form>
</div>

<h2>Hires</h2>
<div class="card"><table id="hires"><thead><tr>
  <th>When</th><th>Buyer</th><th>Topic</th><th>Price</th><th>Source</th><th>Payment</th><th>Brief</th>
</tr></thead><tbody></tbody></table></div>

<h2>Ledger</h2>
<div class="card" id="ledger">Loading ledger…</div>

<script>
function el(tag, text) { const e = document.createElement(tag); if (text != null) e.textContent = text; return e; }
function link(href, text) { const a = el("a", text); a.href = href; a.target = "_blank"; a.rel = "noreferrer"; return a; }

async function loadProfile() {
  const box = document.getElementById("profile");
  const data = await (await fetch("/api/profile")).json();
  box.replaceChildren();
  const badge = el("span", data.demoMode ? "DEMO PROFILE — ENS name not yet registered" : "LIVE ENS PROFILE");
  badge.className = "badge" + (data.demoMode ? "" : " live");
  box.append(badge);
  const rows = [
    ["Name", data.profile.name],
    ["Description", data.profile.description || "—"],
    ["Capabilities", data.profile.capabilities || "—"],
    ["EVM address", data.profile.address || "—"],
    ["Price (from ENS record)", data.price ? data.price.amount + " " + data.price.asset : "—"],
    ["Pays to", (data.profile.paymentChain || "?") + " · " + (data.profile.paymentAccount || "—")],
  ];
  const t = el("table");
  for (const [k, v] of rows) { const tr = el("tr"); tr.append(el("th", k), el("td", v)); t.append(tr); }
  box.append(t);
}

async function loadHires() {
  const hires = await (await fetch("/api/hires")).json();
  const tbody = document.querySelector("#hires tbody");
  tbody.replaceChildren();
  for (const h of hires.slice().reverse()) {
    const tr = el("tr");
    tr.append(el("td", new Date(h.ts).toLocaleString()), el("td", h.buyer), el("td", h.topic),
      el("td", h.priceAmount + " " + h.priceAsset), el("td", h.source));
    const pay = el("td");
    if (h.explorerUrl) pay.append(link(h.explorerUrl, h.paymentTxId));
    else pay.append(el("span", h.paymentMode === "dry-run" ? "dry-run (no tx)" : (h.paymentTxId || "—")));
    tr.append(pay);
    const brief = el("td");
    if (h.briefId) brief.append(link("/briefs/" + h.id, "read brief"));
    else brief.append(el("span", "—"));
    tr.append(brief);
    tbody.append(tr);
  }
  if (hires.length === 0) { const tr = el("tr"); const td = el("td", "No hires yet."); td.colSpan = 7; tr.append(td); tbody.append(tr); }
}

async function loadLedger() {
  const data = await (await fetch("/api/ledger")).json();
  const box = document.getElementById("ledger");
  box.replaceChildren();
  box.append(el("p", "Totals: revenue " + data.totals.revenue + " · costs " + data.totals.costs +
    " · third-party revenue entries: " + data.thirdPartyRevenue.length + " (only these count for Most Profitable Agent)"));
  const t = el("table");
  for (const e of data.entries.slice().reverse()) {
    const tr = el("tr");
    tr.append(el("td", new Date(e.ts).toLocaleString()), el("td", e.kind), el("td", e.counterparty),
      el("td", e.amount + " " + e.asset), el("td", e.source));
    const td = el("td");
    td.append(link(e.explorerUrl, e.txHash));
    tr.append(td);
    t.append(tr);
  }
  box.append(t);
  if (data.entries.length === 0) box.append(el("p", "Ledger is empty: no real payments yet (dry-run hires are kept out of the ledger on purpose)."));
}

async function refresh() { await Promise.all([loadProfile(), loadHires(), loadLedger()]); }

document.getElementById("hire-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const form = new FormData(ev.target);
  const err = document.getElementById("hire-error");
  err.textContent = "";
  const payload = {};
  for (const [k, v] of form.entries()) if (String(v).trim()) payload[k] = String(v).trim();
  const res = await fetch("/api/hire", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  const body = await res.json();
  if (!res.ok) { err.textContent = body.error || "hire failed"; return; }
  await refresh();
});

refresh();
</script>
</body>
</html>`;

export function createDashboardServer(deps: DashboardDeps): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;

      if (req.method === "GET" && path === "/health") {
        json(res, 200, {
          ok: true,
          service: "scout-and-settle-dashboard",
          demoMode: deps.demoMode,
          ts: new Date().toISOString(),
        });
        return;
      }

      if (req.method === "GET" && path === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(PAGE);
        return;
      }

      if (req.method === "GET" && path === "/api/profile") {
        const profile = await deps.profiles.getProfile();
        json(res, 200, {
          profile,
          price: parsePrice(profile.price),
          demoMode: deps.demoMode,
        });
        return;
      }

      if (req.method === "POST" && path === "/api/hire") {
        const body = JSON.parse(await readBody(req)) as {
          buyer?: string;
          buyerAccountId?: string;
          topic?: string;
          paymentTxId?: string;
        };
        if (!body.buyer || !body.topic) {
          json(res, 400, { error: "buyer and topic are required" });
          return;
        }
        const record = await deps.service.hire({
          buyer: body.buyer,
          buyerAccountId: body.buyerAccountId,
          topic: body.topic,
          paymentTxId: body.paymentTxId,
        });
        json(res, 200, record);
        return;
      }

      if (req.method === "GET" && path === "/api/hires") {
        json(res, 200, deps.store.all());
        return;
      }

      if (req.method === "GET" && path === "/api/ledger") {
        json(res, 200, {
          entries: deps.ledger.all(),
          totals: deps.ledger.totals(),
          thirdPartyRevenue: deps.ledger.thirdPartyRevenue(),
        });
        return;
      }

      if (req.method === "GET" && path.startsWith("/briefs/")) {
        const hireId = decodeURIComponent(path.slice("/briefs/".length));
        const hire = deps.store.find(hireId);
        if (!hire?.briefPath) {
          json(res, 404, { error: "brief not found" });
          return;
        }
        const md = await readFile(hire.briefPath, "utf8");
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end(md);
        return;
      }

      json(res, 404, { error: "not found" });
    } catch (err) {
      json(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
