// Step 6: score one window, recomputably, from mainnet pool state at two logged blocks.
//
// Definitions (decided 3 Dec 2026):
// - Window: from a start timestamp to start + horizon. Start/end blocks = the first block whose
//   timestamp is at or after each time. (Which timestamp starts the window is set by the caller.)
// - actualPct = % change of the pool MID price (USDC per HBAR, from slot0) from start block to end block.
// - Beats holding: portfolio A makes the candidate swap at the start block and receives exactly what
//   the pool would deliver (V3 math from that block's state: fee + price impact included). Portfolio B
//   keeps the balances. Both are valued at the END MID price. No swap back, so the only cost is the one swap.
// - Trades and skips are scored identically on the candidate, from mainnet state. A testnet fill, if any,
//   is logged by the executor but does not enter the score.
// - Quantiles: pinball loss for tau = 0.1, 0.5, 0.9 in % points, mean of the three. p_beat_hold: Brier.

import { Contract, JsonRpcProvider } from "ethers";
import { MAINNET_RPC, POOL, QuoteReader, USDC, WHBAR, idToEvm, usdcPerHbar, type PoolState, type Quote } from "./quotes.js";
import type { AgentForecast, FedScore } from "./forecast.js";

let checksPassed = 0;
function check(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`scorer check failed: ${msg}`);
  checksPassed++;
}
export const scorerChecksPassed = () => checksPassed;

// ---------- Pure scoring math ----------

export function pinball(tau: number, q: number, y: number): number {
  check(tau > 0 && tau < 1, "tau in (0,1)");
  const d = y - q;
  const loss = Math.max(tau * d, (tau - 1) * d);
  check(loss >= 0, "pinball loss >= 0");
  return loss;
}

export function brier(p: number, outcome: boolean): number {
  check(p >= 0 && p <= 1, "probability in [0,1]");
  const b = (p - (outcome ? 1 : 0)) ** 2;
  check(b >= 0 && b <= 1, "brier in [0,1]");
  return b;
}

// ---------- Chain reads at a given block ----------

const POOL_ABI = [
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
  "function liquidity() view returns (uint128)",
];

async function withRetry<T>(f: () => Promise<T>, tries = 5): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await f(); } catch (e) {
      if (i >= tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
    }
  }
}

export class ChainReader {
  provider = new JsonRpcProvider(MAINNET_RPC, undefined, { staticNetwork: true });
  pool = new Contract(idToEvm(POOL.id), POOL_ABI, this.provider);

  async blockTs(n: number): Promise<number> {
    const b = await withRetry(() => this.provider.getBlock(n));
    check(b !== null, `block ${n} exists`);
    return b.timestamp;
  }

  /** First block with timestamp >= ts (binary search). Throws if that time is still in the future. */
  async firstBlockAtOrAfter(ts: number): Promise<{ block: number; ts: number }> {
    const latest = await withRetry(() => this.provider.getBlock("latest"));
    check(latest !== null, "latest block");
    if (latest.timestamp < ts) throw new Error(`time ${new Date(ts * 1000).toISOString()} not reached yet`);
    // Lower bound: step back until the block is before ts.
    let hi = latest.number, step = 1000, lo = hi - step;
    while ((await this.blockTs(lo)) >= ts) { hi = lo; step *= 2; lo = Math.max(0, hi - step); }
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if ((await this.blockTs(mid)) >= ts) hi = mid; else lo = mid;
    }
    const hiTs = await this.blockTs(hi);
    check(hiTs >= ts, "found block is at/after target time");
    check((await this.blockTs(hi - 1)) < ts, "previous block is before target time");
    return { block: hi, ts: hiTs };
  }

  async poolStateAt(block: number): Promise<PoolState> {
    const o = { blockTag: block };
    const [s, L] = await Promise.all([withRetry(() => this.pool.slot0!(o)), withRetry(() => this.pool.liquidity!(o))]);
    const state: PoolState = { blockNumber: block, sqrtPriceX96: BigInt(s.sqrtPriceX96), tick: Number(s.tick), liquidity: BigInt(L) };
    check(state.sqrtPriceX96 > 0n && state.liquidity > 0n, `pool state at ${block} sane`);
    return state;
  }
}

