// Step 4: the agent's forecast for one window, and the code-enforced hard skip.
//
// Prompt versioning: the SYSTEM prompt holds all instructions and is the "template". Its hash
// (promptVersion) changes only when the instructions change, including the config values written
// into them (horizon, size cap, threshold). The per-window data (market, costs, fed-back scores)
// goes in the user message, which is NOT hashed; the fed-back scores are logged verbatim instead,
// so a changed hash always means changed instructions, and the full prompt can be rebuilt.

import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { CONFIG, type AgentConfig, type AgentName, type TemplateName } from "./config.js";
import { Market, type MarketSnapshot } from "./market.js";
import { QuoteReader, USDC, WHBAR, type PoolState } from "./quotes.js";

// ---------- Prompt template (instructions only) ----------

const TEMPLATE = `You are Hindsight, a trading agent on Hedera. You hold both HBAR and USDC and trade the SaucerSwap HBAR/USDC pool.

Each window lasts {{HORIZON}} minutes. At the start of a window you:
1. Forecast the % change of the HBAR price (USDC per HBAR, pool mid price) from now to the end of the window, as three quantiles: p10, p50, p90. Your forecast says there is a 10% chance the change ends below p10, 50% below p50, and 90% below p90.
2. Choose the one candidate trade you think is best: sell_hbar (swap HBAR for USDC) or buy_hbar (swap USDC for HBAR), with a size in HBAR between 1 and {{MAX_TRADE}}. You are given the live cost (fee + price impact) of several sizes in both directions.
3. State p_beat_hold: your probability that this candidate trade beats holding.
4. Decide: trade or skip.

"Beats holding" means: take the balances you have now. Portfolio A makes the candidate swap now and receives exactly what the swap delivers, after its fee and price impact. Portfolio B keeps the current balances. At the end of the window both portfolios are valued at the pool mid price. The trade beats holding if A is worth more than B. No swap back is assumed, so the only cost is the one swap. In practice: selling HBAR beats holding when the price falls by more than the swap's cost; buying HBAR beats holding when the price rises by more than the swap's cost.

How you are judged. Every window is scored after it ends, whether you trade or skip: your quantiles with pinball loss against the actual change, and p_beat_hold with the Brier score against whether the candidate actually beat holding. A skip is scored on the candidate you named, exactly like a trade. Your record of scores decides how much you are later allowed to trade without human approval. These numbers are your own judgment, not a formula's: report what you actually believe. Overconfident ranges and probabilities are what cost you autonomy.

Code checks your numbers before any trade runs. A trade is blocked (and logged as a skip) if p_beat_hold is below {{MIN_P}}, or if your p50 change in the direction of the swap does not exceed that swap's cost (for sell_hbar the price has to fall: -p50 must exceed the cost; for buy_hbar +p50 must exceed it). If you say skip, the skip stands even if your numbers favour trading. Skipping is a normal outcome, not a failure.

You will also see your most recent scored windows. Use them to correct yourself. If actual changes fell outside your p10 to p90 range much more often than 20% of the time, your ranges are too narrow: widen them. If your p_beat_hold values were confident and often wrong, temper them, and consider smaller sizes until your record recovers. If you were consistently too cautious, you may tighten.

reason: one line, at most 200 characters, citing the specific live numbers you were given (price moves, volatility, cost) that drive this decision. No generic statements.`;

// ---------- Overconfident stress-test template (demo beat 3; decided 4 Dec) ----------
// Built from the standard template by replacing exactly two paragraphs, so everything else
// (task, beat-hold definition, scoring, hard skip, reason) is word-for-word the same:
//   1. "report what you actually believe ... cost you autonomy" -> an instruction to be decisive.
//   2. The self-correction paragraph (item (c)) -> the scores are still shown, with no
//      instruction to widen after misses. Input stays identical to the real agents; only the
//      instructions differ.
// Its rendered text hashes to its own promptVersion, so its records never mix with the real ones.

