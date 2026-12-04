// Hindsight timeline (step 10). Runs in the browser, reads the PUBLIC HCS topic straight from the
// Hedera mirror node: no server, no keys. The earned limits are recomputed here with the SAME ladder
// code as the backend (src/limit.ts, bundled), and checked against the limit each forecast logged.
//
// Build: npm run ui  (bundles to ui/app.js; open ui/index.html, optionally ?topic=0.0.x)

import { CONFIG } from "../src/config.js";
import { replayLadder, baselinePinball, type LadderWindow, type LadderStep } from "../src/limit.js";

const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
const HASHSCAN = "https://hashscan.io/testnet";
const params = new URLSearchParams(location.search);
const TOPIC = params.get("topic") ?? CONFIG.hcs.realTopicId;

// ---------- Types of the logged messages (mirrors src/run.ts, v1) ----------
interface Forecast { p10_pct: number; p50_pct: number; p90_pct: number; candidate: { direction: "sell_hbar" | "buy_hbar"; size_hbar: number }; p_beat_hold: number; decision: "trade" | "skip"; reason: string }
interface ForecastMsg {
  type: "forecast"; agent: string; template: string; promptVersion: string; model: string; horizonMinutes: number;
  snapshot: { block: number; midUsdcPerHbar: number; volPct: number };
  forecast: Forecast; enforcement: { candidateCostPct: number; blocked: boolean; blockReasons: string[]; finalAction: string };
  limit: { valueHbar: number; windowsScored: number; scoresLoggedBefore: string | null };
  tier: string | null; action: "trade" | "skip" | "needs_cosign" | "refused";
}
interface ExecutionMsg { type: "execution"; agent: string; forecastMessageId: string; requestId?: string; executed: boolean; executedSizeHbar: number; chosenSizeHbar: number; notExecutedReason?: string; txId?: string; consensusTimestamp?: string; usdcDeltaRaw?: string; hbarDeltaTinybar?: string }
interface ScoreMsg {
  type: "score"; agent: string; promptVersion: string; forecastMessageId: string; action?: string; tier?: string | null;
  score: { windowStartTs: number; windowEndTargetTs: number; actualPct: number; insideP10P90: boolean; beatHold: boolean; brier: number; pinball: { mean: number }; start: { block: number; mid: number }; end: { block: number; mid: number }; swapExecuted: boolean };
}
interface FailureMsg { type: "forecast_failed"; agent: string; error: string }
interface RequestForecastMsg {
  type: "request_forecast"; agent: string; promptVersion: string; model: string; horizonMinutes: number;
  request: { id: string; direction: "sell_hbar" | "buy_hbar"; sizeHbar: number; createdAt: string; round: number };
  snapshot: { midUsdcPerHbar: number; volPct: number };
  forecast: Forecast; check: { pNowBeatsWait: number; blocked: boolean; agentSays: "now" | "wait" };
  limit: { valueHbar: number; windowsScored: number; fromRecord: string };
  tier: string | null; action: "now" | "wait" | "needs_cosign" | "refused";
}
interface RequestScoreMsg { type: "request_score"; forecastMessageId: string; requestId: string; score: { actualPct: number; insideP10P90: boolean; nowBeatsWait: boolean; pNowBeatsWait: number; brier: number; pinball: { mean: number } } }
type Body = ForecastMsg | ExecutionMsg | ScoreMsg | FailureMsg | RequestForecastMsg | RequestScoreMsg;
interface Msg { id: string; ts: string; seqs: number[]; body: Body }

// ---------- Read + reassemble the topic ----------
async function readTopic(topic: string): Promise<Msg[]> {
  type M = { consensus_timestamp: string; sequence_number: number; message: string; chunk_info: { initial_transaction_id: { account_id: string; transaction_valid_start: string }; number: number; total: number } | null };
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
    const text = new TextDecoder().decode(new Uint8Array(bytes));
    try {
      out.push({ id, ts: chunks[chunks.length - 1]!.consensus_timestamp, seqs: chunks.map((c) => c.sequence_number), body: JSON.parse(text) as Body });
    } catch { /* not a Hindsight message */ }
  }
  return out.sort((a, b) => Number(a.ts) - Number(b.ts));
}

