// Step 9 (rule only): turn an agent's scored record into an earned limit and a tier.
// The co-sign MECHANISM (Hedera scheduled tx or Bloxchain) is decided after Friday's Bloxchain call.
//
// Ladder rule (decided 3 Dec 2026): trust grows slowly and falls fast.
//   New agent: limit = 200 HBAR.
//   After each scored window, trades and skips alike, in order of window end:
//     GOOD = actual move inside P10-P90
//            AND brier < 0.25                      (the LLM's own p_beat_hold counts)
//            AND agent's pinball <= baseline pinball (wide ranges don't count as good)
//     BAD  = actual move outside P10-P90 OR brier > 0.36
//     GOOD -> limit x 1.25 (cap 500), but only if the gate allows a rise
//     BAD  -> limit x 0.5 (floor 25)
//     otherwise unchanged
//   Gate: no rise before 4 scored windows; after that, no rise while the P10-P90 coverage
//         of the last up-to-12 windows (including this one) is below 60%.
//   Tier for a trade of size S: S <= limit acts alone; S <= 3 x limit needs co-sign; else refused.
//
// Baseline: a NORMAL-distribution forecast from the logged realized volatility (stdev of 15-minute
// % changes, measured at 15-minute steps): P10 = -1.2816 x vol, P50 = 0, P90 = +1.2816 x vol.
// Crypto moves have fatter tails than a normal, so this is a simple formula, not the best possible
// baseline. It is what "beats the formula anyone could use" means here.

import { CONFIG } from "./config.js";
import { pinball } from "./scorer.js";

const L = CONFIG.limit;

let checksPassed = 0;
function check(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`limit check failed: ${msg}`);
  checksPassed++;
}
export const limitChecksPassed = () => checksPassed;

/** What the ladder needs from one scored window. All of it is in the logs. */
export interface LadderWindow {
  windowEndTs: number;
  insideP10P90: boolean;
  brier: number;
  pinballMean: number; // agent's mean pinball over P10/P50/P90
  actualPct: number;
  volPct: number; // realized vol stdev from the forecast's snapshot (logged)
}

export function baselinePinball(actualPct: number, volPct: number): number {
  check(volPct > 0 && Number.isFinite(volPct), "vol stdev positive");
  const z = L.baselineZ;
  return (pinball(0.1, -z * volPct, actualPct) + pinball(0.5, 0, actualPct) + pinball(0.9, z * volPct, actualPct)) / 3;
}

export type Verdict = "GOOD" | "BAD" | "NEUTRAL";

export interface LadderStep {
  windowEndTs: number;
  verdict: Verdict;
  why: string;
  baselinePinball: number;
  rollingCoverage: number;
  windowsSoFar: number;
  gateBlockedRise: boolean;
  limitBefore: number;
  limitAfter: number;
}

export function classify(w: LadderWindow): { verdict: Verdict; why: string; base: number } {
  const base = baselinePinball(w.actualPct, w.volPct);
  if (!w.insideP10P90) return { verdict: "BAD", why: "actual outside P10-P90", base };
  if (w.brier > L.badBrierMin) return { verdict: "BAD", why: `brier ${w.brier.toFixed(3)} > ${L.badBrierMin}`, base };
  if (w.brier >= L.goodBrierMax) return { verdict: "NEUTRAL", why: `brier ${w.brier.toFixed(3)} not < ${L.goodBrierMax}`, base };
  if (w.pinballMean > base) return { verdict: "NEUTRAL", why: `pinball ${w.pinballMean.toFixed(4)} worse than baseline ${base.toFixed(4)}`, base };
  return { verdict: "GOOD", why: "inside, brier < 0.25, pinball <= baseline", base };
}

/** Replay an agent's whole record (in window-end order) and return every step. Deterministic. */
export function replayLadder(windows: LadderWindow[]): LadderStep[] {
  for (let i = 1; i < windows.length; i++) check(windows[i]!.windowEndTs >= windows[i - 1]!.windowEndTs, "windows in window-end order");
  const steps: LadderStep[] = [];
  let limit: number = L.start;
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
    check(limit >= L.floor && limit <= Math.max(L.start, CONFIG.maxTradeHbar), "limit within floor..cap");
    check(verdict !== "BAD" || limit <= before, "BAD never raises the limit");
    check(verdict === "GOOD" || limit <= before, "only GOOD can raise the limit");
    steps.push({ windowEndTs: w.windowEndTs, verdict, why, baselinePinball: base, rollingCoverage: coverage, windowsSoFar: n, gateBlockedRise: gateBlocked, limitBefore: before, limitAfter: limit });
  });
  return steps;
}

export function currentLimit(windows: LadderWindow[]): number {
  const s = replayLadder(windows);
  return s.length ? s[s.length - 1]!.limitAfter : L.start;
}

export type Tier = "acts_alone" | "needs_cosign" | "refused";

export function tierFor(sizeHbar: number, limit: number): Tier {
  check(sizeHbar > 0 && limit > 0, "positive size and limit");
  if (sizeHbar <= limit) return "acts_alone";
  if (sizeHbar <= L.cosignMultiple * limit) return "needs_cosign";
  return "refused";
}
