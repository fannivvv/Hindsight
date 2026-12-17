<img src="ui/logo.svg" width="72" alt="Hindsight logo">

# Hindsight

**An AI trading agent that has to earn its autonomy, one public prediction at a time.**

Built for ETHGlobal Agentic Markets (Dec 2026): shortlisted for live judging, top 20% of 595 projects, one month into crypto.

Say you hold some crypto and you'd like an AI agent to trade it for you. Today you have two bad options. Approve every trade yourself, and the agent saves you nothing. Or give it a fixed limit and hope. Neither tells you the one thing you need to know: *is this agent actually any good?*

Hindsight answers that, and lets the answer decide what the agent may do on its own:

1. **Before every trade**, the agent commits publicly: *"I expect the HBAR price to move between X% and Y% in the next 15 minutes, and I'm p% sure this trade beats just holding."* That prediction is logged on Hedera Consensus Service (HCS) **before** the swap runs.
2. **After the window**, it is graded against real SaucerSwap mainnet prices, with proper scoring rules. Anyone can recompute the grade from the public log.
3. **The graded record sets its freedom.** Up to its earned limit it acts alone. Up to 3× the limit it needs your co-sign. Beyond that it is refused. Good, well-calibrated predictions raise the limit slowly; confident misses cut it fast.

Two real models, **Claude Opus 5.5** and **Claude Sonnet 5.5**, trade the same market at the same moments, each with its own public record.

