// ============================================================================
//  FULL-GAME RUN-TOTAL SIMULATOR  (Over/Under totals model)
// ============================================================================
//  Reuses the first-inning engine's trusted pieces — batterEvents() (each
//  hitter's OBP/SLG -> per-PA event vector vs a specific pitcher) and the exact
//  base-advancement physics (advWalk/advSingle/...) — and wraps them in a
//  seeded Monte-Carlo simulation of a whole game, so we get the DISTRIBUTION of
//  total runs (not just an expected value) and can price any Over/Under line.
//
//  What the sim models that a formula can't:
//    • lineup turnover — who leads off each inning (the #1 driver of scoring)
//    • starter -> bullpen: the SP faces ~SP_BF_CAP batters, then a pen line
//    • skipped bottom of the 9th when the home team already leads (lowers totals)
//    • walk-offs (the winning run ends the inning — caps extra runs)
//    • extra innings with the runner-on-2nd ghost rule (adds a few runs)
//
//  Calibration: event vectors reproduce each hitter's real OBP/SLG, so the sim
//  is on an absolute scale already. RUN_ENV is a single global knob tuned once
//  (in totals-eval) so league-average inputs reproduce the league average total.
//  Park is a per-game run multiplier. Everything is SEEDED, so a logged
//  prediction settles against a stable number (no Monte-Carlo drift run to run).
// ============================================================================

import { batterEvents, advWalk, LG_OBP_X, LG_SLG_X } from './lineup.mjs';

// Calibration overrides (backtest / A-B only). Every calibration constant below defaults to its
// SHIPPED value; set the matching env var to replay an older calibration without editing this file.
// The live bot never sets these, so production always uses the shipped defaults. Used by
// scripts/playable-record.mjs to grade the model BEFORE vs AFTER a calibration change.
//   RUN_ENV_MULT   -> RUN_ENV.obpMult & .slgMult   (old model: 1.01)
//   TEMP_COEF_COLD -> cold-side temp slope          (old flat model: 0.00202)
//   TEMP_COEF_WARM -> warm-side temp slope          (old flat model: 0.00202)
//   TEMP_BASE      -> temp pivot in F               (default 72)
//   OVER_CAL       -> P(over) shrink                (old model: 0.90)
const _envNum = (k, d) => (process.env[k] != null && process.env[k] !== '' && !Number.isNaN(Number(process.env[k])) ? Number(process.env[k]) : d);

// Global run-environment calibration: a single knob that scales every hitter's OBP/SLG so the sim
// reproduces the CURRENT league run environment. Re-tuned 2026-07 against real finals with the
// live temperature term applied (totals-eval --temp): the prior 1.01 was calibrated to a ~8.6-run
// league and under-predicted 2026's higher-scoring slate by ~0.8 runs across both a hot (Jul) and a
// cool (Apr) window. 1.07 centres the live (temp-adjusted) bias to ≈0 on both windows (hot +0.22,
// cool -0.13, ~200 games) — mean actual now ~9.4-9.8. Re-run totals-eval --temp on a hot AND a cool
// window and nudge this if the league run environment shifts again (keep both window biases near 0).
export const RUN_ENV = { obpMult: _envNum('RUN_ENV_MULT', 1.07), slgMult: _envNum('RUN_ENV_MULT', 1.07) };
export const DEFAULT_SIMS = 40000;
export const SP_BF_CAP = 24;            // ~batters a starter faces before the pen (~5.5 IP); tune in validation

