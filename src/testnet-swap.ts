// Step 2: testnet swap check. Confirms a SaucerSwap V2 HBAR/USDC pool exists on testnet and that
// one real swap delivers what the V3 formula (quotes.ts) predicts from the pool state.
//
// Testnet IDs, from docs.saucerswap.finance/developerx/contract-deployments (read 4 Dec 2026) and
// verified on-chain: V2 factory 0.0.1197038, V2 SwapRouter 0.0.1414040, WHBAR token 0.0.15058.
// USDC: testnet has many tokens called "USDC" (anyone can create one). The pool was chosen on-chain:
// factory.getPool(WHBAR, USD Coin 0.0.5449, 3000) is the only WHBAR/USDC V2 pool with real liquidity.
// Testnet prices are not market prices. Scoring always uses MAINNET state; this only tests execution.
//
// Usage: npx tsx --env-file=.env src/testnet-swap.ts            -> quote only, no transaction
//        npx tsx --env-file=.env src/testnet-swap.ts --execute  -> one real testnet swap (sell HBAR)
//        npx tsx --env-file=.env src/testnet-swap.ts --verify <txId>  -> re-check a past swap, no transaction

import { AccountId, Client, ContractExecuteTransaction, ContractId, Hbar, PrivateKey, TransactionId } from "@hashgraph/sdk";
import { Contract, Interface, JsonRpcProvider, solidityPacked } from "ethers";
import { findNextInitializedTick, idToEvm, reachesTick, swapWithinRange, usdcPerHbar, type PoolState } from "./quotes.js";

const TESTNET_RPC = "https://testnet.hashio.io/api";
const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
const T = {
  factory: "0.0.1197038",
  router: "0.0.1414040",
  whbar: "0.0.15058", // token1, 8 decimals
  usdc: "0.0.5449", // token0, 6 decimals ("USD Coin")
  fee: 3000,
} as const;
const SIZE_HBAR = 10n; // well inside the current tick range (exact quote)
const SLIPPAGE_BPS = 100n; // amountOutMinimum = prediction - 1%

let passed = 0;
function check(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`step 2 check failed: ${msg}`);
  passed++;
  console.log(`PASS ${msg}`);
}

const verifyIdx = process.argv.indexOf("--verify");
const verifyTxId = verifyIdx >= 0 ? process.argv[verifyIdx + 1] : undefined;
const provider = new JsonRpcProvider(TESTNET_RPC, undefined, { staticNetwork: true });
const POOL_ABI = [
  "function token0() view returns (address)", "function token1() view returns (address)",
  "function fee() view returns (uint24)", "function tickSpacing() view returns (int24)",
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function tickBitmap(int16) view returns (uint256)",
];

async function poolState(pool: Contract, blockNumber: number): Promise<PoolState> {
  const [s0, liq] = await Promise.all([pool.slot0!({ blockTag: blockNumber }), pool.liquidity!({ blockTag: blockNumber })]);
  return { blockNumber, sqrtPriceX96: BigInt(s0[0]), tick: Number(s0[1]), liquidity: BigInt(liq) };
}

async function predict(pool: Contract, state: PoolState, amountInRaw: bigint, spacing: number) {
  const r = swapWithinRange(state, amountInRaw, false, T.fee); // WHBAR (token1) in
  const tickAfter = Math.floor(Math.log((Number(r.sqrtNext) / 2 ** 96) ** 2) / Math.log(1.0001));
  const next = await findNextInitializedTick(
    async (w) => BigInt(await pool.tickBitmap!(w, { blockTag: state.blockNumber })), state.tick, tickAfter, false, spacing);
  return { amountOut: r.amountOut, exact: next === null || !reachesTick(r.sqrtNext, next, false), nextInitializedTick: next };
}

