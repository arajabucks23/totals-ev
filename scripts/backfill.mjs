// ============================================================================
//  BACKFILL  —  reconstruct a past slate's model picks + grade at closing lines
// ============================================================================
//  The free odds feed can't return historical closing lines, so this script:
//    1. runs the SAME Monte-Carlo model for a past date on that day's REAL
//       lineups + probables (pulled from the MLB Stats API), and
//    2. grades each game against a hand-entered closing-lines file you fill from
//       web search: data/closing-<date>.json
//         { "away@home (normalized)": { line, over, under }, ... }
//       where over/under are AMERICAN odds (e.g. -110). Team keys are the
//       normalized names (lowercase, letters+spaces), e.g. "new york mets@atlanta braves".
//
//  Prints projections for EVERY game (so you can see the leans even before you
//  have lines), then — for games present in the lines file — computes EV, picks
//  the model's side, grades vs the final, and (with --write) appends to
//  data/totals-board.jsonl so /recap can show the day.
//
//  Usage:
//    node scripts/backfill.mjs 2026-07-05            # projections + grade what's in the lines file
//    node scripts/backfill.mjs 2026-07-05 --write    # also append graded picks to the board ledger
// ============================================================================

import { readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { simulateTotals, overUnderCal, DEFAULT_SIMS } from '../src/gamesim.mjs';
import {
  fetchLiveLineups, liveLineupFor, projLineupFor, livePitcherFor, liveMatchupFor, normalizeTeam,
} from '../src/lineups_live.mjs';
import { loadBullpens, penFor } from '../src/bullpen.mjs';
import { parkFactorFor } from '../src/parkfactors.mjs';
import { loadWeather, weatherFeatures } from '../src/weather.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BOARD_LEDGER = join(__dirname, '..', 'data', 'totals-board.jsonl');
const API = 'https://statsapi.mlb.com/api/v1';

const date = process.argv[2];
const WRITE = process.argv.includes('--write');
if (!date) { console.error('Usage: node scripts/backfill.mjs YYYY-MM-DD [--write]'); process.exit(1); }

const THIN_BF = 200, MAX_GAP = 1.25, MIN_EDGE = 0.03;
const americanToDec = (a) => (a >= 0 ? 1 + a / 100 : 1 + 100 / -a);
const decToAmerican = (d) => (d >= 2 ? `+${Math.round((d - 1) * 100)}` : `${Math.round(-100 / (d - 1))}`);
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

const live = await fetchLiveLineups(date, { force: true });
const bullpens = await loadBullpens(Number(date.slice(0, 4)));
const finals = await finalsFor(date);

// Build the home-team-anchored game list from the live matchups.
const games = [];
for (const [team, m] of Object.entries(live.matchups ?? {})) {
  if (!m.home) continue; // iterate once per game, from the home side
  games.push({ home: m.homeTeam, away: m.oppTeam, gameTime: m.gameTime });
}

// Best-effort game-time weather (historical archive); neutral on failure.
const tempByHome = new Map(), windByHome = new Map();
try {
  const wx = await loadWeather(games.map((g) => ({ home: g.home, gameTime: g.gameTime })), date);
  for (const g of games) {
    const f = weatherFeatures(wx.get(g.home));
    tempByHome.set(g.home, f ? (f.dome === 1 ? 72 : f.tempF) : null);
    windByHome.set(g.home, f && f.dome !== 1 && f.roofRetract !== 1 ? (f.windOutMph ?? null) : null);
  }
} catch { /* neutral */ }

const linesFile = join(__dirname, '..', 'data', `closing-${date}.json`);
const lines = existsSync(linesFile) ? JSON.parse(readFileSync(linesFile, 'utf8')) : {};

const rows = [];
for (const gm of games) {
  const away = gm.away, home = gm.home;
  const awayLineup = liveLineupFor(live, away) || projLineupFor(live, away);
  const homeLineup = liveLineupFor(live, home) || projLineupFor(live, home);
  const homeSP = spLine(livePitcherFor(live, liveMatchupFor(live, away)?.oppSP));
  const awaySP = spLine(livePitcherFor(live, liveMatchupFor(live, home)?.oppSP));
  if (!awaySP || !homeSP) { rows.push({ away, home, skip: 'no SP signal' }); continue; }
  const minBf = Math.min(awaySP.bf ?? 0, homeSP.bf ?? 0);
  const sim = simulateTotals({
    awayLineup, homeLineup, awaySP, homeSP, awayPen: penFor(bullpens, away), homePen: penFor(bullpens, home),
    park: parkFactorFor(home), tempF: tempByHome.get(home) ?? null, windOut: windByHome.get(home) ?? null, sims: DEFAULT_SIMS,
    seed: 0x51ab ^ [...`${away}|${home}|${date}`].reduce((h, c) => (Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0), 2166136261),
  });
  const key = `${normalizeTeam(away)}@${normalizeTeam(home)}`;
  rows.push({ away, home, key, mean: sim.mean, sim, thin: minBf < THIN_BF, minBf, final: finals.get(key) ?? null });
}

// ---- projections table ----
console.log(`\n=== BACKFILL ${date} — model projections vs final ===`);
for (const x of rows.sort((a, b) => (b.mean ?? 0) - (a.mean ?? 0))) {
  if (x.skip) { console.log(`${x.away} @ ${x.home}  — skipped (${x.skip})`); continue; }
  console.log(`${(x.away + ' @ ' + x.home).padEnd(40)} proj ${x.mean.toFixed(2).padStart(6)}  final ${String(x.final ?? '—').padStart(3)}${x.thin ? `  ~thin(${x.minBf})` : ''}`);
}

// ---- grade games that have a closing line ----
const graded = [];
for (const x of rows) {
  if (x.skip) continue;
  const ln = lines[x.key];
  if (!ln) continue;
  const line = ln.line;
  const decOver = americanToDec(ln.over), decUnder = americanToDec(ln.under);
  const { over: pOver, under: pUnder, push } = overUnderCal(x.sim, line); // P(over) calibrated
  const evOver = decOver * pOver - (1 - push), evUnder = decUnder * pUnder - (1 - push);
  const over = evOver >= evUnder;
  const side = over ? 'Over' : 'Under', ev = over ? evOver : evUnder, model = over ? pOver : pUnder, dec = over ? decOver : decUnder;
  const gap = Math.abs(x.mean - line);
  const playable = ev > 0 && !x.thin && gap <= MAX_GAP;
  let res = 'PENDING', pl = 0;
  if (x.final != null) {
    if (x.final === line) { res = 'PUSH'; pl = 0; }
    else { const won = side === 'Over' ? x.final > line : x.final < line; res = won ? 'WIN' : 'LOSS'; pl = won ? dec - 1 : -1; }
  }
  graded.push({ away: x.away, home: x.home, key: x.key, side, line, dec, ev, model, gap, thin: x.thin, playable, final: x.final, res, pl });
}

if (graded.length) {
  console.log(`\n=== GRADED (${graded.length} games with closing lines) ===`);
  let w = 0, l = 0, p = 0, profit = 0, pw = 0, pl2 = 0, pprofit = 0;
  for (const g of graded.sort((a, b) => b.ev - a.ev)) {
    console.log(`${(g.away + ' @ ' + g.home).padEnd(38)} ${(g.side + ' ' + g.line + ' ' + decToAmerican(g.dec)).padEnd(18)} EV ${((g.ev * 100 >= 0 ? '+' : '') + (g.ev * 100).toFixed(1) + '%').padStart(7)}  final ${String(g.final ?? '—').padStart(3)}  ${g.res.padStart(5)} ${((g.pl >= 0 ? '+' : '') + g.pl.toFixed(2) + 'u').padStart(8)}${g.playable ? '' : '  ~watch'}`);
    if (g.res === 'WIN') w++; else if (g.res === 'LOSS') l++; else if (g.res === 'PUSH') p++;
    profit += g.pl;
    if (g.playable) { if (g.res === 'WIN') pw++; else if (g.res === 'LOSS') pl2++; pprofit += g.pl; }
  }
  const n = w + l + p, dec = w + l;
  console.log(`\nALL:      ${w}-${l}${p ? `-${p}` : ''}  (${dec ? (w / dec * 100).toFixed(0) : 0}%)  P/L ${(profit >= 0 ? '+' : '') + profit.toFixed(2)}u  ROI ${n ? (profit / n * 100 >= 0 ? '+' : '') + (profit / n * 100).toFixed(1) + '%' : '—'}`);
  const pdec = pw + pl2;
  console.log(`PLAYABLE: ${pw}-${pl2}  (${pdec ? (pw / pdec * 100).toFixed(0) : 0}%)  P/L ${(pprofit >= 0 ? '+' : '') + pprofit.toFixed(2)}u  ROI ${pdec ? (pprofit / (pw + pl2) * 100 >= 0 ? '+' : '') + (pprofit / (pw + pl2) * 100).toFixed(1) + '%' : '—'}`);

  if (WRITE) {
    mkdirSync(dirname(BOARD_LEDGER), { recursive: true });
    const ts = new Date().toISOString();
    for (const g of graded) {
      appendFileSync(BOARD_LEDGER, JSON.stringify({
        date, ts, game: `${g.away} @ ${g.home}`, home: g.home, away: g.away, gameTime: null,
        side: g.side, line: g.line, dec: Number(g.dec.toFixed(3)), book: 'close',
        model: Number(g.model.toFixed(4)), fairUnder: null, evPct: Number((g.ev * 100).toFixed(1)),
        edgePts: null, meanTotal: Number(rows.find((r) => r.key === g.key).mean.toFixed(2)),
        mainLine: g.line, thin: g.thin, gap: Number(g.gap.toFixed(2)), playable: g.playable,
      }) + '\n');
    }
    console.log(`\nWrote ${graded.length} graded pick(s) -> data/totals-board.jsonl (visible in /recap ${date}).`);
  } else {
    console.log('\n(Run with --write to append these to the board ledger so /recap shows them.)');
  }
} else {
  console.log(`\nNo closing lines found. Create data/closing-${date}.json to grade — see script header for the format.`);
}