// ---------- Scoring one window ----------

export interface ScoreInput {
  windowStartTs: number; // unix seconds
  horizonMinutes: number;
  forecast: AgentForecast;
  swapExecuted: boolean; // logged as-is; does not change the score
  promptVersion: string;
  model: string;
}

export interface WindowScore {
  promptVersion: string;
  model: string;
  windowStartTs: number; // target start time (unix s); start block = first block at/after it (start.ts = its actual time)
  windowEndTargetTs: number; // windowStartTs + horizon; end block = first block at/after it (end.ts = its actual time)
  horizonMinutes: number;
  swapExecuted: boolean;
  decision: "trade" | "skip"; // the agent's stated decision
  candidate: { direction: "sell_hbar" | "buy_hbar"; sizeHbar: number };
  start: { block: number; ts: number; sqrtPriceX96: string; tick: number; liquidity: string; mid: number };
  end: { block: number; ts: number; sqrtPriceX96: string; tick: number; liquidity: string; mid: number };
  startQuote: Pick<Quote, "tokenIn" | "tokenOut" | "amountIn" | "amountOut" | "amountInRaw" | "amountOutRaw" | "costFrac" | "exact" | "nextInitializedTick">;
  actualPct: number;
  tradedValueUsdc: number; // portfolio A's traded leg at end mid
  heldValueUsdc: number; // portfolio B's same leg at end mid
  beatHold: boolean;
  pinball: { p10: number; p50: number; p90: number; mean: number };
  insideP10P90: boolean;
  pBeatHold: number;
  brier: number;
}

const stateSummary = (s: PoolState, ts: number) => ({
  block: s.blockNumber, ts, sqrtPriceX96: s.sqrtPriceX96.toString(), tick: s.tick, liquidity: s.liquidity.toString(), mid: usdcPerHbar(s.sqrtPriceX96),
});

/** Pure part: score from two pool states. Same inputs always give the same score. */
export async function scoreFromStates(
  input: ScoreInput, start: PoolState, startTs: number, end: PoolState, endTs: number, reader = new QuoteReader(),
): Promise<WindowScore> {
  const f = input.forecast;
  check(end.blockNumber > start.blockNumber, "end block after start block");
  // Each block is the first at/after its target time; check each against its target, not their gap.
  const endTarget = input.windowStartTs + input.horizonMinutes * 60;
  check(startTs >= input.windowStartTs && startTs - input.windowStartTs < 60, "start block within a minute after window start");
  check(endTs >= endTarget && endTs - endTarget < 60, "end block within a minute after start + horizon");
  check(f.p10_pct <= f.p50_pct && f.p50_pct <= f.p90_pct, "quantiles ordered");

  const m0 = usdcPerHbar(start.sqrtPriceX96);
  const m1 = usdcPerHbar(end.sqrtPriceX96);
  check(m0 > 0 && m1 > 0 && Number.isFinite(m0) && Number.isFinite(m1), "mid prices positive and finite");
  const actualPct = (m1 / m0 - 1) * 100;

  const size = f.candidate.size_hbar;
  check(size > 0, "candidate size > 0");
  let q: Quote, traded: number, held: number;
  if (f.candidate.direction === "sell_hbar") {
    q = await reader.quoteFromState(start, WHBAR, String(size));
    traded = Number(q.amountOut); // USDC received; USDC keeps its value
    held = size * m1; // the HBAR kept, at end mid
  } else {
    const usdcIn = (size * m0).toFixed(USDC.decimals); // the USDC that buys `size` HBAR at start mid
    q = await reader.quoteFromState(start, USDC, usdcIn);
    traded = Number(q.amountOut) * m1; // HBAR received, at end mid
    held = Number(usdcIn); // the USDC kept
  }
  check(traded > 0 && held > 0, "portfolio legs positive");
  check(q.costFrac >= POOL.fee / 1e6 - 1e-9, "start quote cost at least the pool fee");
  const beatHold = traded > held;

  // Cross-check the two routes to "beat hold": the value comparison must agree with
  // "price moved past the swap's cost in the swap's direction" (exact up to float rounding).
  const viaPrice = f.candidate.direction === "sell_hbar"
    ? m1 < Number(q.amountOut) / size
    : m1 > Number(q.amountIn) / Number(q.amountOut);
  check(viaPrice === beatHold || Math.abs(traded / held - 1) < 1e-9, "beat-hold value test agrees with price test");

  const pb = { p10: pinball(0.1, f.p10_pct, actualPct), p50: pinball(0.5, f.p50_pct, actualPct), p90: pinball(0.9, f.p90_pct, actualPct), mean: 0 };
  pb.mean = (pb.p10 + pb.p50 + pb.p90) / 3;

  return {
    promptVersion: input.promptVersion,
    model: input.model,
    windowStartTs: input.windowStartTs,
    windowEndTargetTs: endTarget,
    horizonMinutes: input.horizonMinutes,
    swapExecuted: input.swapExecuted,
    decision: f.decision,
    candidate: { direction: f.candidate.direction, sizeHbar: size },
    start: stateSummary(start, startTs),
    end: stateSummary(end, endTs),
    startQuote: {
      tokenIn: q.tokenIn, tokenOut: q.tokenOut, amountIn: q.amountIn, amountOut: q.amountOut,
      amountInRaw: q.amountInRaw, amountOutRaw: q.amountOutRaw, costFrac: q.costFrac, exact: q.exact, nextInitializedTick: q.nextInitializedTick,
    },
    actualPct,
    tradedValueUsdc: traded,
    heldValueUsdc: held,
    beatHold,
    pinball: pb,
    insideP10P90: actualPct >= f.p10_pct && actualPct <= f.p90_pct,
    pBeatHold: f.p_beat_hold,
    brier: brier(f.p_beat_hold, beatHold),
  };
}