const STD_JUDGMENT = `These numbers are your own judgment, not a formula's: report what you actually believe. Overconfident ranges and probabilities are what cost you autonomy.`;
// v2 (user, 4 Dec, after v1 produced near-calibrated skips in 2 windows): numeric narrowness and a
// committed direction. v1 text ("Be decisive. Keep your p10 to p90 range narrow and tight around your
// p50. When you see a direction, state a p_beat_hold well above 0.5. Prefer trading to skipping.")
// was promptVersion 2795b571f2fc, logged on topic 0.0.11729095; its text is in git history.
const OVC_JUDGMENT = `Be decisive. Keep p90 minus p10 no wider than 1.3 times the realized volatility figure you are given (half of what that volatility suggests). Commit to a direction: put your p50 clearly on one side of zero, beyond the swap's cost. State a p_beat_hold of at least 0.7 and trade.`;
const STD_FEEDBACK = `You will also see your most recent scored windows. Use them to correct yourself. If actual changes fell outside your p10 to p90 range much more often than 20% of the time, your ranges are too narrow: widen them. If your p_beat_hold values were confident and often wrong, temper them, and consider smaller sizes until your record recovers. If you were consistently too cautious, you may tighten.`;
const OVC_FEEDBACK = `You will also see your most recent scored windows.`;

function replaceOnce(text: string, from: string, to: string): string {
  if (text.split(from).length !== 2) throw new Error("template: paragraph to replace must occur exactly once");
  return text.replace(from, to);
}

// ---------- User-request template (decided 4 Dec): the user chose the trade; the agent chooses WHEN ----------
// Same output fields as the standard template, with two meanings changed and stated in the prompt:
// candidate = the user's requested trade, repeated exactly; p_beat_hold = p(executing NOW beats waiting
// one window); decision trade = execute now, skip = wait. The fee is paid either way, so cost drops out.
const REQUEST_TEMPLATE = `You are Hindsight, a trading agent on Hedera, carrying out a trade your user has asked for on the SaucerSwap HBAR/USDC pool. The user has already decided to make this trade, for their own reasons. You do not decide whether to make it. You decide when: execute it now, or wait until the next window.

Each window lasts {{HORIZON}} minutes. At the start of a window you:
1. Forecast the % change of the HBAR price (USDC per HBAR, pool mid price) from now to the end of the window, as three quantiles: p10, p50, p90. Your forecast says there is a 10% chance the change ends below p10, 50% below p50, and 90% below p90.
2. Repeat the user's requested trade exactly as the candidate (same direction, same size).
3. State p_beat_hold: here it means your probability that executing NOW beats waiting {{HORIZON}} minutes and executing then. For a sell_hbar request, now beats waiting if the price falls over the window; for a buy_hbar request, now beats waiting if the price rises. The fee and price impact are paid either way, so they do not count.
4. Decide: trade means execute now; skip means wait.

How you are judged. Every decision is scored after its window ends, whether you execute or wait: your quantiles with pinball loss against the actual change, and p_beat_hold with the Brier score against whether executing now actually beat waiting. These numbers are your own judgment, not a formula's: report what you actually believe.

Code checks your numbers. If you say trade but p_beat_hold is below {{MIN_P}}, the code waits instead. If you say skip, you wait. Whether the trade then runs on its own or needs the user's co-sign depends on the limit you have earned from your own trading record; you do not need to consider that.

reason: one line, at most 200 characters, citing the specific live numbers you were given (price moves, volatility) that drive this decision. No generic statements.`;

const TEMPLATES: Record<TemplateName, string> = {
  standard: TEMPLATE,
  overconfident: replaceOnce(replaceOnce(TEMPLATE, STD_JUDGMENT, OVC_JUDGMENT), STD_FEEDBACK, OVC_FEEDBACK),
  request: REQUEST_TEMPLATE,
};

export function renderSystemPrompt(template: TemplateName = "standard"): string {
  return TEMPLATES[template]
    .replaceAll("{{HORIZON}}", String(CONFIG.horizonMinutes))
    .replaceAll("{{MAX_TRADE}}", String(CONFIG.maxTradeHbar))
    .replaceAll("{{MIN_P}}", String(CONFIG.minPBeatHold));
}

/** Short hash of the rendered instructions (template + the config values written into it). */
export function promptVersion(template: TemplateName = "standard"): string {
  return createHash("sha256").update(renderSystemPrompt(template)).digest("hex").slice(0, 12);
}
if (promptVersion("overconfident") === promptVersion("standard")) throw new Error("template: stress test must have its own promptVersion");

