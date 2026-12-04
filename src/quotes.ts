// Mainnet SaucerSwap V2 quote reader, computed from the pool contract's own state.
//
// Why not the QuoterV2 contract (0.0.3949424)? Hashio refuses to simulate it ("blacklisted")
// and the public mirror node rate-limits contracts/call on it. Reading the pool works on both.
//
// Method: read slot0 (sqrtPriceX96, tick) and liquidity at ONE block, then apply the
// Uniswap V3 single-step swap math (SqrtPriceMath / SwapMath) in exact integer arithmetic.
// Liquidity only changes at INITIALIZED ticks (where a position starts or ends); crossing empty
// ticks leaves it unchanged. So the single-range result is exact as long as the trade does not
// reach the next initialized tick in its direction. We find that tick from the pool's tickBitmap
// at the same block. exact=false means the trade reaches it: the quote is then an approximation.
//
// Recomputability: every Quote carries the block number and the raw pool state it used, so
// anyone can recompute amountOut from the logged numbers. A later pool read would show the
// pool as it is then, so it is the HCS log taken at the time that makes the score recomputable.

import { Contract, JsonRpcProvider, formatUnits, parseUnits, toBeHex, zeroPadValue } from "ethers";

export const MAINNET_RPC = "https://mainnet.hashio.io/api";

// Verified on the mainnet mirror node and on-chain, 3 Dec 2026.
export const POOL = { id: "0.0.3964804", fee: 1500, tickSpacing: 30 } as const; // USDC/WHBAR 0.15%
export const USDC = { id: "0.0.456858", symbol: "USDC", decimals: 6 } as const; // token0
export const WHBAR = { id: "0.0.1456986", symbol: "WHBAR", decimals: 8 } as const; // token1
type Token = typeof USDC | typeof WHBAR;

const Q96 = 1n << 96n;
const FEE_DENOM = 1_000_000n;

/** Hedera entity id "0.0.N" -> long-zero EVM address. */
export function idToEvm(id: string): string {
  const parts = id.split(".");
  if (parts.length !== 3 || parts[0] !== "0" || parts[1] !== "0") throw new Error(`bad entity id ${id}`);
  return zeroPadValue(toBeHex(BigInt(parts[2]!)), 20);
}

function check(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`check failed: ${msg}`);
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

const POOL_ABI = [
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)",
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function tickBitmap(int16 wordPosition) view returns (uint256)",
];

export interface PoolState {
  blockNumber: number;
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
}

export interface Quote {
  tokenIn: string;
  tokenOut: string;
  amountIn: string; // human units
  amountOut: string; // human units
  amountInRaw: string;
  amountOutRaw: string;
  usdcPerHbarMid: number; // pool mid price before the trade
  usdcPerHbarEff: number; // effective price of this trade (fee + price impact included)
  costFrac: number; // 1 - eff/mid (in the direction of the trade); fee + impact
  exact: boolean; // true = trade does not reach the next initialized tick, so liquidity is constant
  nextInitializedTick: number | null; // first initialized tick in the trade's direction (null = none before the post-trade price)
  method: "v3-single-range";
  pool: { id: string; blockNumber: number; sqrtPriceX96: string; tick: number; liquidity: string };
  takenAt: string; // ISO time on this machine
}

/** Mid price, human USDC per HBAR, from sqrtPriceX96 (token1 per token0 in raw units). */
export function usdcPerHbar(sqrtPriceX96: bigint): number {
  const s = Number(sqrtPriceX96) / 2 ** 96;
  const rawWhbarPerRawUsdc = s * s;
  return 10 ** (WHBAR.decimals - USDC.decimals) / rawWhbarPerRawUsdc;
}

/** sqrt price at a tick, as a float in Q96 units. Used only for the boundary check (with a margin). */
function sqrtAtTickFloat(tick: number): number {
  return Math.pow(1.0001, tick / 2) * 2 ** 96;
}

/**
 * Exact single-range swap (Uniswap V3 SwapMath.computeSwapStep with no target hit).
 * zeroForOne = token0 (USDC) in, token1 (WHBAR) out.
 */
