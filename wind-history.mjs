// ============================================================================
//  WIND HISTORY  —  does weather predict FIRST-INNING scoring, in a big sample?
// ============================================================================
//  weather-eval.mjs can only use the handful of games WE logged with weather.
//  This harness sidesteps that: it backfills a large historical sample directly
//  from public data and asks the prior question — does weather move first-inning
//  scoring AT ALL, and by how much? If it doesn't show up in hundreds of games,
//  it's not worth adding to the model. If it does, we get a real effect size.
//
//  For each past game (open-air parks only — domes/retract-roofs excluded):
//    • MLB Stats API  -> did each team score in the 1st inning (1/0) + first pitch (UTC)
//    • Open-Meteo archive -> temp + wind at that park at game time -> windOutMph (carry axis)
//
//  Then three reads:
//    1. P(score in 1st) by wind bucket (raw, model-free).
//    2. Free L2-logistic on {windOut, temp}: does it beat the base rate out-of-sample?
//       (upper bound on any weather signal — plus a real coefficient / effect size)
//    3. The SHIPPED rule (weatherScoringOddsMult) applied to the base rate: does turning
//       it on beat leaving it off? (zero free params — the exact thing the model would do)
//
//  Run:
//    node wind-history.mjs                 # last ~35 days (ending 6 days ago for archive latency)
//    node wind-history.mjs --days=60
//    node wind-history.mjs --start=2026-05-01 --end=2026-06-24
//  Weather is cached to data/windhist-cache.json, so re-runs are free.
// ============================================================================

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { STADIUMS, weatherFeatures, weatherScoringOddsMult } from './src/weather.mjs';
import { normalizeTeam } from './src/lineups_live.mjs';

const args = process.argv.slice(2);
const flag = (p, d) => { const a = args.find((s) => s.startsWith(p)); return a ? a.slice(p.length) : d; };
const flagNum = (p, d) => { const v = flag(p, null); return v == null ? d : Number(v); };

const DATA_DIR = 'data';
const CACHE_FILE = join(DATA_DIR, 'windhist-cache.json');

const iso = (d) => d.toISOString().slice(0, 10);
function dateRange() {
  const start = flag('--start=', null), end = flag('--end=', null);
  if (start && end) return { start, end };
  const days = flagNum('--days=', 35);
  const e = new Date(); e.setUTCDate(e.getUTCDate() - 6);          // archive lags ~5 days
  const s = new Date(e); s.setUTCDate(s.getUTCDate() - (days - 1));
  return { start: start || iso(s), end: end || iso(e) };
}
function eachDate(start, end) {
  const out = []; const d = new Date(start + 'T00:00:00Z'); const last = new Date(end + 'T00:00:00Z');
  while (d <= last) { out.push(iso(d)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}

async function fetchJson(url, ms = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { const r = await fetch(url, { signal: ctrl.signal }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return await r.json(); }
  finally { clearTimeout(t); }
}

// --- one day's games: home park, first pitch (UTC), each team's 1st-inning runs ----
async function gamesOn(date) {
  const url = `https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=${date}&hydrate=linescore`;
  const d = await fetchJson(url);
  const out = [];
  for (const g of d.dates?.[0]?.games ?? []) {
    const status = g.status?.detailedState || '';
    if (!/final|game over|completed/i.test(status)) continue;      // only completed games
    const inn1 = g.linescore?.innings?.[0];
    if (!inn1) continue;
    const homeName = g.teams?.home?.team?.name;
    const park = STADIUMS[homeName] ? homeName : (STADIUMS[normalizeTeam(homeName || '')] ? normalizeTeam(homeName) : null);
    if (!park) continue;
    for (const side of ['away', 'home']) {
      const runs = inn1?.[side]?.runs;
      if (runs == null) continue;
      out.push({ date, park, side, when: g.gameDate, scored: runs >= 1 ? 1 : 0 });
    }
  }
  return out;
}

// --- historical hourly weather for one park+date, hour nearest first pitch -----------
async function archiveWeather(park, date, whenISO, cache) {
  const s = STADIUMS[park];
  if (!s || s.roof === 'dome' || s.roof === 'retract') return null;  // open-air only: wind is real
  const key = `${park}|${date}`;
  if (cache[key] !== undefined) return cache[key];
  const url = `https://archive-api.open-meteo.com/v1/archive?latitude=${s.lat}&longitude=${s.lon}`
    + `&start_date=${date}&end_date=${date}`
    + `&hourly=temperature_2m,wind_speed_10m,wind_direction_10m&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=GMT`;
  let rec = null;
  try {
    const j = await fetchJson(url);
    const times = j?.hourly?.time;
    if (Array.isArray(times) && times.length) {
      const target = whenISO ? new Date(whenISO).getTime() : new Date(`${date}T23:00:00Z`).getTime();
      let bi = 0, bd = Infinity;
      for (let i = 0; i < times.length; i++) { const dt = Math.abs(new Date(`${times[i]}:00Z`).getTime() - target); if (dt < bd) { bd = dt; bi = i; } }
      const H = j.hourly;
      rec = { cf: s.cf, roof: s.roof, tempF: H.temperature_2m?.[bi] ?? null, windMph: H.wind_speed_10m?.[bi] ?? null, windFromDeg: H.wind_direction_10m?.[bi] ?? null };
    }
  } catch { rec = null; }
  cache[key] = rec;
  return rec;
}

async function pool(items, size, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  }));
  return out;
}

