// Each agent's public record, recomputed from the HCS topic (mirror node) with the same ladder code
// the agents run under. Shared by the ENS publisher (Node) and the ENS page (browser). No keys, no server.
import { CONFIG } from "../config.js";
import { replayLadder, type LadderWindow } from "../limit.js";

export const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
export const TOPIC = CONFIG.hcs.realTopicId;
export const ENS_NAMES: Record<string, string> = { opus: "hindsight-opus.eth", sonnet: "hindsight-sonnet.eth" };

interface M { consensus_timestamp: string; sequence_number: number; message: string; chunk_info: { initial_transaction_id: { account_id: string; transaction_valid_start: string }; number: number; total: number } | null }
interface Msg { id: string; ts: string; body: any }

export async function readTopic(topic = TOPIC): Promise<Msg[]> {
  const all: M[] = [];
  let next: string | null = `/topics/${topic}/messages?limit=100&order=asc`;
  while (next) {
    const r = await fetch(MIRROR + next.replace(/^\/api\/v1/, ""));
    if (!r.ok) throw new Error(`mirror node HTTP ${r.status}`);
    const d = (await r.json()) as { messages: M[]; links: { next: string | null } };
    all.push(...d.messages);
    next = d.links.next;
  }
  const groups = new Map<string, M[]>();
  for (const m of all) {
    const id = m.chunk_info ? `${m.chunk_info.initial_transaction_id.account_id}@${m.chunk_info.initial_transaction_id.transaction_valid_start}` : `seq-${m.sequence_number}`;
    groups.set(id, [...(groups.get(id) ?? []), m]);
  }
  const out: Msg[] = [];
  for (const [id, chunks] of groups) {
    chunks.sort((a, b) => (a.chunk_info?.number ?? 1) - (b.chunk_info?.number ?? 1));
    if (chunks.length !== (chunks[0]!.chunk_info?.total ?? 1)) continue;
    const bytes = chunks.flatMap((c) => Array.from(atob(c.message), (ch) => ch.charCodeAt(0)));
    try { out.push({ id, ts: chunks[chunks.length - 1]!.consensus_timestamp, body: JSON.parse(new TextDecoder().decode(new Uint8Array(bytes))) }); } catch { /* not a Hindsight message */ }
  }
  return out.sort((a, b) => Number(a.ts) - Number(b.ts));
}

export interface AgentRecord {
  agent: string; model: string; promptVersion: string;
  limitHbar: number; windowsGraded: number; insideRange: number; good: number; neutral: number; bad: number;
  swapsExecuted: number; lastScoreTs: string;
}

/** The standard (non-stress) agents' records, exactly as the timeline computes them. */
export function deriveRecords(msgs: Msg[]): AgentRecord[] {
  const forecasts = msgs.filter((m) => m.body.type === "forecast" && m.body.template === "standard");
  const scores = new Map(msgs.filter((m) => m.body.type === "score").map((m) => [m.body.forecastMessageId as string, m]));
  const execs = msgs.filter((m) => m.body.type === "execution" && m.body.executed);
  const out: AgentRecord[] = [];
  for (const agent of Object.keys(ENS_NAMES)) {
    const fs = forecasts.filter((f) => f.body.agent === agent);
    if (!fs.length) continue;
    const pv = fs.at(-1)!.body.promptVersion as string; // the current record (records are never mixed across prompt versions)
    const scored = fs.filter((f) => f.body.promptVersion === pv && scores.has(f.id))
      .map((f) => ({ f, s: scores.get(f.id)! }))
      .sort((a, b) => a.s.body.score.windowEndTargetTs - b.s.body.score.windowEndTargetTs);
    const wins: LadderWindow[] = scored.map(({ f, s }) => ({ windowEndTs: s.body.score.windowEndTargetTs, insideP10P90: s.body.score.insideP10P90, brier: s.body.score.brier, pinballMean: s.body.score.pinball.mean, actualPct: s.body.score.actualPct, volPct: f.body.snapshot.volPct }));
    const steps = replayLadder(wins);
    const count = (v: string) => steps.filter((x) => x.verdict === v).length;
    out.push({
      agent, model: fs.at(-1)!.body.model, promptVersion: pv,
      limitHbar: steps.length ? steps.at(-1)!.limitAfter : CONFIG.limit.start,
      windowsGraded: steps.length, insideRange: wins.filter((w) => w.insideP10P90).length,
      good: count("GOOD"), neutral: count("NEUTRAL"), bad: count("BAD"),
      swapsExecuted: execs.filter((e) => e.body.agent === agent).length,
      lastScoreTs: scored.length ? scored.map(({ s }) => s.ts).sort((a, b) => Number(a) - Number(b)).at(-1)! : "",
    });
  }
  return out;
}

const hb = (x: number) => String(Number(x.toFixed(2)));

/** The ENS text records for one agent. Every value comes from the HCS-derived record. */
export function textRecords(r: AgentRecord): Record<string, string> {
  return {
    description: `Hindsight AI trading agent (${r.model}). Its autonomy is earned from a public, graded record on Hedera: acts alone up to ${hb(r.limitHbar)} HBAR, needs co-sign up to ${hb(3 * r.limitHbar)}, refused above.`,
    url: "https://hindsight-lime-omega.vercel.app",
    "com.github": "fannivvv/hindsight",
    "hindsight.earned-limit-hbar": hb(r.limitHbar),
    "hindsight.tiers": `alone<=${hb(r.limitHbar)};cosign<=${hb(3 * r.limitHbar)};refused>${hb(3 * r.limitHbar)}`,
    "hindsight.windows-graded": String(r.windowsGraded),
    "hindsight.inside-range": `${r.insideRange}/${r.windowsGraded}`,
    "hindsight.verdicts": `good=${r.good};neutral=${r.neutral};bad=${r.bad}`,
    "hindsight.swaps-executed": String(r.swapsExecuted),
    "hindsight.model": r.model,
    "hindsight.prompt-version": r.promptVersion,
    "hindsight.hcs-topic": `hedera-testnet:${TOPIC}`,
    "hindsight.last-score": r.lastScoreTs,
  };
}