// ---------- Derive each agent's record ----------
interface Row { f: Msg & { body: ForecastMsg }; exec?: ExecutionMsg; score?: ScoreMsg; scoreTs?: string; step?: LadderStep; limitReproduced: boolean }
interface AgentView { name: string; model: string; promptVersion: string; template: string; rows: Row[]; steps: LadderStep[]; limitNow: number }

function derive(msgs: Msg[]): { agents: AgentView[]; failures: (Msg & { body: FailureMsg })[] } {
  const forecasts = msgs.filter((m): m is Msg & { body: ForecastMsg } => m.body.type === "forecast");
  const execs = new Map(msgs.filter((m) => m.body.type === "execution").map((m) => [(m.body as ExecutionMsg).forecastMessageId, m.body as ExecutionMsg]));
  const scores = new Map(msgs.filter((m) => m.body.type === "score").map((m) => [(m.body as ScoreMsg).forecastMessageId, m]));
  const keys = [...new Set(forecasts.map((f) => `${f.body.agent}|${f.body.promptVersion}`))];
  const agents: AgentView[] = keys.map((k) => {
    const [name, pv] = k.split("|") as [string, string];
    const fs = forecasts.filter((f) => f.body.agent === name && f.body.promptVersion === pv);
    const rows: Row[] = fs.map((f) => { const s = scores.get(f.id); return { f, exec: execs.get(f.id), score: s?.body as ScoreMsg | undefined, scoreTs: s?.ts, limitReproduced: false }; });
    const ladderWin = (r: Row): LadderWindow => ({ windowEndTs: r.score!.score.windowEndTargetTs, insideP10P90: r.score!.score.insideP10P90, brier: r.score!.score.brier, pinballMean: r.score!.score.pinball.mean, actualPct: r.score!.score.actualPct, volPct: r.f.body.snapshot.volPct });
    const scored = rows.filter((r) => r.score).sort((a, b) => a.score!.score.windowEndTargetTs - b.score!.score.windowEndTargetTs);
    const steps = replayLadder(scored.map(ladderWin));
    scored.forEach((r, i) => { r.step = steps[i]; });
    // Recompute each forecast's limit from the scores logged BEFORE it, and compare with what it logged.
    for (const r of rows) {
      const before = scored.filter((x) => Number(x.scoreTs) < Number(r.f.ts));
      const lim = before.length ? replayLadder(before.map(ladderWin)).at(-1)!.limitAfter : CONFIG.limit.start;
      r.limitReproduced = Math.abs(lim - r.f.body.limit.valueHbar) < 1e-9 && before.length === r.f.body.limit.windowsScored;
    }
    return { name, model: fs[0]!.body.model, promptVersion: pv, template: fs[0]!.body.template, rows, steps, limitNow: steps.length ? steps.at(-1)!.limitAfter : CONFIG.limit.start };
  });
  const order = (a: AgentView) => (a.template === "standard" ? 0 : 1);
  agents.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
  return { agents, failures: msgs.filter((m): m is Msg & { body: FailureMsg } => m.body.type === "forecast_failed") };
}

