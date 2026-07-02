// First-inning "team U0.5" probability model.
//
// We model the binary event "this team scores >= 1 run in the first inning" using the
// odds-ratio (Bill James log5) combination of two regressed rates against a league baseline:
//
//   - the BATTING team's first-inning scoring rate
//   - the opposing PITCHER's first-inning run-allow rate
//
// then U0.5 (team scores 0) = 1 - P(score).

// League baseline: P(a team scores >=1 in the 1st). Derived from NRFI ~ 50% (neither team
// scores) => per-team score prob = 1 - sqrt(0.50) ~= 0.293.
export const DEFAULT_LEAGUE_SCORE = 0.293;

// Shrink an observed rate (events / n) toward `prior` with strength k (in start-equivalents).
export function regressRate(events, n, k, prior) {
  return (events + prior * k) / (n + k);
}

const odds = (p) => p / (1 - p);
const clamp = (p, lo = 0.01, hi = 0.99) => Math.min(hi, Math.max(lo, p));

// Odds-ratio combine. `parkMult` scales the batting team's scoring odds (>1 = hitter park).
export function scoreProb({ pTeam, pPitcher, pLeague = DEFAULT_LEAGUE_SCORE, parkMult = 1 }) {
  const O = (odds(clamp(pTeam)) * parkMult * odds(clamp(pPitcher))) / odds(pLeague);
  return O / (1 + O);
}

// Full U0.5 probability from first-inning RUNS inputs (symmetric treatment of both sides).
//   pitcherRunsPerStart / pitcherStarts : 1st-inning runs allowed per start, and # of starts
//   teamR1 / teamGames                  : 1st-inning runs/game, and # of games
//   kPitcher / kTeam                    : regression strengths (in league-average sample units)
// Each rate is mapped to P(score) via the league-anchored link, then regressed toward league
// by its own (separately justified) strength. A zero sample on either side -> league baseline.
export function u05Prob(inputs) {
  const {
    pitcherRunsPerStart, pitcherStarts = 0,
    teamR1, teamGames = 0,
    leagueR1,
    kPitcher = 60, kTeam = 200,
    pLeague = DEFAULT_LEAGUE_SCORE,
    parkMult = 1,
    lineupScore = null,    // P(this lineup scores in 1st) from lineup.mjs; overrides team-rate
    spInLineup = false,    // SP already folded into lineupScore at the component level -> don't double-count
    pPitcherScore = null,  // explicit pitcher P(score) term (component vs a league lineup); overrides the runs path
  } = inputs;

  // Pitcher term, in priority order:
  //   1. already inside the lineup (component fold) -> neutral here so it isn't counted twice
  //   2. explicit component-based P(score) (no batting lineup, but we have his opponent line)
  //   3. 1st-inning runs/start, regressed by kPitcher (legacy fallback — noisy)
  //   4. league baseline
  let pPitcher, pitcherSource;
  if (spInLineup) { pPitcher = pLeague; pitcherSource = 'in-lineup'; }
  else if (pPitcherScore != null) { pPitcher = pPitcherScore; pitcherSource = 'component'; }
  else if (pitcherStarts > 0) {
    pPitcher = regressRate(runsToScoreProb(pitcherRunsPerStart, leagueR1, pLeague) * pitcherStarts, pitcherStarts, kPitcher, pLeague);
    pitcherSource = 'runs';
  } else { pPitcher = pLeague; pitcherSource = 'league'; }

  // Offense term, in priority order:
  //   1. lineup-aware estimate (already league-anchored) when a lineup is provided
  //   2. team-season 1st-inning rate, regressed by kTeam
  //   3. league baseline
  let pTeam, teamSource;
  if (lineupScore != null) { pTeam = lineupScore; teamSource = 'lineup'; }
  else if (teamGames > 0) {
    pTeam = regressRate(runsToScoreProb(teamR1, leagueR1, pLeague) * teamGames, teamGames, kTeam, pLeague);
    teamSource = 'team';
  } else { pTeam = pLeague; teamSource = 'league'; }

  const pScore = scoreProb({ pTeam, pPitcher, pLeague, parkMult });
  return { u05: 1 - pScore, pScore, pPitcher, pTeam, teamSource, pitcherSource };
}

// EV per $1 stake at a decimal price, given a true probability.
export const ev = (decimal, pTrue) => decimal * pTrue - 1;

// Convert a team's first-inning RUNS/GAME into P(team scores >=1 in the 1st), using a
// complementary-log-log (Poisson) link anchored so the league average maps exactly to the
// league score rate. This lets us use widely-published 1st-inning runs/game as the offense
// signal while keeping everything on the same "probability a run scores" scale.
export function runsToScoreProb(r1, leagueR1, leagueScore = DEFAULT_LEAGUE_SCORE) {
  const C = -Math.log(1 - leagueScore) / leagueR1; // anchor: league r1 -> leagueScore
  return 1 - Math.exp(-C * r1);
}
