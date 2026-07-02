// ============================================================================
//  LINEUP-AWARE FIRST-INNING OFFENSE MODEL
// ============================================================================
//
//  The first inning is the most lineup-dependent inning in baseball: you are
//  guaranteed to face the 1-2-3 hitters (and 4-5 if they reach). This module
//  estimates P(team scores >= 1 run in the 1st) directly from the top of the
//  order, instead of a heavily-regressed team-season rate.
//
//  Method (transparent, no Monte-Carlo — exact state propagation):
//    1. Each hitter's season OBP/SLG is shrunk toward league, then adjusted for
//       the platoon matchup vs the starting pitcher's hand.
//    2. OBP/SLG are turned into a per-PA event vector {OUT,BB,1B,2B,3B,HR} by
//       scaling a league-average event shape so the totals reproduce that
//       hitter's OBP (on-base sum) and SLG (total bases / AB).
//    3. A half-inning is propagated exactly through the 24 (outs x base-state)
//       transient states until 3 outs or a run scores. We only need "did >=1
//       run score", so any run-scoring event is absorbing.
//    4. The whole thing is anchored in odds space so a league-average lineup
//       maps to exactly DEFAULT_LEAGUE_SCORE (0.293) — keeping it consistent
//       with the pitcher/park odds-ratio combine in model.mjs.
//
//  Inputs needed per hitter (in src/data.mjs): { name, bats:'L'|'R'|'S', obp, slg, pa? }
//  Inputs needed per pitcher: throws:'L'|'R' (in PITCHERS).
// ============================================================================

import { DEFAULT_LEAGUE_SCORE } from './model.mjs';

// --- League-average per-PA event rates (approx modern MLB). --------------------------------
// Chosen so league OBP ~= .311 and league SLG ~= .407, internally consistent below.
const LG = { bb: 0.090, s1: 0.140, s2: 0.045, s3: 0.004, hr: 0.032 };
const LG_OUT = 1 - (LG.bb + LG.s1 + LG.s2 + LG.s3 + LG.hr); // ~0.689
const LG_OBP = LG.bb + LG.s1 + LG.s2 + LG.s3 + LG.hr;       // ~0.311
const LG_AB = 1 - LG.bb;                                     // PAs that are at-bats
const LG_TB = LG.s1 + 2 * LG.s2 + 3 * LG.s3 + 4 * LG.hr;
const LG_SLG = LG_TB / LG_AB;                                // ~0.407

// Hit-type shares among hits (exclude walks): used as the base shape before a power tilt.
const HIT_SHARE = (() => {
  const tot = LG.s1 + LG.s2 + LG.s3 + LG.hr;
  return { s1: LG.s1 / tot, s2: LG.s2 / tot, s3: LG.s3 / tot, hr: LG.hr / tot };
})();

// --- Shrinkage of season rates toward league (stabilizes small samples). -------------------
const K_OBP = 150; // PA-equivalent prior weight
const K_SLG = 120;
const DEFAULT_PA = 300;
const shrink = (val, lg, k, pa) => (val * pa + lg * k) / (pa + k);

