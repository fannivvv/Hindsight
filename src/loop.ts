// Step 8: the pre-run. Runs a round every horizon (15 min) and scores each window once it has ended.
//
// One process, one thing at a time (so the local store is written by one writer):
//   - every 60 s: score every window that has ended (+ margin), and log the score
//   - when a round is due: run it (snapshot -> forecasts -> limit -> HCS -> swap if acts alone)
// Scoring is checked every minute, so a score is usually logged ~2 min after its window ends and is
// fed back to the agent at its next round.
//
// Restartable: everything lives in data/records/<topic>.jsonl and on the topic. After a restart,
// windows that ended while it was down are scored on resume; rounds that were missed are simply
// missing from the record (nothing is back-filled or invented).
// Errors in one round or one scoring pass are logged and the loop carries on.
//
// Usage (keeps the Mac awake while it runs; the display may sleep):
//   caffeinate -is npx tsx --env-file=.env src/loop.ts [--topic <id>] [--rounds N]
//   add --stress to run the overconfident stress-test agent(s) instead, on the stress topic (never the real one)

import { appendFileSync, mkdirSync } from "node:fs";
import { CONFIG } from "./config.js";
import { Executor } from "./executor.js";
import { realForecaster, runRound, scorePending, assertTopicAllowed } from "./run.js";
import { runRequests, scoreRequests } from "./request.js";
import { Market } from "./market.js";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined; };
const stress = process.argv.includes("--stress");
const agents = stress ? CONFIG.stressAgents : CONFIG.agents;
const topic = arg("--topic") ?? (stress ? CONFIG.hcs.stressTopicId : CONFIG.hcs.activeTopicId);
if (stress && topic === CONFIG.hcs.realTopicId) throw new Error("stress-test agents never run on the real topic");
if (!stress && topic === CONFIG.hcs.stressTopicId) throw new Error("the real agents don't run on the stress-test topic");
const maxRounds = arg("--rounds") ? Number(arg("--rounds")) : Infinity;
const ROUND_MS = CONFIG.horizonMinutes * 60_000;
const TICK_MS = 60_000;

mkdirSync("data", { recursive: true });
const log = (msg: string) => {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  appendFileSync(`data/loop-${topic}.log`, line + "\n");
};

assertTopicAllowed(topic);
const ex = new Executor();
let stopping = false;
process.on("SIGINT", () => { stopping = true; log("stop requested (Ctrl-C): finishing the current step, then exiting"); });

log(`loop start: topic ${topic}, agents ${agents.map((a) => `${a.name}=${a.model}`).join(", ")}, round every ${CONFIG.horizonMinutes} min${Number.isFinite(maxRounds) ? `, ${maxRounds} rounds` : ""}`);
let rounds = 0; // rounds that completed; a round that failed outright (e.g. network down) doesn't count towards --rounds
let attempts = 0;
let nextRoundAt = Date.now();
while (!stopping) {
  try {
    for (const l of await scorePending(topic, ex)) log(`score logged ${l.consensusTimestamp} (${l.messageId})`);
    if (!stress) for (const l of await scoreRequests(topic, ex)) log(`request score logged ${l.consensusTimestamp} (${l.messageId})`);
  } catch (e) { log(`SCORING ERROR: ${(e as Error).message}`); }

  if (!stopping && rounds < maxRounds && Date.now() >= nextRoundAt) {
    nextRoundAt += ROUND_MS;
    if (nextRoundAt < Date.now()) nextRoundAt = Date.now() + ROUND_MS; // after a long stall, don't burst
    attempts++;
    try {
      const market = await new Market().snapshot(); // one snapshot per round, shared by agents and requests
      const results = await runRound(topic, agents, realForecaster, ex, market);
      rounds++;
      for (const r of results) {
        log(`round ${rounds} ${r.agent}: ${r.failure ? `FORECAST FAILED (logged ${r.failure.messageId})` : `${r.summary} | forecast ${r.forecast!.consensusTimestamp}${r.execution ? `, execution ${r.execution.consensusTimestamp}` : ""}`}`);
      }
      // User requests (Opus decides now or wait), on the same snapshot. Never on the stress topic.
      if (!stress) for (const line of await runRequests(topic, ex, market)) log(line);
    } catch (e) { log(`ROUND ATTEMPT ${attempts} ERROR (not counted): ${(e as Error).message}`); }
  }
  if (rounds >= maxRounds && Date.now() > nextRoundAt + (CONFIG.horizonMinutes * 60 + 200) * 1000) break; // last window scored
  await new Promise((r) => setTimeout(r, TICK_MS));
}
log("loop stopped");
ex.close();
