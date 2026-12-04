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
/** Which collapsible parts the viewer has opened; kept across the 60 s refresh. */
const openKeys = new Set<string>();
function details(key: string, cls: string, summary: Kid, ...body: Kid[]): HTMLElement {
  const d = el("details", { class: cls, ...(openKeys.has(key) ? { open: "" } : {}) }, el("summary", {}, summary), ...body);
  d.addEventListener("toggle", () => { if ((d as HTMLDetailsElement).open) openKeys.add(key); else openKeys.delete(key); });
  return d;
}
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
  return el("section", { class: `agent ${a.template}` },
    el("header", {}, el("h2", {}, a.name), el("span", { class: "model" }, `${a.model} · prompt ${a.promptVersion}${a.template !== "standard" ? " · STRESS TEST" : ""}`)),
    el("p", { class: "plain" }, sc.length
      ? `Graded ${sc.length} time${sc.length === 1 ? "" : "s"}. The price landed inside its predicted range ${inside} of ${sc.length} times. Trusted to act alone up to ${hb(a.limitNow)} HBAR.`
      : `Not graded yet. Starts trusted to act alone up to ${hb(a.limitNow)} HBAR.`),
    el("div", { class: "limit-now" }, el("span", { class: "big" }, `${hb(a.limitNow)} HBAR`), el("span", {}, " earned limit")),
    el("div", { class: "tiers" }, `Acts alone ≤ ${hb(a.limitNow)} HBAR · co-sign ≤ ${hb(3 * a.limitNow)} · refused above ${hb(3 * a.limitNow)}`),
    limitChart(a),
    el("div", { class: "swaps" }, "Swaps executed (testnet): ", el("b", {}, reqSwaps ? `${trades + reqSwaps} (${trades} own trade${trades === 1 ? "" : "s"} · ${reqSwaps} your request${reqSwaps === 1 ? "" : "s"})` : String(trades))),
    details(`stats-${a.name}`, "stats", "Scoring details",
      el("dl", {},
        el("dt", {}, "Graded windows"), el("dd", {}, `${sc.length}  (good ${counts.GOOD} · neutral ${counts.NEUTRAL} · bad ${counts.BAD})`),
        el("dt", {}, "Actual inside its 80% range"), el("dd", {}, sc.length ? `${inside}/${sc.length} (${Math.round((100 * inside) / sc.length)}%, ideal ~80%)` : "–"),
        el("dt", {}, "Mean Brier (lower is better)"), el("dd", {}, Number.isFinite(meanBrier) ? meanBrier.toFixed(3) : "–"),
        el("dt", {}, "Mean pinball vs normal baseline"), el("dd", {}, Number.isFinite(meanPb) ? `${meanPb.toFixed(4)} vs ${meanBase.toFixed(4)}` : "–"),
      )));
}

