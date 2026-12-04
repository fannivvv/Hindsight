// Step 5: testnet executor. Runs the agent's chosen swap, at the agent's EXACT size, on the
// SaucerSwap V2 testnet HBAR/USDC pool (pool and router verified in step 2, src/testnet-swap.ts).
//
// Decided 4 Dec (user):
//   - Exact size, always. "sell_hbar N" = swap exactly N HBAR in; "buy_hbar N" = receive exactly N HBAR.
//   - If the account can't cover it (USDC for a buy, HBAR for a sell), the swap is NOT executed and the
//     reason is logged. It is never quietly shrunk.
//   - Both the chosen size and the executed size are logged.
// Testnet prices and price impact are NOT market prices and do not affect the score (scored on mainnet).
//
// Quotes for execution: the router call is first SIMULATED (eth_call on Hashio testnet) with the exact
// calldata that will be sent; the simulated amount sets the slippage bound (1%). Unlike the single-range
// formula, the simulation is right even when a swap crosses initialized ticks.
//
// Usage: npx tsx --env-file=.env src/executor.ts --setup       -> one-off: approve router for USDC; sell
//                                                                 SETUP_SELL_HBAR for USDC so buys are possible
//        npx tsx --env-file=.env src/executor.ts --status      -> balances + simulated cost of a 200 HBAR buy

import {
  AccountAllowanceApproveTransaction, AccountId, Client, ContractExecuteTransaction,
  ContractId, Hbar, PrivateKey, TokenId, TransactionId,
} from "@hashgraph/sdk";
import { Interface, JsonRpcProvider, solidityPacked } from "ethers";
import { idToEvm } from "./quotes.js";

export const TESTNET = {
  rpc: "https://testnet.hashio.io/api",
  mirror: "https://testnet.mirrornode.hedera.com/api/v1",
  router: "0.0.1414040",
  whbar: "0.0.15058", // WHBAR token (8 decimals)
  usdc: "0.0.5449", // "USD Coin" (6 decimals); the only USDC with a liquid V2 WHBAR pool (step 2)
  pool: "0.0.9283328",
  fee: 3000,
} as const;
const SLIPPAGE_BPS = 100n;
const GAS = 2_000_000; // what successful swaps through this router use (step 2)
const HBAR_RESERVE_TINYBAR = 20n * 10n ** 8n; // keep 20 HBAR for fees; never sell into it
export const SETUP_SELL_HBAR = 220; // user, 4 Dec: enough USDC to cover a 200 HBAR buy (the starting limit)

const ROUTER = new Interface([
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum)) payable returns (uint256 amountOut)",
  "function exactOutput((bytes path, address recipient, uint256 deadline, uint256 amountOut, uint256 amountInMaximum)) payable returns (uint256 amountIn)",
  "function unwrapWHBAR(uint256 amountMinimum, address recipient) payable",
  "function refundETH() payable",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
]);
const WEIBAR_PER_TINYBAR = 10n ** 10n; // Hashio eth_call value is in weibar

let checks = 0;
function check(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`executor check failed: ${msg}`);
  checks++;
}
export const executorChecksPassed = () => checks;

export type Direction = "sell_hbar" | "buy_hbar";

export interface ExecutionResult {
  direction: Direction;
  chosenSizeHbar: number; // what the agent chose
  executedSizeHbar: number; // HBAR actually swapped (0 if not executed)
  executed: boolean;
  notExecutedReason?: string;
  txId?: string;
  simulated?: { amountInRaw: string; amountOutRaw: string }; // from the eth_call right before sending
  // From the mirror node after the swap (child records):
  hbarDeltaTinybar?: string; // our account's HBAR change, excluding the transaction fee
  usdcDeltaRaw?: string; // our account's USDC change
  consensusTimestamp?: string;
  network: "testnet";
}

export class Executor {
  readonly accountId: AccountId;
  private key: PrivateKey;
  readonly evm: string; // EVM alias: the router recipient MUST be this, not the long-zero address (step 2)
  private client: Client;
  private provider = new JsonRpcProvider(TESTNET.rpc, undefined, { staticNetwork: true });