export function swapWithinRange(state: PoolState, amountInRaw: bigint, zeroForOne: boolean, fee: number) {
  const { sqrtPriceX96: sqrtP, liquidity: L } = state;
  check(amountInRaw > 0n, "amountIn > 0");
  check(L > 0n, "pool liquidity > 0");
  const amountLessFee = (amountInRaw * (FEE_DENOM - BigInt(fee))) / FEE_DENOM;

  let sqrtNext: bigint;
  let amountOut: bigint;
  if (zeroForOne) {
    // SqrtPriceMath.getNextSqrtPriceFromAmount0RoundingUp(add = true)
    const num1 = L << 96n;
    sqrtNext = ceilDiv(num1 * sqrtP, num1 + amountLessFee * sqrtP);
    // getAmount1Delta(sqrtNext, sqrtP, L, roundUp = false)
    amountOut = (L * (sqrtP - sqrtNext)) / Q96;
    check(sqrtNext < sqrtP, "price must fall when token0 goes in");
  } else {
    // SqrtPriceMath.getNextSqrtPriceFromAmount1RoundingDown(add = true)
    sqrtNext = sqrtP + (amountLessFee << 96n) / L;
    // getAmount0Delta(sqrtP, sqrtNext, L, roundUp = false)
    amountOut = ((L << 96n) * (sqrtNext - sqrtP)) / sqrtNext / sqrtP;
    check(sqrtNext > sqrtP, "price must rise when token1 goes in");
  }
  check(amountOut > 0n, "amountOut > 0");
  return { amountOut, sqrtNext };
}

/** Tick at a sqrt price (float, floor). Used only to bound the bitmap search. */
function tickAtSqrtFloat(sqrtX96: bigint): number {
  const s = Number(sqrtX96) / 2 ** 96;
  return Math.floor(Math.log(s * s) / Math.log(1.0001));
}

const posMod = (a: number, m: number) => ((a % m) + m) % m;

/**
 * First initialized tick from the current tick in the trade's direction, searched no further
 * than `limitTick` (the post-trade tick). Mirrors TickBitmap.nextInitializedTickWithinOneWord:
 * going down (zeroForOne) it includes the current tick's own compressed slot; going up it starts
 * one slot above. Returns null if none is found before the limit.
 */
export async function findNextInitializedTick(
  readWord: (wordPos: number) => Promise<bigint>,
  tick: number, limitTick: number, zeroForOne: boolean, spacing: number,
): Promise<number | null> {
  const compressedNow = Math.floor(tick / spacing);
  const compressedLimit = Math.floor(limitTick / spacing);
  if (zeroForOne) {
    for (let c = compressedNow; c >= compressedLimit;) {
      const w = Math.floor(c / 256), bit = posMod(c, 256);
      const word = await readWord(w);
      for (let b = bit; b >= 0; b--) if ((word >> BigInt(b)) & 1n) return (w * 256 + b) * spacing;
      c = w * 256 - 1; // continue at the top of the previous word
    }
  } else {
    for (let c = compressedNow + 1; c <= compressedLimit + 1;) {
      const w = Math.floor(c / 256), bit = posMod(c, 256);
      const word = await readWord(w);
      for (let b = bit; b <= 255; b++) if ((word >> BigInt(b)) & 1n) return (w * 256 + b) * spacing;
      c = (w + 1) * 256; // continue at the bottom of the next word
    }
  }
  return null;
}

/** Does the post-trade price reach `t`? (reaching it is where liquidity would change) */
export function reachesTick(sqrtNext: bigint, t: number, zeroForOne: boolean): boolean {
  const margin = 1e-12; // float error in sqrtAtTickFloat is ~1e-15 relative; err towards "reaches"
  const next = Number(sqrtNext), at = sqrtAtTickFloat(t);
  return zeroForOne ? next <= at * (1 + margin) : next >= at * (1 - margin);
}

export class QuoteReader {
  private provider: JsonRpcProvider;
  private pool: Contract;
  private verified = false;

  constructor(rpcUrl = MAINNET_RPC) {
    this.provider = new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
    this.pool = new Contract(idToEvm(POOL.id), POOL_ABI, this.provider);
  }

  /** One-time check that the pool is the one we think it is. */
  private async verifyPool(blockTag: number) {
    if (this.verified) return;
    const o = { blockTag };
    const [t0, t1, fee, spacing] = await Promise.all([
      this.pool.token0!(o), this.pool.token1!(o), this.pool.fee!(o), this.pool.tickSpacing!(o),
    ]);
    check(String(t0).toLowerCase() === idToEvm(USDC.id), `token0 is USDC (got ${t0})`);
    check(String(t1).toLowerCase() === idToEvm(WHBAR.id), `token1 is WHBAR (got ${t1})`);
    check(Number(fee) === POOL.fee, `fee is ${POOL.fee} (got ${fee})`);
    check(Number(spacing) === POOL.tickSpacing, `tickSpacing is ${POOL.tickSpacing} (got ${spacing})`);
    this.verified = true;
  }

