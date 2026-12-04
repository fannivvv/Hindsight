// Step 5: one round end to end, and scoring of finished windows.
//
// Order per agent (the prediction is on record BEFORE any swap):
//   1. ONE shared mainnet snapshot; each agent forecasts from it (forecast.ts).
//   2. Earned limit = ladder replay over this agent's scores (same promptVersion) whose score message
//      reached consensus BEFORE now, i.e. before its forecast is logged. No later score can leak in.
//   3. Action: skip (agent skip or hard-skip block) | trade (acts_alone) | needs_cosign | refused.
//      needs_cosign is logged and NOT executed until the co-sign mechanism exists (user, 4 Dec).
//   4. Forecast message on HCS. Its consensus timestamp is the start of this agent's window.
//   5. trade -> testnet swap at the exact size (executor.ts) -> execution message.
//   6. After start + horizon (+ margin): score on MAINNET state (scorer.ts) -> score message.
// Every submitted message is also appended to data/records/<topicId>.jsonl with local-only extras
// (the full user message text, whose sha256 is in the HCS message).
//
// Usage: npx tsx --env-file=.env src/run.ts --create-topic "<memo>"   -> prints a new topic id
//        npx tsx --env-file=.env src/run.ts --round [--topic <id>]     -> one round (real agents; needs Anthropic key)
//        npx tsx --env-file=.env src/run.ts --score [--topic <id>]     -> score every finished, unscored window
//        Default topic: CONFIG.hcs.activeTopicId (the dev topic until step 8). The real topic is refused until then.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { CONFIG, type AgentConfig, type AgentName } from "./config.js";
import { forecastRound, renderUserMessage, type AgentForecast, type FedScore, type ForecastRecord, type RoundResult } from "./forecast.js";
import { Market, type MarketSnapshot } from "./market.js";
import { scoreWindow, toFedScore, type WindowScore } from "./scorer.js";
import { currentLimit, tierFor, type LadderWindow, type Tier } from "./limit.js";
import { Executor, type ExecutionResult } from "./executor.js";
import type { RequestForecastMsg, RequestScoreMsg } from "./request.js";
import { LOG_VERSION, cmpTs, createTopic, sha256, submit, tsToSeconds, waitForMessage, type Logged } from "./hcs.js";

let checks = 0;
function check(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`run check failed: ${msg}`);
  checks++;
}
export const runChecksPassed = () => checks;

// ---------- Message bodies (what goes on HCS) ----------

export type Action = "trade" | "skip" | "needs_cosign" | "refused";

export interface ForecastMsg {
  v: number; type: "forecast";
  agent: string; template: string; promptVersion: string; model: string; effort: string; horizonMinutes: number;
  snapshot: {
    takenAt: string; block: number; midUsdcPerHbar: number;
    pool: MarketSnapshot["pool"];
    volPct: number; volDef: MarketSnapshot["realizedVolDef"];
    historyBlocks: { recent: number[]; long: number[] }; // prices re-readable from mainnet at these blocks
  };
  userMessageSha256: string;
  fedScores: FedScore[]; // verbatim, as shown to the agent
  forecast: AgentForecast;
  enforcement: ForecastRecord["enforcement"];
  limit: { valueHbar: number; windowsScored: number; scoresLoggedBefore: string | null };
  tier: Tier | null; // only for trades that passed the hard skip
  action: Action;
}
export interface ExecutionMsg extends ExecutionResult { v: number; type: "execution"; agent: string; forecastMessageId: string; requestId?: string }
export interface ScoreMsg {
  v: number; type: "score"; agent: string; promptVersion: string;
  forecastMessageId: string; forecastConsensusTimestamp: string;
  // Copied from the forecast so a score read on its own shows what happened: e.g. a needs_cosign trade
  // (decision "trade", swapExecuted false) is not mistaken for an ordinary trade that failed to run.
  action: Action; tier: Tier | null;
  score: WindowScore;
}
export interface FailureMsg { v: number; type: "forecast_failed"; agent: string; error: string; at: string }
export type Msg = ForecastMsg | ExecutionMsg | ScoreMsg | FailureMsg | RequestForecastMsg | RequestScoreMsg;

// ---------- Local store (data/records/<topic>.jsonl) ----------

// local: kept in data/records only, NOT on HCS. usage = the API's token counts for this forecast call
// (output includes thinking), so the cost per round can be estimated.
export interface StoredMsg { logged: Logged; body: Msg; local?: { userMessage?: string; usage?: ForecastRecord["usage"] } }

const storePath = (topicId: string) => `data/records/${topicId}.jsonl`;
export function loadStore(topicId: string): StoredMsg[] {
  if (!existsSync(storePath(topicId))) return [];
  return readFileSync(storePath(topicId), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as StoredMsg);
}
export function append(topicId: string, m: StoredMsg) {
  mkdirSync("data/records", { recursive: true });
  appendFileSync(storePath(topicId), JSON.stringify(m) + "\n");
}