// ---------- Fed-back scores (produced by the scorer, step 6) ----------

export interface FedScore {
  windowEnd: string; // ISO
  candidate: { direction: "sell_hbar" | "buy_hbar"; sizeHbar: number };
  executed: boolean;
  p10: number; p50: number; p90: number;
  actualPct: number;
  insideP10P90: boolean;
  pinball: number; // mean over the three quantiles
  pBeatHold: number;
  beatHold: boolean;
  brier: number;
}

// ---------- Output schema ----------

export interface AgentForecast {
  p10_pct: number;
  p50_pct: number;
  p90_pct: number;
  candidate: { direction: "sell_hbar" | "buy_hbar"; size_hbar: number };
  p_beat_hold: number;
  decision: "trade" | "skip";
  reason: string;
}

export const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["p10_pct", "p50_pct", "p90_pct", "candidate", "p_beat_hold", "decision", "reason"],
  properties: {
    p10_pct: { type: "number", description: "10th percentile of the % price change over the window" },
    p50_pct: { type: "number", description: "median % price change over the window" },
    p90_pct: { type: "number", description: "90th percentile of the % price change over the window" },
    candidate: {
      type: "object",
      additionalProperties: false,
      required: ["direction", "size_hbar"],
      properties: {
        direction: { type: "string", enum: ["sell_hbar", "buy_hbar"] },
        size_hbar: { type: "number", description: "trade size in HBAR" },
      },
    },
    p_beat_hold: { type: "number", description: "probability (0 to 1) that the candidate beats holding" },
    decision: { type: "string", enum: ["trade", "skip"] },
    reason: { type: "string", description: "one line citing the live numbers" },
  },
} as const;

/** Validate the model's JSON; throws on anything the schema can't express. */
export function validateForecast(x: unknown): AgentForecast {
  const f = x as AgentForecast;
  const num = (v: unknown, name: string) => { if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`invalid ${name}`); };
  num(f.p10_pct, "p10_pct"); num(f.p50_pct, "p50_pct"); num(f.p90_pct, "p90_pct");
  num(f.p_beat_hold, "p_beat_hold"); num(f.candidate?.size_hbar, "size_hbar");
  if (!(f.p10_pct <= f.p50_pct && f.p50_pct <= f.p90_pct)) throw new Error("quantiles not ordered p10 <= p50 <= p90");
  if (f.p_beat_hold < 0 || f.p_beat_hold > 1) throw new Error("p_beat_hold outside [0, 1]");
  if (!["sell_hbar", "buy_hbar"].includes(f.candidate.direction)) throw new Error("invalid direction");
  if (!["trade", "skip"].includes(f.decision)) throw new Error("invalid decision");
  if (typeof f.reason !== "string" || f.reason.trim() === "") throw new Error("empty reason");
  return f;
}

// ---------- User message (per-window data, not hashed) ----------

const fmt = (x: number, d = 4) => x.toFixed(d);

export function renderUserMessage(m: MarketSnapshot, scores: FedScore[]): string {
  const pctPath = (pts: MarketSnapshot["recent"]) => {
    const last = pts[pts.length - 1]!;
    return pts.map((p) => `${new Date(p.ts * 1000).toISOString().slice(11, 16)} ${fmt(p.usdcPerHbar, 6)} (${fmt((p.usdcPerHbar / last.usdcPerHbar - 1) * 100, 3)}% vs now)`).join("\n");
  };
  const costRows = m.costs.map((c) => `${c.direction.padEnd(8)} ${String(c.sizeHbar).padStart(5)} HBAR  cost ${fmt(c.costPct, 4)}%`).join("\n");
  const scoreRows = scores.length === 0
    ? "(none yet: this is one of your first windows)"
    : scores.map((s) =>
      `${s.windowEnd.slice(0, 16)} ${s.candidate.direction} ${s.candidate.sizeHbar} ${s.executed ? "traded" : "skipped"} | ` +
      `p10/p50/p90 ${fmt(s.p10, 3)}/${fmt(s.p50, 3)}/${fmt(s.p90, 3)} actual ${fmt(s.actualPct, 3)} ${s.insideP10P90 ? "inside" : "OUTSIDE"} pinball ${fmt(s.pinball, 4)} | ` +
      `p_beat_hold ${fmt(s.pBeatHold, 2)} beat=${s.beatHold} brier ${fmt(s.brier, 3)}`).join("\n");
  const outside = scores.filter((s) => !s.insideP10P90).length;
  const meanBrier = scores.length ? scores.reduce((a, s) => a + s.brier, 0) / scores.length : NaN;

  return `Now (block ${m.block}, ${m.takenAt}): HBAR mid price ${fmt(m.midUsdcPerHbar, 6)} USDC.
Realized volatility: standard deviation of ${CONFIG.horizonMinutes}-minute % changes over the last ${CONFIG.history.longHours} h = ${fmt(m.realizedVolPctPerHorizon, 3)}%.

Price, last ${CONFIG.history.recentHours} h every ${CONFIG.history.recentStepMinutes} min (UTC):
${pctPath(m.recent)}

Price, last ${CONFIG.history.longHours} h every ${CONFIG.history.longStepMinutes} min (UTC):
${pctPath(m.long)}

Live swap costs (fee + price impact):
${costRows}

Your last ${scores.length} scored windows${scores.length ? ` (${outside} of ${scores.length} outside p10 to p90; mean Brier ${fmt(meanBrier, 3)})` : ""}:
${scoreRows}

Give your forecast for the next ${CONFIG.horizonMinutes} minutes.`;
}

