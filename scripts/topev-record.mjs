// ============================================================================
//  TOP-EV RECORD  —  track the single highest-EV pick per day + confidence
// ============================================================================
//  Answers "how does the day's top-EV pick do, and how sure are we?" using the
//  BEST data available for each date:
//    1. data/totals-board.jsonl  — the live daily logger's full board with REAL
//       logged lines/odds. Deduped to the LATEST snapshot per game (closing proxy).
//       This is the primary, clean source and grows automatically every day.
//    2. data/closing-<date>.json — hand-backfilled closing lines for dates BEFORE
//       live logging existed. Only used for dates NOT already in the board ledger;
//       these are re-simulated with the same model.
//
//  For each date we take the max-EV pick, grade it vs the final (free MLB Stats
//  API), then print per-day results + an aggregate record with a Wilson 95% CI on
//  the win rate and how many more days it'd take to tighten that interval.
//
//  Usage:  node scripts/topev-record.mjs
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
const BOARD = join(DATA, 'totals-board.jsonl');
const API = 'https://statsapi.mlb.com/api/v1';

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

// --- candidates from the live board ledger (latest snapshot per game per date) ---
function boardCandidatesByDate() {
  const byDate = new Map();
  if (!existsSync(BOARD)) return byDate;
  const latest = new Map(); // date|game -> row (latest ts)
  for (const line of readFileSync(BOARD, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (!r.date || !r.game || r.evPct == null) continue;
    const k = `${r.date}|${r.game}`;
    const prev = latest.get(k);
    if (!prev || r.ts > prev.ts) latest.set(k, r);
  }
  for (const r of latest.values()) {
    const key = `${normalizeTeam(r.away)}@${normalizeTeam(r.home)}`;
    const dec = r.dec ?? (r.book === 'close' ? null : null);
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push({ away: r.away, home: r.home, key, side: r.side, line: r.line, dec, ev: r.evPct / 100 });
  }
  return byDate;
}

// --- candidates for a closing-file date by re-simulating the model ---
async function closingCandidates(date) {
  const lines = JSON.parse(readFileSync(join(DATA, `closing-${date}.json`), 'utf8'));
  const live = await fetchLiveLineups(date, { force: true });
  const bullpens = await loadBullpens(Number(date.slice(0, 4)));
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
  const cands = [];
  for (const gm of games) {
    const away = gm.away, home = gm.home, key = `${normalizeTeam(away)}@${normalizeTeam(home)}`;
    const ln = lines[key]; if (!ln) continue;
    const awayLineup = liveLineupFor(live, away) || projLineupFor(live, away);
    const homeLineup = liveLineupFor(live, home) || projLineupFor(live, home);
    const homeSP = spLine(livePitcherFor(live, liveMatchupFor(live, away)?.oppSP));
    const awaySP = spLine(livePitcherFor(live, liveMatchupFor(live, home)?.oppSP));
    if (!awaySP || !homeSP) continue;
    const sim = simulateTotals({
      awayLineup, homeLineup, awaySP, homeSP, awayPen: penFor(bullpens, away), homePen: penFor(bullpens, home),
      park: parkFactorFor(home), tempF: tempByHome.get(home) ?? null, windOut: windByHome.get(home) ?? null, sims: DEFAULT_SIMS,
      seed: 0x51ab ^ [...`${away}|${home}|${date}`].reduce((h, c) => (Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0), 2166136261),
    });
    const decOver = americanToDec(ln.over), decUnder = americanToDec(ln.under);
    const { over: pOver, under: pUnder, push } = overUnderCal(sim, ln.line);
    const evOver = decOver * pOver - (1 - push), evUnder = decUnder * pUnder - (1 - push);
    const over = evOver >= evUnder;
    cands.push({ away, home, key, side: over ? 'Over' : 'Under', line: ln.line, dec: over ? decOver : decUnder, ev: over ? evOver : evUnder });
  }
  return cands;
}

function wilson(w, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = w / n, d = 1 + z * z / n;
  const c = (p + z * z / (2 * n)) / d;
  const m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, c - m), Math.min(1, c + m)];
}

