/**
 * Brief production: the scout's actual product.
 *
 * Flow: fetch live market evidence (research.ts) -> ask the LLM to write
 * a sourced evidence brief over that data -> if the LLM is unavailable
 * or returns nothing usable, fall back to a deterministic template built
 * from the same evidence. Either way the brief cites the live market and
 * its numbers; the scout never invents prices.
 *
 * The LLM is reached through the Muse custom connector
 * `custom.packet-ai` (OpenAI-compatible, Packet.ai Token Factory): the
 * key never enters this process — calls are delegated to the connector
 * helper, exactly like the Uniswap client delegates to its helper.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { fetchMarketEvidence, type MarketEvidence } from "./research.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_PACKET_HELPER =
  "/home/hatch/workspace/custom-connectors/custom.packet-ai/bin/packet_call.py";
export const DEFAULT_BRIEF_MODEL = "deepseek-ai-deepseek-v4-1-flash-1017";

/** Returns the model's reply text, or null when the LLM is unusable. */
export type LlmTransport = (prompt: string) => Promise<string | null>;

/** LLM transport backed by the Packet.ai connector helper subprocess. */
export function packetAiTransport(
  helperPath: string = DEFAULT_PACKET_HELPER,
  model: string = DEFAULT_BRIEF_MODEL,
  maxTokens = 6000,
): LlmTransport {
  return async (prompt) => {
    try {
      const { stdout } = await execFileAsync(
        "python3",
        [helperPath, "chat", prompt, model, String(maxTokens)],
        { maxBuffer: 16 * 1024 * 1024, timeout: 180_000 },
      );
      const parsed = JSON.parse(stdout) as {
        status?: number;
        reply?: string | null;
      };
      if (parsed.status !== 200) return null;
      const reply = (parsed.reply ?? "").trim();
      return reply.length > 0 ? reply : null;
    } catch {
      return null;
    }
  };
}

export interface BriefInput {
  hireId: string;
  topic: string;
  buyer: string;
}

export interface Brief {
  id: string;
  hireId: string;
  topic: string;
  title: string;
  /** Full brief body, markdown. */
  markdown: string;
  evidence: MarketEvidence | null;
  generator: "llm" | "template";
  model: string | null;
  createdAt: string;
}

function priceLine(ev: MarketEvidence): string {
  return ev.outcomes
    .map((o, i) => `${o} ${(ev.prices[i] * 100).toFixed(1)}%`)
    .join(" · ");
}

function buildPrompt(input: BriefInput, ev: MarketEvidence | null): string {
  const lines: string[] = [
    "You are the Scout, a research agent. A buyer paid for an evidence brief.",
    `Buyer topic: ${input.topic}`,
    "",
  ];
  if (ev) {
    lines.push(
      "Live prediction-market evidence (Polymarket, fetched just now):",
      `- Question: ${ev.question}`,
      `- Current prices: ${priceLine(ev)}`,
      `- Volume: $${ev.volume.toLocaleString("en-US")} · Liquidity: $${ev.liquidity.toLocaleString("en-US")}`,
      `- Market closes: ${ev.endDate ?? "n/a"}`,
      `- Market page: ${ev.url}`,
      `- Resolution rules (excerpt): ${ev.description}`,
      "",
    );
  } else {
    lines.push(
      "No live prediction market matched this topic at fetch time. Say so",
      "plainly in the brief and reason from first principles instead.",
      "",
    );
  }
  lines.push(
    "Write a compact markdown brief (about 400 words) with these sections:",
    "## The question, ## What the market says, ## Key evidence,",
    "## Risks and catalysts, ## Bottom line.",
    "Use ONLY the numbers given above for market data. Do not invent",
    "prices, dates or sources. End with the market page URL as the source.",
  );
  return lines.join("\n");
}

/** Deterministic fallback brief, assembled from the same evidence. */
export function templateBrief(
  input: BriefInput,
  ev: MarketEvidence | null,
  createdAt: string,
): string {
  const lines: string[] = [`# Scout brief: ${input.topic}`, ""];
  if (!ev) {
    lines.push(
      "## The question",
      "",
      `The buyer asked for evidence on: ${input.topic}.`,
      "",
      "## What the market says",
      "",
      "No live prediction market matched this topic when the brief was",
      "produced, so there is no market price to report. This brief was",
      "generated with the deterministic template (the LLM writer was",
      "unavailable) and deliberately makes no quantitative claims.",
      "",
      "## Bottom line",
      "",
      "Treat this topic as unpriced by the market for now; re-run the",
      "hire once a market opens or the LLM writer is back.",
      "",
      `_Produced ${createdAt} for hire ${input.hireId}._`,
    );
    return lines.join("\n");
  }
  lines.push(
    "## The question",
    "",
    ev.question,
    "",
    "## What the market says",
    "",
    `Current prices: **${priceLine(ev)}**.`,
    `Volume so far: $${ev.volume.toLocaleString("en-US")}; liquidity: $${ev.liquidity.toLocaleString("en-US")}.`,
    `Market closes: ${ev.endDate ?? "n/a"}.`,
    "",
    "## Key evidence",
    "",
    "Resolution rules, as published by the market:",
    "",
    ev.description || "(no description published)",
    "",
    "## Risks and catalysts",
    "",
    "Prices move on new information until the close date above. The",
    "resolution rules quoted here are the contract: read them before",
    "acting on the price, because edge cases live in the exact wording.",
    "",
    "## Bottom line",
    "",
    `The market currently prices this as: ${priceLine(ev)}.`,
    "",
    `Source: ${ev.url} (fetched ${ev.fetchedAt})`,
    "",
    `_Produced ${createdAt} for hire ${input.hireId} with the deterministic template._`,
  );
  return lines.join("\n");
}

export interface ProduceBriefOptions {
  llm?: LlmTransport | null;
  fetchFn?: typeof fetch;
  model?: string | null;
}

export async function produceBrief(
  input: BriefInput,
  opts: ProduceBriefOptions = {},
): Promise<Brief> {
  const createdAt = new Date().toISOString();
  const evidence = await fetchMarketEvidence(input.topic, opts.fetchFn);
  const llm =
    opts.llm === undefined ? packetAiTransport() : opts.llm;

  let markdown: string | null = null;
  if (llm) {
    markdown = await llm(buildPrompt(input, evidence));
  }
  const generator: Brief["generator"] = markdown ? "llm" : "template";
  if (!markdown) {
    markdown = templateBrief(input, evidence, createdAt);
  }
  const title = evidence
    ? `Brief: ${evidence.question}`
    : `Brief: ${input.topic}`;
  return {
    id: randomUUID(),
    hireId: input.hireId,
    topic: input.topic,
    title,
    markdown,
    evidence,
    generator,
    model: generator === "llm" ? (opts.model ?? DEFAULT_BRIEF_MODEL) : null,
    createdAt,
  };
}
