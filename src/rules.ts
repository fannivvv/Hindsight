// The two proper scoring rules, with no dependencies, so the scorer (Node) and the timeline UI
// (browser, via limit.ts) use the SAME code. Moved here from scorer.ts on 4 Dec; scorer re-exports them.

function check(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`scoring rule check failed: ${msg}`);
}

/** Pinball (quantile) loss of quantile q at level tau, for outcome y. */
export function pinball(tau: number, q: number, y: number): number {
  check(tau > 0 && tau < 1, "tau in (0,1)");
  const d = y - q;
  const loss = Math.max(tau * d, (tau - 1) * d);
  check(loss >= 0, "pinball loss >= 0");
  return loss;
}

/** Brier score of probability p for a yes/no outcome. */
export function brier(p: number, outcome: boolean): number {
  check(p >= 0 && p <= 1, "probability in [0,1]");
  const b = (p - (outcome ? 1 : 0)) ** 2;
  check(b >= 0 && b <= 1, "brier in [0,1]");
  return b;
}