// --- Folding the starting pitcher in at the COMPONENT level. --------------------------------
// His season opponent OBP/SLG-allowed (a far more stable signal than 1st-inning runs) is
// shrunk toward league by batters faced, then applied to each hitter: OBP via log5 (odds-ratio,
// since OBP is a probability) and SLG via a multiplicative league ratio (SLG isn't a probability).
const K_P_OBP = 250;
const K_P_SLG = 300;
const DEFAULT_BF = 350;
// First-inning opponent line (MLB sitCode i01). The bet is about the FIRST inning specifically,
// and a starter's first frame can differ sharply from his full-game line (he is settling in and
// always faces the top of the order). When the 1st-inning line is known we treat the full-season
// line as the PRIOR and update it toward the 1st-inning sample, weighted by 1st-inning batters
// faced. The priors are deliberately strong: 1st-inning samples are only ~40-80 BF over a season,
// so a hot/cold first-inning line is pulled most of the way back to the full-game profile and
// can't run away on noise (e.g. a 19-BF sample barely moves the number).
//
// Prior weights validated on 2,563 point-in-time starts (sp-firstinn-eval.mjs): a pitcher's own
// first-inning run-suppression is only weakly repeatable (split-half r~0.18, full r~0.30) and
// stabilizes slowly — the out-of-sample-optimal shrink is ~146 BF. And since the season line
// (the prior here) already captures overall quality, the split-SPECIFIC signal is weaker still,
// so we shrink at/above that mark. Earlier values (90/110) over-trusted small splits: a 58-BF
// line got ~40% weight (fair is ~28%), which is what inflated e.g. the Cubs U0.5 number.
const K_P1_OBP = 150;
const K_P1_SLG = 180;
const log5 = (b, p, l) => { const o = (b / (1 - b)) * (p / (1 - p)) / (l / (1 - l)); return o / (1 + o); };
// A pitcher arg may be just a hand ('L'/'R') or {throws, obpAllowed, slgAllowed, bf, obpAllowed1, slgAllowed1, bf1}.
const normPitcher = (p) => (typeof p === 'string' ? { throws: p } : (p || { throws: 'R' }));

// The opponent OBP/SLG the fold actually applies: full-season line shrunk to league by batters
// faced, then (when present) updated toward the 1st-inning line by 1st-inning BF. Returns null
// when the starter has no opponent line at all. Exposed so the explain view shows the exact number.
export function effectiveOppLine(pitcher) {
  const sp = normPitcher(pitcher);
  if (sp.obpAllowed == null || sp.slgAllowed == null) return null;
  const bf = sp.bf ?? DEFAULT_BF;
  let obp = shrink(sp.obpAllowed, LG_OBP, K_P_OBP, bf);
  let slg = shrink(sp.slgAllowed, LG_SLG, K_P_SLG, bf);
  let usedFirstInn = false;
  if (sp.obpAllowed1 != null && sp.slgAllowed1 != null && (sp.bf1 ?? 0) > 0) {
    obp = shrink(sp.obpAllowed1, obp, K_P1_OBP, sp.bf1); // shrink 1st-inn sample toward full-season prior
    slg = shrink(sp.slgAllowed1, slg, K_P1_SLG, sp.bf1);
    usedFirstInn = true;
  }
  return { obp, slg, usedFirstInn, bf1: sp.bf1 ?? 0 };
}

// --- Platoon multipliers (batter hand vs pitcher hand). Modest, league-ish. ----------------
// Switch hitters always bat from the favorable side -> small opposite-hand style bump.
function platoon(bats, throws) {
  if (bats === 'S') return { om: 1.01, sm: 1.02 };
  const opp = (bats === 'L' && throws === 'R') || (bats === 'R' && throws === 'L');
  if (opp) return bats === 'L' ? { om: 1.02, sm: 1.04 } : { om: 1.03, sm: 1.05 };
  // same-hand penalty; lefty-vs-lefty is the harshest split in baseball
  return bats === 'L' ? { om: 0.93, sm: 0.88 } : { om: 0.99, sm: 0.98 };
}

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// Season OBP/SLG shrunk toward league, platoon-adjusted for the pitcher's hand, then (if the
// starter's opponent line is known) matchup-adjusted for the pitcher's quality via log5/ratio.
// Exposed so the explain view can show exactly what the engine "sees" for each hitter.
function adjustedRates(b, pitcher) {
  const sp = normPitcher(pitcher);
  const pa = b.pa ?? DEFAULT_PA;
  let obp = shrink(b.obp, LG_OBP, K_OBP, pa);
  let slg = shrink(b.slg, LG_SLG, K_SLG, pa);
  const { om, sm } = platoon(b.bats, sp.throws);
  obp *= om; slg *= sm;
  const eff = effectiveOppLine(sp);
  if (eff) {
    obp = log5(obp, eff.obp, LG_OBP);   // odds-ratio combine on the on-base probability
    slg = slg * (eff.slg / LG_SLG);      // relative power suppression/inflation vs league
  }
  return { obp: clamp(obp, 0.12, 0.55), slg: clamp(slg, 0.18, 0.95), pa };
}

