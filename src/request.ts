// User requests (decided 4 Dec 2026). The user chooses the trade ("sell 100 HBAR"); Opus chooses WHEN:
// execute now, or wait one window. The fee is paid either way, so the question is only the price move:
// for a sell, now beats waiting if the price falls over the window; for a buy, if it rises.
//
//   - Opus only (CONFIG.requestAgent), its own prompt (template "request", its own promptVersion).
//   - Its earned limit comes from its AUTONOMOUS record (agent "opus", standard prompt), using only scores
//     logged before now. Request decisions are graded and logged but never feed the ladder.
//   - Code executes "now" when p(now beats waiting) >= CONFIG.minPBeatHold. No median test (user, 4 Dec).
//   - "now" + size <= limit -> executes alone (testnet, exact size); <= 3x limit -> held for co-sign
//     (logged, not executed); beyond -> refused. "wait" -> the request carries over to the next round,
//     up to CONFIG.requestMaxRounds, then it expires (logged).
// The loop (loop.ts) runs pending requests every round, on the same snapshot as the autonomous agents.
//
// Usage: npx tsx src/request.ts sell 100     -> queue a request (data/requests.json)
//        npx tsx src/request.ts --list       -> show requests and their status

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { CONFIG } from "./config.js";
import { OUTPUT_SCHEMA, promptVersion, renderSystemPrompt, renderUserMessage, validateForecast, type AgentForecast } from "./forecast.js";
import type { MarketSnapshot } from "./market.js";
import { QuoteReader, USDC, WHBAR, type PoolState } from "./quotes.js";
import { currentLimit, tierFor, type Tier } from "./limit.js";
import { scoreWindow } from "./scorer.js";
import { brier } from "./rules.js";
import { Executor } from "./executor.js";
import { LOG_VERSION, sha256, submit, tsToSeconds, type Logged } from "./hcs.js";
import { append, ladderWindows, loadStore, nowTs, scoredBefore, type ExecutionMsg } from "./run.js";

let checks = 0;
function check(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`request check failed: ${msg}`);
  checks++;
}
export const requestChecksPassed = () => checks;

// ---------- The request queue (local file; every decision about it is on HCS) ----------

export type RequestStatus = "pending" | "executed" | "not_executed" | "held_for_cosign" | "refused" | "expired";
export interface UserRequest {
  id: string;
  direction: "sell_hbar" | "buy_hbar";
  sizeHbar: number;
  createdAt: string;
  status: RequestStatus;
  rounds: number; // decision rounds so far
  topicId?: string; // set at its first decision
}
const QUEUE = "data/requests.json";
export function loadRequests(): UserRequest[] { return existsSync(QUEUE) ? (JSON.parse(readFileSync(QUEUE, "utf8")) as UserRequest[]) : []; }
function saveRequests(r: UserRequest[]) { mkdirSync("data", { recursive: true }); writeFileSync(QUEUE, JSON.stringify(r, null, 2) + "\n"); }

// ---------- Messages ----------

export type RequestAction = "now" | "wait" | "needs_cosign" | "refused";
export interface RequestForecastMsg {
  v: number; type: "request_forecast";
  agent: string; template: "request"; promptVersion: string; model: string; effort: string; horizonMinutes: number;
  request: { id: string; direction: "sell_hbar" | "buy_hbar"; sizeHbar: number; createdAt: string; round: number };
  snapshot: { takenAt: string; block: number; midUsdcPerHbar: number; pool: MarketSnapshot["pool"]; volPct: number; volDef: MarketSnapshot["realizedVolDef"]; historyBlocks: { recent: number[]; long: number[] } };
  userMessageSha256: string;
  forecast: AgentForecast; // p_beat_hold = p(now beats waiting); decision trade = now, skip = wait
  check: { pNowBeatsWait: number; blocked: boolean; blockReason: string | null; agentSays: "now" | "wait" };
  costPctInfo: number; // the swap's live cost, for information only: paid either way
  limit: { valueHbar: number; windowsScored: number; scoresLoggedBefore: string | null; fromRecord: string };
  tier: Tier | null; // only when the decision is "now"
  action: RequestAction;
}
export interface RequestScoreMsg {
  v: number; type: "request_score"; agent: string; promptVersion: string;
  forecastMessageId: string; forecastConsensusTimestamp: string; requestId: string;
  action: RequestAction; tier: Tier | null; swapExecuted: boolean;
  score: {
    windowStartTs: number; windowEndTargetTs: number;
    start: { block: number; ts: number; sqrtPriceX96: string; tick: number; liquidity: string; mid: number };
    end: { block: number; ts: number; sqrtPriceX96: string; tick: number; liquidity: string; mid: number };
    actualPct: number; insideP10P90: boolean; pinball: { p10: number; p50: number; p90: number; mean: number };
    pNowBeatsWait: number; nowBeatsWait: boolean; brier: number;
  };
}

// ---------- One request decision ----------

