// ============================================================================
//  TOTALS MODEL VALIDATION  —  historical calibration & signal check
// ============================================================================
//  For a date range of COMPLETED games, pulls the actual final total + the real
//  posted lineups and starters (via the same MLB Stats API layer the live model
//  uses), runs the game simulator, and reports:
//    • calibration bias  : mean predicted total vs mean actual total
//    • accuracy          : MAE / RMSE vs actual, compared to naive baselines
//    • SIGNAL            : bucket games by predicted total -> do higher
//                          predictions actually score more? (the real test)
//
//  Caveat: hitter/pitcher season lines come from full-season stats (fetchPeople
//  uses season=YYYY), so there is mild look-ahead. This is fine for calibrating
//  the run environment and checking signal; a strict point-in-time backtest
//  would rebuild stats as-of each date. Bullpen = league-average, park = neutral
//  until those tables are wired (they only sharpen an already-centered model).
//
//  Usage:
//    node totals-eval.mjs                      # default 2025-06-01..2025-06-14
//    node totals-eval.mjs 2025-07-01 2025-07-14
//    node totals-eval.mjs 2025-07-01 2025-07-14 --sims 8000
// ============================================================================

import {
  fetchLiveLineups, liveLineupFor, projLineupFor, livePitcherFor, liveMatchupFor,
} from './src/lineups_live.mjs';
import { simulateTotals, probOver, tempMult, windMult, OVER_CAL } from './src/gamesim.mjs';
import { loadBullpens, penFor } from './src/bullpen.mjs';
import { parkFactorFor } from './src/parkfactors.mjs';
import { STADIUMS, weatherFeatures } from './src/weather.mjs';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const API = 'https://statsapi.mlb.com/api/v1';
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const flag = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : def; };
const has = (name) => process.argv.includes(`--${name}`);
const START = args[0] || '2025-06-01';
const END = args[1] || '2025-06-14';
const SIMS = Number(flag('sims', 6000));
const TEMP = has('temp');            // also analyze a game-time temperature run term
const WIND = has('wind');            // also analyze a game-time wind (carry) run term
const ROWS = has('rows');            // also print the per-game projection-vs-final results table
const TOPN = flag('topn', null);     // grade each day's top-N highest-conviction model plays (proxy)

const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const hashStr = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };

async function getJSON(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'totals-ev/1.0' } });
  if (!r.ok) throw new Error(`MLB API ${r.status}`);
  return r.json();
}

// Final totals for a date: [{ away, home, total, status }] for games that finished.
async function finalsFor(date) {
  const sched = await getJSON(`${API}/schedule?sportId=1&date=${date}`);
  const out = [];
  for (const d of sched.dates ?? []) for (const g of d.games ?? []) {
    const state = g.status?.abstractGameState;
    const aS = g.teams?.away?.score, hS = g.teams?.home?.score;
    if (state !== 'Final' || aS == null || hS == null) continue;
    out.push({ away: g.teams.away.team.name, home: g.teams.home.team.name, total: aS + hS });
  }
  return out;
}

const spLine = (p) => (p && p.oppOBP != null && p.oppSLG != null)
  ? { throws: p.throws || 'R', obpAllowed: p.oppOBP, slgAllowed: p.oppSLG, bf: p.bf || 350 }
  : null;

const dates = [];
for (let d = START; d <= END; d = addDays(d, 1)) dates.push(d);

const rows = [];   // { date, matchup, pred, actual, pOver85 }
let skipped = 0;

// Real reliever lines + park factors (season inferred from the range start).
const bullpens = await loadBullpens(Number(START.slice(0, 4)));
process.stderr.write(`  loaded bullpens for ${bullpens.size} teams\n`);

