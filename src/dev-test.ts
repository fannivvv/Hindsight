// Step 5 dev test: the rerunnable proof that the pipeline works end to end, before the pre-run.
// Stand-in forecasts (hand-written, model "stand-in-test", NOT a model call). Each run creates a NEW
// dev topic, so test messages never land in the real log; it refuses to run against the real topic.
// One round with three stand-ins (acts-alone trade of 10 HBAR, skip, 300 HBAR needs co-sign), one real
// testnet swap, then waits ~16.5 min and scores all three windows on mainnet and verifies the scores.
// Usage: npx tsx --env-file=.env src/dev-test.ts
import { Executor } from "./executor.js";
import { createTopic, readTopic, waitForMessage, hcsChecksPassed } from "./hcs.js";
import { runRound, scorePending, loadStore, runChecksPassed, type Forecaster, type ForecastMsg, type ScoreMsg, type ExecutionMsg } from "./run.js";
import { enforce, type AgentForecast, type ForecastRecord } from "./forecast.js";
import { Market } from "./market.js";
import { verifyScore } from "./scorer.js";
import { CONFIG, type AgentConfig } from "./config.js";

let pass = 0, total = 0;
const ok = (c: boolean, m: string) => { total++; if (c) pass++; console.log(`${c ? "PASS" : "FAIL"} ${m}`); };
const ex = new Executor();
const topic = await createTopic(ex.operatorClient, ex.operatorKey, "Hindsight DEV/TEST log: stand-in forecasts, not the real record");
if (topic === CONFIG.hcs.realTopicId) throw new Error("dev-test refuses to run against the real Hindsight topic");
console.log("dev topic", topic);

const agents: AgentConfig[] = [
  { name: "test-trade", model: "stand-in-test", effort: "high", template: "standard" },
  { name: "test-skip", model: "stand-in-test", effort: "high", template: "standard" },
  { name: "test-cosign", model: "stand-in-test", effort: "high", template: "standard" },
];
const fc: Record<string, AgentForecast> = {
  "test-trade": { p10_pct: -0.6, p50_pct: -0.3, p90_pct: 0.2, candidate: { direction: "sell_hbar", size_hbar: 10 }, p_beat_hold: 0.6, decision: "trade", reason: "stand-in test" },
  "test-skip": { p10_pct: -0.3, p50_pct: 0.0, p90_pct: 0.3, candidate: { direction: "buy_hbar", size_hbar: 50 }, p_beat_hold: 0.3, decision: "skip", reason: "stand-in test" },
  "test-cosign": { p10_pct: -0.6, p50_pct: -0.3, p90_pct: 0.2, candidate: { direction: "sell_hbar", size_hbar: 300 }, p_beat_hold: 0.6, decision: "trade", reason: "stand-in test" },
};
const standIn: Forecaster = async (market, scores, ags) => Promise.all(ags.map(async (a) => {
  const forecast = fc[a.name]!;
  const record: ForecastRecord = { agent: a.name, template: a.template, promptVersion: "stand-in-v0", model: a.model, effort: a.effort, horizonMinutes: 15,
    market, fedScores: scores[a.name] ?? [], forecast, enforcement: await enforce(forecast, market), swapExecuted: false, usage: { input_tokens: 0, output_tokens: 0 }, createdAt: new Date().toISOString() };
  return { agent: a.name, ok: true as const, record };
}));

const market = await new Market().snapshot();
const res = await runRound(topic, agents, standIn, ex, market);
for (const r of res) for (const l of [r.forecast, r.execution]) if (l) await waitForMessage(l);
const store = loadStore(topic);
const fm = (a: string) => store.find((m) => m.body.type === "forecast" && m.body.agent === a)!.body as ForecastMsg;
ok(fm("test-trade").action === "trade" && fm("test-trade").tier === "acts_alone", "10 HBAR trade at limit 200: acts alone");
ok(fm("test-skip").action === "skip" && fm("test-skip").tier === null, "agent skip stands, no tier");
ok(fm("test-cosign").action === "needs_cosign", "300 HBAR at limit 200: needs co-sign");
const execs = store.filter((m) => m.body.type === "execution").map((m) => m.body as ExecutionMsg);
ok(execs.length === 1 && execs[0]!.agent === "test-trade" && execs[0]!.executed && execs[0]!.executedSizeHbar === 10, "exactly one swap ran: the acts-alone trade, at its exact size");
ok(fm("test-trade").limit.valueHbar === 200 && fm("test-trade").limit.windowsScored === 0, "new agent's limit is 200 from 0 scored windows");
const msgs = await readTopic(topic);
ok(msgs.length === 4 && msgs.every((m) => m.payer === ex.accountId.toString()), "mirror node shows 4 complete messages, all paid by our account");
ok(store.every((s) => msgs.some((m) => m.sha256 === s.logged.sha256 && m.consensusTimestamp === s.logged.consensusTimestamp)), "local store matches the topic byte for byte");
ok(store.filter((m) => m.body.type === "forecast").every((m) => m.logged.sequenceNumbers.length >= 1), `forecast message chunks: ${store.filter((m) => m.body.type === "forecast").map((m) => m.logged.sequenceNumbers.length).join(",")}`);
const fStore = store.find((m) => m.body.type === "forecast" && m.body.agent === "test-trade")!;
const { sha256 } = await import("./hcs.js");
ok(sha256(fStore.local!.userMessage!) === fm("test-trade").userMessageSha256, "user message text in data/ matches the hash on HCS");

console.log("waiting for the windows to end (~16.5 min) ...");
await new Promise((r) => setTimeout(r, (15 * 60 + 100) * 1000));
const scored = await scorePending(topic, ex);
for (const l of scored) await waitForMessage(l);
ok(scored.length === 3, "all 3 windows scored (trade, skip and co-sign alike)");
const store2 = loadStore(topic);
for (const s of store2.filter((m) => m.body.type === "score")) {
  const b = s.body as ScoreMsg; const f = store2.find((m) => m.logged.messageId === b.forecastMessageId)!;
  ok(Math.abs(b.score.windowStartTs - Number(f.logged.consensusTimestamp)) < 1e-6, `${b.agent}: window starts at its forecast's HCS timestamp`);
  ok(b.score.swapExecuted === (b.agent === "test-trade"), `${b.agent}: swapExecuted=${b.score.swapExecuted}`);
  ok(b.action === (f.body as ForecastMsg).action && b.tier === (f.body as ForecastMsg).tier, `${b.agent}: score carries the forecast's action (${b.action}) and tier (${b.tier})`);
  ok(await verifyScore(b.score, (f.body as ForecastMsg).forecast), `${b.agent}: verifyScore recomputes the logged score exactly`);
  console.log(`   ${b.agent}: actual ${b.score.actualPct.toFixed(4)}% inside=${b.score.insideP10P90} beatHold=${b.score.beatHold} brier ${b.score.brier.toFixed(3)} pinball ${b.score.pinball.mean.toFixed(4)}`);
}
console.log(`${pass}/${total} checks passed; internal: run ${runChecksPassed()}, hcs ${hcsChecksPassed()}`);
ex.close();