// Game-time temperature run term — ASYMMETRIC. RE-FIT 2026-07 on 2026 finals (totals-eval --temp)
// after the archive-weather fix. The old flat ~2.0%/10F was too weak on cold days and a single linear
// slope can't fit the data: the temp EFFECT is asymmetric. Residuals by bucket (cool Apr + hot Jul):
//   BELOW 72F, both windows over-predict (cool -2.1 R @48F, hot -1.0 R @68F) -> need a STEEP down slope.
//   AT/ABOVE 72F, the signal is weak and window-inconsistent (cool wants +, hot ~flat) -> stay GENTLE.
// So we use a steep cold coef and a gentle warm coef through the 72F pivot. This kills the cold-day
// OVER-prediction (which is what drove cold-day Over busts like the 61F 5/24 pick) without the summer
// over-correction a single strong linear slope caused (4.5% pushed the hot-window bias +0.28->+0.53).
// Shipped 0.0050 cold / 0.0018 warm improves BOTH disjoint windows on BOTH metrics vs the old 2%:
//   cool MAE 3.403->3.351, bias +0.16->-0.09 ; hot MAE 3.591->3.583, bias +0.28->+0.24.
// tempF clamped [40,100]. Re-fit if totals-eval --temp buckets trend off 0.
export const TEMP_COEF_COLD = _envNum('TEMP_COEF_COLD', 0.0050), TEMP_COEF_WARM = _envNum('TEMP_COEF_WARM', 0.0018), TEMP_BASE = _envNum('TEMP_BASE', 72);
export const tempMult = (tempF) => {
  if (tempF == null) return 1;
  const t = Math.max(40, Math.min(100, tempF));
  return 1 + (t < TEMP_BASE ? TEMP_COEF_COLD : TEMP_COEF_WARM) * (t - TEMP_BASE);
};

// Game-time WIND (carry) run term. Wind out to center field carries fly balls (more scoring);
// wind in suppresses them. We do NOT fit the coefficient to our sample — a direct fit was unstable
// (sign flipped across two 2025 windows, corr ~0.06), because per-game totals are too noisy to
// estimate a small mean-shift from a few hundred games. Instead the SHAPE + MAGNITUDE come from
// published carry physics / market pricing (Nathan; full-game reference: 10-15 mph out ~ +0.4-0.8 R,
// 20+ ~ +0.8-1.5 R on an ~8.6-run game), so it can't overfit and its sign can't flip:
//   • 5 mph deadband (below that, wind is gust/measurement/forecast noise)
//   • linear ramp beyond the deadband, out (+) boosts, in (-) suppresses
//   • hard-capped at +15% / -12% so wind can never dominate lineup/pitcher
// windOut = out-to-CF component in mph (from weather.weatherFeatures). Open-air only: dome/retract
// and unknown wind pass windOut=null -> neutral (1). Mirrors weather.weatherScoringOddsMult so the
// NRFI and totals models price wind from ONE physics rule.
export const WIND_DEAD = 5;
export const windMult = (windOut) => {
  if (windOut == null) return 1;
  if (windOut > WIND_DEAD) return 1 + Math.min((windOut - WIND_DEAD) * 0.010, 0.15);   // out: up to +15% by ~20 mph
  if (windOut < -WIND_DEAD) return 1 - Math.min((-windOut - WIND_DEAD) * 0.008, 0.12); // in:  up to -12% by ~20 mph
  return 1;
};
const CLAMP_OBP = [0.12, 0.55], CLAMP_SLG = [0.18, 0.95];
const clamp = (x, [lo, hi]) => Math.min(hi, Math.max(lo, x));

// League-average bullpen fallback (opponents' OBP/SLG allowed) until real pen lines are fetched.
export const LG_PEN = { throws: 'R', obpAllowed: 0.312, slgAllowed: 0.400, bf: 1000 };

// --- seeded RNG (mulberry32) + a cheap string hash for a per-matchup seed --------------------
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }

// --- Stochastic base-running (full-game realism) --------------------------------------------
// bases = 3-bit mask (bit0=1B, bit1=2B, bit2=3B). Advancement probabilities are league-ish and
// collision-free by construction (lead runners are placed first; trailing runners never pass them).
const R1 = (b) => b & 1, R2 = (b) => (b >> 1) & 1, R3 = (b) => (b >> 2) & 1;