// Turn one hitter's OBP/SLG into a per-PA event vector that reproduces both numbers.
// Walks scale with OBP; the hit mix is tilted by a power factor solved to match SLG.
export function batterEvents(b, pitcher) {
  const { obp, slg } = adjustedRates(b, pitcher);

  let bb = LG.bb * (obp / LG_OBP);     // higher-OBP hitters walk a bit more
  bb = Math.min(bb, obp * 0.6);         // walks are never the majority of times-on-base
  const hits = obp - bb;                // total hits per PA
  const ab = 1 - bb;                    // at-bats per PA

  // Solve power factor pf so SLG(pf) == slg. Tilt 2B/3B/HR shares by pf; singles fixed weight.
  const slgFor = (pf) => {
    const w1 = HIT_SHARE.s1, w2 = HIT_SHARE.s2 * pf, w3 = HIT_SHARE.s3 * pf, wh = HIT_SHARE.hr * pf;
    const s = w1 + w2 + w3 + wh;
    const h1 = hits * (w1 / s), h2 = hits * (w2 / s), h3 = hits * (w3 / s), hh = hits * (wh / s);
    return (h1 + 2 * h2 + 3 * h3 + 4 * hh) / ab;
  };
  let lo = 0.1, hi = 8;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (slgFor(mid) < slg) lo = mid; else hi = mid; }
  const pf = (lo + hi) / 2;
  const w1 = HIT_SHARE.s1, w2 = HIT_SHARE.s2 * pf, w3 = HIT_SHARE.s3 * pf, wh = HIT_SHARE.hr * pf;
  const s = w1 + w2 + w3 + wh;
  return {
    out: 1 - obp,
    bb,
    s1: hits * (w1 / s), s2: hits * (w2 / s), s3: hits * (w3 / s), hr: hits * (wh / s),
  };
}

// --- Base-state advancement (deterministic, documented). -----------------------------------
// bases = 3-bit mask: bit0 = runner on 1B, bit1 = 2B, bit2 = 3B. Returns {bases, runs}.
const R1 = (b) => b & 1, R2 = (b) => (b >> 1) & 1, R3 = (b) => (b >> 2) & 1;

function advWalk(b) {
  const r1 = R1(b), r2 = R2(b), r3 = R3(b);
  let n2 = r2, n3 = r3, runs = 0;
  if (r1) { n2 = 1; if (r2) { n3 = 1; if (r3) runs = 1; } }   // only forced runners move
  return { bases: 1 | (n2 << 1) | (n3 << 2), runs };
}
// Single: runner on 3B & 2B score-ish? Use a clean one-base advance (3B scores).
function advSingle(b) { return { bases: 1 | (R1(b) << 1) | (R2(b) << 2), runs: R3(b) }; }
// Double: batter to 2B, 1B->3B, runners from 2B/3B score.
function advDouble(b) { return { bases: (1 << 1) | (R1(b) << 2), runs: R2(b) + R3(b) }; }
// Triple: batter to 3B, everyone scores.
function advTriple(b) { return { bases: 1 << 2, runs: R1(b) + R2(b) + R3(b) }; }
// HR: bases clear, batter + all runners score.
function advHR(b) { return { bases: 0, runs: 1 + R1(b) + R2(b) + R3(b) }; }

// Exact half-inning propagation -> raw P(>=1 run) for an ordered set of batters.
function rawInningScore(order) {
  const ev = order.map((b) => b._ev);          // precomputed event vectors
  let dp = new Map([[0, 1]]);                   // key = outs<<3 | bases ; only "0 runs so far"
  let scored = 0;
  const n = ev.length;
  for (let i = 0; i < 60; i++) {                // cycle the order until the inning resolves
    const e = ev[i % n];
    const next = new Map();
    const add = (k, p) => next.set(k, (next.get(k) || 0) + p);
    for (const [state, p] of dp) {
      const outs = state >> 3, bases = state & 7;
      // out (third out ends the inning scoreless for this mass)
      if (outs + 1 < 3) add(((outs + 1) << 3) | bases, p * e.out);
      const hit = (adv, prob) => {
        const { bases: nb, runs } = adv(bases);
        if (runs >= 1) scored += p * prob; else add((outs << 3) | nb, p * prob);
      };
      hit(advWalk, e.bb); hit(advSingle, e.s1); hit(advDouble, e.s2);
      hit(advTriple, e.s3); hit(advHR, e.hr);
    }
    dp = next;
    let mass = 0; for (const v of dp.values()) mass += v;
    if (mass < 1e-12) break;
  }
  return scored;
}