  constructor(accountId = process.env.HEDERA_TESTNET_ACCOUNT_ID, keyDer = process.env.HEDERA_TESTNET_PRIVATE_KEY) {
    check(!!accountId && !!keyDer, "testnet account id and key set in .env");
    this.accountId = AccountId.fromString(accountId);
    this.key = PrivateKey.fromStringDer(keyDer.trim());
    this.evm = `0x${this.key.publicKey.toEvmAddress()}`;
    this.client = Client.forTestnet().setOperator(this.accountId, this.key);
  }
  close() { this.client.close(); }
  get operatorClient() { return this.client; }
  get operatorKey() { return this.key; }

  /** Balances from the mirror node (the node balance query answers BUSY on testnet). Lags consensus by a few seconds. */
  async balances(): Promise<{ tinybar: bigint; usdcRaw: bigint }> {
    const a = await mirror<{ balance: { balance: number; tokens: { token_id: string; balance: number }[] } }>(`/accounts/${this.accountId}`);
    const t = await mirror<{ tokens: { token_id: string; balance: number }[] }>(`/accounts/${this.accountId}/tokens?token.id=${TESTNET.usdc}`);
    return { tinybar: BigInt(a.balance.balance), usdcRaw: BigInt(t.tokens[0]?.balance ?? 0) };
  }

  private calldata(direction: Direction, sizeTinybar: bigint, bound: bigint): { data: string; valueTinybar: bigint } {
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
    if (direction === "sell_hbar") {
      const path = solidityPacked(["address", "uint24", "address"], [idToEvm(TESTNET.whbar), TESTNET.fee, idToEvm(TESTNET.usdc)]);
      return {
        data: ROUTER.encodeFunctionData("multicall", [[
          ROUTER.encodeFunctionData("exactInput", [{ path, recipient: this.evm, deadline, amountIn: sizeTinybar, amountOutMinimum: bound }]),
          ROUTER.encodeFunctionData("refundETH", []),
        ]]),
        valueTinybar: sizeTinybar,
      };
    }
    // buy: exactOutput USDC -> WHBAR, received by the router, then unwrapped to HBAR for us.
    // exactOutput's path is reversed: tokenOut first.
    const path = solidityPacked(["address", "uint24", "address"], [idToEvm(TESTNET.whbar), TESTNET.fee, idToEvm(TESTNET.usdc)]);
    return {
      data: ROUTER.encodeFunctionData("multicall", [[
        ROUTER.encodeFunctionData("exactOutput", [{ path, recipient: idToEvm(TESTNET.router), deadline, amountOut: sizeTinybar, amountInMaximum: bound }]),
        ROUTER.encodeFunctionData("unwrapWHBAR", [sizeTinybar, this.evm]),
      ]]),
      valueTinybar: 0n,
    };
  }

  /** Simulate the exact router call. Returns amounts in raw units (tinybar / USDC raw). */
  async simulate(direction: Direction, sizeHbar: number, usdcCapRaw?: bigint): Promise<{ amountInRaw: bigint; amountOutRaw: bigint }> {
    const size = hbarToTinybar(sizeHbar);
    const bound = direction === "sell_hbar" ? 0n : (usdcCapRaw ?? (await this.balances()).usdcRaw);
    const { data, valueTinybar } = this.calldata(direction, size, bound);
    const out = await this.provider.call({ from: this.evm, to: idToEvm(TESTNET.router), data, value: valueTinybar * WEIBAR_PER_TINYBAR, gasLimit: BigInt(GAS) });
    const [results] = ROUTER.decodeFunctionResult("multicall", out);
    if (direction === "sell_hbar") {
      const [amountOut] = ROUTER.decodeFunctionResult("exactInput", results[0]);
      return { amountInRaw: size, amountOutRaw: BigInt(amountOut) };
    }
    const [amountIn] = ROUTER.decodeFunctionResult("exactOutput", results[0]);
    return { amountInRaw: BigInt(amountIn), amountOutRaw: size };
  }

