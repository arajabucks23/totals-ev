// ============================================================================
//  PLAYABLE-SINGLES BACKTEST  —  grade the bets across every closing-line day
// ============================================================================
//  Re-simulates each game on the days with a data/closing-<date>.json using the
//  CURRENT model, then grades TWO buckets at the hand-entered closing lines:
//    • GUARDED   — the live strategy: +EV, not thin, gap <= MAX_GAP (index.mjs guards)
//    • UNGUARDED — every +EV pick, guards OFF (the big-gap games the guards skip)
//
//  Calibration is env-overridable (see src/gamesim.mjs), so you can replay the model
//  BEFORE a change. Example — OLD model (pre-2026-07 calibration):
//    RUN_ENV_MULT=1.01 TEMP_COEF_COLD=0.00202 TEMP_COEF_WARM=0.00202 OVER_CAL=0.90 \
//      node scripts/playable-record.mjs
//  With no env vars it uses the shipped (NEW) calibration.
//
//  HONESTY: only days with a closing file are graded, and most backfill files list a
//  day's most extreme games, so this leans toward big-gap games — directional, not a
//  clean full-slate ROI.
//
//  Usage:  node scripts/playable-record.mjs
// ============================================================================

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  simulateTotals, overUnderCal, DEFAULT_SIMS,
  RUN_ENV, TEMP_COEF_COLD, TEMP_COEF_WARM, OVER_CAL,
} from '../src/gamesim.mjs';
import {
  fetchLiveLineups, liveLineupFor, projLineupFor, livePitcherFor, liveMatchupFor, normalizeTeam,
} from '../src/lineups_live.mjs';
import { loadBullpens, penFor } from '../src/bullpen.mjs';
import { parkFactorFor } from '../src/parkfactors.mjs';
import { loadWeather, weatherFeatures } from '../src/weather.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA = join(__dirname, '..', 'data');
const API = 'https://statsapi.mlb.com/api/v1';

const THIN_BF = 200, MAX_GAP = 1.25, MIN_EDGE = 0.03;
const americanToDec = (a) => (a >= 0 ? 1 + a / 100 : 1 + 100 / -a);
const spLine = (p) => (p && p.oppOBP != null && p.oppSLG != null)
  ? { throws: p.throws || 'R', obpAllowed: p.oppOBP, slgAllowed: p.oppSLG, bf: p.bf || 350 } : null;

async function getJSON(url) { const r = await fetch(url, { headers: { 'User-Agent': 'totals-ev/1.0' } }); if (!r.ok) throw new Error(`MLB ${r.status}`); return r.json(); }

async function finalsFor(d) {
  const out = new Map();
  const sched = await getJSON(`${API}/schedule?sportId=1&date=${d}`);
  for (const dd of sched.dates ?? []) for (const g of dd.games ?? []) {
    if (g.status?.abstractGameState !== 'Final') continue;
    const a = g.teams?.away?.score, h = g.teams?.home?.score;
    if (a == null || h == null) continue;
    out.set(`${normalizeTeam(g.teams.away.team.name)}@${normalizeTeam(g.teams.home.team.name)}`, a + h);
  }
  return out;
}

