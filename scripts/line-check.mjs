// Recompute ONE game's model total, P(over) and EV at an arbitrary line/odds — used to test
// whether a pick still qualifies at the OPENING number vs the CLOSING number (line-movement check).
//   node scripts/line-check.mjs 2026-06-30 "tampa bay rays@kansas city royals" 10.5 -122 100
import { simulateTotals, overUnderCal, DEFAULT_SIMS } from '../src/gamesim.mjs';
import { fetchLiveLineups, liveLineupFor, projLineupFor, livePitcherFor, liveMatchupFor, normalizeTeam } from '../src/lineups_live.mjs';
import { loadBullpens, penFor } from '../src/bullpen.mjs';
import { parkFactorFor } from '../src/parkfactors.mjs';
import { loadWeather, weatherFeatures } from '../src/weather.mjs';

const [date, key, lineStr, overStr, underStr] = process.argv.slice(2);
const line = Number(lineStr), overOdds = Number(overStr ?? -110), underOdds = Number(underStr ?? -110);
const americanToDec = (a) => (a >= 0 ? 1 + a / 100 : 1 + 100 / -a);
const spLine = (p) => (p && p.oppOBP != null && p.oppSLG != null) ? { throws: p.throws || 'R', obpAllowed: p.oppOBP, slgAllowed: p.oppSLG, bf: p.bf || 350 } : null;

const live = await fetchLiveLineups(date, { force: true });
const bullpens = await loadBullpens(Number(date.slice(0, 4)));
const games = [];
for (const [, m] of Object.entries(live.matchups ?? {})) { if (m.home) games.push({ home: m.homeTeam, away: m.oppTeam, gameTime: m.gameTime }); }
const wx = await loadWeather(games.map((g) => ({ home: g.home, gameTime: g.gameTime })), date).catch(() => new Map());

const gm = games.find((g) => `${normalizeTeam(g.away)}@${normalizeTeam(g.home)}` === key);
if (!gm) { console.log(`no game for key ${key} on ${date}`); process.exit(1); }
const away = gm.away, home = gm.home;
const f = weatherFeatures(wx.get(home));
const tempF = f ? (f.dome === 1 ? 72 : f.tempF) : null;
const windOut = f && f.dome !== 1 && f.roofRetract !== 1 ? (f.windOutMph ?? null) : null;
const sim = simulateTotals({
  awayLineup: liveLineupFor(live, away) || projLineupFor(live, away),
  homeLineup: liveLineupFor(live, home) || projLineupFor(live, home),
  awaySP: spLine(livePitcherFor(live, liveMatchupFor(live, home)?.oppSP)),
  homeSP: spLine(livePitcherFor(live, liveMatchupFor(live, away)?.oppSP)),
  awayPen: penFor(bullpens, away), homePen: penFor(bullpens, home),
  park: parkFactorFor(home), tempF, windOut, sims: DEFAULT_SIMS,
  seed: 0x51ab ^ [...`${away}|${home}|${date}`].reduce((h, c) => (Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0), 2166136261),
});
const { over, under, push } = overUnderCal(sim, line);
const evOver = americanToDec(overOdds) * over - (1 - push);
const evUnder = americanToDec(underOdds) * under - (1 - push);
console.log(`${date}  ${away} @ ${home}`);
console.log(`  model mean ${sim.mean.toFixed(2)}  line ${line}  gap ${(sim.mean - line >= 0 ? '+' : '') + (sim.mean - line).toFixed(2)}`);
console.log(`  P(over) ${(over * 100).toFixed(1)}%  EV_over ${(evOver * 100 >= 0 ? '+' : '') + (evOver * 100).toFixed(1)}%  (odds ${overOdds})   |   EV_under ${(evUnder * 100 >= 0 ? '+' : '') + (evUnder * 100).toFixed(1)}% (odds ${underOdds})`);