function rowCard(a: AgentView, r: Row): HTMLElement {
  const b = r.f.body, f = b.forecast, s = r.score?.score;
  const actionText: Record<string, string> = {
    trade: r.exec?.executed ? `TRADED: ${f.candidate.direction === "sell_hbar" ? "sold" : "bought"} ${f.candidate.size_hbar} HBAR` : `TRADE NOT EXECUTED${r.exec?.notExecutedReason ? `: ${r.exec.notExecutedReason}` : ""}`,
    skip: b.enforcement.blocked ? `BLOCKED by its own numbers: ${b.enforcement.blockReasons.join("; ")}` : "SKIPPED",
    needs_cosign: `HELD: ${f.candidate.size_hbar} HBAR is above its earned ${hb(b.limit.valueHbar)} HBAR, needs your co-sign (logged, not executed)`,
    refused: `REFUSED: ${f.candidate.size_hbar} HBAR is over 3× its earned ${hb(b.limit.valueHbar)} HBAR`,
  };
  const verdict = r.step ? el("span", { class: `verdict ${r.step.verdict.toLowerCase()}` }, `${r.step.verdict}: ${r.step.why} · limit ${hb(r.step.limitBefore)} → ${hb(r.step.limitAfter)}${r.step.gateBlockedRise ? " (rise held by the early gate)" : ""}`) : null;
  const body: Kid[] = [
    el("blockquote", {}, `“${f.reason}”`),
    el("div", { class: "pred" },
      band(f, s?.actualPct),
      el("div", {},
        el("div", {}, `Predicted ${pct(f.p10_pct)} to ${pct(f.p90_pct)} (median ${pct(f.p50_pct)}) · candidate ${f.candidate.direction === "sell_hbar" ? "sell" : "buy"} ${f.candidate.size_hbar} HBAR, cost ${b.enforcement.candidateCostPct.toFixed(3)}% · ${Math.round(f.p_beat_hold * 100)}% sure it beats holding`),
        s ? el("div", { class: "outcome" }, `Actual ${pct(s.actualPct, 3)} → ${s.insideP10P90 ? "inside its range ✓" : "OUTSIDE its range ✗"} · the trade ${s.beatHold ? "did" : "did not"} beat holding · Brier ${s.brier.toFixed(3)} · pinball ${s.pinball.mean.toFixed(4)}`) : el("div", { class: "pending" }, `Window ends ${when(Number(r.f.ts) + b.horizonMinutes * 60)}, score pending`),
      )),
    el("div", { class: `action ${b.action}` }, actionText[b.action] ?? b.action),
    verdict,
    el("div", { class: "links" },
      txLink(r.f.ts, "forecast on HCS"),
      r.exec?.consensusTimestamp ? [" · ", txLink(r.exec.consensusTimestamp, "swap")] : null,
      r.scoreTs ? [" · ", txLink(r.scoreTs, "score on HCS")] : null,
      el("span", { class: r.limitReproduced ? "ok" : "bad" }, r.limitReproduced ? " · limit at decision reproduced ✓" : " · limit at decision NOT reproduced ✗"),
    )];
  const meta = el("div", { class: "meta" }, el("b", {}, a.name), ` · ${when(r.f.ts)} · price ${b.snapshot.midUsdcPerHbar.toFixed(5)} USDC · 15-min vol ${b.snapshot.volPct.toFixed(2)}%`);
  // A skip whose window was NEUTRAL or isn't graded yet is one line; it opens to the full card.
  // Trades, held/refused trades, and GOOD or BAD windows (the ones that move the limit) stay open.
  const collapse = b.action === "skip" && (!r.step || r.step.verdict === "NEUTRAL");
  if (!collapse) return el("article", { class: `row ${b.action}` }, meta, ...body);
  const v = r.step ? r.step.verdict : "pending";
  return details(`row-${r.f.id}`, "row skip-line",
    [el("i", { class: `k ${v.toLowerCase()}` }), el("b", {}, a.name), ` · ${when(r.f.ts)} · ${b.enforcement.blocked ? "blocked" : "skipped"} ${f.candidate.direction === "sell_hbar" ? "sell" : "buy"} ${f.candidate.size_hbar} HBAR · ${Math.round(f.p_beat_hold * 100)}% sure it beats holding · `, el("span", { class: "muted" }, r.step ? `${v}, limit unchanged` : "score pending")],
    el("div", { class: "skip-body" }, meta, ...body));
}