async function mirror<T>(path: string, tries = 20): Promise<T> {
  for (let i = 0; ; i++) {
    const res = await fetch(`${MIRROR}${path}`);
    if (res.ok) return (await res.json()) as T;
    if (i >= tries) throw new Error(`mirror ${path}: HTTP ${res.status}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// ---- 1. Pool exists, is the expected pair, and has liquidity ----
const factory = new Contract(idToEvm(T.factory), ["function getPool(address,address,uint24) view returns (address)"], provider);
const poolAddr: string = await factory.getPool!(idToEvm(T.whbar), idToEvm(T.usdc), T.fee);
check(BigInt(poolAddr) !== 0n, `factory has a WHBAR/USDC ${T.fee} pool: ${poolAddr}`);
const pool = new Contract(poolAddr, POOL_ABI, provider);
const [t0, t1, fee, spacing] = await Promise.all([pool.token0!(), pool.token1!(), pool.fee!(), pool.tickSpacing!()]);
check(BigInt(t0) === BigInt(idToEvm(T.usdc)) && BigInt(t1) === BigInt(idToEvm(T.whbar)), "token0 = USDC, token1 = WHBAR (same order as mainnet)");
check(Number(fee) === T.fee, `fee ${fee}`);

const before = await poolState(pool, await provider.getBlockNumber());
check(before.liquidity > 0n, `liquidity ${before.liquidity} > 0`);
const amountIn = SIZE_HBAR * 10n ** 8n;
const pred = await predict(pool, before, amountIn, Number(spacing));
const mid = usdcPerHbar(before.sqrtPriceX96);
console.log(`block ${before.blockNumber}: mid ${mid.toFixed(6)} USDC/HBAR (testnet price), tick ${before.tick}, liquidity ${before.liquidity}`);
console.log(`${verifyTxId ? "for reference, quote from the CURRENT pool" : "predicted"}: sell ${SIZE_HBAR} HBAR -> ${Number(pred.amountOut) / 1e6} USDC (raw ${pred.amountOut}), exact ${pred.exact}, next initialized tick ${pred.nextInitializedTick}`);
check(pred.exact, "test size stays inside the current liquidity range (formula is exact)");

if (!process.argv.includes("--execute") && !verifyTxId) {
  console.log(`quote only (${passed} checks passed). Add --execute to run the swap.`);
  process.exit(0);
}

// ---- 2. One real swap: HBAR -> USDC via router.multicall(exactInput, refundETH) ----
async function executeSwap(): Promise<string> {
const accountId = AccountId.fromString(process.env.HEDERA_TESTNET_ACCOUNT_ID!);
const key = PrivateKey.fromStringDer(process.env.HEDERA_TESTNET_PRIVATE_KEY!.trim());
const client = Client.forTestnet().setOperator(accountId, key);
// Recipient must be the account's EVM ALIAS (from its ECDSA key). The long-zero address of the
// same account made the router revert (first attempt, 4 Dec, CONTRACT_REVERT_EXECUTED, no reason);
// a simulation with the alias succeeds and returns exactly the formula's amount.
const recipient = `0x${key.publicKey.toEvmAddress()}`;
const router = new Interface([
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum)) payable returns (uint256)",
  "function refundETH() payable",
  "function multicall(bytes[]) payable returns (bytes[])",
]);
const path = solidityPacked(["address", "uint24", "address"], [idToEvm(T.whbar), T.fee, idToEvm(T.usdc)]);
const minOut = (pred.amountOut * (10_000n - SLIPPAGE_BPS)) / 10_000n;
const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
const data = router.encodeFunctionData("multicall", [[
  router.encodeFunctionData("exactInput", [{ path, recipient, deadline, amountIn, amountOutMinimum: minOut }]),
  router.encodeFunctionData("refundETH", []),
]]);

const txId = TransactionId.generate(accountId);
const tx = await new ContractExecuteTransaction()
  .setTransactionId(txId)
  .setContractId(ContractId.fromString(T.router))
  .setGas(2_000_000) // what successful testnet swaps through this router use
  .setPayableAmount(Hbar.fromTinybars(amountIn.toString()))
  .setFunctionParameters(Buffer.from(data.slice(2), "hex"))
  .setMaxTransactionFee(new Hbar(5))
  .execute(client);
const receipt = await tx.getReceipt(client);
console.log(`swap tx ${txId.toString()} status ${receipt.status.toString()}`);
check(receipt.status.toString() === "SUCCESS", "swap transaction SUCCESS");
client.close();
return txId.toString();
}
const accountId = AccountId.fromString(process.env.HEDERA_TESTNET_ACCOUNT_ID!);
const txIdStr = verifyTxId ?? (await executeSwap());

// ---- 3. Compare what arrived with the prediction ----
const mirrorTxId = txIdStr.replace("@", "-").replace(/\.(\d+)$/, "-$1");
type MirrorTx = { transactions: { consensus_timestamp: string; result: string; token_transfers?: { token_id: string; account: string; amount: number }[] }[] };
const mt = await mirror<MirrorTx>(`/transactions/${mirrorTxId}`);
const main = mt.transactions.find((t) => (t as { nonce?: number }).nonce === 0)!;
check(main.result === "SUCCESS" && mt.transactions.every((t) => t.result === "SUCCESS"), `mirror node: transaction ${txIdStr} and all its child records SUCCESS`);
// HTS transfers made by contracts appear in CHILD records (nonce > 0), not in the parent call.
const usdcMoves = mt.transactions.flatMap((t) => t.token_transfers ?? []).filter((t) => t.token_id === T.usdc);
const got = usdcMoves.filter((t) => t.account === accountId.toString()).reduce((a, t) => a + BigInt(t.amount), 0n);
const poolAccount = ((await mirror<{ contract_id: string }>(`/contracts/${poolAddr}`)).contract_id);
const fromPool = usdcMoves.filter((t) => t.account === poolAccount).reduce((a, t) => a + BigInt(t.amount), 0n);
check(fromPool === -got, `the USDC came from the pool (${poolAccount})`);
type MirrorResult = { block_number: number; gas_used: number; amount: number };
const cr = await mirror<MirrorResult>(`/contracts/results/${mirrorTxId}`);
check(BigInt(cr.amount) === amountIn, `swap paid in exactly ${SIZE_HBAR} HBAR (${cr.amount} tinybar)`);
console.log(`consensus ${main.consensus_timestamp}, block ${cr.block_number}, gas used ${cr.gas_used}`);
console.log(`received ${Number(got) / 1e6} USDC (raw ${got})${verifyTxId ? "" : `; predicted at quote time raw ${pred.amountOut}`}`);
check(got > 0n, "USDC arrived in the account");

// Did anyone else trade the pool between our quote and our swap? Re-predict from the state at the
// block just before the swap's block, which is the state our swap actually met (if it was first in its block).
const atSwap = await poolState(pool, cr.block_number - 1);
const predAtSwap = await predict(pool, atSwap, amountIn, Number(spacing));
if (!verifyTxId) {
  const poolMoved = atSwap.sqrtPriceX96 !== before.sqrtPriceX96 || atSwap.liquidity !== before.liquidity;
  console.log(`pool between quote and swap: ${poolMoved ? "CHANGED" : "unchanged"}`);
}
console.log(`prediction from the pool state at block ${atSwap.blockNumber} (just before the swap's block): raw ${predAtSwap.amountOut}, exact ${predAtSwap.exact}`);
check(predAtSwap.exact, "swap stayed inside one liquidity range, so the formula is exact");
check(got === predAtSwap.amountOut, `received amount equals the formula's prediction to the last unit (${got} = ${predAtSwap.amountOut})`);
const after = await poolState(pool, cr.block_number);
console.log(`pool tick ${atSwap.tick} -> ${after.tick} across the swap's block`);
check(after.sqrtPriceX96 > atSwap.sqrtPriceX96, "HBAR in raised the pool price (USDC per HBAR fell), as the formula says");
console.log(`${passed} checks passed`);
