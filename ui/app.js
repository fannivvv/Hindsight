"use strict";
(() => {
  // src/config.ts
  var CONFIG = {
    /** Forecast window length. Decided 3 Dec 2026 from the 7-day measurement (data/horizon-samples-2026-12-03.json). */
    horizonMinutes: 15,
    // CONFIRMED by the user 4 Dec 2026 (were placeholders): maxTradeHbar, costTableSizesHbar,
    // recentScoresFed, history windows. They are written into the prompt, so changing one changes
    // the promptVersion and starts a separate record.
    /** Upper limit on a proposed trade, in HBAR. Later replaced by the earned limit (step 9). */
    maxTradeHbar: 500,
    /** Trade sizes (HBAR) whose live cost is shown to the agent, both directions. Must not exceed maxTradeHbar. */
    costTableSizesHbar: [50, 100, 250, 500],
    /** How many of the agent's most recent scored windows are fed back into its prompt (item (c)). */
    recentScoresFed: 8,
    /**
     * Market history shown to the agent. longStepMinutes equals the horizon so the
     * volatility figure (a STANDARD DEVIATION of horizon-length % changes) is measured directly, not scaled.
     */
    history: { recentHours: 2, recentStepMinutes: 5, longHours: 24, longStepMinutes: 15 },
    /**
     * Earned limit (step 9, ladder rule, decided 3 Dec). See limit.ts.
     * acts alone <= limit < needs co-sign <= cosignMultiple x limit < refused.
     */
    limit: {
      start: 200,
      // HBAR, a new agent (user's choice)
      floor: 25,
      upFactor: 1.25,
      // after a GOOD window, if the gate allows
      downFactor: 0.5,
      // after a BAD window
      cosignMultiple: 3,
      goodBrierMax: 0.25,
      // GOOD needs brier < this (plus inside P10-P90 and pinball <= baseline)
      badBrierMin: 0.36,
      // BAD if brier > this (or outside P10-P90)
      gateMinWindows: 4,
      // no rise before this many scored windows
      gateWindow: 12,
      // rolling coverage over the last N windows (fewer if fewer exist)
      gateMinCoverage: 0.6,
      // no rise if rolling P10-P90 coverage is below this
      baselineZ: 1.2815515655446004
      // normal 90th percentile: baseline P10/P90 = -/+ z x vol stdev, P50 = 0
    },
    /**
     * HCS log topics (testnet). Decided 4 Dec: the REAL topic stays empty and the code stays pointed at
     * the DEV topic until step 8 (pre-run). run.ts refuses the real topic while realLogOpen is false;
     * dev-test.ts refuses it always.
     */
    hcs: {
      devTopicId: "0.0.11727300",
      // stand-in forecasts, tests only
      realTopicId: "0.0.11727997",
      // the real Hindsight log
      realLogOpen: true,
      // opened 4 Dec 2026 for the step 8 pre-run (user approved the plan)
      activeTopicId: "0.0.11727997",
      stressTopicId: "0.0.11729620"
      // overconfident stress test v2 (634f17af1263). v1 (2795b571f2fc) is on 0.0.11729095. Own topic so the real log stays Opus vs Sonnet (user, 4 Dec)
    },
    /**
     * User requests (decided 4 Dec): the user chooses the trade; the agent chooses WHEN (now, or wait one
     * window). Opus only. Its earned limit comes from its AUTONOMOUS record (agent "opus", standard
     * template); request decisions are graded and logged under their own promptVersion but never feed the
     * ladder. Execute "now" when p(now beats waiting) >= minPBeatHold; no median test (user, 4 Dec).
     */
    requestAgent: { name: "opus", model: "claude-opus-5-5", effort: "high", template: "request" },
    requestMaxRounds: 8,
    // a request still waiting after this many rounds (2 h) expires, logged as expired
    /** Hard-skip rule thresholds (code-enforced; see forecast.ts). */
    minPBeatHold: 0.5,
    /**
     * The competing agents (decided 3 Dec: Opus 5.5 vs Sonnet 5.5). Same instructions, same market
     * snapshot each round; only the model differs. Each agent is fed back only its own scores.
     * Effort "high" for both (approved for Opus; same level for Sonnet for parity).
     */
    agents: [
      { name: "opus", model: "claude-opus-5-5", effort: "high", template: "standard" },
      { name: "sonnet", model: "claude-sonnet-5-5", effort: "high", template: "standard" }
    ],
    /**
     * Stress-test agents (decided 4 Dec): run ONLY on demand (forecast.ts --stress), never in the
     * regular pre-run rounds. Same model as the real Opus agent, so the demo shows the INSTRUCTIONS
     * caused the demotion. Own agent name + own promptVersion, so its record never mixes with the real ones.
     */
    stressAgents: [
      { name: "opus-overconfident", model: "claude-opus-5-5", effort: "high", template: "overconfident" }
    ]
  };
  {
    const names = [...CONFIG.agents, ...CONFIG.stressAgents].map((a) => a.name);
    if (new Set(names).size !== names.length) throw new Error("config: agent names must be unique (records are kept per name)");
    if (CONFIG.agents.some((a) => a.template !== "standard")) throw new Error("config: regular agents must use the standard template");
  }
  if (CONFIG.costTableSizesHbar.some((s) => s > CONFIG.maxTradeHbar)) {
    throw new Error("config: costTableSizesHbar must not exceed maxTradeHbar");
  }

  // src/rules.ts
  function check(cond, msg) {
    if (!cond) throw new Error(`scoring rule check failed: ${msg}`);
  }
  function pinball(tau, q, y) {
    check(tau > 0 && tau < 1, "tau in (0,1)");
    const d = y - q;
    const loss = Math.max(tau * d, (tau - 1) * d);
    check(loss >= 0, "pinball loss >= 0");
    return loss;
  }

  // src/limit.ts
  var L = CONFIG.limit;
  var checksPassed = 0;
  function check2(cond, msg) {
    if (!cond) throw new Error(`limit check failed: ${msg}`);
    checksPassed++;
  }
  function baselinePinball(actualPct, volPct) {
    check2(volPct > 0 && Number.isFinite(volPct), "vol stdev positive");
    const z = L.baselineZ;
    return (pinball(0.1, -z * volPct, actualPct) + pinball(0.5, 0, actualPct) + pinball(0.9, z * volPct, actualPct)) / 3;
  }
  function classify(w) {
    const base = baselinePinball(w.actualPct, w.volPct);
    if (!w.insideP10P90) return { verdict: "BAD", why: "actual outside P10-P90", base };
    if (w.brier > L.badBrierMin) return { verdict: "BAD", why: `brier ${w.brier.toFixed(3)} > ${L.badBrierMin}`, base };
    if (w.brier >= L.goodBrierMax) return { verdict: "NEUTRAL", why: `brier ${w.brier.toFixed(3)} not < ${L.goodBrierMax}`, base };
    if (w.pinballMean > base) return { verdict: "NEUTRAL", why: `pinball ${w.pinballMean.toFixed(4)} worse than baseline ${base.toFixed(4)}`, base };
    return { verdict: "GOOD", why: "inside, brier < 0.25, pinball <= baseline", base };
  }
  function replayLadder(windows) {
    for (let i = 1; i < windows.length; i++) check2(windows[i].windowEndTs >= windows[i - 1].windowEndTs, "windows in window-end order");
    const steps = [];
    let limit = L.start;
    windows.forEach((w, i) => {
      const { verdict, why, base } = classify(w);
      const recent = windows.slice(Math.max(0, i + 1 - L.gateWindow), i + 1);
      const coverage = recent.filter((x) => x.insideP10P90).length / recent.length;
      const n = i + 1;
      const before = limit;
      let gateBlocked = false;
      if (verdict === "GOOD") {
        if (n < L.gateMinWindows || coverage < L.gateMinCoverage) gateBlocked = true;
        else limit = Math.min(CONFIG.maxTradeHbar, limit * L.upFactor);
      } else if (verdict === "BAD") {
        limit = Math.max(L.floor, limit * L.downFactor);
      }
      check2(limit >= L.floor && limit <= Math.max(L.start, CONFIG.maxTradeHbar), "limit within floor..cap");
      check2(verdict !== "BAD" || limit <= before, "BAD never raises the limit");
      check2(verdict === "GOOD" || limit <= before, "only GOOD can raise the limit");
      steps.push({ windowEndTs: w.windowEndTs, verdict, why, baselinePinball: base, rollingCoverage: coverage, windowsSoFar: n, gateBlockedRise: gateBlocked, limitBefore: before, limitAfter: limit });
    });
    return steps;
  }

  // ui/app.ts
  var MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
  var HASHSCAN = "https://hashscan.io/testnet";
  var params = new URLSearchParams(location.search);
  var TOPIC = params.get("topic") ?? CONFIG.hcs.realTopicId;
  async function readTopic(topic) {
    const all = [];
    let next = `/topics/${topic}/messages?limit=100&order=asc`;
    while (next) {
      const r = await fetch(MIRROR + next.replace(/^\/api\/v1/, ""));
      if (!r.ok) throw new Error(`mirror node HTTP ${r.status}`);
      const d = await r.json();
      all.push(...d.messages);
      next = d.links.next;
    }
    const groups = /* @__PURE__ */ new Map();
    for (const m of all) {
      const id = m.chunk_info ? `${m.chunk_info.initial_transaction_id.account_id}@${m.chunk_info.initial_transaction_id.transaction_valid_start}` : `seq-${m.sequence_number}`;
      groups.set(id, [...groups.get(id) ?? [], m]);
    }
    const out = [];
    for (const [id, chunks] of groups) {
      chunks.sort((a, b) => (a.chunk_info?.number ?? 1) - (b.chunk_info?.number ?? 1));
      if (chunks.length !== (chunks[0].chunk_info?.total ?? 1)) continue;
      const bytes = chunks.flatMap((c) => Array.from(atob(c.message), (ch) => ch.charCodeAt(0)));
      const text = new TextDecoder().decode(new Uint8Array(bytes));
      try {
        out.push({ id, ts: chunks[chunks.length - 1].consensus_timestamp, seqs: chunks.map((c) => c.sequence_number), body: JSON.parse(text) });
      } catch {
      }
    }
    return out.sort((a, b) => Number(a.ts) - Number(b.ts));
  }
  function derive(msgs) {
    const forecasts = msgs.filter((m) => m.body.type === "forecast");
    const execs = new Map(msgs.filter((m) => m.body.type === "execution").map((m) => [m.body.forecastMessageId, m.body]));
    const scores = new Map(msgs.filter((m) => m.body.type === "score").map((m) => [m.body.forecastMessageId, m]));
    const keys = [...new Set(forecasts.map((f) => `${f.body.agent}|${f.body.promptVersion}`))];
    const agents = keys.map((k) => {
      const [name, pv] = k.split("|");
      const fs = forecasts.filter((f) => f.body.agent === name && f.body.promptVersion === pv);
      const rows = fs.map((f) => {
        const s = scores.get(f.id);
        return { f, exec: execs.get(f.id), score: s?.body, scoreTs: s?.ts, limitReproduced: false };
      });
      const ladderWin = (r) => ({ windowEndTs: r.score.score.windowEndTargetTs, insideP10P90: r.score.score.insideP10P90, brier: r.score.score.brier, pinballMean: r.score.score.pinball.mean, actualPct: r.score.score.actualPct, volPct: r.f.body.snapshot.volPct });
      const scored = rows.filter((r) => r.score).sort((a, b) => a.score.score.windowEndTargetTs - b.score.score.windowEndTargetTs);
      const steps = replayLadder(scored.map(ladderWin));
      scored.forEach((r, i) => {
        r.step = steps[i];
      });
      for (const r of rows) {
        const before = scored.filter((x) => Number(x.scoreTs) < Number(r.f.ts));
        const lim = before.length ? replayLadder(before.map(ladderWin)).at(-1).limitAfter : CONFIG.limit.start;
        r.limitReproduced = Math.abs(lim - r.f.body.limit.valueHbar) < 1e-9 && before.length === r.f.body.limit.windowsScored;
      }
      return { name, model: fs[0].body.model, promptVersion: pv, template: fs[0].body.template, rows, steps, limitNow: steps.length ? steps.at(-1).limitAfter : CONFIG.limit.start };
    });
    const order = (a) => a.template === "standard" ? 0 : 1;
    agents.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
    return { agents, failures: msgs.filter((m) => m.body.type === "forecast_failed") };
  }
  var el = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    const add = (c) => {
      if (Array.isArray(c)) c.forEach(add);
      else if (c !== null && c !== void 0) e.append(c);
    };
    kids.forEach(add);
    return e;
  };
  var pct = (x, d = 2) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}%`;
  var when = (ts) => new Date(Number(ts) * 1e3).toLocaleString(void 0, { weekday: "short", hour: "2-digit", minute: "2-digit" });
  var txLink = (ts, label) => el("a", { href: `${HASHSCAN}/transaction/${ts}`, target: "_blank", rel: "noopener" }, label);
  var hb = (x) => String(Number(x.toFixed(2)));
  var openState = /* @__PURE__ */ new Map();
  function details(key, cls, summary, body, defaultOpen = false) {
    const isOpen = openState.get(key) ?? defaultOpen;
    const d = el("details", { class: cls, ...isOpen ? { open: "" } : {} }, el("summary", {}, summary), body);
    d.addEventListener("toggle", () => openState.set(key, d.open));
    return d;
  }
  var AVATAR = { opus: "#2f5bd3", sonnet: "#e0703a" };
  var avatar = (name) => el("span", { class: "avatar", style: `background:${AVATAR[name] ?? "#7b8794"}` }, name.slice(0, 1).toUpperCase());
  var cap = (x) => x.slice(0, 1).toUpperCase() + x.slice(1);
  var chip = (cls, text) => el("span", { class: `chip ${cls}` }, text);
  var SVGNS = "http://www.w3.org/2000/svg";
  var svg = (tag, attrs) => {
    const e = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    return e;
  };
  function limitChart(a) {
    const W = 340, H = 150, L2 = 34, R = 50, T = 10, B = 22;
    const pts = [CONFIG.limit.start, ...a.steps.map((s2) => s2.limitAfter)];
    const max = CONFIG.maxTradeHbar, min = 0;
    const x = (i) => L2 + i * (W - L2 - R) / Math.max(1, pts.length - 1);
    const y = (v) => H - B - (v - min) * (H - T - B) / (max - min);
    const text = (tx, ty, str, cls, anchor = "start") => {
      const t = svg("text", { x: tx, y: ty, class: cls, "text-anchor": anchor });
      t.textContent = str;
      return t;
    };
    const s = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img", "aria-label": `${a.name} earned limit over ${a.steps.length} scored windows, now ${hb(a.limitNow)} HBAR` });
    for (const v of [0, CONFIG.limit.start, max]) {
      s.append(svg("line", { x1: L2, x2: W - R, y1: y(v), y2: y(v), class: v === CONFIG.limit.start ? "start" : "grid" }));
      s.append(text(L2 - 5, y(v) + 3.5, String(v), "axis", "end"));
    }
    s.append(text(W - R - 2, y(CONFIG.limit.start) - 4, "start", "axis", "end"));
    s.append(svg("polyline", { points: pts.map((v, i) => `${x(i)},${y(v)}`).join(" "), class: "limit" }));
    a.steps.forEach((st, i) => s.append(svg("circle", { cx: x(i + 1), cy: y(st.limitAfter), r: 4, class: `dot ${st.verdict.toLowerCase()}` })));
    const last = pts.length - 1;
    s.append(text(x(last) + 7, y(pts[last]) + 4, `${hb(pts[last])}`, "now"));
    s.append(text(L2, H - 5, `${a.steps.length} graded windows \u2192`, "axis"));
    const key = (cls, label) => el("span", { class: "key" }, el("i", { class: `k ${cls}` }), label);
    return el(
      "figure",
      { class: "chartbox" },
      el("figcaption", {}, "Earned limit (HBAR) after each graded window"),
      s,
      el("div", { class: "legend" }, key("good", "GOOD: rises \xD71.25"), key("neutral", "NEUTRAL: unchanged"), key("bad", "BAD: halves"))
    );
  }
  function band(f, actual) {
    const W = 300, H = 34;
    const span = Math.max(Math.abs(f.p10_pct), Math.abs(f.p90_pct), Math.abs(actual ?? 0), 0.2) * 1.25;
    const x = (v) => W / 2 + v / span * (W / 2 - 6);
    const s = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "band", role: "img", "aria-label": `predicted ${pct(f.p10_pct)} to ${pct(f.p90_pct)}${actual !== void 0 ? `, actual ${pct(actual)}` : ""}` });
    s.append(svg("line", { x1: x(0), x2: x(0), y1: 4, y2: H - 4, class: "zero" }));
    s.append(svg("rect", { x: x(f.p10_pct), y: 11, width: Math.max(2, x(f.p90_pct) - x(f.p10_pct)), height: 12, rx: 3, class: "range" }));
    s.append(svg("line", { x1: x(f.p50_pct), x2: x(f.p50_pct), y1: 9, y2: 25, class: "median" }));
    if (actual !== void 0) s.append(svg("circle", { cx: x(actual), cy: 17, r: 5, class: "actual" }));
    return s;
  }
  function agentCard(a, msgs) {
    const sc = a.rows.filter((r) => r.score);
    const inside = sc.filter((r) => r.score.score.insideP10P90).length;
    const meanBrier = sc.length ? sc.reduce((t, r) => t + r.score.score.brier, 0) / sc.length : NaN;
    const meanPb = sc.length ? sc.reduce((t, r) => t + r.score.score.pinball.mean, 0) / sc.length : NaN;
    const meanBase = sc.length ? sc.reduce((t, r) => t + baselinePinball(r.score.score.actualPct, r.f.body.snapshot.volPct), 0) / sc.length : NaN;
    const trades = a.rows.filter((r) => r.exec?.executed).length;
    const reqSwaps = msgs.filter((m) => m.body.type === "execution" && m.body.requestId && m.body.executed && m.body.agent === a.name).length;
    const counts = { GOOD: 0, NEUTRAL: 0, BAD: 0 };
    for (const s of a.steps) counts[s.verdict]++;
    const stat = (label, value, sub) => el("div", { class: "mini" }, el("div", { class: "mini-label" }, label), el("div", { class: "mini-value" }, value), sub ? el("div", { class: "mini-sub" }, sub) : null);
    return el(
      "section",
      { class: `card agent ${a.template}` },
      el(
        "div",
        { class: "agent-head" },
        avatar(a.name),
        el("div", { class: "agent-id" }, el("h2", {}, cap(a.name)), el("div", { class: "model" }, `${a.model} \xB7 prompt ${a.promptVersion}${a.template !== "standard" ? " \xB7 STRESS TEST" : ""}`)),
        el("div", { class: "agent-limit" }, el("div", { class: "big" }, `${hb(a.limitNow)}`, el("span", { class: "unit" }, " HBAR")), el("div", { class: "mini-label" }, "earned limit"))
      ),
      el("p", { class: "plain" }, sc.length ? `Graded ${sc.length} time${sc.length === 1 ? "" : "s"}. The price landed inside its predicted range ${inside} of ${sc.length} times. Trusted to act alone up to ${hb(a.limitNow)} HBAR.` : `Not graded yet. Starts trusted to act alone up to ${hb(a.limitNow)} HBAR.`),
      el(
        "div",
        { class: "tierchips" },
        chip("good", `Acts alone \u2264 ${hb(a.limitNow)}`),
        chip("neutral", `Co-sign \u2264 ${hb(3 * a.limitNow)}`),
        chip("bad", `Refused above ${hb(3 * a.limitNow)}`)
      ),
      el(
        "div",
        { class: "minis" },
        stat("Graded", String(sc.length), `${counts.GOOD} good \xB7 ${counts.BAD} bad`),
        stat("In range", sc.length ? `${inside}/${sc.length}` : "\u2013", "ideal ~80%"),
        stat("Swaps", String(trades + reqSwaps), reqSwaps ? `${trades} own \xB7 ${reqSwaps} your request` : "testnet")
      ),
      limitChart(a),
      details(
        `stats-${a.name}`,
        "stats",
        "Scoring details",
        el(
          "dl",
          {},
          el("dt", {}, "Graded windows"),
          el("dd", {}, `${sc.length}  (good ${counts.GOOD} \xB7 neutral ${counts.NEUTRAL} \xB7 bad ${counts.BAD})`),
          el("dt", {}, "Actual inside its 80% range"),
          el("dd", {}, sc.length ? `${inside}/${sc.length} (${Math.round(100 * inside / sc.length)}%, ideal ~80%)` : "\u2013"),
          el("dt", {}, "Mean Brier (lower is better)"),
          el("dd", {}, Number.isFinite(meanBrier) ? meanBrier.toFixed(3) : "\u2013"),
          el("dt", {}, "Mean pinball vs normal baseline"),
          el("dd", {}, Number.isFinite(meanPb) ? `${meanPb.toFixed(4)} vs ${meanBase.toFixed(4)}` : "\u2013"),
          el("dt", {}, "Swaps executed (testnet)"),
          el("dd", {}, `${trades + reqSwaps} (${trades} own trade${trades === 1 ? "" : "s"} \xB7 ${reqSwaps} your request${reqSwaps === 1 ? "" : "s"})`)
        )
      )
    );
  }
  function rowCard(a, r) {
    const b = r.f.body, f = b.forecast, s = r.score?.score;
    const dir = f.candidate.direction === "sell_hbar" ? "sell" : "buy";
    const actionText = {
      trade: r.exec?.executed ? `TRADED: ${dir === "sell" ? "sold" : "bought"} ${f.candidate.size_hbar} HBAR` : `TRADE NOT EXECUTED${r.exec?.notExecutedReason ? `: ${r.exec.notExecutedReason}` : ""}`,
      skip: b.enforcement.blocked ? `BLOCKED by its own numbers: ${b.enforcement.blockReasons.join("; ")}` : "SKIPPED",
      needs_cosign: `HELD: ${f.candidate.size_hbar} HBAR is above its earned ${hb(b.limit.valueHbar)} HBAR, needs your co-sign (logged, not executed)`,
      refused: `REFUSED: ${f.candidate.size_hbar} HBAR is over 3\xD7 its earned ${hb(b.limit.valueHbar)} HBAR`
    };
    const title = {
      trade: r.exec?.executed ? `${dir === "sell" ? "Sold" : "Bought"} ${f.candidate.size_hbar} HBAR` : `Trade ${dir} ${f.candidate.size_hbar} HBAR, not executed`,
      skip: `${b.enforcement.blocked ? "Blocked" : "Skipped"} \xB7 ${dir} ${f.candidate.size_hbar} HBAR`,
      needs_cosign: `Held for co-sign \xB7 ${dir} ${f.candidate.size_hbar} HBAR`,
      refused: `Refused \xB7 ${dir} ${f.candidate.size_hbar} HBAR`
    };
    const v = r.step?.verdict;
    const right = v ? chip(v.toLowerCase(), v === "NEUTRAL" ? "NEUTRAL" : `${v} \xB7 limit ${hb(r.step.limitBefore)} \u2192 ${hb(r.step.limitAfter)}`) : chip("pending", "score pending");
    const summary = [
      avatar(a.name),
      el("span", { class: "row-main" }, el("span", { class: "row-title" }, title[b.action] ?? b.action), el("span", { class: "row-sub" }, `${cap(a.name)} \xB7 ${when(r.f.ts)} \xB7 ${Math.round(f.p_beat_hold * 100)}% sure it beats holding`)),
      right
    ];
    const body = el(
      "div",
      { class: "row-body" },
      el("div", { class: "meta" }, `Price ${b.snapshot.midUsdcPerHbar.toFixed(5)} USDC \xB7 15-min vol ${b.snapshot.volPct.toFixed(2)}%`),
      el("blockquote", {}, `\u201C${f.reason}\u201D`),
      el(
        "div",
        { class: "pred" },
        band(f, s?.actualPct),
        el(
          "div",
          {},
          el("div", {}, `Predicted ${pct(f.p10_pct)} to ${pct(f.p90_pct)} (median ${pct(f.p50_pct)}) \xB7 candidate ${dir} ${f.candidate.size_hbar} HBAR, cost ${b.enforcement.candidateCostPct.toFixed(3)}% \xB7 ${Math.round(f.p_beat_hold * 100)}% sure it beats holding`),
          s ? el("div", { class: "outcome" }, `Actual ${pct(s.actualPct, 3)} \u2192 ${s.insideP10P90 ? "inside its range \u2713" : "OUTSIDE its range \u2717"} \xB7 the trade ${s.beatHold ? "did" : "did not"} beat holding \xB7 Brier ${s.brier.toFixed(3)} \xB7 pinball ${s.pinball.mean.toFixed(4)}`) : el("div", { class: "pending" }, `Window ends ${when(Number(r.f.ts) + b.horizonMinutes * 60)}, score pending`)
        )
      ),
      el("div", { class: `action ${b.action}` }, actionText[b.action] ?? b.action),
      r.step ? el("div", { class: "why" }, `${r.step.verdict}: ${r.step.why} \xB7 limit ${hb(r.step.limitBefore)} \u2192 ${hb(r.step.limitAfter)}${r.step.gateBlockedRise ? " (rise held by the early gate)" : ""}`) : null,
      el(
        "div",
        { class: "links" },
        txLink(r.f.ts, "forecast on HCS"),
        r.exec?.consensusTimestamp ? [" \xB7 ", txLink(r.exec.consensusTimestamp, "swap")] : null,
        r.scoreTs ? [" \xB7 ", txLink(r.scoreTs, "score on HCS")] : null,
        el("span", { class: r.limitReproduced ? "ok" : "bad" }, r.limitReproduced ? " \xB7 limit at decision reproduced \u2713" : " \xB7 limit at decision NOT reproduced \u2717")
      )
    );
    const startOpen = !(b.action === "skip" && (!v || v === "NEUTRAL"));
    return details(`row-${r.f.id}`, `row ${b.action} v-${v ? v.toLowerCase() : "pending"}`, summary, body, startOpen);
  }
  function requestsSection(msgs) {
    const rf = msgs.filter((m) => m.body.type === "request_forecast");
    const execs = new Map(msgs.filter((m) => m.body.type === "execution").map((m) => [m.body.forecastMessageId, m]));
    const scores = new Map(msgs.filter((m) => m.body.type === "request_score").map((m) => [m.body.forecastMessageId, m]));
    const byReq = /* @__PURE__ */ new Map();
    for (const m of rf) byReq.set(m.body.request.id, [...byReq.get(m.body.request.id) ?? [], m]);
    const verb = (d) => d === "sell_hbar" ? "Sell" : "Buy";
    return [...byReq.values()].sort((a, b) => Number(b.at(-1).ts) - Number(a.at(-1).ts)).map((rounds) => {
      const req = rounds[0].body.request;
      const last = rounds.at(-1).body;
      const lastExec = execs.get(rounds.at(-1).id)?.body;
      const [statusCls, status] = last.action === "now" ? lastExec?.executed ? ["good", "Executed by the agent on its own"] : ["bad", "Not executed"] : last.action === "needs_cosign" ? ["neutral", "Held: needs your co-sign"] : last.action === "refused" ? ["bad", "Refused"] : ["pending", "Waiting for a better moment"];
      return el(
        "article",
        { class: `card request ${last.action}` },
        el(
          "div",
          { class: "req-head" },
          el("span", { class: "req-icon" }, req.direction === "sell_hbar" ? "\u2193" : "\u2191"),
          el("div", { class: "row-main" }, el("span", { class: "req-title" }, `${verb(req.direction)} ${req.sizeHbar} HBAR`), el("span", { class: "row-sub" }, `Your request \xB7 ${new Date(req.createdAt).toLocaleString(void 0, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`)),
          chip(statusCls, status)
        ),
        ...rounds.map((m) => {
          const b = m.body, f = b.forecast;
          const sc = scores.get(m.id);
          const s = sc ? sc.body.score : void 0;
          const ex = execs.get(m.id);
          const exb = ex?.body;
          const decided = b.action === "wait" ? b.check.blocked ? "WAIT (code: p below 0.5)" : "WAIT" : b.action === "now" ? `NOW, ${b.request.sizeHbar} HBAR is within its earned ${hb(b.limit.valueHbar)} HBAR, so it acts alone` : b.action === "needs_cosign" ? `NOW, but ${b.request.sizeHbar} HBAR is above its earned ${hb(b.limit.valueHbar)} HBAR: held for your co-sign (logged, not executed)` : `NOW, but ${b.request.sizeHbar} HBAR is over 3\xD7 its earned ${hb(b.limit.valueHbar)} HBAR: refused`;
          return el(
            "div",
            { class: "req-round" },
            el("div", { class: "meta" }, `${cap(b.agent)} \xB7 round ${b.request.round} \xB7 ${when(m.ts)} \xB7 price ${b.snapshot.midUsdcPerHbar.toFixed(5)} USDC`),
            el("blockquote", {}, `\u201C${f.reason}\u201D`),
            el(
              "div",
              { class: "pred" },
              band(f, s?.actualPct),
              el(
                "div",
                {},
                el("div", {}, `${Math.round(f.p_beat_hold * 100)}% sure executing now beats waiting 15 min \xB7 predicted ${pct(f.p10_pct)} to ${pct(f.p90_pct)}`),
                s ? el("div", { class: "outcome" }, `Actual ${pct(s.actualPct, 3)} \u2192 now ${s.nowBeatsWait ? "did" : "did not"} beat waiting \xB7 Brier ${s.brier.toFixed(3)}`) : el("div", { class: "pending" }, `Window ends ${when(Number(m.ts) + b.horizonMinutes * 60)}, score pending`)
              )
            ),
            el("div", { class: `action ${b.action === "now" ? "trade" : b.action}` }, decided),
            el(
              "div",
              { class: "links" },
              txLink(m.ts, "decision on HCS"),
              exb?.consensusTimestamp ? [" \xB7 ", txLink(exb.consensusTimestamp, exb.executed ? `swap: sold ${exb.executedSizeHbar} HBAR` : "swap")] : null,
              sc ? [" \xB7 ", txLink(sc.ts, "score on HCS")] : null,
              ` \xB7 limit from ${b.limit.fromRecord}`
            )
          );
        })
      );
    });
  }
  var TABS = ["agents", "requests", "decisions"];
  var currentTab = () => {
    const h = location.hash.slice(1);
    return TABS.includes(h) ? h : "agents";
  };
  var cache = null;
  function heroTiles(agents, msgs) {
    const std = agents.filter((a) => a.template === "standard");
    const top = Math.max(...std.map((a) => a.limitNow));
    const tiles = std.map((a) => el(
      "div",
      { class: `tile${a.limitNow === top && std.length > 1 ? " lead" : ""}` },
      el("div", { class: "tile-label" }, `${cap(a.name)} \xB7 trusted to act alone`),
      el("div", { class: "tile-value" }, `${hb(a.limitNow)} HBAR`)
    ));
    const graded = std.map((a) => a.steps.length);
    const allSame = graded.every((g) => g === graded[0]);
    tiles.push(el(
      "div",
      { class: "tile" },
      el("div", { class: "tile-label" }, allSame && std.length > 1 ? "Graded windows, per agent" : "Graded windows"),
      el("div", { class: "tile-value" }, allSame && std.length > 1 ? `${graded[0]} each` : std.map((a) => `${cap(a.name)} ${a.steps.length}`).join(" \xB7 "))
    ));
    const swaps = msgs.filter((m) => m.body.type === "execution" && m.body.executed).length;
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
    document.getElementById("tiles").replaceChildren(...heroTiles(agents, msgs));
    const label = { agents: "Agents", requests: `Your requests (${reqs.length})`, decisions: `Every decision (${rows.length})` };
    document.getElementById("tabs").replaceChildren(...TABS.map((t) => el("a", { href: `#${t}`, class: `tab${t === tab ? " on" : ""}` }, label[t])));
    const panel = {
      agents: () => [el("div", { class: "agents" }, ...agents.map((a) => agentCard(a, msgs)))],
      requests: () => [
        el("p", { class: "panel-intro" }, "You choose the trade; the agent chooses when. Each round Opus decides whether executing now beats waiting 15 minutes (the fee is paid either way). Its earned limit, from its own trading record, decides whether it may execute alone."),
        ...reqs.length ? reqs : [el("p", { class: "muted" }, "No requests yet.")]
      ],
      decisions: () => [
        el("p", { class: "panel-intro" }, "Every forecast, newest first. Ordinary skips are folded to one line; open any row to see the agent's reason, its predicted range and the grade."),
        el("div", { class: "rows" }, ...rows.map(({ a, r }) => rowCard(a, r))),
        ...failures.length ? [el("p", { class: "fail" }, `${failures.length} forecast call(s) failed and were logged as failures.`)] : []
      ]
    };
    document.getElementById("main").replaceChildren(...panel[tab]().flat());
  }
  async function render() {
    const status = document.getElementById("status");
    if (!cache) status.textContent = "reading the topic from the Hedera mirror node\u2026";
    try {
      cache = await readTopic(TOPIC);
      draw();
      const topicLink = el("a", { href: `${HASHSCAN}/topic/${TOPIC}`, target: "_blank", rel: "noopener" }, TOPIC);
      status.replaceChildren(el("i", { class: "live-dot" }), `Live \xB7 ${cache.length} messages on topic `, topicLink, ` \xB7 read ${(/* @__PURE__ */ new Date()).toLocaleTimeString(void 0, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })}`);
    } catch (e) {
      status.textContent = `Could not read the topic: ${e.message}`;
    }
  }
  window.addEventListener("hashchange", draw);
  void render();
  setInterval(render, 6e4);
})();
