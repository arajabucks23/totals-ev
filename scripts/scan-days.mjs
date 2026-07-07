// ============================================================================
//  SCAN-DAYS  —  run the model on full slates (no lines needed) to surface
//  Over-lean candidates for out-of-sample "similar situation" checks.
// ============================================================================
//  Usage: node scripts/scan-days.mjs 2026-04-15 2026-04-29 ...
//  Prints every game's blind projection, park, and real final so we can pick
//  the spots that look like tonight (strong Over lean) and grade them.
// ============================================================================

import { simulateTotals, DEFAULT_SIMS } from '../src/gamesim.mjs';
import {
  fetchLiveLineups, liveLineupFor, projLineupFor, livePitcherFor, liveMatchupFor, normalizeTeam,
} from '../src/lineups_live.mjs';
import { loadBullpens, penFor } from '../src/bullpen.mjs';
import { parkFactorFor } from '../src/parkfactors.mjs';
import { loadWeather, weatherFeatures } from '../src/weather.mjs';

const API = 'https://statsapi.mlb.com/api/v1';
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

const dates = process.argv.slice(2).filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
for (const date of dates) {
  const live = await fetchLiveLineups(date, { force: true });
  const bullpens = await loadBullpens(Number(date.slice(0, 4)));
  const finals = await finalsFor(date);
  const games = [];
  for (const [, m] of Object.entries(live.matchups ?? {})) { if (m.home) games.push({ home: m.homeTeam, away: m.oppTeam, gameTime: m.gameTime }); }
  const rows = [];
  for (const gm of games) {
    const away = gm.away, home = gm.home, key = `${normalizeTeam(away)}@${normalizeTeam(home)}`;
    let tempF = null, windOut = null;
    try { const wx = await loadWeather([{ home, gameTime: gm.gameTime }], date); const f = weatherFeatures(wx.get(home)); tempF = f ? (f.dome === 1 ? 72 : f.tempF) : null; windOut = f && f.dome !== 1 && f.roofRetract !== 1 ? (f.windOutMph ?? null) : null; } catch { /* neutral */ }
    const awayLineup = liveLineupFor(live, away) || projLineupFor(live, away);
    const homeLineup = liveLineupFor(live, home) || projLineupFor(live, home);
    const homeSP = spLine(livePitcherFor(live, liveMatchupFor(live, away)?.oppSP));
    const awaySP = spLine(livePitcherFor(live, liveMatchupFor(live, home)?.oppSP));
    if (!awaySP || !homeSP) continue;
    const park = parkFactorFor(home);
    const sim = simulateTotals({
      awayLineup, homeLineup, awaySP, homeSP, awayPen: penFor(bullpens, away), homePen: penFor(bullpens, home),
      park, tempF, windOut, sims: DEFAULT_SIMS,
      seed: 0x51ab ^ [...`${away}|${home}|${date}`].reduce((h, c) => (Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0), 2166136261),
    });
    const final = finals.get(key) ?? null;
    rows.push({ away, home, proj: sim.mean, park, final });
  }
  rows.sort((a, b) => b.proj - a.proj);
  console.log(`\n=== ${date} (sorted by model projection) ===`);
  for (const r of rows) console.log(`  proj ${r.proj.toFixed(2).padStart(6)}  park ${r.park.toFixed(2)}  final ${String(r.final ?? '-').padStart(3)}   ${r.away} @ ${r.home}`);
}