function advSingle(b, rng) {
  let n2 = 0, n3 = 0, runs = R3(b);                 // batter->1B; runner on 3B scores
  if (R2(b)) { if (rng() < 0.60) runs++; else n3 = 1; }        // 2B scores 60%, else to 3B
  if (R1(b)) { if (rng() < 0.30 && !n3) n3 = 1; else n2 = 1; } // 1B->3B 30% (if open), else 2B
  return { bases: 1 | (n2 << 1) | (n3 << 2), runs };
}
function advDouble(b, rng) {
  let n3 = 0, runs = R3(b) + R2(b);                 // batter->2B; runners on 2B/3B score
  if (R1(b)) { if (rng() < 0.45) runs++; else n3 = 1; }        // 1B scores 45%, else to 3B
  return { bases: (1 << 1) | (n3 << 2), runs };
}
const advTriple = (b) => ({ bases: 1 << 2, runs: R1(b) + R2(b) + R3(b) });
const advHR = (b) => ({ bases: 0, runs: 1 + R1(b) + R2(b) + R3(b) });

// Sample one plate-appearance outcome from an event vector and advance the bases.
// ev = { out, bb, s1, s2, s3, hr } (sums to 1). Returns { out:true } or { bases, runs }.
function sampleAndAdvance(ev, bases, rng) {
  const u = rng();
  let c = ev.out; if (u < c) return { out: true };
  c += ev.bb; if (u < c) return advWalk(bases);
  c += ev.s1; if (u < c) return advSingle(bases, rng);
  c += ev.s2; if (u < c) return advDouble(bases, rng);
  c += ev.s3; if (u < c) return advTriple(bases);
  return advHR(bases);
}

// Simulate one half-inning. `order` = [{ evSP, evPen }]; the pitcher is the SP while the batting
// side's opposing-SP batters-faced count (bfState.n) is under `cap`, else the pen. Mutates ptr/bfState.
// ghost = runner on 2B to start (extra innings). stopAtRuns = end the half once this many runs score
// this inning (walk-off: the winning run ends the game).
function simHalf(order, ptr, bfState, cap, rng, { ghost = false, stopAtRuns = Infinity } = {}) {
  let outs = 0, bases = ghost ? 0b010 : 0, runs = 0;
  const n = order.length;
  while (outs < 3) {
    const b = order[ptr.n % n];
    const ev = bfState.n < cap ? b.evSP : b.evPen;
    bfState.n++; ptr.n++;
    const res = sampleAndAdvance(ev, bases, rng);
    if (res.out) { outs++; continue; }
    bases = res.bases; runs += res.runs;
    if (runs >= stopAtRuns) break;   // walk-off
  }
  return runs;
}

// One simulated game -> total runs. Home SP pitches the tops (faces away); away SP pitches the
// bottoms (faces home). Handles skipped bottom-9, walk-offs, and extra innings.
function simGame(away, home, rng) {
  const aPtr = { n: 0 }, hPtr = { n: 0 };
  const hBf = { n: 0 };   // home staff's batters faced (in the tops)
  const aBf = { n: 0 };   // away staff's batters faced (in the bottoms)
  let aRuns = 0, hRuns = 0, inning = 1;
  for (;;) {
    const extra = inning >= 10;
    aRuns += simHalf(away.order, aPtr, hBf, home.spCap, rng, { ghost: extra });
    // Bottom half: skip if the home team already leads entering the last of the 9th+.
    if (!(inning >= 9 && hRuns > aRuns)) {
      const deficit = aRuns - hRuns;                       // runs home needs to take the lead = deficit+1
      const stopAtRuns = inning >= 9 ? deficit + 1 : Infinity;
      hRuns += simHalf(home.order, hPtr, aBf, away.spCap, rng, { ghost: extra, stopAtRuns });
    }
    if (inning >= 9 && aRuns !== hRuns) break;
    if (++inning > 30) break;                              // safety valve
  }
  return aRuns + hRuns;
}

// Build the 9 event vectors (vs SP and vs pen) for one batting side, applying the run-environment
// calibration and the park run-multiplier to each hitter's inputs first. Pads short lineups to 9.
function buildOrder(lineup, oppSP, oppPen, park) {
  const mk = (b) => {
    const t = {
      bats: b.bats ?? 'R',
      obp: clamp((b.obp ?? LG_OBP_X) * RUN_ENV.obpMult * Math.pow(park, 0.30), CLAMP_OBP),
      slg: clamp((b.slg ?? LG_SLG_X) * RUN_ENV.slgMult * Math.pow(park, 0.70), CLAMP_SLG),
      pa: b.pa ?? 300,
    };
    return { evSP: batterEvents(t, oppSP), evPen: batterEvents(t, oppPen) };
  };
  const order = (lineup ?? []).slice(0, 9).map(mk);
  const filler = { bats: 'S', obp: LG_OBP_X, slg: LG_SLG_X, pa: 1e6 };
  while (order.length < 9) order.push(mk(filler));
  return order;
}