for (const date of dates) {
  let live, finals;
  try { [live, finals] = await Promise.all([fetchLiveLineups(date, { ttlMin: 1e9 }), finalsFor(date)]); }
  catch { continue; }
  const seen = new Set();
  for (const f of finals) {
    const key = `${f.away}@${f.home}`;
    if (seen.has(key)) continue; seen.add(key);            // dedupe doubleheaders
    const awayLineup = liveLineupFor(live, f.away) || projLineupFor(live, f.away);
    const homeLineup = liveLineupFor(live, f.home) || projLineupFor(live, f.home);
    const awayMatch = liveMatchupFor(live, f.away);        // .oppSP = HOME starter
    const homeMatch = liveMatchupFor(live, f.home);        // .oppSP = AWAY starter
    const homeSP = spLine(livePitcherFor(live, awayMatch?.oppSP));
    const awaySP = spLine(livePitcherFor(live, homeMatch?.oppSP));
    if (!awayLineup || !homeLineup || !awaySP || !homeSP) { skipped++; continue; }

    const res = simulateTotals({
      awayLineup, homeLineup, awaySP, homeSP,
      awayPen: penFor(bullpens, f.away), homePen: penFor(bullpens, f.home),
      park: parkFactorFor(f.home), sims: SIMS,
      seed: hashStr(`${date}|${key}`),
    });
    rows.push({ date, matchup: key, home: f.home, when: homeMatch?.gameTime, pred: res.mean, actual: f.total, pOver85: probOver(res, 8.5),
      pOver: { 7.5: probOver(res, 7.5), 8.5: probOver(res, 8.5), 9.5: probOver(res, 9.5), 10.5: probOver(res, 10.5) } });
  }
  process.stderr.write(`  ${date}: ${finals.length} finals, ${rows.filter((r) => r.date === date).length} modeled\n`);
}

if (!rows.length) { console.log('No modelable games in range.'); process.exit(0); }

// --- Report ---------------------------------------------------------------------------------
const n = rows.length;
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const preds = rows.map((r) => r.pred), acts = rows.map((r) => r.actual);
const mPred = mean(preds), mAct = mean(acts);
const mae = (f) => mean(rows.map((r) => Math.abs(f(r) - r.actual)));
const rmse = (f) => Math.sqrt(mean(rows.map((r) => (f(r) - r.actual) ** 2)));

console.log(`\n=== Totals model validation  ${START} .. ${END}  (${n} games, ${SIMS} sims/game) ===`);
console.log(`skipped (missing lineup/SP): ${skipped}`);
console.log(`\nCALIBRATION`);
console.log(`  mean predicted total : ${mPred.toFixed(2)}`);
console.log(`  mean actual total    : ${mAct.toFixed(2)}`);
console.log(`  bias (pred - actual) : ${(mPred - mAct >= 0 ? '+' : '')}${(mPred - mAct).toFixed(2)}`);

console.log(`\nACCURACY (lower MAE = better)`);
console.log(`  model                : MAE ${mae((r) => r.pred).toFixed(2)}  RMSE ${rmse((r) => r.pred).toFixed(2)}`);
console.log(`  baseline (const 8.6) : MAE ${mae(() => 8.6).toFixed(2)}  RMSE ${rmse(() => 8.6).toFixed(2)}`);
console.log(`  baseline (const=mean): MAE ${mae(() => mAct).toFixed(2)}  RMSE ${rmse(() => mAct).toFixed(2)}`);

// SIGNAL: sort by predicted total, split into quintiles, compare avg pred vs avg actual.
console.log(`\nSIGNAL (games bucketed by predicted total — actual should rise with prediction)`);
const sorted = [...rows].sort((a, b) => a.pred - b.pred);
const Q = 5, size = Math.floor(n / Q);
for (let q = 0; q < Q; q++) {
  const slice = sorted.slice(q * size, q === Q - 1 ? n : (q + 1) * size);
  console.log(`  Q${q + 1} (n=${slice.length}): pred ${mean(slice.map((r) => r.pred)).toFixed(2)}  ->  actual ${mean(slice.map((r) => r.actual)).toFixed(2)}`);
}

// Pearson correlation between prediction and outcome (noisy, but should be clearly > 0).
const cov = mean(rows.map((r) => (r.pred - mPred) * (r.actual - mAct)));
const sdP = Math.sqrt(mean(preds.map((x) => (x - mPred) ** 2)));
const sdA = Math.sqrt(mean(acts.map((x) => (x - mAct) ** 2)));
console.log(`\n  corr(pred, actual) = ${(cov / (sdP * sdA)).toFixed(3)}   (single-game totals are very noisy; small positive is expected)`);