  /** Execute the agent's swap at its exact size, or record why it was not executed. */
  async execute(direction: Direction, sizeHbar: number): Promise<ExecutionResult> {
    const base = { direction, chosenSizeHbar: sizeHbar, network: "testnet" as const };
    const notExecuted = (reason: string): ExecutionResult => ({ ...base, executedSizeHbar: 0, executed: false, notExecutedReason: reason });
    const size = hbarToTinybar(sizeHbar);
    const bal = await this.balances();
    if (direction === "sell_hbar" && bal.tinybar < size + HBAR_RESERVE_TINYBAR) {
      return notExecuted(`insufficient testnet HBAR: have ${fmt8(bal.tinybar)}, need ${sizeHbar} + 20 reserve for fees`);
    }
    let sim: { amountInRaw: bigint; amountOutRaw: bigint };
    try {
      sim = await this.simulate(direction, sizeHbar, direction === "buy_hbar" ? bal.usdcRaw : undefined);
    } catch (e) {
      // For a buy, the usual cause is that exactOutput needs more USDC than we hold (amountInMaximum = balance).
      return notExecuted(direction === "buy_hbar"
        ? `buy of ${sizeHbar} HBAR not coverable with ${fmt6(bal.usdcRaw)} testnet USDC (simulation reverted)`
        : `simulation reverted: ${String((e as Error).message).slice(0, 160)}`);
    }
    const bound = direction === "sell_hbar"
      ? (sim.amountOutRaw * (10_000n - SLIPPAGE_BPS)) / 10_000n // amountOutMinimum
      : min((sim.amountInRaw * (10_000n + SLIPPAGE_BPS)) / 10_000n, bal.usdcRaw); // amountInMaximum, never above what we hold
    const { data, valueTinybar } = this.calldata(direction, size, bound);

    const txId = TransactionId.generate(this.accountId);
    const tx = new ContractExecuteTransaction()
      .setTransactionId(txId)
      .setContractId(ContractId.fromString(TESTNET.router))
      .setGas(GAS)
      .setFunctionParameters(Buffer.from(data.slice(2), "hex"))
      .setMaxTransactionFee(new Hbar(5));
    if (valueTinybar > 0n) tx.setPayableAmount(Hbar.fromTinybars(valueTinybar.toString()));
    const receipt = await (await tx.execute(this.client)).getReceipt(this.client);
    check(receipt.status.toString() === "SUCCESS", `swap ${txId.toString()} SUCCESS`);

    const moves = await swapMoves(txId.toString(), this.accountId.toString());
    // Checks against what we asked for: exact size on the HBAR side, USDC side matches the simulation.
    if (direction === "sell_hbar") {
      check(moves.usdcDeltaRaw > 0n, "sell: USDC arrived");
      check(moves.usdcDeltaRaw >= bound, "sell: received at least amountOutMinimum");
      check(moves.payableTinybar === size, "sell: paid exactly the chosen size in HBAR");
    } else {
      check(moves.usdcDeltaRaw < 0n && -moves.usdcDeltaRaw <= bound, "buy: USDC spent within amountInMaximum");
      check(moves.hbarInTinybar === size, "buy: received exactly the chosen size in HBAR");
    }
    return {
      ...base,
      executedSizeHbar: sizeHbar,
      executed: true,
      txId: txId.toString(),
      simulated: { amountInRaw: sim.amountInRaw.toString(), amountOutRaw: sim.amountOutRaw.toString() },
      hbarDeltaTinybar: (direction === "sell_hbar" ? -moves.payableTinybar : moves.hbarInTinybar).toString(),
      usdcDeltaRaw: moves.usdcDeltaRaw.toString(),
      consensusTimestamp: moves.consensusTimestamp,
    };
  }