  /** slot0 + liquidity read at the same block. */
  async poolState(): Promise<PoolState> {
    const blockNumber = await this.provider.getBlockNumber();
    await this.verifyPool(blockNumber);
    const o = { blockTag: blockNumber };
    const [slot0, liquidity] = await Promise.all([this.pool.slot0!(o), this.pool.liquidity!(o)]);
    const state: PoolState = {
      blockNumber,
      sqrtPriceX96: BigInt(slot0.sqrtPriceX96),
      tick: Number(slot0.tick),
      liquidity: BigInt(liquidity),
    };
    // slot0.tick must be floor(log_1.0001(price)); check with a small float tolerance.
    const s = Number(state.sqrtPriceX96) / 2 ** 96;
    const tickFromPrice = Math.log(s * s) / Math.log(1.0001);
    check(tickFromPrice >= state.tick - 1e-6 && tickFromPrice < state.tick + 1 + 1e-6,
      `slot0.tick ${state.tick} consistent with sqrtPriceX96 (${tickFromPrice})`);
    return state;
  }

  private words = new Map<string, Promise<bigint>>();
  private readWord(blockNumber: number, wordPos: number): Promise<bigint> {
    const key = `${blockNumber}:${wordPos}`;
    let p = this.words.get(key);
    if (!p) {
      p = this.pool.tickBitmap!(wordPos, { blockTag: blockNumber }).then(BigInt);
      this.words.set(key, p);
    }
    return p;
  }

  /** Quote selling `amountIn` of tokenIn for the other token, from the given pool state. */
  async quoteFromState(state: PoolState, tokenIn: Token, amountIn: string): Promise<Quote> {
    const zeroForOne = tokenIn.id === USDC.id;
    const tokenOut = zeroForOne ? WHBAR : USDC;
    const rawIn = parseUnits(amountIn, tokenIn.decimals);
    const r = swapWithinRange(state, rawIn, zeroForOne, POOL.fee);
    // Search one spacing past the post-trade tick so a tick sitting right at the end is found.
    const limit = tickAtSqrtFloat(r.sqrtNext) + (zeroForOne ? -POOL.tickSpacing : POOL.tickSpacing);
    const nextInit = await findNextInitializedTick(
      (w) => this.readWord(state.blockNumber, w), state.tick, limit, zeroForOne, POOL.tickSpacing,
    );
    const exact = nextInit === null || !reachesTick(r.sqrtNext, nextInit, zeroForOne);
    const amountOut = formatUnits(r.amountOut, tokenOut.decimals);

    const mid = usdcPerHbar(state.sqrtPriceX96);
    const eff = zeroForOne ? Number(amountIn) / Number(amountOut) : Number(amountOut) / Number(amountIn);
    // Selling HBAR: you want a high price; buying HBAR: you want a low one.
    const costFrac = zeroForOne ? eff / mid - 1 : 1 - eff / mid;
    check(costFrac >= POOL.fee / 1e6 - 1e-9, `cost ${costFrac} >= fee`);

    return {
      tokenIn: tokenIn.symbol,
      tokenOut: tokenOut.symbol,
      amountIn,
      amountOut,
      amountInRaw: rawIn.toString(),
      amountOutRaw: r.amountOut.toString(),
      usdcPerHbarMid: mid,
      usdcPerHbarEff: eff,
      costFrac,
      exact,
      nextInitializedTick: nextInit,
      method: "v3-single-range",
      pool: {
        id: POOL.id,
        blockNumber: state.blockNumber,
        sqrtPriceX96: state.sqrtPriceX96.toString(),
        tick: state.tick,
        liquidity: state.liquidity.toString(),
      },
      takenAt: new Date().toISOString(),
    };
  }

  async quote(tokenIn: Token, amountIn: string): Promise<Quote> {
    return this.quoteFromState(await this.poolState(), tokenIn, amountIn);
  }
}

// CLI: npx tsx src/quotes.ts [hbarAmount ...]
if (import.meta.url === `file://${process.argv[1]}`) {
  const sizes = process.argv.slice(2).length ? process.argv.slice(2) : ["100", "500", "5000"];
  const reader = new QuoteReader();
  const state = await reader.poolState();
  const mid = usdcPerHbar(state.sqrtPriceX96);
  console.log(`pool ${POOL.id}  block ${state.blockNumber}  tick ${state.tick}  L ${state.liquidity}`);
  console.log(`mid ${mid.toFixed(6)} USDC/HBAR`);
  for (const hbar of sizes) {
    const sell = await reader.quoteFromState(state, WHBAR, hbar);
    const buy = await reader.quoteFromState(state, USDC, (Number(hbar) * mid).toFixed(6));
    console.log(
      `${hbar.padStart(7)} HBAR  sell→ ${sell.amountOut} USDC cost ${(sell.costFrac * 100).toFixed(4)}% exact=${sell.exact} (next init ${sell.nextInitializedTick})` +
      `  |  buy← ${buy.amountOut} HBAR cost ${(buy.costFrac * 100).toFixed(4)}% exact=${buy.exact} (next init ${buy.nextInitializedTick})`,
    );
  }
}