// PUBLIC: simulate a game's total-runs distribution.
//   awayLineup/homeLineup : [{ name?, bats, obp, slg, pa? }] in order
//   awaySP/homeSP         : { throws, obpAllowed, slgAllowed, bf }  (SEASON opp line — no 1st-inn split)
//   awayPen/homePen       : same shape (bullpen aggregate); defaults to league pen
//   park                  : run multiplier for the home park (1.0 neutral)
// Returns { n, mean, hist } where hist is Map(totalRuns -> count).
export function simulateTotals({
  awayLineup, homeLineup, awaySP, homeSP,
  awayPen = LG_PEN, homePen = LG_PEN,
  awaySPCap = SP_BF_CAP, homeSPCap = SP_BF_CAP,
  park = 1, tempF = null, windOut = null, sims = DEFAULT_SIMS, seed,
} = {}) {
  const runMult = park * tempMult(tempF) * windMult(windOut);   // park + temperature + wind run environment
  const rng = mulberry32(seed != null ? seed : hashStr(`${JSON.stringify(awaySP)}|${JSON.stringify(homeSP)}|${runMult}`) ^ 0x9e3779b9);
  const away = { order: buildOrder(awayLineup, homeSP, homePen, runMult), spCap: homeSPCap };
  const home = { order: buildOrder(homeLineup, awaySP, awayPen, runMult), spCap: awaySPCap };
  const hist = new Map();
  let sum = 0;
  for (let i = 0; i < sims; i++) {
    const t = simGame(away, home, rng);
    hist.set(t, (hist.get(t) || 0) + 1);
    sum += t;
  }
  return { n: sims, mean: sum / sims, hist };
}

// P(total > line) and P(total < line) from a histogram. .5 lines never push.
export function probOver(res, line) {
  let over = 0;
  for (const [runs, c] of res.hist) if (runs > line) over += c;
  return over / res.n;
}
export function probUnder(res, line) {
  let under = 0;
  for (const [runs, c] of res.hist) if (runs < line) under += c;
  return under / res.n;
}

// ---- P(over) calibration -------------------------------------------------------------------
// A multiplicative shrink on the sim's raw P(over) (betting probabilities only; the projected
// mean is unchanged). RE-TUNED 2026-07 after the asymmetric temp term landed: the old 0.90 was
// fit to a pre-temp-fix hot window where raw P(over) ran ~4-6pts high. With the temp term fixed
// the RAW over-rate is now well-centered (cool rawΔ ~0 across all lines; hot rawΔ +1.3..+2.8), so
// 0.90 OVER-shrank — it drove calibrated P(over) 4-8pts LOW, manufacturing a systematic Under lean
// (the same lean that fed the top-EV pick its losing high-total Unders). 0.96 centers the CALIBRATED
// over-rate on both disjoint windows: cool calΔ now -4.7/-1.9/-2.0/-1.4, hot -1.2/-0.7/+0.9/+1.3
// (@7.5/8.5/9.5/10.5) vs the old -8.4/-5.2/-4.6/-3.6 (cool). Re-fit if a fresh totals-eval over-rate
// check drifts from ~0. Set OVER_CAL = 1 to disable.
export const OVER_CAL = _envNum('OVER_CAL', 0.96);

// Calibrated { over, under, push } at a line, preserving integer-line push mass. Use this for EV.
export function overUnderCal(res, line) {
  const overRaw = probOver(res, line);
  const underRaw = probUnder(res, line);
  const push = Math.max(0, 1 - overRaw - underRaw);
  const over = OVER_CAL * overRaw;
  const under = Math.max(0, 1 - over - push);
  return { over, under, push };
}