async function gradeDay(date) {
  const lines = JSON.parse(readFileSync(join(DATA, `closing-${date}.json`), 'utf8'));
  const live = await fetchLiveLineups(date, { force: true });
  const bullpens = await loadBullpens(Number(date.slice(0, 4)));
  const finals = await finalsFor(date);
  const games = [];
  for (const [, m] of Object.entries(live.matchups ?? {})) { if (m.home) games.push({ home: m.homeTeam, away: m.oppTeam, gameTime: m.gameTime }); }
  const tempByHome = new Map(), windByHome = new Map();
  try {
    const wx = await loadWeather(games.map((g) => ({ home: g.home, gameTime: g.gameTime })), date);
    for (const g of games) {
      const f = weatherFeatures(wx.get(g.home));
      tempByHome.set(g.home, f ? (f.dome === 1 ? 72 : f.tempF) : null);
      windByHome.set(g.home, f && f.dome !== 1 && f.roofRetract !== 1 ? (f.windOutMph ?? null) : null);
    }
  } catch { /* neutral */ }

  const picks = [];
  for (const gm of games) {
    const away = gm.away, home = gm.home, key = `${normalizeTeam(away)}@${normalizeTeam(home)}`;
    const ln = lines[key]; if (!ln) continue;
    const awayLineup = liveLineupFor(live, away) || projLineupFor(live, away);
    const homeLineup = liveLineupFor(live, home) || projLineupFor(live, home);
    const homeSP = spLine(livePitcherFor(live, liveMatchupFor(live, away)?.oppSP));
    const awaySP = spLine(livePitcherFor(live, liveMatchupFor(live, home)?.oppSP));
    if (!awaySP || !homeSP) continue;
    const minBf = Math.min(awaySP.bf ?? 0, homeSP.bf ?? 0);
    const sim = simulateTotals({
      awayLineup, homeLineup, awaySP, homeSP, awayPen: penFor(bullpens, away), homePen: penFor(bullpens, home),
      park: parkFactorFor(home), tempF: tempByHome.get(home) ?? null, windOut: windByHome.get(home) ?? null, sims: DEFAULT_SIMS,
      seed: 0x51ab ^ [...`${away}|${home}|${date}`].reduce((h, c) => (Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0), 2166136261),
    });
    const decOver = americanToDec(ln.over), decUnder = americanToDec(ln.under);
    const { over: pOver, under: pUnder, push } = overUnderCal(sim, ln.line);
    const evOver = decOver * pOver - (1 - push), evUnder = decUnder * pUnder - (1 - push);
    const over = evOver >= evUnder;
    const side = over ? 'Over' : 'Under', ev = over ? evOver : evUnder, dec = over ? decOver : decUnder;
    if (ev < MIN_EDGE) continue;                          // only +EV picks (both buckets require this)
    const gap = Math.abs(sim.mean - ln.line);
    const thin = minBf < THIN_BF, wideGap = gap > MAX_GAP;
    const guarded = !thin && !wideGap;                    // passes the live guards
    const final = finals.get(key) ?? null;
    if (final == null) continue;
    let res = 'PUSH', pl = 0;
    if (final !== ln.line) { const won = side === 'Over' ? final > ln.line : final < ln.line; res = won ? 'WIN' : 'LOSS'; pl = won ? dec - 1 : -1; }
    picks.push({ date, away, home, side, line: ln.line, dec, ev, gap, thin, wideGap, guarded, final, res, pl, park: parkFactorFor(home), tempF: tempByHome.get(home) ?? null });
  }
  return picks;
}

function wilson(w, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = w / n, d = 1 + z * z / n;
  const c = (p + z * z / (2 * n)) / d;
  const m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, c - m), Math.min(1, c + m)];
}

function summarize(label, picks) {
  const w = picks.filter((p) => p.res === 'WIN').length;
  const l = picks.filter((p) => p.res === 'LOSS').length;
  const pu = picks.filter((p) => p.res === 'PUSH').length;
  const profit = picks.reduce((s, x) => s + x.pl, 0);
  const nDec = w + l, n = w + l + pu;
  const [lo, hi] = wilson(w, nDec);
  const roi = n ? profit / n * 100 : 0;
  console.log(`\n--- ${label} (${n} bets) ---`);
  console.log(`Record ${w}-${l}${pu ? `-${pu}` : ''}  win% ${nDec ? (w / nDec * 100).toFixed(1) : '0'}%   P/L ${(profit >= 0 ? '+' : '') + profit.toFixed(2)}u   ROI ${(roi >= 0 ? '+' : '') + roi.toFixed(1)}%`);
  console.log(`95% CI on win% : ${(lo * 100).toFixed(1)}% .. ${(hi * 100).toFixed(1)}%   (break-even @ -110 = 52.4%)`);
  return { w, l, pu, n, profit, roi, lo, hi };
}

const only = process.argv.slice(2).filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
const dates = readdirSync(DATA).map((f) => /^closing-(\d{4}-\d{2}-\d{2})\.json$/.exec(f)?.[1]).filter(Boolean)
  .filter((d) => !only.length || only.includes(d)).sort();
console.log(`\n=== PLAYABLE-SINGLES BACKTEST ===`);
console.log(`calibration: RUN_ENV ${RUN_ENV.obpMult}  TEMP_COLD ${TEMP_COEF_COLD}  TEMP_WARM ${TEMP_COEF_WARM}  OVER_CAL ${OVER_CAL}`);
console.log(`days: ${dates.length}  (${dates.join(', ')})\n`);

const all = [];
for (const date of dates) { for (const p of await gradeDay(date)) all.push(p); }
for (const p of all) {
  const tag = p.guarded ? '     ' : (p.thin ? 'THIN ' : 'GAP  ');
  console.log(`${p.date}  ${(p.away + ' @ ' + p.home).padEnd(40)} ${(p.side + ' ' + p.line).padEnd(11)} EV ${((p.ev * 100 >= 0 ? '+' : '') + (p.ev * 100).toFixed(1) + '%').padStart(6)}  ${tag} final ${String(p.final).padStart(3)}  ${p.res.padStart(4)} ${((p.pl >= 0 ? '+' : '') + p.pl.toFixed(2) + 'u').padStart(8)}`);
}

// Highest-EV single pick per day, within a bucket (one bet/day = the strictest "top pick" strategy).
function topPerDay(picks) {
  const byDay = new Map();
  for (const p of picks) { const cur = byDay.get(p.date); if (!cur || p.ev > cur.ev) byDay.set(p.date, p); }
  return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
}