// ---------- Rendering ----------
type Kid = Node | string | null | undefined | Kid[];
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: Kid[]) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  const add = (c: Kid) => { if (Array.isArray(c)) c.forEach(add); else if (c !== null && c !== undefined) e.append(c); };
  kids.forEach(add);
  return e;
};
const pct = (x: number, d = 2) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}%`;
const when = (ts: string | number) => new Date(Number(ts) * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
const txLink = (ts: string, label: string) => el("a", { href: `${HASHSCAN}/transaction/${ts}`, target: "_blank", rel: "noopener" }, label);
/** An HBAR amount as logged: up to 2 decimals, no trailing zeros (156.25, 125, 468.75). */
const hb = (x: number) => String(Number(x.toFixed(2)));
/** Open/closed state of every collapsible part, kept across the 60 s refresh and tab switches. */
const openState = new Map<string, boolean>();
function details(key: string, cls: string, summary: Kid, body: Kid, defaultOpen = false): HTMLElement {
  const isOpen = openState.get(key) ?? defaultOpen;
  const d = el("details", { class: cls, ...(isOpen ? { open: "" } : {}) }, el("summary", {}, summary), body);
  d.addEventListener("toggle", () => openState.set(key, (d as HTMLDetailsElement).open));
  return d;
}
const AVATAR: Record<string, string> = { opus: "#2f5bd3", sonnet: "#e0703a" };
const avatar = (name: string) => el("span", { class: "avatar", style: `background:${AVATAR[name] ?? "#7b8794"}` }, name.slice(0, 1).toUpperCase());
const cap = (x: string) => x.slice(0, 1).toUpperCase() + x.slice(1);
const chip = (cls: string, text: string) => el("span", { class: `chip ${cls}` }, text);
const SVGNS = "http://www.w3.org/2000/svg";
const svg = (tag: string, attrs: Record<string, string | number>) => { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v)); return e; };

function limitChart(a: AgentView): HTMLElement {
  const W = 340, H = 150, L = 34, R = 50, T = 10, B = 22;
  const pts = [CONFIG.limit.start, ...a.steps.map((s) => s.limitAfter)];
  const max = CONFIG.maxTradeHbar, min = 0;
  const x = (i: number) => L + (i * (W - L - R)) / Math.max(1, pts.length - 1);
  const y = (v: number) => H - B - ((v - min) * (H - T - B)) / (max - min);
  const text = (tx: number, ty: number, str: string, cls: string, anchor = "start") => { const t = svg("text", { x: tx, y: ty, class: cls, "text-anchor": anchor }); t.textContent = str; return t; };
  const s = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img", "aria-label": `${a.name} earned limit over ${a.steps.length} scored windows, now ${hb(a.limitNow)} HBAR` }) as SVGSVGElement;
  for (const v of [0, CONFIG.limit.start, max]) {
    s.append(svg("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), class: v === CONFIG.limit.start ? "start" : "grid" }));
    s.append(text(L - 5, y(v) + 3.5, String(v), "axis", "end"));
  }
  s.append(text(W - R - 2, y(CONFIG.limit.start) - 4, "start", "axis", "end"));
  s.append(svg("polyline", { points: pts.map((v, i) => `${x(i)},${y(v)}`).join(" "), class: "limit" }));
  a.steps.forEach((st, i) => s.append(svg("circle", { cx: x(i + 1), cy: y(st.limitAfter), r: 4, class: `dot ${st.verdict.toLowerCase()}` })));
  const last = pts.length - 1;
  s.append(text(x(last) + 7, y(pts[last]!) + 4, `${hb(pts[last]!)}`, "now"));
  s.append(text(L, H - 5, `${a.steps.length} graded windows →`, "axis"));
  const key = (cls: string, label: string) => el("span", { class: "key" }, el("i", { class: `k ${cls}` }), label);
  return el("figure", { class: "chartbox" },
    el("figcaption", {}, "Earned limit (HBAR) after each graded window"), s,
    el("div", { class: "legend" }, key("good", "GOOD: rises ×1.25"), key("neutral", "NEUTRAL: unchanged"), key("bad", "BAD: halves")));
}

function band(f: Forecast, actual?: number): SVGSVGElement {
  const W = 300, H = 34;
  const span = Math.max(Math.abs(f.p10_pct), Math.abs(f.p90_pct), Math.abs(actual ?? 0), 0.2) * 1.25;
  const x = (v: number) => W / 2 + (v / span) * (W / 2 - 6);
  const s = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "band", role: "img", "aria-label": `predicted ${pct(f.p10_pct)} to ${pct(f.p90_pct)}${actual !== undefined ? `, actual ${pct(actual)}` : ""}` }) as SVGSVGElement;
  s.append(svg("line", { x1: x(0), x2: x(0), y1: 4, y2: H - 4, class: "zero" }));
  s.append(svg("rect", { x: x(f.p10_pct), y: 11, width: Math.max(2, x(f.p90_pct) - x(f.p10_pct)), height: 12, rx: 3, class: "range" }));
  s.append(svg("line", { x1: x(f.p50_pct), x2: x(f.p50_pct), y1: 9, y2: 25, class: "median" }));
  if (actual !== undefined) s.append(svg("circle", { cx: x(actual), cy: 17, r: 5, class: "actual" }));
  return s;
}

function agentCard(a: AgentView, msgs: Msg[]): HTMLElement {
  const sc = a.rows.filter((r) => r.score);
  const inside = sc.filter((r) => r.score!.score.insideP10P90).length;
  const meanBrier = sc.length ? sc.reduce((t, r) => t + r.score!.score.brier, 0) / sc.length : NaN;
  const meanPb = sc.length ? sc.reduce((t, r) => t + r.score!.score.pinball.mean, 0) / sc.length : NaN;
  const meanBase = sc.length ? sc.reduce((t, r) => t + baselinePinball(r.score!.score.actualPct, r.f.body.snapshot.volPct), 0) / sc.length : NaN;
  const trades = a.rows.filter((r) => r.exec?.executed).length;
  const reqSwaps = msgs.filter((m) => m.body.type === "execution" && m.body.requestId && m.body.executed && m.body.agent === a.name).length;
  const counts = { GOOD: 0, NEUTRAL: 0, BAD: 0 };
  for (const s of a.steps) counts[s.verdict]++;
  const stat = (label: string, value: string, sub?: string) => el("div", { class: "mini" }, el("div", { class: "mini-label" }, label), el("div", { class: "mini-value" }, value), sub ? el("div", { class: "mini-sub" }, sub) : null);
  return el("section", { class: `card agent ${a.template}` },
    el("div", { class: "agent-head" },
      avatar(a.name),
      el("div", { class: "agent-id" }, el("h2", {}, cap(a.name)), el("div", { class: "model" }, `${a.model} · prompt ${a.promptVersion}${a.template !== "standard" ? " · STRESS TEST" : ""}`)),
      el("div", { class: "agent-limit" }, el("div", { class: "big" }, `${hb(a.limitNow)}`, el("span", { class: "unit" }, " HBAR")), el("div", { class: "mini-label" }, "earned limit"))),
    el("p", { class: "plain" }, sc.length
      ? `Graded ${sc.length} time${sc.length === 1 ? "" : "s"}. The price landed inside its predicted range ${inside} of ${sc.length} times. Trusted to act alone up to ${hb(a.limitNow)} HBAR.`
      : `Not graded yet. Starts trusted to act alone up to ${hb(a.limitNow)} HBAR.`),
    el("div", { class: "tierchips" },
      chip("good", `Acts alone ≤ ${hb(a.limitNow)}`), chip("neutral", `Co-sign ≤ ${hb(3 * a.limitNow)}`), chip("bad", `Refused above ${hb(3 * a.limitNow)}`)),
    el("div", { class: "minis" },
      stat("Graded", String(sc.length), `${counts.GOOD} good · ${counts.BAD} bad`),
      stat("In range", sc.length ? `${inside}/${sc.length}` : "–", "ideal ~80%"),
      stat("Swaps", String(trades + reqSwaps), reqSwaps ? `${trades} own · ${reqSwaps} your request` : "testnet")),
    limitChart(a),
    details(`stats-${a.name}`, "stats", "Scoring details",
      el("dl", {},
        el("dt", {}, "Graded windows"), el("dd", {}, `${sc.length}  (good ${counts.GOOD} · neutral ${counts.NEUTRAL} · bad ${counts.BAD})`),
        el("dt", {}, "Actual inside its 80% range"), el("dd", {}, sc.length ? `${inside}/${sc.length} (${Math.round((100 * inside) / sc.length)}%, ideal ~80%)` : "–"),
        el("dt", {}, "Mean Brier (lower is better)"), el("dd", {}, Number.isFinite(meanBrier) ? meanBrier.toFixed(3) : "–"),
        el("dt", {}, "Mean pinball vs normal baseline"), el("dd", {}, Number.isFinite(meanPb) ? `${meanPb.toFixed(4)} vs ${meanBase.toFixed(4)}` : "–"),
        el("dt", {}, "Swaps executed (testnet)"), el("dd", {}, `${trades + reqSwaps} (${trades} own trade${trades === 1 ? "" : "s"} · ${reqSwaps} your request${reqSwaps === 1 ? "" : "s"})`),
      )));
}

function rowCard(a: AgentView, r: Row): HTMLElement {
  const b = r.f.body, f = b.forecast, s = r.score?.score;
  const dir = f.candidate.direction === "sell_hbar" ? "sell" : "buy";
  const actionText: Record<string, string> = {
    trade: r.exec?.executed ? `TRADED: ${dir === "sell" ? "sold" : "bought"} ${f.candidate.size_hbar} HBAR` : `TRADE NOT EXECUTED${r.exec?.notExecutedReason ? `: ${r.exec.notExecutedReason}` : ""}`,
    skip: b.enforcement.blocked ? `BLOCKED by its own numbers: ${b.enforcement.blockReasons.join("; ")}` : "SKIPPED",
    needs_cosign: `HELD: ${f.candidate.size_hbar} HBAR is above its earned ${hb(b.limit.valueHbar)} HBAR, needs your co-sign (logged, not executed)`,
    refused: `REFUSED: ${f.candidate.size_hbar} HBAR is over 3× its earned ${hb(b.limit.valueHbar)} HBAR`,
  };
  const title: Record<string, string> = {
    trade: r.exec?.executed ? `${dir === "sell" ? "Sold" : "Bought"} ${f.candidate.size_hbar} HBAR` : `Trade ${dir} ${f.candidate.size_hbar} HBAR, not executed`,
    skip: `${b.enforcement.blocked ? "Blocked" : "Skipped"} · ${dir} ${f.candidate.size_hbar} HBAR`,
    needs_cosign: `Held for co-sign · ${dir} ${f.candidate.size_hbar} HBAR`,
    refused: `Refused · ${dir} ${f.candidate.size_hbar} HBAR`,
  };
  const v = r.step?.verdict;
  const right = v
    ? chip(v.toLowerCase(), v === "NEUTRAL" ? "NEUTRAL" : `${v} · limit ${hb(r.step!.limitBefore)} → ${hb(r.step!.limitAfter)}`)
    : chip("pending", "score pending");
  const summary = [
    avatar(a.name),
    el("span", { class: "row-main" }, el("span", { class: "row-title" }, title[b.action] ?? b.action), el("span", { class: "row-sub" }, `${cap(a.name)} · ${when(r.f.ts)} · ${Math.round(f.p_beat_hold * 100)}% sure it beats holding`)),
    right,
  ];
  const body = el("div", { class: "row-body" },
    el("div", { class: "meta" }, `Price ${b.snapshot.midUsdcPerHbar.toFixed(5)} USDC · 15-min vol ${b.snapshot.volPct.toFixed(2)}%`),
    el("blockquote", {}, `“${f.reason}”`),
    el("div", { class: "pred" },
      band(f, s?.actualPct),
      el("div", {},
        el("div", {}, `Predicted ${pct(f.p10_pct)} to ${pct(f.p90_pct)} (median ${pct(f.p50_pct)}) · candidate ${dir} ${f.candidate.size_hbar} HBAR, cost ${b.enforcement.candidateCostPct.toFixed(3)}% · ${Math.round(f.p_beat_hold * 100)}% sure it beats holding`),
        s ? el("div", { class: "outcome" }, `Actual ${pct(s.actualPct, 3)} → ${s.insideP10P90 ? "inside its range ✓" : "OUTSIDE its range ✗"} · the trade ${s.beatHold ? "did" : "did not"} beat holding · Brier ${s.brier.toFixed(3)} · pinball ${s.pinball.mean.toFixed(4)}`) : el("div", { class: "pending" }, `Window ends ${when(Number(r.f.ts) + b.horizonMinutes * 60)}, score pending`),
      )),
    el("div", { class: `action ${b.action}` }, actionText[b.action] ?? b.action),
    r.step ? el("div", { class: "why" }, `${r.step.verdict}: ${r.step.why} · limit ${hb(r.step.limitBefore)} → ${hb(r.step.limitAfter)}${r.step.gateBlockedRise ? " (rise held by the early gate)" : ""}`) : null,
    el("div", { class: "links" },
      txLink(r.f.ts, "forecast on HCS"),
      r.exec?.consensusTimestamp ? [" · ", txLink(r.exec.consensusTimestamp, "swap")] : null,
      r.scoreTs ? [" · ", txLink(r.scoreTs, "score on HCS")] : null,
      el("span", { class: r.limitReproduced ? "ok" : "bad" }, r.limitReproduced ? " · limit at decision reproduced ✓" : " · limit at decision NOT reproduced ✗"),
    ));
  // Ordinary skips (NEUTRAL or not graded yet) start closed; trades, held/refused trades and
  // GOOD or BAD windows (the ones that move the limit) start open. Every row can be opened or closed.
  const startOpen = !(b.action === "skip" && (!v || v === "NEUTRAL"));
  return details(`row-${r.f.id}`, `row ${b.action} v-${v ? v.toLowerCase() : "pending"}`, summary, body, startOpen);
}

// ---------- User requests: the user chose the trade, Opus chooses when ----------
function requestsSection(msgs: Msg[]): HTMLElement[] {
  const rf = msgs.filter((m): m is Msg & { body: RequestForecastMsg } => m.body.type === "request_forecast");
  const execs = new Map(msgs.filter((m) => m.body.type === "execution").map((m) => [(m.body as ExecutionMsg).forecastMessageId, m]));
  const scores = new Map(msgs.filter((m) => m.body.type === "request_score").map((m) => [(m.body as RequestScoreMsg).forecastMessageId, m]));
  const byReq = new Map<string, (Msg & { body: RequestForecastMsg })[]>();
  for (const m of rf) byReq.set(m.body.request.id, [...(byReq.get(m.body.request.id) ?? []), m]);
  const verb = (d: string) => (d === "sell_hbar" ? "Sell" : "Buy");
  return [...byReq.values()].sort((a, b) => Number(b.at(-1)!.ts) - Number(a.at(-1)!.ts)).map((rounds) => {
    const req = rounds[0]!.body.request;
    const last = rounds.at(-1)!.body;
    const lastExec = execs.get(rounds.at(-1)!.id)?.body as ExecutionMsg | undefined;
    const [statusCls, status] = last.action === "now" ? (lastExec?.executed ? ["good", "Executed by the agent on its own"] : ["bad", "Not executed"]) : last.action === "needs_cosign" ? ["neutral", "Held: needs your co-sign"] : last.action === "refused" ? ["bad", "Refused"] : ["pending", "Waiting for a better moment"];
    return el("article", { class: `card request ${last.action}` },
      el("div", { class: "req-head" },
        el("span", { class: "req-icon" }, req.direction === "sell_hbar" ? "↓" : "↑"),
        el("div", { class: "row-main" }, el("span", { class: "req-title" }, `${verb(req.direction)} ${req.sizeHbar} HBAR`), el("span", { class: "row-sub" }, `Your request · ${new Date(req.createdAt).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`)),
        chip(statusCls!, status!)),
      ...rounds.map((m) => {
        const b = m.body, f = b.forecast;
        const sc = scores.get(m.id); const s = sc ? (sc.body as RequestScoreMsg).score : undefined;
        const ex = execs.get(m.id); const exb = ex?.body as ExecutionMsg | undefined;
        const decided = b.action === "wait" ? (b.check.blocked ? "WAIT (code: p below 0.5)" : "WAIT") : b.action === "now" ? `NOW, ${b.request.sizeHbar} HBAR is within its earned ${hb(b.limit.valueHbar)} HBAR, so it acts alone` : b.action === "needs_cosign" ? `NOW, but ${b.request.sizeHbar} HBAR is above its earned ${hb(b.limit.valueHbar)} HBAR: held for your co-sign (logged, not executed)` : `NOW, but ${b.request.sizeHbar} HBAR is over 3× its earned ${hb(b.limit.valueHbar)} HBAR: refused`;
        return el("div", { class: "req-round" },
          el("div", { class: "meta" }, `${cap(b.agent)} · round ${b.request.round} · ${when(m.ts)} · price ${b.snapshot.midUsdcPerHbar.toFixed(5)} USDC`),
          el("blockquote", {}, `“${f.reason}”`),
          el("div", { class: "pred" }, band(f, s?.actualPct),
            el("div", {},
              el("div", {}, `${Math.round(f.p_beat_hold * 100)}% sure executing now beats waiting 15 min · predicted ${pct(f.p10_pct)} to ${pct(f.p90_pct)}`),
              s ? el("div", { class: "outcome" }, `Actual ${pct(s.actualPct, 3)} → now ${s.nowBeatsWait ? "did" : "did not"} beat waiting · Brier ${s.brier.toFixed(3)}`) : el("div", { class: "pending" }, `Window ends ${when(Number(m.ts) + b.horizonMinutes * 60)}, score pending`))),
          el("div", { class: `action ${b.action === "now" ? "trade" : b.action}` }, decided),
          el("div", { class: "links" }, txLink(m.ts, "decision on HCS"),
            exb?.consensusTimestamp ? [" · ", txLink(exb.consensusTimestamp, exb.executed ? `swap: sold ${exb.executedSizeHbar} HBAR` : "swap")] : null,
            sc ? [" · ", txLink(sc.ts, "score on HCS")] : null,
            ` · limit from ${b.limit.fromRecord}`));
      }));
  });
}

// ---------- Page: hero tiles + tabs ----------
type Tab = "agents" | "requests" | "decisions";
const TABS: Tab[] = ["agents", "requests", "decisions"];
const currentTab = (): Tab => { const h = location.hash.slice(1) as Tab; return TABS.includes(h) ? h : "agents"; };
let cache: Msg[] | null = null;

function heroTiles(agents: AgentView[], msgs: Msg[]): HTMLElement[] {
  const std = agents.filter((a) => a.template === "standard");
  const top = Math.max(...std.map((a) => a.limitNow));
  const tiles = std.map((a) => el("div", { class: `tile${a.limitNow === top && std.length > 1 ? " lead" : ""}` },
    el("div", { class: "tile-label" }, `${cap(a.name)} · trusted to act alone`),
    el("div", { class: "tile-value" }, `${hb(a.limitNow)} HBAR`)));
  const graded = std.map((a) => a.steps.length);
  const allSame = graded.every((g) => g === graded[0]);
  tiles.push(el("div", { class: "tile" },
    el("div", { class: "tile-label" }, allSame && std.length > 1 ? "Graded windows, per agent" : "Graded windows"),
    el("div", { class: "tile-value" }, allSame && std.length > 1 ? `${graded[0]} each` : std.map((a) => `${cap(a.name)} ${a.steps.length}`).join(" · "))));
  const swaps = msgs.filter((m) => m.body.type === "execution" && (m.body as ExecutionMsg).executed).length;
  tiles.push(el("div", { class: "tile" }, el("div", { class: "tile-label" }, "Swaps executed (testnet)"), el("div", { class: "tile-value" }, String(swaps))));
  return tiles;
}

function draw() {
  if (!cache) return;
  const msgs = cache;
  const { agents, failures } = derive(msgs);
  const tab = currentTab();
  const reqs = requestsSection(msgs);
  const rows = agents.flatMap((a) => a.rows.map((r) => ({ a, r }))).sort((x, y) => Number(y.r.f.ts) - Number(x.r.f.ts));
  document.getElementById("tiles")!.replaceChildren(...heroTiles(agents, msgs));
  const label: Record<Tab, string> = { agents: "Agents", requests: `Your requests (${reqs.length})`, decisions: `Every decision (${rows.length})` };
  document.getElementById("tabs")!.replaceChildren(...TABS.map((t) => el("a", { href: `#${t}`, class: `tab${t === tab ? " on" : ""}` }, label[t])));
  const panel: Record<Tab, () => Kid[]> = {
    agents: () => [el("div", { class: "agents" }, ...agents.map((a) => agentCard(a, msgs)))],
    requests: () => [el("p", { class: "panel-intro" }, "You choose the trade; the agent chooses when. Each round Opus decides whether executing now beats waiting 15 minutes (the fee is paid either way). Its earned limit, from its own trading record, decides whether it may execute alone."),
      ...(reqs.length ? reqs : [el("p", { class: "muted" }, "No requests yet.")])],
    decisions: () => [el("p", { class: "panel-intro" }, "Every forecast, newest first. Ordinary skips are folded to one line; open any row to see the agent's reason, its predicted range and the grade."),
      el("div", { class: "rows" }, ...rows.map(({ a, r }) => rowCard(a, r))),
      ...(failures.length ? [el("p", { class: "fail" }, `${failures.length} forecast call(s) failed and were logged as failures.`)] : [])],
  };
  document.getElementById("main")!.replaceChildren(...panel[tab]().flat() as Node[]);
}

async function render() {
  const status = document.getElementById("status")!;
  if (!cache) status.textContent = "reading the topic from the Hedera mirror node…";
  try {
    cache = await readTopic(TOPIC);
    draw();
    const topicLink = el("a", { href: `${HASHSCAN}/topic/${TOPIC}`, target: "_blank", rel: "noopener" }, TOPIC);
    status.replaceChildren(el("i", { class: "live-dot" }), `Live · ${cache.length} messages on topic `, topicLink, ` · read ${new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })}`);
  } catch (e) {
    status.textContent = `Could not read the topic: ${(e as Error).message}`;
  }
}

window.addEventListener("hashchange", draw);
void render();
setInterval(render, 60_000);
