// Simulate a full slate with the CURRENT model (no lines needed) and print projected total +
// P(over) at common lines, sorted high->low. Lets us price only the real Over candidates.
//   node scripts/slate-model.mjs 2026-06-05
import { simulateTotals, probOver, overUnderCal, DEFAULT_SIMS } from '../src/gamesim.mjs';
import { fetchLiveLineups, liveLineupFor, projLineupFor, livePitcherFor, liveMatchupFor, normalizeTeam } from '../src/lineups_live.mjs';
import { loadBullpens, penFor } from '../src/bullpen.mjs';
import { parkFactorFor } from '../src/parkfactors.mjs';
import { loadWeather, weatherFeatures } from '../src/weather.mjs';

const date = process.argv[2];
const spLine = (p) => (p && p.oppOBP != null && p.oppSLG != null) ? { throws: p.throws || 'R', obpAllowed: p.oppOBP, slgAllowed: p.oppSLG, bf: p.bf || 350 } : null;

const live = await fetchLiveLineups(date, { force: true });
const bullpens = await loadBullpens(Number(date.slice(0, 4)));
const games = [];
for (const [, m] of Object.entries(live.matchups ?? {})) { if (m.home) games.push({ home: m.homeTeam, away: m.oppTeam, gameTime: m.gameTime }); }
const wx = await loadWeather(games.map((g) => ({ home: g.home, gameTime: g.gameTime })), date).catch(() => new Map());

const rows = [];
for (const gm of games) {
  const away = gm.away, home = gm.home;
  const f = weatherFeatures(wx.get(home));
  const tempF = f ? (f.dome === 1 ? 72 : f.tempF) : null;
  const windOut = f && f.dome !== 1 && f.roofRetract !== 1 ? (f.windOutMph ?? null) : null;
  const awayLineup = liveLineupFor(live, away) || projLineupFor(live, away);
  const homeLineup = liveLineupFor(live, home) || projLineupFor(live, home);
  const homeSP = spLine(livePitcherFor(live, liveMatchupFor(live, away)?.oppSP));
  const awaySP = spLine(livePitcherFor(live, liveMatchupFor(live, home)?.oppSP));
  if (!awaySP || !homeSP) continue;
  const sim = simulateTotals({
    awayLineup, homeLineup, awaySP, homeSP, awayPen: penFor(bullpens, away), homePen: penFor(bullpens, home),
    park: parkFactorFor(home), tempF, windOut, sims: DEFAULT_SIMS,
    seed: 0x51ab ^ [...`${away}|${home}|${date}`].reduce((h, c) => (Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0), 2166136261),
  });
  rows.push({ away, home, mean: sim.mean, tempF, windOut, sim });
}
rows.sort((a, b) => b.mean - a.mean);
console.log(`\n${date} — model projections (sorted). Price the top Over candidates.\n`);
for (const r of rows) {
  const po = (L) => (overUnderCal(r.sim, L).over * 100).toFixed(0);
  console.log(`${(r.away + ' @ ' + r.home).padEnd(42)} proj ${r.mean.toFixed(1).padStart(5)}  P(o) 7.5:${po(7.5)} 8.5:${po(8.5)} 9.5:${po(9.5)} 10.5:${po(10.5)}  ${r.tempF != null ? r.tempF + 'F' : ''} ${r.windOut != null ? 'wind ' + r.windOut.toFixed(0) : ''}`);
}