  /** One-off: let the router spend our testnet USDC (needed for buys). HTS allowance. */
  async approveRouterUsdc(amountRaw: bigint): Promise<string> {
    const txId = TransactionId.generate(this.accountId);
    const r = await (await new AccountAllowanceApproveTransaction()
      .setTransactionId(txId)
      .approveTokenAllowance(TokenId.fromString(TESTNET.usdc), this.accountId, AccountId.fromString(TESTNET.router), Number(amountRaw))
      .execute(this.client)).getReceipt(this.client);
    check(r.status.toString() === "SUCCESS", "router USDC allowance approved");
    return txId.toString();
  }
}

const hbarToTinybar = (h: number) => {
  check(Number.isFinite(h) && h > 0, "size positive");
  return BigInt(Math.round(h * 1e8));
};
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const fmt8 = (x: bigint) => (Number(x) / 1e8).toFixed(4);
const fmt6 = (x: bigint) => (Number(x) / 1e6).toFixed(6);

async function mirror<T>(path: string, tries = 20): Promise<T> {
  for (let i = 0; ; i++) {
    const res = await fetch(`${TESTNET.mirror}${path}`);
    if (res.ok) return (await res.json()) as T;
    if (i >= tries) throw new Error(`mirror ${path}: HTTP ${res.status}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Our account's movements in a swap, read from the parent AND child records on the mirror node. */
export async function swapMoves(txId: string, account: string) {
  const id = txId.replace("@", "-").replace(/\.(\d+)$/, "-$1");
  type T = { transactions: { nonce: number; result: string; consensus_timestamp: string; charged_tx_fee: number;
    transfers?: { account: string; amount: number }[]; token_transfers?: { token_id: string; account: string; amount: number }[] }[] };
  const d = await mirror<T>(`/transactions/${id}`);
  check(d.transactions.length > 0 && d.transactions.every((t) => t.result === "SUCCESS"), `${txId}: all records SUCCESS`);
  const parent = d.transactions.find((t) => t.nonce === 0)!;
  const children = d.transactions.filter((t) => t.nonce > 0);
  const usdcDeltaRaw = d.transactions.flatMap((t) => t.token_transfers ?? [])
    .filter((t) => t.token_id === TESTNET.usdc && t.account === account).reduce((a, t) => a + BigInt(t.amount), 0n);
  // Our net HBAR change over ALL records, then add back the fee we paid. For a buy, the unwrapped HBAR is
  // credited in the PARENT record, net of the fee (seen on the first buy, 4 Dec).
  const netHbar = d.transactions.flatMap((t) => t.transfers ?? []).filter((t) => t.account === account)
    .reduce((a, t) => a + BigInt(t.amount), 0n);
  const hbarInTinybar = netHbar + BigInt(parent.charged_tx_fee);
  check(children.length > 0, `${txId}: has child records (the swap's token transfers)`);
  const cr = await mirror<{ amount: number }>(`/contracts/results/${id}`);
  return { usdcDeltaRaw, hbarInTinybar, payableTinybar: BigInt(cr.amount), consensusTimestamp: parent.consensus_timestamp };
}

// ---------- CLI ----------
if (import.meta.url === `file://${process.argv[1]}`) {
  const ex = new Executor();
  const show = async (label: string) => {
    const b = await ex.balances();
    console.log(`${label}: ${fmt8(b.tinybar)} HBAR, ${fmt6(b.usdcRaw)} USDC`);
    return b;
  };
  if (process.argv.includes("--setup")) {
    await show("before setup");
    console.log("approve router for testnet USDC:", await ex.approveRouterUsdc(10_000n * 10n ** 6n));
    const r = await ex.execute("sell_hbar", SETUP_SELL_HBAR);
    console.log(`setup sell ${SETUP_SELL_HBAR} HBAR:`, JSON.stringify(r));
    check(r.executed, "setup swap executed");
  }
  await show("balances");
  for (const n of [10, 200]) {
    try {
      const s = await ex.simulate("buy_hbar", n);
      console.log(`simulated buy ${n} HBAR: costs ${fmt6(s.amountInRaw)} USDC`);
    } catch { console.log(`simulated buy ${n} HBAR: NOT coverable with current USDC (or no allowance yet)`); }
  }
  console.log(`${checks} executor checks passed`);
  ex.close();
}