console.log(`\n================ AGGREGATE (${dates.length} days) ================`);
const guarded = summarize('GUARDED  (live strategy: +EV, !thin, gap<=1.25)', all.filter((p) => p.guarded));
const unguarded = summarize('UNGUARDED (every +EV pick, guards OFF)', all);
const off = summarize('GUARD-SKIPPED ONLY (thin or wide-gap +EV picks)', all.filter((p) => !p.guarded));

// Is a bigger EV actually better? Bucket every +EV pick by EV tier.
const tiers = [[0.03, 0.06], [0.06, 0.10], [0.10, 0.15], [0.15, 1]];
console.log(`\nBY EV TIER (all +EV picks, guards off):`);
for (const [lo, hi] of tiers) {
  const seg = all.filter((p) => p.ev >= lo && p.ev < hi);
  const w = seg.filter((p) => p.res === 'WIN').length, l = seg.filter((p) => p.res === 'LOSS').length, pu = seg.length - w - l;
  const pnl = seg.reduce((s, x) => s + x.pl, 0);
  const roi = seg.length ? pnl / seg.length * 100 : 0;
  console.log(`  EV ${(lo * 100).toFixed(0).padStart(2)}-${hi === 1 ? '+' : (hi * 100).toFixed(0)}%  ${String(w + '-' + l + (pu ? '-' + pu : '')).padEnd(8)} win% ${(w + l ? (w / (w + l) * 100).toFixed(0) : '0').padStart(3)}%  ROI ${(roi >= 0 ? '+' : '') + roi.toFixed(1)}%  (${seg.length})`);
}

console.log(`\nBY SIDE (all +EV picks, guards off):`);
for (const sd of ['Over', 'Under']) {
  const seg = all.filter((p) => p.side === sd);
  const w = seg.filter((p) => p.res === 'WIN').length, l = seg.filter((p) => p.res === 'LOSS').length, pu = seg.length - w - l;
  const pnl = seg.reduce((s, x) => s + x.pl, 0), roi = seg.length ? pnl / seg.length * 100 : 0;
  console.log(`  ${sd.padEnd(5)} ${String(w + '-' + l + (pu ? '-' + pu : '')).padEnd(8)} win% ${(w + l ? (w / (w + l) * 100).toFixed(0) : '0').padStart(3)}%  ROI ${(roi >= 0 ? '+' : '') + roi.toFixed(1)}%  (${seg.length})`);
}

const topGuarded = topPerDay(all.filter((p) => p.guarded));
const topAll = topPerDay(all);
const showList = (label, list) => {
  console.log(`\n${label}:`);
  for (const p of list) console.log(`  ${p.date}  ${(p.side + ' ' + p.line).padEnd(11)} EV ${((p.ev * 100).toFixed(1) + '%').padStart(6)}  ${p.guarded ? '     ' : (p.thin ? 'THIN ' : 'GAP  ')} ${(p.away + ' @ ' + p.home).padEnd(40)} final ${String(p.final).padStart(3)}  ${p.res} ${((p.pl >= 0 ? '+' : '') + p.pl.toFixed(2) + 'u').padStart(8)}`);
};
showList('TOP-EV pick per day (guards OFF — the real board top pick)', topAll);
summarize('TOP-EV pick / day (guards OFF)', topAll);
showList('TOP-EV GUARDED pick per day', topGuarded);
summarize('TOP-EV GUARDED pick / day', topGuarded);

// THE DAILY RULE (frozen): highest-EV pick either side, EV>=6%, real price; if it's an Over it must
// be on a total >=8.5 in a park >=0.97 (skip low-total duel traps + pitcher's parks); Unders unrestricted.
const rulePasses = (p) => p.ev >= 0.06 && (p.side === 'Over' ? (p.line >= 8.5 && p.park >= 0.97) : true);
const topRule = topPerDay(all.filter(rulePasses));
showList('DAILY RULE pick per day (top-EV either side; Over needs line>=8.5 & park>=0.97)', topRule);
summarize('DAILY RULE pick / day', topRule);

// OVER-ONLY with the full gates: best Over/day, edge>=6%, line>=8.5, park>=0.97.
const topOverGated = topPerDay(all.filter((p) => p.side === 'Over' && p.ev >= 0.06 && p.line >= 8.5 && p.park >= 0.97));
showList('OVER-ONLY (full gates: edge>=6%, line>=8.5, park>=0.97)', topOverGated);
summarize('OVER-ONLY (full gates) / day', topOverGated);

