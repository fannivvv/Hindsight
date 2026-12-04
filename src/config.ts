// One place for the settings the prompt and the code both read.
// Change a value here; nothing else hard-codes it.

export const CONFIG = {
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
    start: 200, // HBAR, a new agent (user's choice)
    floor: 25,
    upFactor: 1.25, // after a GOOD window, if the gate allows
    downFactor: 0.5, // after a BAD window
    cosignMultiple: 3,
    goodBrierMax: 0.25, // GOOD needs brier < this (plus inside P10-P90 and pinball <= baseline)
    badBrierMin: 0.36, // BAD if brier > this (or outside P10-P90)
    gateMinWindows: 4, // no rise before this many scored windows
    gateWindow: 12, // rolling coverage over the last N windows (fewer if fewer exist)
    gateMinCoverage: 0.6, // no rise if rolling P10-P90 coverage is below this
    baselineZ: 1.2815515655446004, // normal 90th percentile: baseline P10/P90 = -/+ z x vol stdev, P50 = 0
  },

  /**
   * HCS log topics (testnet). Decided 4 Dec: the REAL topic stays empty and the code stays pointed at
   * the DEV topic until step 8 (pre-run). run.ts refuses the real topic while realLogOpen is false;
   * dev-test.ts refuses it always.
   */
  hcs: {
    devTopicId: "0.0.11727300", // stand-in forecasts, tests only
    realTopicId: "0.0.11727997", // the real Hindsight log
    realLogOpen: true, // opened 4 Dec 2026 for the step 8 pre-run (user approved the plan)
    activeTopicId: "0.0.11727997",
    stressTopicId: "0.0.11729620", // overconfident stress test v2 (634f17af1263). v1 (2795b571f2fc) is on 0.0.11729095. Own topic so the real log stays Opus vs Sonnet (user, 4 Dec)
  },

  /**
   * User requests (decided 4 Dec): the user chooses the trade; the agent chooses WHEN (now, or wait one
   * window). Opus only. Its earned limit comes from its AUTONOMOUS record (agent "opus", standard
   * template); request decisions are graded and logged under their own promptVersion but never feed the
   * ladder. Execute "now" when p(now beats waiting) >= minPBeatHold; no median test (user, 4 Dec).
   */
  requestAgent: { name: "opus", model: "claude-opus-5-5", effort: "high", template: "request" } as const satisfies AgentConfig,
  requestMaxRounds: 8, // a request still waiting after this many rounds (2 h) expires, logged as expired

  /** Hard-skip rule thresholds (code-enforced; see forecast.ts). */
  minPBeatHold: 0.5,

  /**
   * The competing agents (decided 3 Dec: Opus 5.5 vs Sonnet 5.5). Same instructions, same market
   * snapshot each round; only the model differs. Each agent is fed back only its own scores.
   * Effort "high" for both (approved for Opus; same level for Sonnet for parity).
   */
  agents: [
    { name: "opus", model: "claude-opus-5-5", effort: "high", template: "standard" },
    { name: "sonnet", model: "claude-sonnet-5-5", effort: "high", template: "standard" },
  ] as const satisfies readonly AgentConfig[],

  /**
   * Stress-test agents (decided 4 Dec): run ONLY on demand (forecast.ts --stress), never in the
   * regular pre-run rounds. Same model as the real Opus agent, so the demo shows the INSTRUCTIONS
   * caused the demotion. Own agent name + own promptVersion, so its record never mixes with the real ones.
   */
  stressAgents: [
    { name: "opus-overconfident", model: "claude-opus-5-5", effort: "high", template: "overconfident" },
  ] as const satisfies readonly AgentConfig[],
} as const;

export type TemplateName = "standard" | "overconfident" | "request";
export interface AgentConfig {
  name: string;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  template: TemplateName;
}
export type AgentName = (typeof CONFIG.agents)[number]["name"] | (typeof CONFIG.stressAgents)[number]["name"];

{
  const names = [...CONFIG.agents, ...CONFIG.stressAgents].map((a) => a.name);
  if (new Set(names).size !== names.length) throw new Error("config: agent names must be unique (records are kept per name)");
  if (CONFIG.agents.some((a) => a.template !== "standard")) throw new Error("config: regular agents must use the standard template");
}

if (CONFIG.costTableSizesHbar.some((s) => s > CONFIG.maxTradeHbar)) {
  throw new Error("config: costTableSizesHbar must not exceed maxTradeHbar");
}