async function decide(req: UserRequest, m: MarketSnapshot, client: Anthropic): Promise<{ forecast: AgentForecast; model: string; userMessage: string; usage: { input_tokens: number; output_tokens: number } }> {
  const a = CONFIG.requestAgent;
  const userMessage = `${renderUserMessage(m, [])}

USER REQUEST: ${req.direction} ${req.sizeHbar} HBAR, requested ${req.createdAt}. This is decision round ${req.rounds + 1} for this request (it expires after ${CONFIG.requestMaxRounds}). Repeat it exactly as the candidate. Execute now (trade) or wait one window (skip)?`;
  const response = await client.messages.create({
    model: a.model, max_tokens: 16000,
    system: renderSystemPrompt("request"),
    messages: [{ role: "user", content: userMessage }],
    output_config: { effort: a.effort, format: { type: "json_schema", schema: OUTPUT_SCHEMA } },
  });
  if (!response.model.startsWith(a.model)) throw new Error(`answered by ${response.model}, expected ${a.model}`);
  if (response.stop_reason === "refusal") throw new Error(`model refused: ${JSON.stringify(response.stop_details)}`);
  if (response.stop_reason === "max_tokens") throw new Error("hit max_tokens");
  const forecast = validateForecast(JSON.parse(response.content.filter((b) => b.type === "text").map((b) => b.text).join("")));
  if (forecast.candidate.direction !== req.direction || forecast.candidate.size_hbar !== req.sizeHbar) {
    throw new Error(`candidate ${forecast.candidate.direction} ${forecast.candidate.size_hbar} does not repeat the request ${req.direction} ${req.sizeHbar}`);
  }
  return { forecast, model: response.model, userMessage, usage: { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens } };
}

async function costPct(req: UserRequest, m: MarketSnapshot): Promise<number> {
  const state: PoolState = { blockNumber: m.block, sqrtPriceX96: BigInt(m.pool.sqrtPriceX96), tick: m.pool.tick, liquidity: BigInt(m.pool.liquidity) };
  const q = req.direction === "sell_hbar"
    ? await new QuoteReader().quoteFromState(state, WHBAR, String(req.sizeHbar))
    : await new QuoteReader().quoteFromState(state, USDC, (req.sizeHbar * m.midUsdcPerHbar).toFixed(USDC.decimals));
  return q.costFrac * 100;
}

/** Run every pending request once, on this round's snapshot. Returns one line per request for the loop log. */
export async function runRequests(topicId: string, ex: Executor, m: MarketSnapshot, client = new Anthropic()): Promise<string[]> {
  const queue = loadRequests();
  const lines: string[] = [];
  for (const req of queue.filter((r) => r.status === "pending")) {
    if (req.topicId && req.topicId !== topicId) continue; // belongs to another log
    req.topicId = topicId;
    // Earned limit from Opus's AUTONOMOUS record, scores logged before now only.
    const store = loadStore(topicId);
    const sc = scoredBefore(store, CONFIG.requestAgent.name, promptVersion("standard"), nowTs());
    const limit = currentLimit(ladderWindows(sc));
    let d: Awaited<ReturnType<typeof decide>>;
    try {
      d = await decide(req, m, client);
    } catch (e) {
      lines.push(`request ${req.id.slice(0, 8)}: decision FAILED (${(e as Error).message.slice(0, 120)}); stays pending`);
      continue; // not counted as a round; tried again next round
    }
    req.rounds++;
    const f = d.forecast;
    const agentSays = f.decision === "trade" ? "now" : "wait";
    const blocked = agentSays === "now" && f.p_beat_hold < CONFIG.minPBeatHold;
    const finalNow = agentSays === "now" && !blocked;
    const tier = finalNow ? tierFor(req.sizeHbar, limit) : null;
    const action: RequestAction = !finalNow ? "wait" : tier === "acts_alone" ? "now" : tier!;
    const body: RequestForecastMsg = {
      v: LOG_VERSION, type: "request_forecast",
      agent: CONFIG.requestAgent.name, template: "request", promptVersion: promptVersion("request"), model: d.model, effort: CONFIG.requestAgent.effort, horizonMinutes: CONFIG.horizonMinutes,
      request: { id: req.id, direction: req.direction, sizeHbar: req.sizeHbar, createdAt: req.createdAt, round: req.rounds },
      snapshot: { takenAt: m.takenAt, block: m.block, midUsdcPerHbar: m.midUsdcPerHbar, pool: m.pool, volPct: m.realizedVolPctPerHorizon, volDef: m.realizedVolDef, historyBlocks: { recent: m.recent.map((p) => p.block), long: m.long.map((p) => p.block) } },
      userMessageSha256: sha256(d.userMessage),
      forecast: f,
      check: { pNowBeatsWait: f.p_beat_hold, blocked, blockReason: blocked ? `p ${f.p_beat_hold} < ${CONFIG.minPBeatHold}` : null, agentSays },
      costPctInfo: await costPct(req, m),
      limit: { valueHbar: limit, windowsScored: sc.length, scoresLoggedBefore: sc.length ? sc.at(-1)!.msg.logged.consensusTimestamp : null, fromRecord: `${CONFIG.requestAgent.name} / ${promptVersion("standard")} (autonomous)` },
      tier, action,
    };
    const fLogged = await submit(ex.operatorClient, ex.accountId, topicId, body);
    append(topicId, { logged: fLogged, body, local: { userMessage: d.userMessage, usage: d.usage } });
    let line = `request ${req.id.slice(0, 8)} ${req.direction} ${req.sizeHbar} round ${req.rounds}: ${action} (p_now ${f.p_beat_hold}, limit ${limit})`;

    if (action === "now") {
      const res = await ex.execute(req.direction, req.sizeHbar);
      const eBody: ExecutionMsg = { v: LOG_VERSION, type: "execution", agent: CONFIG.requestAgent.name, forecastMessageId: fLogged.messageId, requestId: req.id, ...res };
      const eLogged = await submit(ex.operatorClient, ex.accountId, topicId, eBody);
      append(topicId, { logged: eLogged, body: eBody });
      req.status = res.executed ? "executed" : "not_executed";
      line += res.executed ? ` -> EXECUTED ${res.txId}` : ` -> not executed: ${res.notExecutedReason}`;
    } else if (action === "needs_cosign") {
      req.status = "held_for_cosign";
    } else if (action === "refused") {
      req.status = "refused";
    } else if (req.rounds >= CONFIG.requestMaxRounds) {
      req.status = "expired";
      line += " -> expired";
    }
    lines.push(line);
    saveRequests(queue); // after each request, so a crash never loses a logged decision's status
  }
  saveRequests(queue);
  return lines;
}

