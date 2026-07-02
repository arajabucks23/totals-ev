// ============================================================================
//  SP FIRST-INNING SPLIT  —  does a starter's 1st-inning history predict, and
//  how hard should it be shrunk? (the SP analogue of wind-history.mjs)
// ============================================================================
//  The model (src/lineup.mjs) folds a starter's FIRST-INNING opponent line
//  toward his season line, weighted by 1st-inning batters faced (K_P1_OBP=90,
//  K_P1_SLG=110). At ~58 BF that gives the tiny 1st-inning sample ~40% of the
//  weight — which is exactly what inflated the Cubs U0.5 number (Buehler's
//  .259 1st-inn OBP over 58 BF dragged his league-average .320 season line
//  down to .294). This harness asks the prior question, on a large sample:
//
//    Does a pitcher's OWN first-inning run-suppression carry real, repeatable,
//    OUT-OF-SAMPLE signal — and if so, how many batters before we trust it?
//
//  Method (point-in-time, no leakage; only needs schedule + linescore):
//    • For every completed regular-season game we know each team's 1st-inning
//      runs and each side's probable starter. A start "allows a 1st-inning run"
//      when the lineup it faced in the 1st scored (home SP faces away in top 1;
//      away SP faces home in bottom 1). ~4.3 batters = one first inning.
//    • Per pitcher, sort starts chronologically. Predict each start ONLY from
//      that pitcher's PRIOR starts (a real out-of-sample forecast).
//
//  Three reads:
//    1. Reliability: split each pitcher's starts odd/even, correlate the two
//       halves (Spearman-Brown to full length). Low r = little repeatable skill.
//    2. OOS shrinkage sweep: shrink the prior-1st-inning rate toward the league
//       base by k and find the k that minimizes out-of-sample log-loss. That k
//       (in starts -> batters faced) is the empirically fair weight — compare it
//       to what K_P1 implies today.
//    3. Signal by prior-sample size: does knowing more of a pitcher's 1st
//       innings actually help, bucketed by how many prior starts we had?
//
//  Run:
//    node sp-firstinn-eval.mjs                 # last ~180 days
//    node sp-firstinn-eval.mjs --days=240
//    node sp-firstinn-eval.mjs --start=2026-03-27 --end=2026-06-25
//  Cached to data/sp1st-cache.json, so re-runs are free.
// ============================================================================

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (p, d) => { const a = args.find((s) => s.startsWith(p)); return a ? a.slice(p.length) : d; };
const flagNum = (p, d) => { const v = flag(p, null); return v == null ? d : Number(v); };

const DATA_DIR = 'data';
const CACHE_FILE = join(DATA_DIR, 'sp1st-cache.json');
const BATTERS_PER_FIRST = 4.3;   // ~PA a starter faces in a typical 1st inning (for starts -> BF)

const iso = (d) => d.toISOString().slice(0, 10);
function dateRange() {
  const start = flag('--start=', null), end = flag('--end=', null);
  if (start && end) return { start, end };
  const days = flagNum('--days=', 180);
  const e = new Date(); e.setUTCDate(e.getUTCDate() - 1);
  const s = new Date(e); s.setUTCDate(s.getUTCDate() - (days - 1));
  return { start: start || iso(s), end: end || iso(e) };
}
function eachDate(start, end) {
  const out = []; const d = new Date(start + 'T00:00:00Z'); const last = new Date(end + 'T00:00:00Z');
  while (d <= last) { out.push(iso(d)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}

async function fetchJson(url, ms = 20000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { const r = await fetch(url, { signal: ctrl.signal }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return await r.json(); }
  finally { clearTimeout(t); }
}

async function pool(items, size, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  }));
  return out;
}

// One day -> array of starts: { spId, spName, when, allowed } (allowed = faced-lineup scored in 1st).
async function startsOn(date) {
  const url = `https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=${date}&gameType=R&hydrate=probablePitcher,linescore`;
  const d = await fetchJson(url);
  const out = [];
  for (const g of d.dates?.[0]?.games ?? []) {
    if (g.gameType !== 'R') continue;
    const status = g.status?.detailedState || '';
    if (!/final|game over|completed/i.test(status)) continue;
    const inn1 = g.linescore?.innings?.[0];
    if (!inn1) continue;
    const away1 = inn1?.away?.runs, home1 = inn1?.home?.runs;
    if (away1 == null || home1 == null) continue;
    const when = g.gameDate;
    const homeSP = g.teams?.home?.probablePitcher;  // pitches top-1st vs the AWAY lineup
    const awaySP = g.teams?.away?.probablePitcher;  // pitches bottom-1st vs the HOME lineup
    if (homeSP?.id) out.push({ spId: homeSP.id, spName: homeSP.fullName, when, allowed: away1 >= 1 ? 1 : 0 });
    if (awaySP?.id) out.push({ spId: awaySP.id, spName: awaySP.fullName, when, allowed: home1 >= 1 ? 1 : 0 });
  }
  return out;
}

