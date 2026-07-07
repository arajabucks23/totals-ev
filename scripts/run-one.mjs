// ============================================================================
//  RUN-ONE  —  run the CURRENT model on a single historical game, out-of-sample
// ============================================================================
//  Re-simulates one game with the shipped calibration, fetches the real final
//  from MLB, and (if you pass a closing total+odds) grades the pick + EV exactly
//  like the backtest does. No closing-<date>.json needed.
//
//  Usage:
//    node scripts/run-one.mjs <date> "<away>@<home>" [line] [over] [under]
//  Example:
//    node scripts/run-one.mjs 2026-05-15 "san diego padres@colorado rockies" 11.5 -110 -110
// ============================================================================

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

const API = 'https://statsapi.mlb.com/api/v1';
const THIN_BF = 200;
const americanToDec = (a) => (a >= 0 ? 1 + a / 100 : 1 + 100 / -a);
const spLine = (p) => (p && p.oppOBP != null && p.oppSLG != null)
  ? { throws: p.throws || 'R', obpAllowed: p.oppOBP, slgAllowed: p.oppSLG, bf: p.bf || 350 } : null;

async function getJSON(url) { const r = await fetch(url, { headers: { 'User-Agent': 'totals-ev/1.0' } }); if (!r.ok) throw new Error(`MLB ${r.status}`); return r.json(); }

async function finalFor(date, key) {
  const sched = await getJSON(`${API}/schedule?sportId=1&date=${date}`);
  for (const dd of sched.dates ?? []) for (const g of dd.games ?? []) {
    if (g.status?.abstractGameState !== 'Final') continue;
    const k = `${normalizeTeam(g.teams.away.team.name)}@${normalizeTeam(g.teams.home.team.name)}`;
    if (k !== key) continue;
    const a = g.teams?.away?.score, h = g.teams?.home?.score;
    if (a == null || h == null) return null;
    return { total: a + h, away: a, home: h };
  }
  return null;
}

const [date, matchup, lineArg, overArg, underArg] = process.argv.slice(2);
if (!date || !matchup) { console.log('usage: node scripts/run-one.mjs <date> "<away>@<home>" [line] [over] [under]'); process.exit(1); }
const [awayIn, homeIn] = matchup.split('@');
const line = lineArg != null ? Number(lineArg) : null;
const over = overArg != null ? Number(overArg) : -110;
const under = underArg != null ? Number(underArg) : -110;

const live = await fetchLiveLineups(date, { force: true });
const bullpens = await loadBullpens(Number(date.slice(0, 4)));

// resolve exact team names from the day's matchups
let home = null, away = null, gameTime = null;
for (const [, m] of Object.entries(live.matchups ?? {})) {
  if (!m.home) continue;
  if (normalizeTeam(m.oppTeam) === normalizeTeam(awayIn) && normalizeTeam(m.homeTeam) === normalizeTeam(homeIn)) {
    away = m.oppTeam; home = m.homeTeam; gameTime = m.gameTime;
  }
}
if (!home) { console.log(`could not find ${awayIn} @ ${homeIn} on ${date}`); process.exit(1); }

let tempF = null, windOut = null;
try {
  const wx = await loadWeather([{ home, gameTime }], date);
  const f = weatherFeatures(wx.get(home));
  tempF = f ? (f.dome === 1 ? 72 : f.tempF) : null;
  windOut = f && f.dome !== 1 && f.roofRetract !== 1 ? (f.windOutMph ?? null) : null;
} catch { /* neutral */ }

const awayLineup = liveLineupFor(live, away) || projLineupFor(live, away);
const homeLineup = liveLineupFor(live, home) || projLineupFor(live, home);
const homeSP = spLine(livePitcherFor(live, liveMatchupFor(live, away)?.oppSP));
const awaySP = spLine(livePitcherFor(live, liveMatchupFor(live, home)?.oppSP));
if (!awaySP || !homeSP) { console.log('missing a starting pitcher line; cannot sim'); process.exit(1); }
const minBf = Math.min(awaySP.bf ?? 0, homeSP.bf ?? 0);
const park = parkFactorFor(home);

const sim = simulateTotals({
  awayLineup, homeLineup, awaySP, homeSP, awayPen: penFor(bullpens, away), homePen: penFor(bullpens, home),
  park, tempF, windOut, sims: DEFAULT_SIMS,
  seed: 0x51ab ^ [...`${away}|${home}|${date}`].reduce((h, c) => (Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0), 2166136261),
});

const key = `${normalizeTeam(away)}@${normalizeTeam(home)}`;
const fin = await finalFor(date, key);

console.log(`\n=== RUN-ONE (out-of-sample) ===`);
console.log(`calibration: RUN_ENV ${RUN_ENV.obpMult}  TEMP_COLD ${TEMP_COEF_COLD}  TEMP_WARM ${TEMP_COEF_WARM}  OVER_CAL ${OVER_CAL}`);
console.log(`${away} @ ${home}   ${date}`);
console.log(`park ${park.toFixed(2)}  temp ${tempF ?? 'n/a'}F  wind ${windOut ?? 'n/a'}  thin=${minBf < THIN_BF}`);
console.log(`MODEL projected total: ${sim.mean.toFixed(2)}  (blind — no market input)`);

if (line != null) {
  const decOver = americanToDec(over), decUnder = americanToDec(under);
  const { over: pOver, under: pUnder, push } = overUnderCal(sim, line);
  const evOver = decOver * pOver - (1 - push), evUnder = decUnder * pUnder - (1 - push);
  const pickOver = evOver >= evUnder;
  const side = pickOver ? 'Over' : 'Under', ev = pickOver ? evOver : evUnder, dec = pickOver ? decOver : decUnder;
  const gap = Math.abs(sim.mean - line);
  console.log(`market: ${line} (o ${over} / u ${under})   model edge: ${(gap).toFixed(2)} runs`);
  console.log(`PICK: ${side} ${line}  EV ${(ev * 100 >= 0 ? '+' : '') + (ev * 100).toFixed(1)}%  p(win) ${((pickOver ? pOver : pUnder) * 100).toFixed(1)}%`);
  if (fin) {
    let res = 'PUSH', pl = 0;
    if (fin.total !== line) { const won = side === 'Over' ? fin.total > line : fin.total < line; res = won ? 'WIN' : 'LOSS'; pl = won ? dec - 1 : -1; }
    console.log(`FINAL: ${fin.away}-${fin.home} = ${fin.total} runs   ->   ${res}  ${(pl >= 0 ? '+' : '') + pl.toFixed(2)}u`);
  } else console.log('FINAL: not found / not final');
} else if (fin) {
  console.log(`FINAL: ${fin.away}-${fin.home} = ${fin.total} runs`);
}