// ---------- What an agent's record looks like at a moment ----------

/** Scores for this agent + promptVersion whose score message reached consensus before `beforeTs`, in window order. */
export function scoredBefore(store: StoredMsg[], agent: string, promptVersion: string, beforeTs: string) {
  const forecasts = new Map(store.filter((m) => m.body.type === "forecast").map((m) => [m.logged.messageId, m.body as ForecastMsg]));
  return store
    .filter((m): m is StoredMsg & { body: ScoreMsg } => m.body.type === "score" && m.body.agent === agent && m.body.promptVersion === promptVersion && cmpTs(m.logged.consensusTimestamp, beforeTs) < 0)
    .map((m) => ({ msg: m, score: m.body.score, forecast: forecasts.get(m.body.forecastMessageId)! }))
    .filter((x) => { check(!!x.forecast, "every score has its forecast in the store"); return true; })
    .sort((a, b) => a.score.windowEndTargetTs - b.score.windowEndTargetTs);
}

export function ladderWindows(scored: ReturnType<typeof scoredBefore>): LadderWindow[] {
  return scored.map(({ score, forecast }) => ({
    windowEndTs: score.windowEndTargetTs,
    insideP10P90: score.insideP10P90,
    brier: score.brier,
    pinballMean: score.pinball.mean,
    actualPct: score.actualPct,
    volPct: forecast.snapshot.volPct,
  }));
}

export function decideAction(rec: ForecastRecord, limit: number): { tier: Tier | null; action: Action } {
  if (rec.enforcement.finalAction === "skip") return { tier: null, action: "skip" };
  const tier = tierFor(rec.forecast.candidate.size_hbar, limit);
  return { tier, action: tier === "acts_alone" ? "trade" : tier };
}

export const nowTs = () => { const ms = Date.now(); return `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1_000_000).padStart(9, "0")}`; };

// ---------- One round ----------

export type Forecaster = (market: MarketSnapshot, scoresByAgent: Record<string, FedScore[]>, agents: readonly AgentConfig[]) => Promise<RoundResult[]>;
export const realForecaster: Forecaster = (market, scores, agents) => forecastRound(market, scores as Partial<Record<AgentName, FedScore[]>>, undefined, agents);

/** Refuse the real topic until step 8 opens it (CONFIG.hcs.realLogOpen). */
export function assertTopicAllowed(topicId: string) {
  check(topicId !== CONFIG.hcs.realTopicId || CONFIG.hcs.realLogOpen, `the real topic ${topicId} is closed until step 8 (CONFIG.hcs.realLogOpen)`);
}

export async function runRound(topicId: string, agents: readonly AgentConfig[], forecaster: Forecaster, ex: Executor, market?: MarketSnapshot) {
  assertTopicAllowed(topicId);
  const m = market ?? (await new Market().snapshot());
  const store = loadStore(topicId);
  const decisionTs = nowTs();

  // Per agent: fed scores and limit from scores logged before now. promptVersion per template.
  const { promptVersion } = await import("./forecast.js");
  const fed: Record<string, FedScore[]> = {};
  const limits: Record<string, { value: number; n: number; last: string | null }> = {};
  for (const a of agents) {
    const sc = scoredBefore(store, a.name, promptVersion(a.template), decisionTs);
    fed[a.name] = sc.map((x) => toFedScore(x.score, x.forecast.forecast)).slice(-CONFIG.recentScoresFed);
    limits[a.name] = { value: currentLimit(ladderWindows(sc)), n: sc.length, last: sc.length ? sc[sc.length - 1]!.msg.logged.consensusTimestamp : null };
  }

  const results = await forecaster(m, fed, agents);
  const out: { agent: string; action?: Action; summary?: string; forecast?: Logged; execution?: Logged; failure?: Logged }[] = [];
  for (const r of results) {
    if (!r.ok) {
      const body: FailureMsg = { v: LOG_VERSION, type: "forecast_failed", agent: r.agent, error: r.error.slice(0, 500), at: r.at };
      const logged = await submit(ex.operatorClient, ex.accountId, topicId, body);
      append(topicId, { logged, body });
      out.push({ agent: r.agent, failure: logged });
      continue;
    }
    const rec = r.record;
    const lim = limits[rec.agent]!;
    const { tier, action } = decideAction(rec, lim.value);
    const userMessage = renderUserMessage(rec.market, rec.fedScores);
    check(JSON.stringify(rec.fedScores) === JSON.stringify(fed[rec.agent]), "agent was fed exactly the scores we log");
    const body: ForecastMsg = {
      v: LOG_VERSION, type: "forecast",
      agent: rec.agent, template: rec.template, promptVersion: rec.promptVersion, model: rec.model, effort: rec.effort, horizonMinutes: rec.horizonMinutes,
      snapshot: {
        takenAt: m.takenAt, block: m.block, midUsdcPerHbar: m.midUsdcPerHbar, pool: m.pool,
        volPct: m.realizedVolPctPerHorizon, volDef: m.realizedVolDef,
        historyBlocks: { recent: m.recent.map((p) => p.block), long: m.long.map((p) => p.block) },
      },
      userMessageSha256: sha256(userMessage),
      fedScores: rec.fedScores, forecast: rec.forecast, enforcement: rec.enforcement,
      limit: { valueHbar: lim.value, windowsScored: lim.n, scoresLoggedBefore: lim.last },
      tier, action,
    };
    const fLogged = await submit(ex.operatorClient, ex.accountId, topicId, body);
    append(topicId, { logged: fLogged, body, local: { userMessage, usage: rec.usage } });
    const fc = rec.forecast;
    const entry: (typeof out)[number] = { agent: rec.agent, action, forecast: fLogged,
      summary: `${action}${tier ? `/${tier}` : ""} ${fc.candidate.direction} ${fc.candidate.size_hbar} p=${fc.p_beat_hold} p10/50/90 ${fc.p10_pct}/${fc.p50_pct}/${fc.p90_pct} limit ${lim.value}` };

    if (action === "trade") {
      const res = await ex.execute(rec.forecast.candidate.direction, rec.forecast.candidate.size_hbar);
      const eBody: ExecutionMsg = { v: LOG_VERSION, type: "execution", agent: rec.agent, forecastMessageId: fLogged.messageId, ...res };
      if (res.consensusTimestamp) check(cmpTs(res.consensusTimestamp, fLogged.consensusTimestamp) > 0, "swap reached consensus AFTER its forecast was logged");
      const eLogged = await submit(ex.operatorClient, ex.accountId, topicId, eBody);
      append(topicId, { logged: eLogged, body: eBody });
      entry.execution = eLogged;
    }
    out.push(entry);
  }
  return out;
}