// OVER-RATE CALIBRATION — the betting-relevant check. Run totals are right-skewed, so a fair market
// line sits BELOW the mean; what must match reality is the probability MASS past the line, not the
// mean. For each reference line the model's mean P(over) should ≈ the actual fraction of games that
// went over (pushes counted as half). A persistent + Δ means the model over-bets Overs, - means Unders.
console.log(`\nOVER-RATE CALIBRATION (model mean P(over L) vs actual over-rate; the real test for O/U betting)`);
console.log(`  (cal = raw × OVER_CAL ${OVER_CAL}; calΔ is what the live model actually bets on)`);
for (const L of [7.5, 8.5, 9.5, 10.5]) {
  const modelP = mean(rows.map((r) => r.pOver[L]));
  const calP = OVER_CAL * modelP;
  const act = mean(rows.map((r) => (r.actual > L ? 1 : r.actual === L ? 0.5 : 0)));
  console.log(`  @${L.toFixed(1).padStart(4)}: raw ${(modelP * 100).toFixed(1).padStart(5)}%   cal ${(calP * 100).toFixed(1).padStart(5)}%   actual ${(act * 100).toFixed(1).padStart(5)}%   rawΔ ${((modelP - act) * 100 >= 0 ? '+' : '') + ((modelP - act) * 100).toFixed(1)}  calΔ ${((calP - act) * 100 >= 0 ? '+' : '') + ((calP - act) * 100).toFixed(1)}pts`);
}

// --- Optional: per-game results table (projection vs actual final), grouped by date ----------
if (ROWS) {
  console.log(`\n=== PER-GAME RESULTS ${START} .. ${END} ===`);
  const byDate = new Map();
  for (const r of rows) { if (!byDate.has(r.date)) byDate.set(r.date, []); byDate.get(r.date).push(r); }
  for (const date of [...byDate.keys()].sort()) {
    const gs = byDate.get(date).sort((a, b) => Math.abs(b.pred - b.actual) - Math.abs(a.pred - a.actual));
    console.log(`\n${date}`);
    console.log('  ' + 'MATCHUP'.padEnd(42) + 'proj'.padStart(6) + 'final'.padStart(7) + 'err'.padStart(7) + '  side hit');
    for (const r of gs) {
      const err = r.pred - r.actual;
      // "lean" = the side the model would take vs a line AT the actual midpoint is undefined w/o a
      // market line; instead show whether the model's mean landed on the correct side of 8.5 (the
      // most common reference) so you can eyeball directional accuracy.
      const modelSide = r.pred >= 8.5 ? 'Over' : 'Under';
      const actualSide = r.actual > 8.5 ? 'Over' : r.actual < 8.5 ? 'Under' : 'Push';
      const hit = actualSide === 'Push' ? '—' : (modelSide === actualSide ? 'WIN' : 'miss');
      console.log('  ' + r.matchup.padEnd(42) + r.pred.toFixed(1).padStart(6) + String(r.actual).padStart(7) +
        ((err >= 0 ? '+' : '') + err.toFixed(1)).padStart(7) + '   ' + modelSide.padEnd(6) + hit);
    }
    const bias = mean(gs.map((r) => r.pred - r.actual));
    const dmae = mean(gs.map((r) => Math.abs(r.pred - r.actual)));
    const wins = gs.filter((r) => r.actual !== 8.5 && (r.pred >= 8.5) === (r.actual > 8.5)).length;
    const dec = gs.filter((r) => r.actual !== 8.5).length;
    console.log(`  day: n=${gs.length}  bias ${(bias >= 0 ? '+' : '') + bias.toFixed(2)}  MAE ${dmae.toFixed(2)}  vs-8.5 direction ${wins}/${dec}`);
  }
  const totWins = rows.filter((r) => r.actual !== 8.5 && (r.pred >= 8.5) === (r.actual > 8.5)).length;
  const totDec = rows.filter((r) => r.actual !== 8.5).length;
  console.log(`\n  TOTAL vs-8.5 directional: ${totWins}/${totDec} (${(totWins / totDec * 100).toFixed(1)}%)  — note: this is NOT a bet record (no market lines); it's a directional sanity check.`);
}