// ---- collect all dates: board-ledger dates ∪ closing-file dates ----
const boardByDate = boardCandidatesByDate();
const closingDates = readdirSync(DATA).map((f) => /^closing-(\d{4}-\d{2}-\d{2})\.json$/.exec(f)?.[1]).filter(Boolean);
const allDates = [...new Set([...boardByDate.keys(), ...closingDates])].sort();

const picks = [];
console.log(`\n=== TOP-EV PICK PER DAY (max-EV game of the slate) ===\n`);
for (const date of allDates) {
  let cands = boardByDate.get(date);
  let src = 'board';
  if (!cands || cands.length === 0) {
    if (!existsSync(join(DATA, `closing-${date}.json`))) continue;
    cands = await closingCandidates(date); src = 'close';
  }
  if (!cands || !cands.length) continue;
  const finals = await finalsFor(date);
  const top = cands.slice().sort((a, b) => b.ev - a.ev)[0];
  const final = finals.get(top.key) ?? null;
  const dec = top.dec ?? americanToDec(-110);
  let res = 'PENDING', pl = 0;
  if (final != null) {
    if (final === top.line) { res = 'PUSH'; }
    else { const won = top.side === 'Over' ? final > top.line : final < top.line; res = won ? 'WIN' : 'LOSS'; pl = won ? dec - 1 : -1; }
  }
  if (res === 'PENDING') { console.log(`${date}  ${(top.away + ' @ ' + top.home).padEnd(40)} ${top.side} ${top.line}  EV ${(top.ev * 100).toFixed(1)}%  — not final yet (${src})`); continue; }
  picks.push({ date, ...top, dec, final, res, pl, src });
  console.log(`${date}  ${(top.away + ' @ ' + top.home).padEnd(40)} ${(top.side + ' ' + top.line).padEnd(12)} EV ${((top.ev * 100 >= 0 ? '+' : '') + (top.ev * 100).toFixed(1) + '%').padStart(7)}  final ${String(final).padStart(3)}  ${res.padStart(5)} ${((pl >= 0 ? '+' : '') + pl.toFixed(2) + 'u').padStart(8)}  [${src}]`);
}

const w = picks.filter((p) => p.res === 'WIN').length;
const l = picks.filter((p) => p.res === 'LOSS').length;
const pu = picks.filter((p) => p.res === 'PUSH').length;
const profit = picks.reduce((s, x) => s + x.pl, 0);
const nDec = w + l, n = w + l + pu;
const [lo, hi] = wilson(w, nDec);
console.log(`\n=== AGGREGATE (${n} graded day(s)) ===`);
console.log(`Record   ${w}-${l}${pu ? `-${pu}` : ''}  win% ${nDec ? (w / nDec * 100).toFixed(1) : '0'}%`);
console.log(`P/L      ${(profit >= 0 ? '+' : '') + profit.toFixed(2)}u   ROI ${n ? (profit / n * 100 >= 0 ? '+' : '') + (profit / n * 100).toFixed(1) + '%' : '—'}`);
console.log(`95% CI on win% : ${(lo * 100).toFixed(1)}% .. ${(hi * 100).toFixed(1)}%   (break-even @ -110 = 52.4%)`);
const verdict = lo > 0.524 ? 'CI is entirely ABOVE break-even → profitable signal' : hi < 0.524 ? 'CI is entirely BELOW break-even → losing signal' : 'CI straddles break-even → NOT YET CONCLUSIVE';
console.log(`Verdict  : ${verdict}`);
const need10 = Math.ceil(1.96 * 1.96 * 0.25 / (0.10 * 0.10));
const need7 = Math.ceil(1.96 * 1.96 * 0.25 / (0.07 * 0.07));
console.log(`\nDays for a ±10% interval: ~${need10}   (±7%: ~${need7}).  Have ${nDec}.  Need ~${Math.max(0, need10 - nDec)} more for a rough read.`);
