// Live market inputs for a forecast: recent price path, realized volatility, and the
// live cost of candidate trades. Everything is read from the mainnet pool at known blocks.

import { Contract, JsonRpcProvider } from "ethers";
import { MAINNET_RPC, POOL, QuoteReader, USDC, WHBAR, idToEvm, usdcPerHbar, type PoolState } from "./quotes.js";
import { CONFIG } from "./config.js";

function check(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`check failed: ${msg}`);
}

export interface PricePoint { block: number; ts: number; usdcPerHbar: number }

export interface CostRow {
  direction: "sell_hbar" | "buy_hbar";
  sizeHbar: number;
  costPct: number; // fee + price impact, percent
  exact: boolean;
}

export interface MarketSnapshot {
  takenAt: string;
  block: number;
  midUsdcPerHbar: number;
  pool: { sqrtPriceX96: string; tick: number; liquidity: string };
  recent: PricePoint[]; // last few hours, fine grid
  long: PricePoint[]; // last day, coarse grid
  realizedVolPctPerHorizon: number; // STANDARD DEVIATION of horizon-length % moves over the long series
  realizedVolDef: { horizonMinutes: number; stepMinutes: number; windowHours: number; points: number }; // how it was measured
  costs: CostRow[];
}

async function withRetry<T>(f: () => Promise<T>, tries = 5): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await f(); } catch (e) {
      if (i >= tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
    }
  }
}

export class Market {
  private provider = new JsonRpcProvider(MAINNET_RPC, undefined, { staticNetwork: true });
  private pool = new Contract(idToEvm(POOL.id), [
    "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
  ], this.provider);
  private reader = new QuoteReader();

  /** Pool prices every `stepMin` minutes for the last `hours`, ending at `endBlock`. */
  async history(endBlock: number, endTs: number, hours: number, stepMin: number, secPerBlock: number): Promise<PricePoint[]> {
    const n = Math.floor((hours * 60) / stepMin);
    const blocks = Array.from({ length: n }, (_, i) => endBlock - Math.round(((n - i) * stepMin * 60) / secPerBlock));
    const out: PricePoint[] = new Array(blocks.length);
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < blocks.length) {
        const i = next++;
        const bn = blocks[i]!;
        const [b, s] = await Promise.all([
          withRetry(() => this.provider.getBlock(bn)),
          withRetry(() => this.pool.slot0!({ blockTag: bn })),
        ]);
        check(b !== null, `block ${bn}`);
        out[i] = { block: bn, ts: b.timestamp, usdcPerHbar: usdcPerHbar(BigInt(s.sqrtPriceX96)) };
      }
    }));
    for (let i = 1; i < out.length; i++) check(out[i]!.ts > out[i - 1]!.ts, "history timestamps increase");
    check(out.length === 0 || out[out.length - 1]!.ts <= endTs, "history ends before the snapshot");
    return out;
  }

  async snapshot(): Promise<MarketSnapshot> {
    const state: PoolState = await this.reader.poolState();
    const block = await this.provider.getBlock(state.blockNumber);
    check(block !== null, "snapshot block");
    const anchor = await this.provider.getBlock(state.blockNumber - 100_000);
    check(anchor !== null, "anchor block");
    const secPerBlock = (block.timestamp - anchor.timestamp) / 100_000;
    check(secPerBlock > 0.5 && secPerBlock < 10, `block time ${secPerBlock}s plausible`);

    const h = CONFIG.history;
    const [recent, long] = await Promise.all([
      this.history(state.blockNumber, block.timestamp, h.recentHours, h.recentStepMinutes, secPerBlock),
      this.history(state.blockNumber, block.timestamp, h.longHours, h.longStepMinutes, secPerBlock),
    ]);

    const mid = usdcPerHbar(state.sqrtPriceX96);
    const now: PricePoint = { block: state.blockNumber, ts: block.timestamp, usdcPerHbar: mid };
    // The volatility baseline (step 9) relies on this being measured AT the horizon, not scaled.
    check(h.longStepMinutes === CONFIG.horizonMinutes, "volatility sampled at horizon-length steps");
    const realizedVolPctPerHorizon = realizedVol([...long, now], CONFIG.horizonMinutes, h.longStepMinutes);

    // Live cost of each candidate trade, from the SAME pool state as the mid price.
    const costs: CostRow[] = [];
    for (const sizeHbar of CONFIG.costTableSizesHbar) {
      const sell = await this.reader.quoteFromState(state, WHBAR, String(sizeHbar));
      const buy = await this.reader.quoteFromState(state, USDC, (sizeHbar * mid).toFixed(USDC.decimals));
      costs.push({ direction: "sell_hbar", sizeHbar, costPct: sell.costFrac * 100, exact: sell.exact });
      costs.push({ direction: "buy_hbar", sizeHbar, costPct: buy.costFrac * 100, exact: buy.exact });
    }

    return {
      takenAt: new Date().toISOString(),
      block: state.blockNumber,
      midUsdcPerHbar: mid,
      pool: { sqrtPriceX96: state.sqrtPriceX96.toString(), tick: state.tick, liquidity: state.liquidity.toString() },
      recent: [...recent, now],
      long: [...long, now],
      realizedVolPctPerHorizon,
      realizedVolDef: { horizonMinutes: CONFIG.horizonMinutes, stepMinutes: h.longStepMinutes, windowHours: h.longHours, points: long.length + 1 },
      costs,
    };
  }
}

/**
 * Stdev of % moves over `horizonMin`, from a series sampled every `stepMin` minutes.
 * If the horizon is shorter than the step, scales the step stdev by sqrt(horizon/step).
 */
export function realizedVol(series: PricePoint[], horizonMin: number, stepMin: number): number {
  const k = Math.max(1, Math.round(horizonMin / stepMin));
  const moves: number[] = [];
  for (let i = 0; i + k < series.length; i++) moves.push((series[i + k]!.usdcPerHbar / series[i]!.usdcPerHbar - 1) * 100);
  check(moves.length >= 2, "enough points for volatility");
  const m = moves.reduce((a, b) => a + b, 0) / moves.length;
  const sd = Math.sqrt(moves.reduce((a, b) => a + (b - m) ** 2, 0) / (moves.length - 1));
  return horizonMin < stepMin ? sd * Math.sqrt(horizonMin / stepMin) : sd;
}