// --- Optional: daily TOP-N conviction plays (PROXY — no market lines, so hit-rate not ROI) ---
// IMPORTANT: this is NOT a real EV/bet backtest. True EV needs the historical market price + line,
// which we don't have. Here we approximate each game's line as the nearest standard line to the
// projection, take the side the model favours, rank by conviction |P(side) - 0.5|, and grade the
// top N per day against the actual final. It answers "when the model leans hardest, is it right?"
if (TOPN) {
  const N = Math.max(1, Number(TOPN) || 3);
  const LINES = [7.5, 8.5, 9.5, 10.5];
  const pick = (r) => {
    const L = LINES.reduce((best, x) => (Math.abs(x - r.pred) < Math.abs(best - r.pred) ? x : best), LINES[0]);
    const pOver = r.pOver[L];
    const side = pOver >= 0.5 ? 'Over' : 'Under';
    return { L, side, conv: Math.abs(pOver - 0.5) };
  };
  const byDate = new Map();
  for (const r of rows) { if (!byDate.has(r.date)) byDate.set(r.date, []); byDate.get(r.date).push(r); }
  let tW = 0, tL = 0, tP = 0;
  console.log(`\n=== DAILY TOP-${N} CONVICTION PLAYS (PROXY — directional hit-rate, NOT EV/ROI) ===`);
  for (const date of [...byDate.keys()].sort()) {
    const picks = byDate.get(date).map((r) => ({ r, ...pick(r) })).sort((a, b) => b.conv - a.conv).slice(0, N);
    console.log(`\n${date}`);
    let dW = 0, dL = 0, dP = 0;
    for (const p of picks) {
      const a = p.r.actual;
      const res = a === p.L ? 'PUSH' : ((p.side === 'Over') === (a > p.L) ? 'WIN' : 'LOSS');
      if (res === 'WIN') { dW++; tW++; } else if (res === 'LOSS') { dL++; tL++; } else { dP++; tP++; }
      console.log('  ' + p.r.matchup.padEnd(42) + `${p.side} ${p.L}`.padEnd(11) + `proj ${p.r.pred.toFixed(1)}`.padEnd(11) + `final ${a}`.padEnd(11) + res);
    }
    console.log(`  day: ${dW}-${dL}${dP ? `-${dP}` : ''}`);
  }
  const dec = tW + tL;
  console.log(`\n  TOTAL: ${tW}-${tL}${tP ? `-${tP}` : ''}  (${dec ? (tW / dec * 100).toFixed(1) : '0'}% of decisions)`);
  console.log(`  NOTE: hit-rate only — with no historical prices this is NOT ROI. Break-even at -110 is ~52.4%.`);
}

// --- Optional: game-time TEMPERATURE run term -----------------------------------------------
if (TEMP) {
  const CACHE = join('data', 'temphist-cache.json');
  let cache = {}; try { if (existsSync(CACHE)) cache = JSON.parse(readFileSync(CACHE, 'utf8')); } catch { cache = {}; }
  const park = (home) => (STADIUMS[home] ? home : null);
  async function tempAt(home, date, whenISO) {
    const s = STADIUMS[home];
    if (!s) return null;
    if (s.roof === 'dome') return 72;                    // climate-controlled -> neutral
    const key = `${home}|${date}`;
    if (cache[key] !== undefined) return cache[key];
    let t = null;
    try {
      const url = `https://archive-api.open-meteo.com/v1/archive?latitude=${s.lat}&longitude=${s.lon}`
        + `&start_date=${date}&end_date=${date}&hourly=temperature_2m&temperature_unit=fahrenheit&timezone=GMT`;
      const j = await (await fetch(url)).json();
      const times = j?.hourly?.time;
      if (Array.isArray(times) && times.length) {
        const target = whenISO ? new Date(whenISO).getTime() : new Date(`${date}T23:00:00Z`).getTime();
        let bi = 0, bd = Infinity;
        for (let i = 0; i < times.length; i++) { const dt = Math.abs(new Date(`${times[i]}:00Z`).getTime() - target); if (dt < bd) { bd = dt; bi = i; } }
        t = j.hourly.temperature_2m?.[bi] ?? null;
      }
    } catch { t = null; }
    cache[key] = t; return t;
  }
  process.stderr.write('  fetching archive temperatures...\n');
  let i = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (i < rows.length) { const r = rows[i++]; if (park(r.home)) r.temp = await tempAt(r.home, r.date, r.when); }
  }));
  try { mkdirSync('data', { recursive: true }); writeFileSync(CACHE, JSON.stringify(cache)); } catch { /* best-effort */ }

  const tr = rows.filter((r) => typeof r.temp === 'number');
  console.log(`\nTEMPERATURE (${tr.length} games with a game-time temp; residual = actual - predicted)`);
  const tb = [['cold <=60', (t) => t <= 60], ['mild 60-72', (t) => t > 60 && t <= 72], ['warm 72-82', (t) => t > 72 && t <= 82], ['hot >82', (t) => t > 82]];
  for (const [name, test] of tb) {
    const b = tr.filter((r) => test(r.temp)); if (!b.length) continue;
    const resid = mean(b.map((r) => r.actual - r.pred));
    console.log(`  ${name.padEnd(11)} n=${String(b.length).padStart(3)}  mean temp ${mean(b.map((r) => r.temp)).toFixed(0)}F  residual ${(resid >= 0 ? '+' : '') + resid.toFixed(2)}`);
  }
  // Fit residual = k * pred * (temp - 72)  (multiplicative run term, through origin).
  const T0 = 72;
  let sxy = 0, sxx = 0;
  for (const r of tr) { const x = r.pred * (r.temp - T0); const y = r.actual - r.pred; sxy += x * y; sxx += x * x; }
  const k = sxx > 0 ? sxy / sxx : 0;
  const maeTemp = mean(tr.map((r) => Math.abs(r.pred * (1 + k * (r.temp - T0)) - r.actual)));
  const maeNo = mean(tr.map((r) => Math.abs(r.pred - r.actual)));
  const biasTemp = mean(tr.map((r) => r.pred * (1 + k * (r.temp - T0)) - r.actual));
  console.log(`\n  fitted temp term (this window): run mult = 1 + ${k.toFixed(5)} * (tempF - 72)   (~${(k * 10 * 100).toFixed(1)}% runs per +10F)`);
  console.log(`  MAE  no-temp ${maeNo.toFixed(3)}  ->  refit-temp ${maeTemp.toFixed(3)}   bias refit-temp ${(biasTemp >= 0 ? '+' : '') + biasTemp.toFixed(2)}`);

  // Out-of-sample check: apply the SHIPPED coefficient (baked into gamesim.tempMult), not a refit.
  const biasFix = mean(tr.map((r) => r.pred * tempMult(r.temp) - r.actual));
  const maeFix = mean(tr.map((r) => Math.abs(r.pred * tempMult(r.temp) - r.actual)));
  console.log(`  SHIPPED coef:  MAE ${maeFix.toFixed(3)}   bias ${(biasFix >= 0 ? '+' : '') + biasFix.toFixed(2)}   (vs no-temp bias ${(mean(tr.map((r) => r.pred - r.actual))).toFixed(2)})`);
}