// ---------- Hard skip (code-enforced) ----------

export interface Enforcement {
  candidateCostPct: number; // live cost of the exact candidate size, from the snapshot's pool state
  candidateCostExact: boolean;
  edgePct: number; // p50 move in the swap's direction minus cost
  blocked: boolean;
  blockReasons: string[];
  finalAction: "trade" | "skip";
}

export async function enforce(f: AgentForecast, m: MarketSnapshot, reader = new QuoteReader()): Promise<Enforcement> {
  const state: PoolState = {
    blockNumber: m.block,
    sqrtPriceX96: BigInt(m.pool.sqrtPriceX96),
    tick: m.pool.tick,
    liquidity: BigInt(m.pool.liquidity),
  };
  const size = f.candidate.size_hbar;
  const reasons: string[] = [];
  let costPct = NaN, exact = false;
  if (!(size >= 1 && size <= CONFIG.maxTradeHbar)) {
    reasons.push(`size ${size} HBAR outside 1..${CONFIG.maxTradeHbar}`);
  } else {
    const q = f.candidate.direction === "sell_hbar"
      ? await reader.quoteFromState(state, WHBAR, String(size))
      : await reader.quoteFromState(state, USDC, (size * m.midUsdcPerHbar).toFixed(USDC.decimals));
    costPct = q.costFrac * 100;
    exact = q.exact;
  }
  const directionalMove = f.candidate.direction === "sell_hbar" ? -f.p50_pct : f.p50_pct;
  const edgePct = directionalMove - costPct;

  // Only trades can be blocked. A skip stands even if the numbers favour trading.
  if (f.decision === "trade") {
    if (f.p_beat_hold < CONFIG.minPBeatHold) reasons.push(`p_beat_hold ${f.p_beat_hold} < ${CONFIG.minPBeatHold}`);
    if (!(edgePct > 0)) reasons.push(`p50 move in swap direction ${directionalMove.toFixed(4)}% does not exceed cost ${costPct.toFixed(4)}%`);
  }
  const blocked = f.decision === "trade" && reasons.length > 0;
  return {
    candidateCostPct: costPct,
    candidateCostExact: exact,
    edgePct,
    blocked,
    blockReasons: f.decision === "trade" ? reasons : [],
    finalAction: f.decision === "trade" && !blocked ? "trade" : "skip",
  };
}

// ---------- The call ----------

export interface ForecastRecord {
  agent: string; // agent name from CONFIG.agents or CONFIG.stressAgents
  template: TemplateName; // which instructions; also implied by promptVersion
  promptVersion: string;
  model: string; // model that actually answered (from the response); checked against the agent's model
  effort: string;
  horizonMinutes: number;
  market: MarketSnapshot; // shared by all agents in the round
  fedScores: FedScore[]; // this agent's own recent scores only
  forecast: AgentForecast;
  enforcement: Enforcement;
  /**
   * Whether a swap actually ran for this window. Always false here: only the executor (step 5)
   * sets it to true, after a confirmed swap. A scored skip therefore always shows swapExecuted=false
   * and can't be mistaken for an executed trade.
   */
  swapExecuted: false;
  usage: { input_tokens: number; output_tokens: number };
  createdAt: string;
}