// ---------- Scoring request decisions ----------

const END_MARGIN_S = 90;

export async function scoreRequests(topicId: string, ex: Executor): Promise<Logged[]> {
  const store = loadStore(topicId);
  const scored = new Set(store.filter((s) => s.body.type === "request_score").map((s) => (s.body as RequestScoreMsg).forecastMessageId));
  const execs = new Map(store.filter((s) => s.body.type === "execution").map((s) => [(s.body as ExecutionMsg).forecastMessageId, s.body as ExecutionMsg]));
  const done: Logged[] = [];
  for (const s of store) {
    if (s.body.type !== "request_forecast" || scored.has(s.logged.messageId)) continue;
    const f = s.body;
    const start = tsToSeconds(s.logged.consensusTimestamp);
    if (Date.now() / 1000 < start + f.horizonMinutes * 60 + END_MARGIN_S) continue;
    const executed = execs.get(s.logged.messageId)?.executed === true;
    // Reuse the window scorer for the blocks, pool state, actual move and pinball; then score the
    // request's own question: did executing now beat waiting? (fee paid either way, so mid vs mid)
    const w = await scoreWindow({ windowStartTs: start, horizonMinutes: f.horizonMinutes, forecast: f.forecast, swapExecuted: executed, promptVersion: f.promptVersion, model: f.model });
    const nowBeatsWait = f.request.direction === "sell_hbar" ? w.end.mid < w.start.mid : w.end.mid > w.start.mid;
    check(nowBeatsWait === (f.request.direction === "sell_hbar" ? w.actualPct < 0 : w.actualPct > 0), "now-beats-wait agrees with the sign of the actual move");
    const body: RequestScoreMsg = {
      v: LOG_VERSION, type: "request_score", agent: f.agent, promptVersion: f.promptVersion,
      forecastMessageId: s.logged.messageId, forecastConsensusTimestamp: s.logged.consensusTimestamp, requestId: f.request.id,
      action: f.action, tier: f.tier, swapExecuted: executed,
      score: { windowStartTs: w.windowStartTs, windowEndTargetTs: w.windowEndTargetTs, start: w.start, end: w.end, actualPct: w.actualPct, insideP10P90: w.insideP10P90, pinball: w.pinball, pNowBeatsWait: f.forecast.p_beat_hold, nowBeatsWait, brier: brier(f.forecast.p_beat_hold, nowBeatsWait) },
    };
    const logged = await submit(ex.operatorClient, ex.accountId, topicId, body);
    append(topicId, { logged, body });
    done.push(logged);
  }
  return done;
}

// ---------- CLI ----------
if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, size] = process.argv.slice(2);
  const queue = loadRequests();
  if (cmd === "sell" || cmd === "buy") {
    const n = Number(size);
    check(Number.isFinite(n) && n >= 1 && n <= CONFIG.maxTradeHbar, `size 1..${CONFIG.maxTradeHbar} HBAR`);
    const r: UserRequest = { id: randomUUID(), direction: cmd === "sell" ? "sell_hbar" : "buy_hbar", sizeHbar: n, createdAt: new Date().toISOString(), status: "pending", rounds: 0 };
    queue.push(r);
    saveRequests(queue);
    console.log(`queued ${r.direction} ${n} HBAR (${r.id}); Opus decides at the next round`);
  } else {
    for (const r of queue) console.log(`${r.createdAt}  ${r.direction} ${r.sizeHbar}  ${r.status}  rounds ${r.rounds}  ${r.id}`);
    if (!queue.length) console.log("no requests");
  }
}