// --- stats helpers ------------------------------------------------------------------
const clamp = (p, lo = 0.001, hi = 0.999) => Math.min(hi, Math.max(lo, p));
const ll = (p, y) => { const q = clamp(p); return -(y * Math.log(q) + (1 - y) * Math.log(1 - q)); };
const shrink = (val, lg, k, n) => (val * n + lg * k) / (n + k);
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);
function pearson(xy) {
  const n = xy.length; if (!n) return 0;
  const mx = mean(xy.map((p) => p[0])), my = mean(xy.map((p) => p[1]));
  let sxy = 0, sxx = 0, syy = 0;
  for (const [x, y] of xy) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2; }
  return sxy / Math.sqrt(sxx * syy || 1);
}

async function main() {
  const { start, end } = dateRange();
  const dates = eachDate(start, end);
  console.log(`\n=== SP FIRST-INNING SPLIT — predictive signal & fair shrinkage ===`);
  console.log(`range ${start} .. ${end}  (${dates.length} days)`);

  let cache = {};
  try { if (existsSync(CACHE_FILE)) cache = JSON.parse(readFileSync(CACHE_FILE, 'utf8')); } catch { cache = {}; }

  process.stdout.write('fetching schedules... ');
  const today = iso(new Date());
  const perDay = await pool(dates, 6, async (d) => {
    if (cache[d]) return cache[d];
    const s = await startsOn(d).catch(() => []);
    if (d < today) cache[d] = s;   // only cache settled past days
    return s;
  });
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch { /* best-effort */ }
  const starts = perDay.flat().filter(Boolean);
  console.log(`${starts.length} SP starts (regular season, completed)`);
  if (starts.length < 200) { console.log('Sample too small — widen with --days=.'); return; }

  const byP = new Map();
  for (const s of starts) { if (!byP.has(s.spId)) byP.set(s.spId, []); byP.get(s.spId).push(s); }
  for (const arr of byP.values()) arr.sort((a, b) => new Date(a.when) - new Date(b.when));
  const base = mean(starts.map((s) => s.allowed));
  console.log(`base rate P(SP allows a 1st-inning run): ${(base * 100).toFixed(1)}%`);
  console.log(`distinct starting pitchers: ${byP.size}\n`);

  // 1) RELIABILITY -------------------------------------------------------------------
  const MINR = flagNum('--minRel=', 8);
  const half = [];
  for (const arr of byP.values()) {
    if (arr.length < MINR) continue;
    let aS = 0, aN = 0, bS = 0, bN = 0;
    arr.forEach((s, i) => { if (i % 2) { bS += s.allowed; bN++; } else { aS += s.allowed; aN++; } });
    if (aN < 2 || bN < 2) continue;
    half.push([aS / aN, bS / bN, arr.length]);
  }
  const rHalf = pearson(half.map((p) => [p[0], p[1]]));
  const rFull = (2 * rHalf) / (1 + rHalf);           // Spearman-Brown: reliability at full length
  const nbar = half.length ? mean(half.map((p) => p[2])) : 0;
  // reliability R = n/(n+k)  =>  k = n*(1-R)/R  (starts at which the signal is half-trustworthy)
  const kStars = rFull > 0 ? nbar * (1 - rFull) / rFull : Infinity;
  console.log(`[1] reliability of a pitcher's 1st-inning run rate (${half.length} SPs with >=${MINR} starts, avg ${nbar.toFixed(1)})`);
  console.log(`    split-half r ${rHalf.toFixed(3)}   ->  full-length r ${rFull.toFixed(3)} (Spearman-Brown)`);
  console.log(`    => stabilization k ~ ${Number.isFinite(kStars) ? kStars.toFixed(0) : '∞'} starts  (~${Number.isFinite(kStars) ? (kStars * BATTERS_PER_FIRST).toFixed(0) : '∞'} batters faced)`);

  // 2) OUT-OF-SAMPLE SHRINKAGE SWEEP -------------------------------------------------
  const events = []; // predict start i from prior starts 0..i-1
  for (const arr of byP.values()) {
    let sum = 0;
    for (let i = 0; i < arr.length; i++) {
      if (i >= 1) events.push({ y: arr[i].allowed, priorRate: sum / i, nPrior: i });
      sum += arr[i].allowed;
    }
  }
  const baseLL = mean(events.map((e) => ll(base, e.y)));
  const grid = [0.5, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, Infinity];
  let best = { k: Infinity, LL: Infinity };
  const sweep = [];
  for (const k of grid) {
    const L = mean(events.map((e) => ll(k === Infinity ? base : shrink(e.priorRate, base, k, e.nPrior), e.y)));
    sweep.push([k, L]);
    if (L < best.LL) best = { k, LL: L };
  }
  console.log(`\n[2] out-of-sample forecast of each start from the pitcher's PRIOR 1st innings only (${events.length} forecasts)`);
  console.log(`    shrink k (starts)   log-loss     vs base`);
  for (const [k, L] of sweep) {
    const tag = k === best.k ? '  <= best' : '';
    const klabel = k === Infinity ? 'inf (=base)' : String(k);
    console.log('    ' + pad(klabel, 18) + padL(L.toFixed(4), 10) + padL(((baseLL - L) >= 0 ? '+' : '') + (baseLL - L).toFixed(4), 12) + tag);
  }
  const improve = baseLL - best.LL;
  const bestKbf = Number.isFinite(best.k) ? (best.k * BATTERS_PER_FIRST).toFixed(0) : '∞';

  // 3) SIGNAL BY PRIOR-SAMPLE SIZE ---------------------------------------------------
  const kUse = Number.isFinite(best.k) ? best.k : 89;
  const bkts = [['1-4', (e) => e.nPrior <= 4], ['5-9', (e) => e.nPrior >= 5 && e.nPrior <= 9], ['10-19', (e) => e.nPrior >= 10 && e.nPrior <= 19], ['20+', (e) => e.nPrior >= 20]];
  console.log(`\n[3] does more prior data help? (shrink k=${Number.isFinite(best.k) ? best.k : 'n/a'}, vs base by prior-start bucket)`);
  console.log('    prior starts   n      base LL    +hist LL    Δ');
  for (const [name, test] of bkts) {
    const es = events.filter(test); if (!es.length) continue;
    const bLL = mean(es.map((e) => ll(base, e.y)));
    const hLL = mean(es.map((e) => ll(shrink(e.priorRate, base, kUse, e.nPrior), e.y)));
    console.log('    ' + pad(name, 14) + padL(es.length, 6) + padL(bLL.toFixed(4), 11) + padL(hLL.toFixed(4), 12) + padL(((bLL - hLL) >= 0 ? '+' : '') + (bLL - hLL).toFixed(4), 9));
  }

  // VERDICT --------------------------------------------------------------------------
  console.log('\n--- VERDICT ---');
  const weak = improve < 0.0010;
  console.log(`base log-loss ${baseLL.toFixed(4)}   best ${best.LL.toFixed(4)}   improvement ${improve >= 0 ? '+' : ''}${improve.toFixed(4)} at k=${Number.isFinite(best.k) ? best.k : '∞'} starts (~${bestKbf} BF)`);
  if (weak) {
    console.log(`A pitcher's own first-inning history barely beats the league base rate out-of-sample.`);
    console.log(`=> First-inning run-suppression is mostly NOISE at these samples. The model should shrink the`);
    console.log(`   1st-inning split HARD toward the season line — i.e. K_P1 should be much larger than 90 BF.`);
  } else {
    console.log(`There is a real out-of-sample signal, but it stabilizes slowly (fair weight ~${bestKbf} BF).`);
    console.log(`=> Compare that to K_P1_OBP=90: if the fair BF-weight is >> 90, the model is over-trusting the`);
    console.log(`   split (58 BF currently gets ~40% weight). Raise K_P1 toward the empirical number.`);
  }
  console.log(`\nCaveat: this measures TOTAL first-inning pitcher signal (good-pitcher + any 1st-inning-specific`);
  console.log(`effect) in runs, the exact thing you bet. The model shrinks 1st-inn OBP toward the SEASON line`);
  console.log(`(which already captures "good pitcher"), so the SPLIT-SPECIFIC signal is even weaker than this.`);
  console.log(`Uses probable starters (~actual) and is fully point-in-time (prior starts only). Offline only.\n`);
}

main().catch((e) => { console.error(e); process.exit(1); });