// ---------- Scoring finished windows ----------

const END_MARGIN_S = 90; // wait for the mainnet end block to exist and be served

export async function scorePending(topicId: string, ex: Executor): Promise<Logged[]> {
  assertTopicAllowed(topicId);
  const store = loadStore(topicId);
  const scored = new Set(store.filter((m) => m.body.type === "score").map((m) => (m.body as ScoreMsg).forecastMessageId));
  const executions = new Map(store.filter((m) => m.body.type === "execution").map((m) => [(m.body as ExecutionMsg).forecastMessageId, m.body as ExecutionMsg]));
  const done: Logged[] = [];
  for (const m of store) {
    if (m.body.type !== "forecast" || scored.has(m.logged.messageId)) continue;
    const f = m.body;
    const start = tsToSeconds(m.logged.consensusTimestamp);
    if (Date.now() / 1000 < start + f.horizonMinutes * 60 + END_MARGIN_S) continue;
    const exec = executions.get(m.logged.messageId);
    check(f.action !== "trade" || exec !== undefined, "every trade has an execution message before scoring");
    const score = await scoreWindow({
      windowStartTs: start, horizonMinutes: f.horizonMinutes, forecast: f.forecast,
      swapExecuted: exec?.executed === true, promptVersion: f.promptVersion, model: f.model,
    });
    const body: ScoreMsg = { v: LOG_VERSION, type: "score", agent: f.agent, promptVersion: f.promptVersion, forecastMessageId: m.logged.messageId, forecastConsensusTimestamp: m.logged.consensusTimestamp, action: f.action, tier: f.tier, score };
    const logged = await submit(ex.operatorClient, ex.accountId, topicId, body);
    append(topicId, { logged, body });
    done.push(logged);
  }
  return done;
}

// ---------- CLI ----------

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (k: string) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined; };
  const ex = new Executor();
  try {
    const memo = arg("--create-topic");
    if (memo) {
      console.log(await createTopic(ex.operatorClient, ex.operatorKey, memo));
    } else {
      const topic = arg("--topic") ?? CONFIG.hcs.activeTopicId; // dev topic until step 8
      if (process.argv.includes("--round")) {
        for (const r of await runRound(topic, CONFIG.agents, realForecaster, ex)) {
          console.log(r.agent, r.failure ? `FAILED (logged ${r.failure.messageId})` : `forecast ${r.forecast!.consensusTimestamp}${r.execution ? `, execution ${r.execution.consensusTimestamp}` : ""}`);
          for (const l of [r.forecast, r.execution, r.failure]) if (l) await waitForMessage(l);
        }
      }
      if (process.argv.includes("--score")) {
        for (const l of await scorePending(topic, ex)) { await waitForMessage(l); console.log("scored, logged", l.consensusTimestamp); }
      }
    }
  } finally { ex.close(); }
}