// ---- small logistic toolkit (mirrors weather-eval.mjs) -----------------------------
const clamp = (p, lo = 0.02, hi = 0.98) => Math.min(hi, Math.max(lo, p));
const logit = (p) => Math.log(clamp(p) / (1 - clamp(p)));
const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const logloss = (p, y) => { const q = clamp(p, 0.001, 0.999); return -(y * Math.log(q) + (1 - y) * Math.log(1 - q)); };
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const std1 = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))) || 1; };
const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);

function fit(rows, base, fitBeta, lambda) {
  const d = fitBeta ? rows[0].x.length : 0; let a = 0; const beta = new Array(d).fill(0);
  const off = logit(base); const lr = 0.3, iters = 4000, n = rows.length;
  for (let it = 0; it < iters; it++) {
    let ga = 0; const gb = new Array(d).fill(0);
    for (const r of rows) { let z = off + a; for (let j = 0; j < d; j++) z += beta[j] * r.x[j]; const e = sigmoid(z) - r.y; ga += e; for (let j = 0; j < d; j++) gb[j] += e * r.x[j]; }
    a -= lr * (ga / n); for (let j = 0; j < d; j++) beta[j] -= lr * (gb[j] / n + lambda * beta[j]);
  }
  return { a, beta, off };
}
const predict = (m, r) => { let z = m.off + m.a; for (let j = 0; j < m.beta.length; j++) z += m.beta[j] * r.x[j]; return sigmoid(z); };
function standardizer(train) {
  const d = train[0].x.length; const mu = [], sd = [];
  for (let j = 0; j < d; j++) { const col = train.map((r) => r.x[j]); mu.push(mean(col)); sd.push(std1(col)); }
  return { map: (rows) => rows.map((r) => ({ ...r, x: r.x.map((v, j) => (v - mu[j]) / sd[j]) })), mu, sd };
}
function crossValidate(rows, lambda) {
  const k = 5; const folds = Array.from({ length: k }, () => []); rows.forEach((r, i) => folds[i % k].push(r));
  const acc = { nLL: 0, wLL: 0, nBr: 0, wBr: 0, n: 0 };
  for (let f = 0; f < k; f++) {
    const test = folds[f]; const train = folds.filter((_, i) => i !== f).flat(); if (!test.length) continue;
    const base = mean(train.map((r) => r.y));
    const std = standardizer(train); const trS = std.map(train), teS = std.map(test);
    const mN = fit(trS, base, false, lambda); const mW = fit(trS, base, true, lambda);
    for (const r of teS) { const pN = predict(mN, r), pW = predict(mW, r); acc.nLL += logloss(pN, r.y); acc.wLL += logloss(pW, r.y); acc.nBr += (pN - r.y) ** 2; acc.wBr += (pW - r.y) ** 2; acc.n++; }
  }
  return { n: acc.n, nLL: acc.nLL / acc.n, wLL: acc.wLL / acc.n, nBr: acc.nBr / acc.n, wBr: acc.wBr / acc.n };
}