// SIMILAR-SPOT analysis: for the rule's Over picks, bucket by projected total (line+gap, since Overs
// have mean>line) and by run-gap (proj - line). Lets us ask "how have bets that look like TODAY done?"
const recPart = (list) => { const w = list.filter((p) => p.res === 'WIN').length, l = list.filter((p) => p.res === 'LOSS').length, pu = list.length - w - l; const pl = list.reduce((s, x) => s + x.pl, 0); return `${w}-${l}${pu ? '-' + pu : ''}  win% ${w + l ? (w / (w + l) * 100).toFixed(0) : '0'}%  ROI ${(list.length ? pl / list.length * 100 : 0).toFixed(0)}%  (${list.length})`; };
console.log(`\nSIMILAR-SPOT buckets (rule's Over picks; proj = line + run-gap):`);
console.log(`  proj total >= 11 (elite off / weak pitch, like today 11.6):  ${recPart(topOverGated.filter((p) => p.line + p.gap >= 11))}`);
console.log(`  proj total 10-11 :                                           ${recPart(topOverGated.filter((p) => p.line + p.gap >= 10 && p.line + p.gap < 11))}`);
console.log(`  proj total  9-10 :                                           ${recPart(topOverGated.filter((p) => p.line + p.gap >= 9 && p.line + p.gap < 10))}`);
console.log(`  run-gap >= 2.0 (big model edge, like today ~2.1):            ${recPart(topOverGated.filter((p) => p.gap >= 2.0))}`);
console.log(`  run-gap 1.5-2.0 :                                            ${recPart(topOverGated.filter((p) => p.gap >= 1.5 && p.gap < 2.0))}`);
// TIGHT BAND on today's exact signature: edge ~2.1 runs. Use ALL +EV Over picks (not just top/day)
// so the sample isn't starved, across gap windows centered on 2.1.
const overAll = all.filter((p) => p.side === 'Over' && p.ev >= 0.06 && p.line >= 8.5 && p.park >= 0.97);
console.log(`\nTODAY'S SIGNATURE — edge ~2.1 runs (all qualifying Over picks, not one/day):`);
console.log(`  edge 1.9-2.3 (bullseye on today):                            ${recPart(overAll.filter((p) => p.gap >= 1.9 && p.gap <= 2.3))}`);
console.log(`  edge 2.0-2.5 :                                               ${recPart(overAll.filter((p) => p.gap >= 2.0 && p.gap <= 2.5))}`);
console.log(`  edge >= 2.1 :                                                ${recPart(overAll.filter((p) => p.gap >= 2.1))}`);
console.log(`  edge >= 2.1 & line ~9-10 (exact spot):                       ${recPart(overAll.filter((p) => p.gap >= 2.1 && p.line >= 9 && p.line <= 10))}`);
console.log(`  EV 10-20% (like today ~13%):                                 ${recPart(topOverGated.filter((p) => p.ev >= 0.10 && p.ev < 0.20))}`);

// The strategy under test: best (highest-EV) OVER on the board each day, edge >= 6%, guards off.
const topOver = topPerDay(all.filter((p) => p.side === 'Over' && p.ev >= 0.06));
showList('BEST OVER pick per day (edge>=6%, guards OFF)', topOver);
summarize('BEST OVER pick / day (edge>=6%, guards OFF)', topOver);

// Park/temperature GATE experiment: the model runs hot to the Over in pitcher-friendly (low park
// factor) and cold-weather games, so optionally skip Over picks below a park-factor and/or temp
// floor. MIN_PARK (e.g. 0.97 drops SF/SD/SEA/TB/MIA/NYM) and MIN_TEMP (e.g. 65F) are env-tunable.
const MIN_PARK = process.env.MIN_PARK != null && process.env.MIN_PARK !== '' ? Number(process.env.MIN_PARK) : 0;
const MIN_TEMP = process.env.MIN_TEMP != null && process.env.MIN_TEMP !== '' ? Number(process.env.MIN_TEMP) : null;
if (MIN_PARK > 0 || MIN_TEMP != null) {
  const passesGate = (p) => p.park >= MIN_PARK && (MIN_TEMP == null || (p.tempF != null && p.tempF >= MIN_TEMP));
  const gateLabel = `park>=${MIN_PARK}${MIN_TEMP != null ? `, temp>=${MIN_TEMP}F` : ''}`;
  const topOverGated = topPerDay(all.filter((p) => p.side === 'Over' && p.ev >= 0.06 && passesGate(p)));
  showList(`BEST OVER pick per day (edge>=6%, ${gateLabel}, guards OFF)`, topOverGated);
  summarize(`BEST OVER pick / day (edge>=6%, ${gateLabel}, guards OFF)`, topOverGated);
}

console.log(`\nverdict: guarded ${guarded.lo > 0.524 ? 'ABOVE' : guarded.hi < 0.524 ? 'BELOW' : 'straddles'} break-even; unguarded ${unguarded.lo > 0.524 ? 'ABOVE' : unguarded.hi < 0.524 ? 'BELOW' : 'straddles'} break-even.`);