You can also hand the agent a trade of your own ("sell 100 HBAR"). You choose the trade; the agent chooses **when**, now or after the next window, and the same earned limit decides whether it may execute alone. See [Your requests](#your-requests-you-choose-the-trade-the-agent-chooses-when).

- **Live log (HCS topic):** [`0.0.11727997`](https://hashscan.io/testnet/topic/0.0.11727997) on Hedera testnet
- **Live timeline:** https://hindsight-lime-omega.vercel.app (reads the topic straight from the public mirror node; no server, no keys). To run it locally, open [`ui/index.html`](ui/index.html).

The loop ran from 4 to 10 Dec 2026 (532 rounds, 531 graded windows per agent) and is now stopped; the log and timeline stay public.

---

## How the agent decides

Every 15 minutes, both agents get the same market snapshot, read directly from the SaucerSwap V2 HBAR/USDC pool on **mainnet** (pool `0.0.3964804`):

- the price path over the last 2 hours (5-minute steps) and the last 24 hours (15-minute steps)
- realized volatility: the standard deviation of 15-minute moves over the last 24 hours
- the live cost (fee + price impact) of selling or buying 50, 100, 250 and 500 HBAR
- **its own last 8 graded windows**, so it can correct itself: if its ranges were missed too often, widen them; if its probabilities were confidently wrong, temper them

It answers with structured output:

| Field | Meaning |
|---|---|
| `p10_pct`, `p50_pct`, `p90_pct` | its 10th, 50th and 90th percentiles of the % price change over the window |
| `candidate` | the one trade it would make: `sell_hbar` or `buy_hbar`, with a size in HBAR (max 500) |
| `p_beat_hold` | its own probability that this trade beats holding, after the swap's fee and price impact |
| `decision` | `trade` or `skip` |
| `reason` | one line citing the live numbers behind the decision |

**"Beats holding"**: portfolio A makes the swap now and receives exactly what the swap delivers. Portfolio B keeps the current balances. Both are valued at the pool's mid price at the end of the window. No swap back is assumed, so the only cost is the one swap.

**Code-enforced hard skip.** Code blocks a trade (and logs it as a skip) if the agent's own numbers disagree with it: `p_beat_hold` below 0.5, or a median move in the chosen direction that doesn't exceed the quoted cost. An agent's own skip always stands. **Skips are graded exactly like trades**, on the candidate the agent named, so skipping can't dodge the record.

**Earned limit → tier.** The agent's limit comes from replaying its graded record (see [Scoring](#scoring-and-the-earned-limit)). For a trade of size S: S ≤ limit → **acts alone** (the swap runs); S ≤ 3 × limit → **needs co-sign**; otherwise → **refused**.

## Your requests: you choose the trade, the agent chooses when

A user queues a trade: `npx tsx src/request.ts sell 100` (or `buy 100`). At each round the loop hands every pending request to **Opus 5.5** with the same market snapshot the agents see, under its own prompt (version `5cfa7ea3452a`):

- The user has already decided the trade. The agent repeats it exactly as the candidate and decides only **now** (`trade`) or **wait one window** (`skip`).
- `p_beat_hold` here means its probability that executing **now beats waiting** 15 minutes. The fee and price impact are paid either way, so they don't count.
- Code checks the numbers: if the agent says now but its probability is below 0.5, the code waits instead. There is no median test in this mode, because the cost is the same whether it acts now or later.
- **Tier from the earned limit.** The limit comes from Opus's own **autonomous** record (agent `opus`, prompt `b080bc32f373`), replayed from scores logged before the decision. Size ≤ limit → it executes alone on testnet; ≤ 3 × limit → held for your co-sign (logged, not executed); otherwise refused.
- If it waits, the request comes back next round. After 8 rounds without acting, it expires (logged).
- **Every decision is scored**, now or wait: pinball on its range, and Brier on whether executing now actually beat waiting (for a sell, the price fell over the window; for a buy, it rose). Request scores are logged on HCS but **never feed the ladder**: the limit is earned only by the agent's own trading.

The timeline shows each request, every decision round with its reason and range, the action, the swap and the score.

## Architecture

```
            mainnet SaucerSwap pool (read only, via Hashio)
                   │ price path, volatility, swap costs
                   ▼
  ┌────────── market snapshot (one per round, shared) ──────────┐
  │                                                              │
  ▼                                                              ▼
Opus 5.5 ─ forecast + reason            Sonnet 5.5 ─ forecast + reason
  │  hard skip (code) · earned limit → tier (from scores logged before now)
  ▼
HCS forecast message  ── its consensus timestamp = start of this agent's window
  │
  ├─ acts alone → SaucerSwap V2 swap on Hedera TESTNET at the exact size → HCS execution message
  ├─ needs co-sign → logged, not executed
  └─ skip / refused → logged
  ▼  (15 min later)
score on MAINNET pool state at the window's start and end blocks → HCS score message
  ▼
next round: the agent sees its new score; the ladder recomputes its limit
```

| File | What it does |
|---|---|
| [`src/quotes.ts`](src/quotes.ts) | Reads the mainnet pool's `slot0` and `liquidity` at one block and applies Uniswap V3 swap maths in exact integer arithmetic. Flags a quote as exact only if the trade stays inside the current liquidity range (next initialized tick from `tickBitmap`). |
| [`src/market.ts`](src/market.ts) | The market snapshot: price history, realized volatility, cost table, all from mainnet blocks. |
| [`src/forecast.ts`](src/forecast.ts) | The prompt, the structured-output schema, the hard-skip rule, and the parallel round for both agents. |
| [`src/scorer.ts`](src/scorer.ts), [`src/rules.ts`](src/rules.ts) | Pinball loss and Brier score. Scoring a window from mainnet pool state, and `verifyScore`, which re-reads the logged blocks and recomputes the score. |
| [`src/limit.ts`](src/limit.ts) | The earned-limit ladder and the tiers. |
| [`src/hcs.ts`](src/hcs.ts) | The HCS topic, chunked messages, and reading them back from the mirror node. |
| [`src/executor.ts`](src/executor.ts) | Testnet swaps through the SaucerSwap V2 router: exact size, simulated first, checked against the mirror node afterwards. |
| [`src/request.ts`](src/request.ts) | User requests: the queue, the now-or-wait decision, its tier from Opus's earned limit, execution, and scoring of each decision. |
| [`src/run.ts`](src/run.ts), [`src/loop.ts`](src/loop.ts) | One round end to end, scoring of finished windows, and the 15-minute loop. |
| [`ui/`](ui/) | The timeline. A static page that reads the topic from the mirror node and recomputes every limit with the same `limit.ts` code. |

### What is on the log

Every message is JSON on topic `0.0.11727997`, written only by the agent's account (the topic has a submit key and no admin key, so it can't be edited or deleted).

- **forecast**: agent, model, prompt version, the snapshot block and pool state, the block numbers of the price history, a sha256 of the exact prompt the agent saw, the fed-back scores verbatim, the forecast, the hard-skip result, the limit at decision time, the tier and the action.
- **execution**: chosen and executed size, the testnet transaction, the HBAR and USDC that actually moved.
- **score**: the start and end blocks with their pool state, the actual move, beat-hold, pinball, Brier, and the forecast's action and tier.
- **request forecast**: the request (direction, size, when it was made, round number), the snapshot, a sha256 of the exact prompt, the forecast, the code's check, the limit with the record it came from, the tier and the action (now, wait, needs co-sign, refused). A swap it runs gets an execution message carrying the request ID.
- **request score**: the window's blocks and pool state, the actual move, whether executing now beat waiting, pinball and Brier.

Messages larger than 1 KB are split into HCS chunks; readers join them by their shared first transaction ID.

## Scoring and the earned limit

**Window.** Each agent's window starts at the HCS consensus timestamp of **its own** forecast message, and lasts 15 minutes. Start and end are the first mainnet blocks at or after those times. The 15-minute horizon came from 7 days of measured moves vs swap costs ([`data/horizon-samples-2026-12-03.json`](data/horizon-samples-2026-12-03.json)).

**Scores.**
- **Pinball loss** of P10, P50 and P90 against the actual % move: rewards ranges that are both accurate and tight.
- **Brier score** of `p_beat_hold` against whether the candidate actually beat holding. This is the model's own stated confidence, held to account.

**Verdict per window**, trades and skips alike:
- **GOOD**: the actual move is inside P10–P90, Brier < 0.25, and pinball is no worse than a simple baseline.
- **BAD**: the actual move is outside P10–P90, or Brier > 0.36.
- Otherwise **NEUTRAL**.

The baseline is a normal distribution built from the logged volatility: P10/P90 = ∓1.2816 × the 15-minute standard deviation, P50 = 0. It stops an agent from earning trust with uselessly wide ranges. Real price moves have fatter tails than a normal, so this is a simple formula anyone could use, not the best possible forecaster.

**The ladder.** A new agent starts at **200 HBAR**.
- GOOD → ×1.25, up to 500.
- BAD → ×0.5, down to 25.
- No rise before 4 graded windows, and no rise while the P10–P90 coverage of the last 12 windows is below 60%.

The limit for a decision is computed only from scores logged **before** that forecast, so a later score can't leak into an earlier decision. The timeline page recomputes this in the browser and checks it against the limit each forecast logged.

**Verify a score yourself.** Each score message carries the start and end blocks and the pool state at each. Re-read them on mainnet and recompute: `verifyScore` in [`src/scorer.ts`](src/scorer.ts) requires an exact match.

## Setup

Requires Node 24.

```bash
npm install
cp .env.example .env     # then fill in your own values
npm run typecheck
```

`.env` needs a Hedera **testnet** account ID and its DER-encoded private key ([portal.hedera.com](https://portal.hedera.com)), and an Anthropic API key. Reading mainnet prices needs no account.

| Command | What it does |
|---|---|
| `npx tsx src/quotes.ts` | Live mainnet quotes for several sizes (no keys) |
| `npx tsx src/forecast.ts` | Dry run: live snapshot plus the exact prompt, no model call |
| `npx tsx --env-file=.env src/testnet-swap.ts` | Testnet pool check; add `--execute` for one 10 HBAR swap compared with the formula's prediction |
| `npx tsx --env-file=.env src/run.ts --create-topic "<memo>"` | Create your own log topic (submit key = your key) |
| `npx tsx --env-file=.env src/run.ts --round --topic <id>` | One round, both agents |
| `npx tsx --env-file=.env src/run.ts --score --topic <id>` | Score every finished window |
| `caffeinate -is npx tsx --env-file=.env src/loop.ts --topic <id>` | The 15-minute loop (macOS `caffeinate` keeps the machine awake) |
| `npx tsx src/request.ts sell 100` | Queue a request (`buy 100` for a buy; `--list` shows the queue and each request's status). The running loop picks it up at the next round. |
| `npx tsx --env-file=.env src/dev-test.ts` | End-to-end test on a fresh dev topic with hand-written stand-in forecasts (~20 min, one real testnet swap) |
| `npm run ui` | Rebuild the timeline bundle (`ui/app.js`) |

The one-off testnet setup (`npx tsx --env-file=.env src/executor.ts --setup`) approves the router to spend testnet USDC and sells 220 test HBAR for USDC, so buys are possible.

## ENS: look the agents up by name

Each agent has an ENS name on Sepolia (ENSv2): **`hindsight-opus.eth`** and **`hindsight-sonnet.eth`**. Their text records carry the agent's live earned limit, its tiers, windows graded, coverage, verdict counts, model, prompt version and the HCS topic to verify against, so anyone (a person or another agent) can look an agent up by name and learn how far it may be trusted.

- A publisher ([`src/ens/publish.ts`](src/ens/publish.ts)) recomputes each record from the HCS topic with the same ladder code ([`src/ens/record.ts`](src/ens/record.ts)) and writes only changed records, every 5 minutes (`npx tsx --env-file=.env src/ens/publish.ts --watch`).
- Records live in an ENSv2 PermissionedResolver (`0x2270b5fd68016455E26A693e48BC98107AEbD10f`, set up by [`src/ens/resolver.ts`](src/ens/resolver.ts)); the publisher's key is granted only the text-record roles through Enhanced Access Control. In this demo the same key also owns both names; separate owner and publisher keys are the next step.
- Live demo: **https://hindsight-lime-omega.vercel.app/ens.html** resolves both names through the ENS Universal Resolver and checks every record against the HCS log in your browser. Nothing is hard-coded. ENS can lag one graded window.
- Names were registered with [`src/ens/register.ts`](src/ens/register.ts), paid in ENS's Sepolia MockUSDC test token. Registration txs: `hindsight-opus.eth` `0x70163433e250960b559ad78216738d3f7300008626a7125a6aa8862b962ce2ff`, `hindsight-sonnet.eth` `0x49188eb27c61c36a942bd25653aeec822791998d8d0181ca5ee542d1cc69025a`.

## Honest limits

- **Swaps run on Hedera testnet; grading uses mainnet prices.** The testnet pool is thin and its price is not the market's, so it executes the agent's decision but plays no part in grading. Testnet pool: USD Coin `0.0.5449` / WHBAR, 0.30% fee. Router `0.0.1414040`.
- **Co-sign trades are logged, not executed.** The co-sign tier is enforced (the swap doesn't run), but there is no approval flow yet to let a human co-sign it.
- **The normal baseline is simple.** See above.
- **"high" effort isn't equal compute across models.** Both agents run at effort `high`, but that setting doesn't mean the same amount of thinking for Opus and Sonnet.
- **Records are per prompt version.** The prompt (instructions plus the config values written into it) is hashed (`b080bc32f373` for both agents). A changed prompt starts a separate record; records are never mixed. The overconfident stress test has its own agent name, prompts and topics, so it never mixes with the real records. Even when told to be overconfident, first plainly (prompt version `2795b571f2fc`) and then with numbers (`634f17af1263`), Opus stayed calibrated: it skipped every round, and the stress-test limit stayed at 200. Request decisions have their own prompt (`5cfa7ea3452a`) and their own scores, which never feed the ladder.
- **The first commit is large.** The first commit (4 Dec) bundles steps 1–4, 6, 7 and 9, built on 3–4 Dec; most of its size is the horizon data file (14,126 lines) and `package-lock.json` (5,119 lines). The code in it is about 1,500 lines; every later step is its own commit.
- **Gaps are real.** The loop runs on a laptop; while it sleeps, no rounds run and those windows are missing from the record. Nothing is back-filled. A forecast made just before a gap is still scored afterwards, on the mainnet blocks at its window's actual start and end, and a gap never counts as a bad window.

## How AI was used

I designed Hindsight. Claude Code wrote most of the code that carries out that design.

**Design, mine**
- The idea: before each swap, the agent logs a forecast of how the trade will do compared with holding. That forecast is logged on Hedera before the swap, and the scored record sets how much the agent may do on its own.
- What the agent returns: P10, P50 and P90 of the percent price change, a candidate buy or sell with a size, its own stated probability of beating holding, trade or skip, and a one-line reason.
- A skip, chosen by the agent or forced by the code, is logged on HCS and scored on the candidate the agent named, the same way a real trade is scored.
- The competing pair: Opus 5.5 versus Sonnet 5.5. They see one shared market snapshot, with the same instructions and the same prompt version, so the only difference is the model. Each agent is fed back only its own scores.
- Scoring uses mainnet SaucerSwap HBAR/USDC quotes, over a 15-minute horizon. Each window starts at that forecast's own HCS timestamp.
- The code hard-blocks a trade when the agent's median move in the chosen direction does not cover the quoted cost.
- The earned-limit ladder: the scored record decides whether the agent acts alone, needs a co-sign, or is refused.
- The overconfident prompt is kept only as a demo stress test, not as a third competitor.
- The novelty framing: the scored probability is the model's own stated confidence.

**Code, written with Claude Code**
- The scaffold, the testnet swap check, the quote reader, the HCS log, the executor and the scorer.
- The local checks, which Claude Code ran and reported.