// ---- main --------------------------------------------------------------------------
async function main() {
  const { start, end } = dateRange();
  const dates = eachDate(start, end);
  console.log(`\n=== WIND HISTORY — first-inning scoring vs weather ===`);
  console.log(`range ${start} .. ${end}  (${dates.length} days)`);

  let cache = {};
  try { if (existsSync(CACHE_FILE)) cache = JSON.parse(readFileSync(CACHE_FILE, 'utf8')); } catch { cache = {}; }

  process.stdout.write('fetching schedules... ');
  const perDay = await pool(dates, 6, (d) => gamesOn(d).catch(() => []));
  const games = perDay.flat();
  console.log(`${games.length} open-air team-games (completed)`);

  process.stdout.write('fetching archive weather... ');
  let done = 0;
  await pool(games, 6, async (g) => { g.w = await archiveWeather(g.park, g.date, g.when, cache); if (++done % 100 === 0) process.stdout.write(`${done} `); });
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch { /* best-effort */ }
  console.log('done');

  // build usable rows with a real windOut + temp
  const rows = [];
  for (const g of games) {
    if (!g.w) continue;
    const f = weatherFeatures(g.w);
    if (!f || f.dome === 1 || typeof f.windOutMph !== 'number' || typeof f.tempF !== 'number') continue;
    rows.push({ y: g.scored, windOut: f.windOutMph, temp: f.tempF, f });
  }
  const base = mean(rows.map((r) => r.y));
  console.log(`usable rows (open-air, full weather): ${rows.length}`);
  console.log(`base rate P(team scores in 1st): ${(base * 100).toFixed(1)}%\n`);

  if (rows.length < 100) { console.log('Sample too small to conclude — widen the range with --days=.'); return; }

  // 1) raw P(score) by wind bucket -----------------------------------------------------
  const buckets = [
    ['strong IN  (≤ -12)', (w) => w <= -12],
    ['in        (-12..-5)', (w) => w > -12 && w <= -5],
    ['calm       (-5..5)', (w) => w > -5 && w < 5],
    ['out         (5..12)', (w) => w >= 5 && w < 12],
    ['strong OUT  (≥ 12)', (w) => w >= 12],
  ];
  console.log('P(score in 1st) by wind carry-component (windOut, mph):');
  console.log('  ' + pad('bucket', 22) + padL('n', 7) + padL('P(score)', 12) + padL('vs base', 10));
  for (const [name, test] of buckets) {
    const b = rows.filter((r) => test(r.windOut));
    if (!b.length) continue;
    const p = mean(b.map((r) => r.y));
    console.log('  ' + pad(name, 22) + padL(b.length, 7) + padL((p * 100).toFixed(1) + '%', 12) + padL(((p - base) * 100 >= 0 ? '+' : '') + ((p - base) * 100).toFixed(1) + ' pts', 10));
  }

  // temp buckets (context) -------------------------------------------------------------
  const tb = [['cold ≤55', (t) => t <= 55], ['mild 55-80', (t) => t > 55 && t < 80], ['warm 80-90', (t) => t >= 80 && t < 90], ['hot ≥90', (t) => t >= 90]];
  console.log('\nP(score in 1st) by temperature (°F):');
  console.log('  ' + pad('bucket', 22) + padL('n', 7) + padL('P(score)', 12) + padL('vs base', 10));
  for (const [name, test] of tb) {
    const b = rows.filter((r) => test(r.temp)); if (!b.length) continue; const p = mean(b.map((r) => r.y));
    console.log('  ' + pad(name, 22) + padL(b.length, 7) + padL((p * 100).toFixed(1) + '%', 12) + padL(((p - base) * 100 >= 0 ? '+' : '') + ((p - base) * 100).toFixed(1) + ' pts', 10));
  }

  // 2) free logistic: is there ANY OOS signal, and how big? -----------------------------
  //    --features=windOut,temp (default) | --features=temp | --features=windOut
  const LAMBDA = flagNum('--lambda=', 1.0);
  const FEATURES = flag('--features=', 'windOut,temp').split(',').map((s) => s.trim()).filter(Boolean);
  const unit = (f) => (f === 'temp' ? '°F' : 'mph out');
  const fr = rows.map((r) => ({ y: r.y, x: FEATURES.map((f) => r[f]) }));
  const cv = crossValidate(fr, LAMBDA);
  const dLL = cv.nLL - cv.wLL, dBr = cv.nBr - cv.wBr;
  const fmtD = (x) => `${x >= 0 ? '-' : '+'}${Math.abs(x).toFixed(4)} ${x > 0 ? '(better)' : x < 0 ? '(worse)' : ''}`;
  console.log(`\n[free logistic, 5-fold CV on {${FEATURES.join(', ')}}, L2=${LAMBDA}]`);
  console.log(`  log-loss  base ${cv.nLL.toFixed(4)}   +weather ${cv.wLL.toFixed(4)}   Δ ${fmtD(dLL)}`);
  console.log(`  Brier     base ${cv.nBr.toFixed(4)}   +weather ${cv.wBr.toFixed(4)}   Δ ${fmtD(dBr)}`);
  const std = standardizer(fr); const m = fit(std.map(fr), base, true, LAMBDA);
  const pbar = base;
  FEATURES.forEach((f, j) => {
    const bRaw = m.beta[j] / std.sd[j];
    const pts10 = bRaw * pbar * (1 - pbar) * 100 * 10;
    console.log(`  effect ${pad(f, 8)} ${(bRaw >= 0 ? '+' : '') + bRaw.toFixed(4)} logit/unit  ≈ ${(pts10 >= 0 ? '+' : '') + pts10.toFixed(2)} pts P(score) per +10 ${unit(f)}`);
  });

  // 3) the SHIPPED rule (zero free params) applied to the base rate ---------------------
  const oddsOf = (p) => p / (1 - p);
  const applyRule = (b, f) => { const mult = weatherScoringOddsMult(f); if (mult === 1) return b; const O = oddsOf(clamp(b)) * mult; return O / (1 + O); };
  let baseLL = 0, ruleLL = 0, baseBr = 0, ruleBr = 0, moved = 0;
  for (const r of rows) {
    const adj = applyRule(base, r.f);
    if (Math.abs(adj - base) > 1e-6) moved++;
    baseLL += logloss(base, r.y); ruleLL += logloss(adj, r.y);
    baseBr += (base - r.y) ** 2; ruleBr += (adj - r.y) ** 2;
  }
  const n = rows.length;
  console.log(`\n[shipped rule vs base rate — parameter-free, all ${n} rows; rule moved ${moved}]`);
  console.log(`  log-loss  off ${(baseLL / n).toFixed(4)}   on ${(ruleLL / n).toFixed(4)}   Δ ${fmtD(baseLL / n - ruleLL / n)}`);
  console.log(`  Brier     off ${(baseBr / n).toFixed(4)}   on ${(ruleBr / n).toFixed(4)}   Δ ${fmtD(baseBr / n - ruleBr / n)}`);

  // verdict ----------------------------------------------------------------------------
  console.log('\n--- VERDICT ---');
  const freeHelps = dLL > 0.0005;
  const ruleHelps = (baseLL / n - ruleLL / n) > 0;
  if (!freeHelps) {
    console.log(`Even a free-fit weather model barely beats the base rate out-of-sample (Δ ${dLL.toFixed(4)}).`);
    console.log('=> Weather has little/no measurable pull on FIRST-INNING scoring at this sample. NOT worth adding now.');
  } else {
    console.log(`Weather shows a real, if small, out-of-sample signal (free-fit Δlog-loss ${dLL.toFixed(4)}).`);
    console.log(ruleHelps
      ? 'The shipped rule also improves on the base rate => the effect is in the direction the rule assumes. Worth trialing (still capped + off by default).'
      : 'But the shipped rule does NOT beat the base rate => our fixed shape/thresholds are off. Refit the rule shape before enabling.');
  }
  console.log('Note: this is the UNCONDITIONAL effect (weather vs base rate). On top of the full lineup/pitcher model the added value is smaller. Offline only.\n');
}

main().catch((e) => { console.error(e); process.exit(1); });
