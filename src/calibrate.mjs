import { u05Prob } from './model.mjs';

// Pearson correlation.
export function pearson(xs, ys) {
  const n = xs.length;
  const mx = xs.reduce((a, c) => a + c, 0) / n;
  const my = ys.reduce((a, c) => a + c, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  return sxy / Math.sqrt(sxx * syy || 1e-12);
}

// Convert a test-retest reliability r into a regression constant k (league-average sample units)
// for a sample of size n, where the regressed weight on observed data is n/(n+k) = r.
export function reliabilityToK(r, n) {
  const rr = Math.min(0.98, Math.max(0.03, r));
  return n * (1 - rr) / rr;
}

// MARKET-INDEPENDENT team regression strength, measured from the year-over-year reliability of
// 1st-inning runs/game (how well last season's team rate predicts this season's). Low reliability
// => heavy regression. This replaces fitting k to the betting market (which is circular).
export function estimateTeamK(r1ThisYear, r1LastYear, gp) {
  const teams = Object.keys(r1ThisYear).filter((t) => r1LastYear[t] != null);
  const xs = teams.map((t) => r1LastYear[t]);
  const ys = teams.map((t) => r1ThisYear[t]);
  const r = pearson(xs, ys);
  return { k: Math.round(reliabilityToK(r, gp)), r, n: teams.length };
}

// DIAGNOSTIC ONLY: the single shared k that would make the model best match the no-vig market.
// Not used to drive the model — shown so you can compare the market's *implied* regression to the
// data-driven one. If market-implied k >> data-driven k, the market regresses harder than the
// raw reliability suggests (i.e. it already knows the samples are noisy).
export function marketImpliedK(legs, { kMin = 2, kMax = 400, kStep = 2 } = {}) {
  const usable = legs.filter((l) => l.calibrate && l.novigFair != null);
  if (usable.length < 3) return { k: null, rmse: null, n: usable.length };
  let best = null;
  for (let k = kMin; k <= kMax; k += kStep) {
    let se = 0;
    for (const leg of usable) {
      const { u05 } = u05Prob({ ...leg.inputs, kTeam: k, kPitcher: k });
      se += (u05 - leg.novigFair) ** 2;
    }
    const rmse = Math.sqrt(se / usable.length);
    if (!best || rmse < best.rmse) best = { k, rmse };
  }
  return { ...best, n: usable.length };
}
