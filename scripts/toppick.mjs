// ============================================================================
//  TOP PICK  —  how does each day's single best (highest-EV playable) bet do?
// ============================================================================
//  Reuses the backfill logic: for every data/closing-<date>.json we have, run the
//  SAME Monte-Carlo model on that day's real lineups/probables, grade each game at
//  the hand-entered closing line, then report the ONE pick I'd actually make that
//  day — the highest-EV *playable* pick (positive EV, not thin, model-market gap
//  within guard). Falls back to highest-EV pick if nothing is playable that day.
//
//  Usage:  node scripts/toppick.mjs            # top playable pick per day + aggregate
//          node scripts/toppick.mjs --all      # also show top pick among ALL games (ignore guards)
// ============================================================================

import { readFileSync, existsSync, readdirSync } from 'node:fs';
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
const DATA = join(__dirname, '..', 'data');
const API = 'https://statsapi.mlb.com/api/v1';
const SHOW_ALL = process.argv.includes('--all');

const THIN_BF = 200, MAX_GAP = 1.25;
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

async function gradeDay(date) {
  const lines = JSON.parse(readFileSync(join(DATA, `closing-${date}.json`), 'utf8'));
  const live = await fetchLiveLineups(date, { force: true });
  const bullpens = await loadBullpens(Number(date.slice(0, 4)));
  const finals = await finalsFor(date);

  const games = [];
  for (const [, m] of Object.entries(live.matchups ?? {})) {
    if (!m.home) continue;
    games.push({ home: m.homeTeam, away: m.oppTeam, gameTime: m.gameTime });
  }

  const tempByHome = new Map(), windByHome = new Map();
  try {
    const wx = await loadWeather(games.map((g) => ({ home: g.home, gameTime: g.gameTime })), date);
    for (const g of games) {
      const f = weatherFeatures(wx.get(g.home));
      tempByHome.set(g.home, f ? (f.dome === 1 ? 72 : f.tempF) : null);
      windByHome.set(g.home, f && f.dome !== 1 && f.roofRetract !== 1 ? (f.windOutMph ?? null) : null);
    }
  } catch { /* neutral */ }

  const graded = [];
  for (const gm of games) {
    const away = gm.away, home = gm.home;
    const key = `${normalizeTeam(away)}@${normalizeTeam(home)}`;
    const ln = lines[key];
    if (!ln) continue;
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
    const line = ln.line;
    const decOver = americanToDec(ln.over), decUnder = americanToDec(ln.under);
    const { over: pOver, under: pUnder, push } = overUnderCal(sim, line);
    const evOver = decOver * pOver - (1 - push), evUnder = decUnder * pUnder - (1 - push);
    const over = evOver >= evUnder;
    const side = over ? 'Over' : 'Under', ev = over ? evOver : evUnder, dec = over ? decOver : decUnder;
    const gap = Math.abs(sim.mean - line);
    const playable = ev > 0 && minBf >= THIN_BF && gap <= MAX_GAP;
    const final = finals.get(key) ?? null;
    let res = 'PENDING', pl = 0;
    if (final != null) {
      if (final === line) { res = 'PUSH'; pl = 0; }
      else { const won = side === 'Over' ? final > line : final < line; res = won ? 'WIN' : 'LOSS'; pl = won ? dec - 1 : -1; }
    }
    graded.push({ away, home, side, line, dec, ev, gap, playable, final, res, pl });
  }
  return graded;
}

const dates = readdirSync(DATA)
  .map((f) => /^closing-(\d{4}-\d{2}-\d{2})\.json$/.exec(f)?.[1])
  .filter(Boolean).sort();

console.log(`\n=== TOP PICK PER DAY (highest-EV ${SHOW_ALL ? 'pick of ALL games' : 'PLAYABLE pick'}) ===\n`);
const picks = [];
for (const date of dates) {
  const graded = await gradeDay(date);
  const pool = SHOW_ALL ? graded : graded.filter((g) => g.playable);
  const cand = (pool.length ? pool : graded).slice().sort((a, b) => b.ev - a.ev)[0];
  if (!cand) { console.log(`${date}   (no gradable games)`); continue; }
  const tag = (!SHOW_ALL && !cand.playable) ? '  [none playable → best available]' : '';
  console.log(`${date}   ${(cand.away + ' @ ' + cand.home).padEnd(38)} ${(cand.side + ' ' + cand.line + ' ' + decToAmerican(cand.dec)).padEnd(18)} EV ${((cand.ev * 100 >= 0 ? '+' : '') + (cand.ev * 100).toFixed(1) + '%').padStart(7)}  final ${String(cand.final ?? '—').padStart(3)}  ${cand.res.padStart(5)} ${((cand.pl >= 0 ? '+' : '') + cand.pl.toFixed(2) + 'u').padStart(8)}${tag}`);
  picks.push(cand);
}

const w = picks.filter((p) => p.res === 'WIN').length;
const l = picks.filter((p) => p.res === 'LOSS').length;
const p = picks.filter((p) => p.res === 'PUSH').length;
const profit = picks.reduce((s, x) => s + x.pl, 0);
const n = w + l + p, dec = w + l;
console.log(`\nTOP-PICK RECORD: ${w}-${l}${p ? `-${p}` : ''}  (${dec ? (w / dec * 100).toFixed(0) : 0}%)  P/L ${(profit >= 0 ? '+' : '') + profit.toFixed(2)}u  ROI ${n ? (profit / n * 100 >= 0 ? '+' : '') + (profit / n * 100).toFixed(1) + '%' : '—'}  over ${n} day(s)`);