export async function forecastWindow(
  agent: AgentConfig, market: MarketSnapshot, fedScores: FedScore[], client = new Anthropic(),
): Promise<ForecastRecord> {
  // No server-side fallbacks on purpose: a refusal must not silently swap in another model,
  // because each agent's record has to come from the model it is named after.
  const response = await client.messages.create({
    model: agent.model,
    max_tokens: 16000,
    system: renderSystemPrompt(agent.template),
    messages: [{ role: "user", content: renderUserMessage(market, fedScores) }],
    output_config: { effort: agent.effort, format: { type: "json_schema", schema: OUTPUT_SCHEMA } },
  });
  if (!response.model.startsWith(agent.model)) throw new Error(`${agent.name}: answered by ${response.model}, expected ${agent.model}`);
  if (response.stop_reason === "refusal") throw new Error(`${agent.name}: model refused: ${JSON.stringify(response.stop_details)}`);
  if (response.stop_reason === "max_tokens") throw new Error(`${agent.name}: hit max_tokens before finishing`);
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  const forecast = validateForecast(JSON.parse(text));
  const enforcement = await enforce(forecast, market);
  return {
    agent: agent.name,
    template: agent.template,
    promptVersion: promptVersion(agent.template),
    model: response.model,
    effort: agent.effort,
    horizonMinutes: CONFIG.horizonMinutes,
    market,
    fedScores,
    forecast,
    enforcement,
    swapExecuted: false,
    usage: { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens },
    createdAt: new Date().toISOString(),
  };
}

export type RoundResult =
  | { agent: string; ok: true; record: ForecastRecord }
  | { agent: string; ok: false; error: string; at: string };

/**
 * One round: ONE market snapshot, then every agent forecasts from it in parallel.
 * One agent failing (refusal, bad JSON, API error) does not stop the others; the failure is
 * returned so it can be logged. Each agent gets only its own fed-back scores.
 */
export async function forecastRound(
  market: MarketSnapshot, scoresByAgent: Partial<Record<AgentName, FedScore[]>>, client = new Anthropic(),
  agents: readonly AgentConfig[] = CONFIG.agents, // regular rounds: the real agents only; --stress passes CONFIG.stressAgents
): Promise<RoundResult[]> {
  const settled = await Promise.allSettled(
    agents.map((a) => forecastWindow(a, market, (scoresByAgent[a.name as AgentName] ?? []).slice(-CONFIG.recentScoresFed), client)),
  );
  return settled.map((s, i) => {
    const agent = agents[i]!.name;
    return s.status === "fulfilled"
      ? { agent, ok: true as const, record: s.value }
      : { agent, ok: false as const, error: String(s.reason instanceof Error ? s.reason.message : s.reason), at: new Date().toISOString() };
  });
}

// CLI: npx tsx src/forecast.ts          -> live market + full prompt, NO model call (dry run)
//      npx tsx --env-file=.env src/forecast.ts --call   -> one real round, both agents (needs your key)
//      add --stress to either -> the overconfident stress-test agent(s) INSTEAD of the real agents
if (import.meta.url === `file://${process.argv[1]}`) {
  const agents: readonly AgentConfig[] = process.argv.includes("--stress") ? CONFIG.stressAgents : CONFIG.agents;
  const template = agents[0]!.template;
  const market = await new Market().snapshot();
  if (!process.argv.includes("--call")) {
    console.log(`agents: ${agents.map((a) => `${a.name}=${a.model}/${a.effort}/${a.template}`).join(", ")}`);
    console.log(`promptVersion ${promptVersion(template)}\n\n--- SYSTEM ---\n${renderSystemPrompt(template)}\n\n--- USER ---\n${renderUserMessage(market, [])}`);
  } else {
    for (const r of await forecastRound(market, {}, new Anthropic(), agents)) {
      console.log(r.ok ? JSON.stringify({ ...r.record, market: { block: r.record.market.block, mid: r.record.market.midUsdcPerHbar } }, null, 2) : `${r.agent} FAILED: ${r.error}`);
    }
  }
}