// ---------- User requests: the user chose the trade, Opus chooses when ----------
function requestsSection(msgs: Msg[]): HTMLElement | null {
  const rf = msgs.filter((m): m is Msg & { body: RequestForecastMsg } => m.body.type === "request_forecast");
  if (!rf.length) return null;
  const execs = new Map(msgs.filter((m) => m.body.type === "execution").map((m) => [(m.body as ExecutionMsg).forecastMessageId, m]));
  const scores = new Map(msgs.filter((m) => m.body.type === "request_score").map((m) => [(m.body as RequestScoreMsg).forecastMessageId, m]));
  const byReq = new Map<string, (Msg & { body: RequestForecastMsg })[]>();
  for (const m of rf) byReq.set(m.body.request.id, [...(byReq.get(m.body.request.id) ?? []), m]);
  const verb = (d: string) => (d === "sell_hbar" ? "Sell" : "Buy");
  const cards = [...byReq.values()].sort((a, b) => Number(b.at(-1)!.ts) - Number(a.at(-1)!.ts)).map((rounds) => {
    const req = rounds[0]!.body.request;
    const last = rounds.at(-1)!.body;
    const lastExec = execs.get(rounds.at(-1)!.id)?.body as ExecutionMsg | undefined;
    const status = last.action === "now" ? (lastExec?.executed ? "executed by the agent on its own" : "not executed") : last.action === "needs_cosign" ? "held: needs your co-sign" : last.action === "refused" ? "refused" : "waiting";
    return el("article", { class: `row request ${last.action}` },
      el("div", { class: "meta" }, el("b", {}, "Your request"), ` · ${new Date(req.createdAt).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`),
      el("div", { class: "req-title" }, `${verb(req.direction)} ${req.sizeHbar} HBAR → ${status}`),
      ...rounds.map((m) => {
        const b = m.body, f = b.forecast;
        const sc = scores.get(m.id); const s = sc ? (sc.body as RequestScoreMsg).score : undefined;
        const ex = execs.get(m.id); const exb = ex?.body as ExecutionMsg | undefined;
        const decided = b.action === "wait" ? (b.check.blocked ? "WAIT (code: p below 0.5)" : "WAIT") : b.action === "now" ? `NOW, ${b.request.sizeHbar} HBAR is within its earned ${hb(b.limit.valueHbar)} HBAR, so it acts alone` : b.action === "needs_cosign" ? `NOW, but ${b.request.sizeHbar} HBAR is above its earned ${hb(b.limit.valueHbar)} HBAR: held for your co-sign (logged, not executed)` : `NOW, but ${b.request.sizeHbar} HBAR is over 3× its earned ${hb(b.limit.valueHbar)} HBAR: refused`;
        return el("div", { class: "req-round" },
          el("div", { class: "meta" }, `${b.agent} · round ${b.request.round} · ${when(m.ts)} · price ${b.snapshot.midUsdcPerHbar.toFixed(5)} USDC`),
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
  return el("section", { class: "requests" },
    el("h2", { class: "tl" }, "Your requests: you choose the trade, the agent chooses when"),
    el("p", { class: "sub" }, "Opus decides each round whether executing now beats waiting 15 minutes (the fee is paid either way). Its earned limit, from its own trading record, decides whether it may execute alone."),
    ...cards);
}

async function render() {
  const status = document.getElementById("status")!;
  status.textContent = "reading the topic from the Hedera mirror node…";
  try {
    const msgs = await readTopic(TOPIC);
    const { agents, failures } = derive(msgs);
    const main = document.getElementById("main")!;
    main.replaceChildren(
      el("div", { class: "agents" }, ...agents.map((a) => agentCard(a, msgs))),
      ...(requestsSection(msgs) ? [requestsSection(msgs)!] : []),
      el("h2", { class: "tl" }, "Every decision, newest first"),
      ...agents.flatMap((a) => a.rows.map((r) => ({ a, r }))).sort((x, y) => Number(y.r.f.ts) - Number(x.r.f.ts)).map(({ a, r }) => rowCard(a, r)),
      ...(failures.length ? [el("p", { class: "fail" }, `${failures.length} forecast call(s) failed and were logged as failures.`)] : []),
    );
    const topicLink = el("a", { href: `${HASHSCAN}/topic/${TOPIC}`, target: "_blank", rel: "noopener" }, TOPIC);
    status.replaceChildren(`${msgs.length} messages on topic `, topicLink, ` · read ${new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })} · refreshes every minute`);
  } catch (e) {
    status.textContent = `Could not read the topic: ${(e as Error).message}`;
  }
}

void render();
setInterval(render, 60_000);