// --- Optional: game-time WIND (carry) run term --------------------------------------------
// Does wind blowing out (toward CF) move the FINAL total, on top of the park+temperature model?
// This is the deciding evidence for whether wind belongs in the model. Open-air parks only
// (domes/retractables have no real wind). windOut = wind component toward center field (mph).
if (WIND) {
  const CACHE = join('data', 'wxhist-cache.json');
  let cache = {}; try { if (existsSync(CACHE)) cache = JSON.parse(readFileSync(CACHE, 'utf8')); } catch { cache = {}; }
  async function wxAt(home, date, whenISO) {
    const s = STADIUMS[home];
    if (!s || s.roof === 'dome') return null;            // open-air only
    const key = `${home}|${date}`;
    if (cache[key] !== undefined) return cache[key];
    let rec = null;
    try {
      const url = `https://archive-api.open-meteo.com/v1/archive?latitude=${s.lat}&longitude=${s.lon}`
        + `&start_date=${date}&end_date=${date}&hourly=temperature_2m,wind_speed_10m,wind_direction_10m`
        + `&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=GMT`;
      const j = await (await fetch(url)).json();
      const times = j?.hourly?.time;
      if (Array.isArray(times) && times.length) {
        const target = whenISO ? new Date(whenISO).getTime() : new Date(`${date}T23:00:00Z`).getTime();
        let bi = 0, bd = Infinity;
        for (let i = 0; i < times.length; i++) { const dt = Math.abs(new Date(`${times[i]}:00Z`).getTime() - target); if (dt < bd) { bd = dt; bi = i; } }
        const H = j.hourly;
        rec = { cf: s.cf, roof: s.roof, tempF: H.temperature_2m?.[bi] ?? null, windMph: H.wind_speed_10m?.[bi] ?? null, windFromDeg: H.wind_direction_10m?.[bi] ?? null };
      }
    } catch { rec = null; }
    cache[key] = rec; return rec;
  }
  process.stderr.write('  fetching archive wind...\n');
  let i = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (i < rows.length) {
      const r = rows[i++];
      const rec = await wxAt(r.home, r.date, r.when);
      const f = rec ? weatherFeatures(rec) : null;
      if (f && typeof f.windOutMph === 'number' && typeof f.tempF === 'number') { r.windOut = f.windOutMph; r.wtemp = f.tempF; }
    }
  }));
  try { mkdirSync('data', { recursive: true }); writeFileSync(CACHE, JSON.stringify(cache)); } catch { /* best-effort */ }

  const wr = rows.filter((r) => typeof r.windOut === 'number' && typeof r.wtemp === 'number');
  // Compare against the CURRENT shipped model (park is already in r.pred; add the shipped temp term).
  const adj = (r) => r.pred * tempMult(r.wtemp);
  console.log(`\nWIND (${wr.length} open-air games; residual = actual - park&temp-adjusted prediction)`);
  const wb = [['strong IN  <=-12', (w) => w <= -12], ['in  -12..-5', (w) => w > -12 && w <= -5], ['calm -5..5', (w) => w > -5 && w < 5], ['out  5..12', (w) => w >= 5 && w < 12], ['strong OUT >=12', (w) => w >= 12]];
  for (const [name, test] of wb) {
    const b = wr.filter((r) => test(r.windOut)); if (!b.length) continue;
    const resid = mean(b.map((r) => r.actual - adj(r)));
    console.log(`  ${name.padEnd(16)} n=${String(b.length).padStart(3)}  mean windOut ${mean(b.map((r) => r.windOut)).toFixed(1)}  residual ${(resid >= 0 ? '+' : '') + resid.toFixed(2)}`);
  }
  // Fit residual = k_w * adj * windOut  (multiplicative carry term, through origin).
  let sxy = 0, sxx = 0;
  for (const r of wr) { const x = adj(r) * r.windOut; const y = r.actual - adj(r); sxy += x * y; sxx += x * x; }
  const kw = sxx > 0 ? sxy / sxx : 0;
  const maeNo = mean(wr.map((r) => Math.abs(adj(r) - r.actual)));
  const maeW = mean(wr.map((r) => Math.abs(adj(r) * (1 + kw * r.windOut) - r.actual)));
  // Correlation of windOut with the residual (is there ANY linear signal?).
  const mw = mean(wr.map((r) => r.windOut)), mr = mean(wr.map((r) => r.actual - adj(r)));
  const cov = mean(wr.map((r) => (r.windOut - mw) * ((r.actual - adj(r)) - mr)));
  const sdw = Math.sqrt(mean(wr.map((r) => (r.windOut - mw) ** 2))) || 1;
  const sdr = Math.sqrt(mean(wr.map((r) => ((r.actual - adj(r)) - mr) ** 2))) || 1;
  console.log(`\n  fitted wind term: run mult = 1 + ${kw.toFixed(5)} * windOut   (~${(kw * 10 * 100).toFixed(1)}% runs per +10 mph out)`);
  console.log(`  MAE  no-wind ${maeNo.toFixed(3)}  ->  with-wind(refit) ${maeW.toFixed(3)}   (refit is in-sample; improvement is an UPPER bound)`);
  console.log(`  corr(windOut, residual) = ${(cov / (sdw * sdr)).toFixed(3)}`);
  const pctPer10 = kw * 10 * 100;
  // NOTE: a single-window fit is NOT sufficient evidence. Per-game totals have SD ~4.3 runs,
  // so MAE/corr barely move even for a genuine mean-shift term, and an in-sample bucket trend
  // can be pure luck. The only decisive test is SIGN STABILITY across independent windows.
  // Verdict (2025 study): fit was +5.3%/10mph on Jun-midJul but -4.8%/10mph on midJul-Aug --
  // the sign FLIPPED across two ~500-game samples => noise, not signal. Wind is NOT modeled.
  console.log(`\n  in-sample fit: ${pctPer10.toFixed(1)}%/10mph out, ΔMAE ${(maeNo - maeW).toFixed(3)}, corr ${(cov / (sdw * sdr)).toFixed(3)}`);
  // SHIPPED physics term (gamesim.windMult) — this is what the live model actually applies. It is
  // NOT fit to this sample (Nathan carry physics), so use it as the honest OOS check, not the fit.
  const maeShip = mean(wr.map((r) => Math.abs(adj(r) * windMult(r.windOut) - r.actual)));
  const biasShip = mean(wr.map((r) => adj(r) * windMult(r.windOut) - r.actual));
  console.log(`  SHIPPED windMult:  MAE ${maeShip.toFixed(3)} (vs no-wind ${maeNo.toFixed(3)})  bias ${(biasShip >= 0 ? '+' : '') + biasShip.toFixed(2)} (vs no-wind ${(mean(wr.map((r) => adj(r) - r.actual)) >= 0 ? '+' : '') + mean(wr.map((r) => adj(r) - r.actual)).toFixed(2)})`);
  console.log(`  (per-game MAE is dominated by ~4.3-run noise; a direct fit is unstable across windows,`);
  console.log(`   so the shipped term uses published carry physics rather than this sample's slope.)`);
}
