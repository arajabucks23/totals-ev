// ============================================================================
//  HEALTH CHECK  —  node verify.mjs
// ============================================================================
//  Proves the model is running correctly by testing the invariants every layer
//  must satisfy: the runs->probability link, the lineup engine (anchor, OBP/SLG
//  reproduction, monotonicity, platoon), the odds-ratio combine, the EV math,
//  and the live data pipeline (lineups + odds). Exits non-zero if anything fails.
// ============================================================================

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { DEFAULT_LEAGUE_SCORE, u05Prob, runsToScoreProb, ev } from './src/model.mjs';
import { lineupScoreProb, pitcherScoreProb, LINEUP_LEAGUE, _test } from './src/lineup.mjs';
import { LEAGUE_R1 } from './src/data.mjs';
import { fetchLiveLineups, liveLineupFor } from './src/lineups_live.mjs';
import { loadOdds } from './src/odds.mjs';
import { localDate } from './src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
function loadEnv() {
  const p = join(__dirname, '.env');
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([\w.]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}

let pass = 0, fail = 0;
const check = (name, cond, info = '') => { cond ? pass++ : fail++; console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${info ? '   (' + info + ')' : ''}`); };
const approx = (a, b, t = 0.004) => Math.abs(a - b) <= t;
const oddsOf = (p) => p / (1 - p);
const L = DEFAULT_LEAGUE_SCORE;

console.log('\n=== FIRST-INNING EV MODEL — HEALTH CHECK ===');

console.log('\n[A] Runs -> P(score) link & league anchors');
check('runs->P(score) link maps league runs to league score rate',
  approx(runsToScoreProb(LEAGUE_R1, LEAGUE_R1), L), `got ${runsToScoreProb(LEAGUE_R1, LEAGUE_R1).toFixed(4)} vs ${L}`);
const avg = Array.from({ length: 9 }, () => ({ bats: 'S', obp: LINEUP_LEAGUE.OBP, slg: LINEUP_LEAGUE.SLG, pa: 1e6 }));
const avgP = lineupScoreProb(avg, 'R').pScore;
check('a league-average lineup reproduces the 29.3% baseline', approx(avgP, L), `got ${(avgP * 100).toFixed(1)}%`);

console.log('\n[B] Per-batter OBP/SLG reproduction (the solver inverts to events correctly)');
for (const [obp, slg] of [[0.300, 0.380], [0.350, 0.480], [0.420, 0.620]]) {
  const adj = _test.adjustedRates({ obp, slg, bats: 'R', pa: 1e6 }, 'R'); // pa huge => no shrink
  const e = _test.batterEvents({ obp, slg, bats: 'R', pa: 1e6 }, 'R');
  const onbase = e.bb + e.s1 + e.s2 + e.s3 + e.hr;
  const slgOut = (e.s1 + 2 * e.s2 + 3 * e.s3 + 4 * e.hr) / (1 - e.bb);
  check(`events reproduce OBP/SLG for ${obp}/${slg}`,
    approx(onbase, adj.obp, 0.002) && approx(slgOut, adj.slg, 0.004),
    `OBP ${onbase.toFixed(3)}~${adj.obp.toFixed(3)}, SLG ${slgOut.toFixed(3)}~${adj.slg.toFixed(3)}`);
}

console.log('\n[C] Lineup monotonicity & platoon direction');
const mk = (obp, slg, bats = 'R') => Array.from({ length: 9 }, () => ({ obp, slg, bats, pa: 1e6 }));
const weak = lineupScoreProb(mk(0.290, 0.360), 'R').pScore;
const mid = lineupScoreProb(mk(0.330, 0.430), 'R').pScore;
const strong = lineupScoreProb(mk(0.380, 0.520), 'R').pScore;
check('better lineup -> higher P(score)', weak < mid && mid < strong,
  `${(weak * 100).toFixed(1)}% < ${(mid * 100).toFixed(1)}% < ${(strong * 100).toFixed(1)}%`);
const lvl = lineupScoreProb(mk(0.340, 0.460, 'L'), 'L').pScore;
const lvr = lineupScoreProb(mk(0.340, 0.460, 'L'), 'R').pScore;
check('lefty lineup scores less vs LHP than vs RHP (platoon)', lvl < lvr,
  `vsLHP ${(lvl * 100).toFixed(1)}% < vsRHP ${(lvr * 100).toFixed(1)}%`);

console.log('\n[C2] Pitcher folded into the order (component log5)');
const pNeutral = pitcherScoreProb('R').pScore; // no opponent line -> league anchor
check('a league-average SP (no opp line) reproduces the baseline', approx(pNeutral, L), `got ${(pNeutral * 100).toFixed(1)}%`);
const pAce = pitcherScoreProb({ throws: 'R', obpAllowed: 0.270, slgAllowed: 0.340, bf: 600 }).pScore;
const pBP = pitcherScoreProb({ throws: 'R', obpAllowed: 0.360, slgAllowed: 0.500, bf: 600 }).pScore;
check('worse opponent line -> higher P(score) vs a league lineup', pAce < L && L < pBP,
  `ace ${(pAce * 100).toFixed(1)}% < lg ${(L * 100).toFixed(1)}% < BP ${(pBP * 100).toFixed(1)}%`);
const fixed = Array.from({ length: 9 }, () => ({ obp: 0.330, slg: 0.430, bats: 'R', pa: 1e6 }));
const luAce = lineupScoreProb(fixed, { throws: 'R', obpAllowed: 0.270, slgAllowed: 0.340, bf: 600 }).pScore;
const luBP = lineupScoreProb(fixed, { throws: 'R', obpAllowed: 0.360, slgAllowed: 0.500, bf: 600 }).pScore;
check('same lineup scores less vs an ace than vs a batting-practice arm', luAce < luBP,
  `vsAce ${(luAce * 100).toFixed(1)}% < vsBP ${(luBP * 100).toFixed(1)}%`);
const inL = u05Prob({ lineupScore: 0.34, spInLineup: true, pitcherRunsPerStart: 0.9, pitcherStarts: 16, teamGames: 0, leagueR1: LEAGUE_R1, parkMult: 1 });
check('spInLineup neutralizes the pitcher term (no double count)', inL.pitcherSource === 'in-lineup' && approx(inL.pPitcher, L),
  `src ${inL.pitcherSource}, pPit ${(inL.pPitcher * 100).toFixed(1)}%`);
const inC = u05Prob({ pPitcherScore: 0.36, teamR1: 0.55, teamGames: 68, kTeam: 200, leagueR1: LEAGUE_R1, parkMult: 1 });
check('pPitcherScore overrides the runs path', inC.pitcherSource === 'component' && approx(inC.pPitcher, 0.36),
  `src ${inC.pitcherSource}, pPit ${(inC.pPitcher * 100).toFixed(1)}%`);

console.log('\n[C3] First-inning opponent line (sitCode i01) updates the full-season prior');
const effOpp = _test.effectiveOppLine;
const spBase = { throws: 'R', obpAllowed: 0.310, slgAllowed: 0.400, bf: 400 };
const effFull = effOpp(spBase);
check('no 1st-inning line -> effective line is just the full-season fold (unchanged)', effFull && !effFull.usedFirstInn,
  `usedFirstInn=${effFull?.usedFirstInn}`);
const fixedLu = Array.from({ length: 9 }, () => ({ obp: 0.330, slg: 0.430, bats: 'R', pa: 1e6 }));
const pFull = lineupScoreProb(fixedLu, spBase).pScore;
const pSlow = lineupScoreProb(fixedLu, { ...spBase, obpAllowed1: 0.360, slgAllowed1: 0.520, bf1: 70 }).pScore; // slow starter
const pFast = lineupScoreProb(fixedLu, { ...spBase, obpAllowed1: 0.255, slgAllowed1: 0.300, bf1: 70 }).pScore; // fast starter
check('a slow-starting 1st-inn line raises P(score); a fast-starting one lowers it', pFast < pFull && pFull < pSlow,
  `fast ${(pFast * 100).toFixed(1)}% < full ${(pFull * 100).toFixed(1)}% < slow ${(pSlow * 100).toFixed(1)}%`);
const pThin = lineupScoreProb(fixedLu, { ...spBase, obpAllowed1: 0.360, slgAllowed1: 0.520, bf1: 8 }).pScore;
const pFat = lineupScoreProb(fixedLu, { ...spBase, obpAllowed1: 0.360, slgAllowed1: 0.520, bf1: 220 }).pScore;
check('a thin 1st-inn sample moves the number less than a fat one (shrinks to full-season)',
  Math.abs(pThin - pFull) < Math.abs(pFat - pFull),
  `|thin-full| ${(Math.abs(pThin - pFull) * 100).toFixed(2)}pts < |fat-full| ${(Math.abs(pFat - pFull) * 100).toFixed(2)}pts`);
const effSlow = effOpp({ ...spBase, obpAllowed1: 0.360, slgAllowed1: 0.520, bf1: 70 });
check('blended effective SLG stays between the full-season fold and the raw 1st-inn sample',
  effSlow.usedFirstInn && effSlow.slg > effFull.slg && effSlow.slg < 0.520,
  `${effFull.slg.toFixed(3)} < ${effSlow.slg.toFixed(3)} < 0.520`);

console.log('\n[D] Odds-ratio combine');
const idn = u05Prob({ lineupScore: L, pitcherStarts: 0, teamGames: 0, leagueR1: LEAGUE_R1, parkMult: 1 });
check('league offense + league pitcher -> league score rate', approx(idn.pScore, L) && approx(idn.u05, 1 - L),
  `pScore ${(idn.pScore * 100).toFixed(1)}%, U0.5 ${(idn.u05 * 100).toFixed(1)}%`);
const r = u05Prob({ lineupScore: 0.34, pitcherRunsPerStart: 0.9, pitcherStarts: 16, teamGames: 0, leagueR1: LEAGUE_R1, kPitcher: 60, parkMult: 1.05 });
const Orec = oddsOf(r.pTeam) * 1.05 * oddsOf(r.pPitcher) / oddsOf(L);
check('combine reconstructs: odds(off)*park*odds(pit)/odds(lg) -> pScore', approx(Orec / (1 + Orec), r.pScore),
  `recon ${(Orec / (1 + Orec) * 100).toFixed(2)}% = model ${(r.pScore * 100).toFixed(2)}%`);
const worse = u05Prob({ lineupScore: 0.30, pitcherRunsPerStart: 1.2, pitcherStarts: 16, teamGames: 0, leagueR1: LEAGUE_R1, kPitcher: 60, parkMult: 1 }).pScore;
const better = u05Prob({ lineupScore: 0.30, pitcherRunsPerStart: 0.2, pitcherStarts: 16, teamGames: 0, leagueR1: LEAGUE_R1, kPitcher: 60, parkMult: 1 }).pScore;
check('a worse first-inning pitcher raises P(score)', worse > better, `${(worse * 100).toFixed(1)}% > ${(better * 100).toFixed(1)}%`);

console.log('\n[E] EV identity');
check('EV = decimal x p - 1', approx(ev(2.0, 0.5), 0) && approx(ev(1.5, 0.8), 0.2));

console.log('\n[F] Live lineups (MLB Stats API)');
const live = await fetchLiveLineups(localDate(), {});
if (!live || live.error) check('live lineups reachable', false, live?.error || 'no data');
else {
  check('live lineups reachable (schedule fetched)', true, `${live.games ?? 0} games on the slate`);
  const ageMin = (Date.now() - new Date(live.fetchedAt).getTime()) / 60000;
  check('live data is fresh (< 60 min old)', ageMin < 60, `age ${ageMin.toFixed(0)} min`);
  // Lineups post ~2-4h before first pitch, so "none yet" is EXPECTED early in the day — only a real
  // failure if games are already underway with no cards pulled. Don't paint a red FAIL at night.
  const statuses = Object.values(live.statuses || {});
  const anyStarted = statuses.some((s) => /progress|live|final/i.test(String(s)));
  if (live.posted.length > 0) {
    check('confirmed lineups fetched', true, `${live.posted.length} teams posted`);
    const team = live.posted[0];
    const lu = liveLineupFor(live, team);
    check('a pulled lineup has 9 ordered hitters with real OBP', !!lu && lu.length >= 9 && lu.every((b) => b.obp > 0),
      `${team}: ${lu?.length} hitters`);
  } else {
    const projN = live.projByTeam ? Object.keys(live.projByTeam).length : 0;
    check('no confirmed lineups yet (expected when run before cards post)', !anyStarted,
      anyStarted ? 'games underway but 0 lineups posted — investigate' : `early: ${live.games ?? 0} games scheduled, none started, ${projN} projected orders available`);
  }
}

console.log('\n[G] Live odds (RapidOddsAPI)');
loadEnv();
if (!process.env.RAPIDODDS_KEY) check('live odds (skipped — set RAPIDODDS_KEY to test)', true);
else {
  try {
    const teams = await loadOdds(process.env.RAPIDODDS_KEY);
    check('live odds fetched for the slate', teams.size > 0, `${teams.size} teams with U0.5 prices`);
  } catch (e) { check('live odds fetched for the slate', false, e.message); }
}

console.log(`\n=== ${fail === 0 ? 'ALL CHECKS PASSED' : fail + ' CHECK(S) FAILED'}  (${pass}/${pass + fail}) ===\n`);
process.exit(fail ? 1 : 0);