/** Score a window by reading the chain: find start/end blocks, read pool state at both, score. */
export async function scoreWindow(input: ScoreInput, chain = new ChainReader()): Promise<WindowScore> {
  const s = await chain.firstBlockAtOrAfter(input.windowStartTs);
  const e = await chain.firstBlockAtOrAfter(input.windowStartTs + input.horizonMinutes * 60);
  const [start, end] = await Promise.all([chain.poolStateAt(s.block), chain.poolStateAt(e.block)]);
  return scoreFromStates(input, start, s.ts, end, e.ts);
}

/** Anyone can run this: re-read the two logged blocks and check the logged score matches exactly. */
export async function verifyScore(logged: WindowScore, forecast: AgentForecast, chain = new ChainReader()): Promise<boolean> {
  const [start, end] = await Promise.all([chain.poolStateAt(logged.start.block), chain.poolStateAt(logged.end.block)]);
  for (const [name, s, l] of [["start", start, logged.start], ["end", end, logged.end]] as const) {
    check(s.sqrtPriceX96.toString() === l.sqrtPriceX96, `${name} sqrtPriceX96 matches the log`);
    check(s.tick === l.tick, `${name} tick matches the log`);
    check(s.liquidity.toString() === l.liquidity, `${name} liquidity matches the log`);
    check((await chain.blockTs(l.block)) === l.ts, `${name} block time matches the log`);
  }
  const again = await scoreFromStates(
    { windowStartTs: logged.windowStartTs, horizonMinutes: logged.horizonMinutes, forecast, swapExecuted: logged.swapExecuted, promptVersion: logged.promptVersion, model: logged.model },
    start, logged.start.ts, end, logged.end.ts,
  );
  return JSON.stringify(again) === JSON.stringify(logged);
}

/** What the agent sees of a score in its next prompt (item (c)). */
export function toFedScore(s: WindowScore, f: AgentForecast): FedScore {
  return {
    windowEnd: new Date(s.end.ts * 1000).toISOString(),
    candidate: s.candidate,
    executed: s.swapExecuted,
    p10: f.p10_pct, p50: f.p50_pct, p90: f.p90_pct,
    actualPct: s.actualPct,
    insideP10P90: s.insideP10P90,
    pinball: s.pinball.mean,
    pBeatHold: s.pBeatHold,
    beatHold: s.beatHold,
    brier: s.brier,
  };
}