// Reused by the full-game simulator (totals model): the exact base-advancement physics and the
// league-average event vector, so a simulated inning uses the SAME transitions as the 1st-inning DP.
export { advWalk, advSingle, advDouble, advTriple, advHR };
export const LG_OBP_X = LG_OBP, LG_SLG_X = LG_SLG;

// Anchor: what does this engine give a league-average 9-man lineup (neutral platoon)?
const LG_BATTER_EV = batterEvents({ bats: 'S', obp: LG_OBP, slg: LG_SLG, pa: 100000 }, 'R');
export { LG_BATTER_EV };
const RAW_LEAGUE = rawInningScore(Array.from({ length: 9 }, () => ({ _ev: LG_BATTER_EV })));

const oddsOf = (p) => p / (1 - p);
const ANCHOR = oddsOf(DEFAULT_LEAGUE_SCORE) / oddsOf(RAW_LEAGUE); // shift league avg -> 0.293 in odds

// PUBLIC: P(team scores >=1 in the 1st) for a given ordered lineup vs a starter.
// `lineup`  = array of { name, bats, obp, slg, pa? } in batting order (>=3; padded to 9 w/ league).
// `pitcher` = 'L'/'R' hand, or { throws, obpAllowed, slgAllowed, bf } to fold the SP into the order.
// Returns { pScore, rawScore, used } where pScore is league-anchored and ready for the odds-ratio.
export function lineupScoreProb(lineup, pitcher = 'R') {
  if (!lineup || lineup.length < 3) return null;
  const sp = normPitcher(pitcher);
  const order = lineup.slice(0, 9).map((b) => ({ ...b, _ev: batterEvents(b, sp) }));
  while (order.length < 9) order.push({ _ev: LG_BATTER_EV }); // bottom of order rarely bats in 1st
  const raw = rawInningScore(order);
  const O = oddsOf(raw) * ANCHOR;
  return { pScore: O / (1 + O), rawScore: raw, used: Math.min(lineup.length, 9) };
}

// PUBLIC: P(a league-average lineup scores in the 1st vs this pitcher), league-anchored.
// Used as the pitcher term (pPitcher) when no batting lineup is available, so the SP's quality
// still enters through the SAME component engine rather than the noisy 1st-inning runs stat.
export function pitcherScoreProb(pitcher) {
  const sp = normPitcher(pitcher);
  const lg = Array.from({ length: 9 }, () => ({ bats: 'S', obp: LG_OBP, slg: LG_SLG, pa: 1e6 }));
  return lineupScoreProb(lg, sp);
}

// Per-batter breakdown for the explain view: raw season line + what the engine actually uses
// (shrunk + platoon- and, when known, pitcher-adjusted), plus the resulting team P(score).
export function lineupScoreDetail(lineup, pitcher = 'R') {
  if (!lineup || lineup.length < 3) return null;
  const sp = normPitcher(pitcher);
  const batters = lineup.slice(0, 9).map((b) => {
    const adj = adjustedRates(b, sp);
    return {
      name: b.name ?? '?', bats: b.bats ?? 'R',
      obp: b.obp, slg: b.slg, pa: b.pa ?? DEFAULT_PA,
      obpAdj: adj.obp, slgAdj: adj.slg,
    };
  });
  const res = lineupScoreProb(lineup, sp);
  return { batters, pScore: res.pScore };
}

// Exposed for docs/tests.
export const LINEUP_LEAGUE = { OBP: LG_OBP, SLG: LG_SLG, rawLeagueScore: RAW_LEAGUE };

// Internals exposed for the health check (verify.mjs) — not part of the normal API.
export const _test = { batterEvents, adjustedRates, effectiveOppLine, rawInningScore, log5, LG_OUT, LG_OBP, LG_SLG };
