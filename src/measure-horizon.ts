// Horizon measurement: how big are real HBAR/USDC moves over 5, 15 and 30 minutes,
// compared with the cost of one swap? Reads the pool's historical slot0 on mainnet.
//
// npx tsx src/measure-horizon.ts [days=7] [stepMinutes=5]
// Writes raw samples to data/horizon-samples-<date>.json so the numbers can be rechecked.

import { mkdirSync, writeFileSync } from "node:fs";
import { Contract, JsonRpcProvider } from "ethers";
import { MAINNET_RPC, POOL, QuoteReader, WHBAR, idToEvm, usdcPerHbar } from "./quotes.js";

const days = Number(process.argv[2] ?? 7);
const stepMin = Number(process.argv[3] ?? 5);
const HORIZONS = [5, 15, 30];
const TRADE_HBAR = "500";

function check(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`check failed: ${msg}`);
}

const provider = new JsonRpcProvider(MAINNET_RPC, undefined, { staticNetwork: true });
const pool = new Contract(idToEvm(POOL.id), [
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
], provider);

async function withRetry<T>(f: () => Promise<T>, tries = 5): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await f(); } catch (e) {
      if (i >= tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
    }
  }
}

// Map time -> block: estimate from the average block time, then sample whatever block we land on
// and record ITS real timestamp. Windows are built from the real timestamps, not the estimates.
const latest = await provider.getBlock("latest");
check(latest !== null, "latest block");
const anchorBack = 300_000;
const old = await provider.getBlock(latest.number - anchorBack);
check(old !== null, "anchor block");
const secPerBlock = (latest.timestamp - old.timestamp) / anchorBack;
check(secPerBlock > 0.5 && secPerBlock < 10, `block time ${secPerBlock}s plausible`);

const n = Math.floor((days * 24 * 60) / stepMin);
const targets = Array.from({ length: n + 1 }, (_, i) => latest.number - Math.round((i * stepMin * 60) / secPerBlock)).reverse();
console.log(`${targets.length} samples, ~${secPerBlock.toFixed(3)} s/block, ${days} days at ${stepMin} min`);

type Sample = { block: number; ts: number; tick: number; sqrtPriceX96: string; usdcPerHbar: number };
const samples: Sample[] = new Array(targets.length);
let done = 0;
const CONCURRENCY = 4;
let next = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (next < targets.length) {
    const i = next++;
    const bn = targets[i]!;
    const [b, s] = await Promise.all([
      withRetry(() => provider.getBlock(bn)),
      withRetry(() => pool.slot0!({ blockTag: bn })),
    ]);
    check(b !== null, `block ${bn}`);
    const sqrt = BigInt(s.sqrtPriceX96);
    samples[i] = { block: bn, ts: b.timestamp, tick: Number(s.tick), sqrtPriceX96: sqrt.toString(), usdcPerHbar: usdcPerHbar(sqrt) };
    if (++done % 200 === 0) console.log(`  ${done}/${targets.length}`);
  }
}));

// Checks on the series.
check(samples.every(Boolean), "all samples present");
for (let i = 1; i < samples.length; i++) check(samples[i]!.ts > samples[i - 1]!.ts, `timestamps increase at ${i}`);
check(samples.every((s) => s.usdcPerHbar > 0 && Number.isFinite(s.usdcPerHbar)), "prices positive and finite");

mkdirSync("data", { recursive: true });
const file = `data/horizon-samples-${new Date().toISOString().slice(0, 10)}.json`;
writeFileSync(file, JSON.stringify({ pool: POOL.id, stepMin, days, samples }, null, 1));

// Cost of one 500 HBAR swap right now (fee + impact), from the live pool.
const reader = new QuoteReader();
const cost = (await reader.quote(WHBAR, TRADE_HBAR)).costFrac;

const pct = (x: number) => (x * 100).toFixed(3) + "%";
const quantile = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]!; };

console.log(`\nwrote ${file}`);
console.log(`one-way cost of a ${TRADE_HBAR} HBAR swap now: ${pct(cost)} (round trip ≈ ${pct(2 * cost)})\n`);
console.log("horizon  windows  median|move|  p75|move|  p90|move|  |move|>1-way cost  |move|>round trip  windows per 10h");
for (const h of HORIZONS) {
  check(h % stepMin === 0, `horizon ${h} is a multiple of step ${stepMin}`);
  const k = h / stepMin;
  const moves: number[] = [];
  for (let i = 0; i + k < samples.length; i++) {
    const a = samples[i]!, b = samples[i + k]!;
    const dt = (b.ts - a.ts) / 60;
    check(Math.abs(dt - h) < 2, `window ${i} spans ${dt.toFixed(2)} min, expected ~${h}`);
    moves.push(Math.abs(b.usdcPerHbar / a.usdcPerHbar - 1));
  }
  const over1 = moves.filter((m) => m > cost).length / moves.length;
  const over2 = moves.filter((m) => m > 2 * cost).length / moves.length;
  console.log(
    `${String(h).padStart(4)} min  ${String(moves.length).padStart(7)}  ${pct(quantile(moves, 0.5)).padStart(12)}  ${pct(quantile(moves, 0.75)).padStart(9)}  ${pct(quantile(moves, 0.9)).padStart(9)}  ${(over1 * 100).toFixed(1).padStart(16)}%  ${(over2 * 100).toFixed(1).padStart(16)}%  ${String(Math.floor(600 / h)).padStart(15)}`,
  );
}
