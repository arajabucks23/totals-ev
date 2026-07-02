// ============================================================================
//  DAILY-UPDATABLE DATA  (2026 season)
//  Edit this file each slate. Everything the model needs lives here.
//  Sources: baseballsavant inning splits, CBS splits, MLB.com probables.
// ============================================================================

import { DEFAULT_LEAGUE_SCORE } from './model.mjs';

export const LEAGUE_SCORE = DEFAULT_LEAGUE_SCORE; // P(team scores in 1st) ~ 0.293

// --- Park factors: 1st-inning run scaling, keyed by HOME team (1.0 = neutral). -------------
export const PARK = {
  'Colorado Rockies': 1.30,
  'Cincinnati Reds': 1.08,
  'Boston Red Sox': 1.07,
  'Philadelphia Phillies': 1.06,
  'New York Yankees': 1.05,
  'Arizona Diamondbacks': 1.02,
  'Baltimore Orioles': 1.02,
  'Toronto Blue Jays': 1.01,
  'Chicago Cubs': 1.00,
  'Houston Astros': 1.00,
  'Milwaukee Brewers': 1.00,
  'Cleveland Guardians': 0.99,
  'Athletics': 0.97,
  'San Diego Padres': 0.95,
  'Seattle Mariners': 0.92,
};

// --- Pitchers: first-inning profile. -------------------------------------------------------
//   firstInnRuns = total runs allowed in the 1st inning this season
//   starts       = # of first innings (i.e. starts)
//   confidence   : 'real'  = actual 1st-inning runs counted
//                  'approx'= 1st-inning runs estimated (e.g. from an NRFI rate)
//   obpAllowed/slgAllowed (optional) = season opponent OBP/SLG against this pitcher, with bf
//     (batters faced) for shrinkage. When present the model folds the SP into the lineup engine
//     at the component level (preferred over the noisier 1st-inning runs). Live data overrides
//     these; they exist so --no-live-lineups runs still get a real pitcher signal.
//   Leave a pitcher out entirely -> model uses the league baseline for that arm (flagged).
export const PITCHERS = {
  'Parker Messick':    { team: 'Cleveland Guardians',   throws: 'L', firstInnRuns: 0,  starts: 16, confidence: 'real',   obpAllowed: 0.288, slgAllowed: 0.360, bf: 410, note: '0.00 1st-inn ERA, 0R/16, 19K' },
  'Casey Mize':        { team: 'Detroit Tigers',        throws: 'R', firstInnRuns: 0,  starts: 10, confidence: 'real',   obpAllowed: 0.300, slgAllowed: 0.390, bf: 250, note: '0.00 1st-inn ERA, 0R/10' },
  'Aaron Nola':        { team: 'Philadelphia Phillies', throws: 'R', firstInnRuns: 7,  starts: 16, confidence: 'real',   obpAllowed: 0.318, slgAllowed: 0.430, bf: 400, note: '7R/16 in the 1st' },
  'George Kirby':      { team: 'Seattle Mariners',      throws: 'R', firstInnRuns: 7,  starts: 16, confidence: 'real',   obpAllowed: 0.300, slgAllowed: 0.410, bf: 410, note: '7R/16 in the 1st' },
  'Eduardo Rodriguez': { team: 'Arizona Diamondbacks',  throws: 'L', firstInnRuns: 9,  starts: 13, confidence: 'real',   obpAllowed: 0.330, slgAllowed: 0.455, bf: 330, note: '9R/13 in the 1st (worst on slate)' },
  'Shota Imanaga':     { team: 'Chicago Cubs',          throws: 'L', firstInnRuns: 10, starts: 16, confidence: 'real',   obpAllowed: 0.305, slgAllowed: 0.425, bf: 400, note: '10R/16 in the 1st' },
  'Ranger Suarez':     { team: 'Boston Red Sox',        throws: 'L', firstInnRuns: 4,  starts: 14, confidence: 'approx', obpAllowed: 0.300, slgAllowed: 0.385, bf: 360, note: '79% NRFI; 1st-inn runs estimated' },
  // --- remaining tonight's starters: enter firstInnRuns/starts to make their leg ACTIONABLE ---
  // 'Sean Burke','Shane Baz','Braxton Ashcraft','Ryan Weathers','Sean Manaea','Trey Yesavage',
  // 'Tyler Alexander'(opener),'Miles Mikolas','Nick Lodolo','Robert Gasser','Griffin Canning',
  // 'Zebby Matthews','Peter Lambert','Sandy Alcantara','Sean Sullivan','Eric Lauer','Gage Jump',
  // 'Tyler Mahle','Ryan Johnson'
};

// Openers / bullpen games (first inning not thrown by a typical starter) -> flag uncertainty.
export const OPENERS = new Set(['Tyler Alexander']);

// --- Team first-inning OFFENSE (2026, TeamRankings: 1st-inning runs/game). ------------------
// Real season data for all 30 teams. The model converts runs/game -> P(score in 1st) via the
// league-anchored link in model.mjs, then regresses by the (calibrated) sample weight below.
export const LEAGUE_R1 = 0.546;        // league avg 1st-inning runs/game
export const TEAM_FIRST_INN_GP = 68;   // ~games played; used as the offense sample size

export const TEAM_R1 = {
  'Washington Nationals': 0.76, 'Houston Astros': 0.71, 'Milwaukee Brewers': 0.70,
  'Pittsburgh Pirates': 0.66, 'Athletics': 0.65, 'Philadelphia Phillies': 0.65,
  'New York Yankees': 0.64, 'Los Angeles Dodgers': 0.62, 'Cincinnati Reds': 0.61,
  'Texas Rangers': 0.61, 'Los Angeles Angels': 0.60, 'St. Louis Cardinals': 0.58,
  'Minnesota Twins': 0.58, 'Chicago White Sox': 0.56, 'Detroit Tigers': 0.56,
  'Tampa Bay Rays': 0.54, 'Miami Marlins': 0.54, 'Atlanta Braves': 0.53,
  'Kansas City Royals': 0.52, 'Seattle Mariners': 0.52, 'New York Mets': 0.51,
  'Colorado Rockies': 0.51, 'Baltimore Orioles': 0.49, 'Cleveland Guardians': 0.46,
  'Chicago Cubs': 0.43, 'Arizona Diamondbacks': 0.42, 'San Francisco Giants': 0.40,
  'Toronto Blue Jays': 0.39, 'San Diego Padres': 0.34, 'Boston Red Sox': 0.30,
};

// Prior-season (2025) 1st-inning runs/game, used to MEASURE how reliable team 1st-inning
// offense is year-over-year -> that reliability sets the team regression strength (no market fit).
export const TEAM_R1_2025 = {
  'Washington Nationals': 0.59, 'Houston Astros': 0.43, 'Milwaukee Brewers': 0.50,
  'Pittsburgh Pirates': 0.51, 'Athletics': 0.66, 'Philadelphia Phillies': 0.61,
  'New York Yankees': 0.69, 'Los Angeles Dodgers': 0.61, 'Cincinnati Reds': 0.55,
  'Texas Rangers': 0.48, 'Los Angeles Angels': 0.61, 'St. Louis Cardinals': 0.31,
  'Minnesota Twins': 0.39, 'Chicago White Sox': 0.58, 'Detroit Tigers': 0.52,
  'Tampa Bay Rays': 0.59, 'Miami Marlins': 0.48, 'Atlanta Braves': 0.49,
  'Kansas City Royals': 0.56, 'Seattle Mariners': 0.52, 'New York Mets': 0.59,
  'Colorado Rockies': 0.33, 'Baltimore Orioles': 0.43, 'Cleveland Guardians': 0.48,
  'Chicago Cubs': 0.60, 'Arizona Diamondbacks': 0.59, 'San Francisco Giants': 0.57,
  'Toronto Blue Jays': 0.51, 'San Diego Padres': 0.53, 'Boston Red Sox': 0.65,
};

// --- Projected batting orders (top of the order) for the lineup-aware offense model. -------
//   Each hitter: { name, bats:'L'|'R'|'S', obp, slg, pa? }  in BATTING ORDER (1 -> down).
//   Enter the top 5-6; the engine pads the rest with league-average hitters (they rarely bat
//   in the 1st). obp/slg are season-to-date; `pa` (optional) sets shrinkage (default 300).
//   >>> UPDATE THESE WITH THE CONFIRMED LINEUP + CURRENT SPLITS BEFORE EACH SLATE <<<
//   A team with no entry here falls back to the team-season rate (TEAM_R1) automatically.
export const LINEUPS = {
  'New York Yankees': [
    { name: 'Ben Rice',          bats: 'L', obp: 0.350, slg: 0.480 },
    { name: 'Aaron Judge',       bats: 'R', obp: 0.440, slg: 0.690 },
    { name: 'Cody Bellinger',    bats: 'L', obp: 0.330, slg: 0.470 },
    { name: 'Giancarlo Stanton', bats: 'R', obp: 0.320, slg: 0.500 },
    { name: 'Jazz Chisholm Jr.', bats: 'L', obp: 0.315, slg: 0.460 },
    { name: 'Anthony Volpe',     bats: 'R', obp: 0.300, slg: 0.420 },
  ],
  'Texas Rangers': [
    { name: 'Marcus Semien',  bats: 'R', obp: 0.310, slg: 0.430 },
    { name: 'Corey Seager',   bats: 'L', obp: 0.360, slg: 0.510 },
    { name: 'Wyatt Langford', bats: 'R', obp: 0.335, slg: 0.470 },
    { name: 'Adolis Garcia',  bats: 'R', obp: 0.300, slg: 0.450 },
    { name: 'Josh Jung',      bats: 'R', obp: 0.315, slg: 0.440 },
    { name: 'Joc Pederson',   bats: 'L', obp: 0.330, slg: 0.440 },
  ],
  'Los Angeles Angels': [
    { name: 'Zach Neto',      bats: 'R', obp: 0.320, slg: 0.450 },
    { name: 'Mike Trout',     bats: 'R', obp: 0.380, slg: 0.540 },
    { name: 'Taylor Ward',    bats: 'R', obp: 0.325, slg: 0.460 },
    { name: 'Jo Adell',       bats: 'R', obp: 0.300, slg: 0.460 },
    { name: 'Logan OHoppe',   bats: 'R', obp: 0.310, slg: 0.440 },
    { name: 'Nolan Schanuel', bats: 'L', obp: 0.350, slg: 0.400 },
  ],
  'Washington Nationals': [
    { name: 'CJ Abrams',       bats: 'L', obp: 0.340, slg: 0.470 },
    { name: 'Luis Garcia Jr.', bats: 'L', obp: 0.330, slg: 0.450 },
    { name: 'James Wood',      bats: 'L', obp: 0.360, slg: 0.510 },
    { name: 'Keibert Ruiz',    bats: 'S', obp: 0.305, slg: 0.420 },
    { name: 'Dylan Crews',     bats: 'R', obp: 0.315, slg: 0.450 },
    { name: 'Nathaniel Lowe',  bats: 'L', obp: 0.330, slg: 0.430 },
  ],
  'San Diego Padres': [
    { name: 'Luis Arraez',        bats: 'L', obp: 0.350, slg: 0.420 },
    { name: 'Fernando Tatis Jr.', bats: 'R', obp: 0.360, slg: 0.520 },
    { name: 'Manny Machado',      bats: 'R', obp: 0.345, slg: 0.500 },
    { name: 'Xander Bogaerts',    bats: 'R', obp: 0.330, slg: 0.440 },
    { name: 'Jackson Merrill',    bats: 'L', obp: 0.335, slg: 0.480 },
    { name: 'Jake Cronenworth',   bats: 'L', obp: 0.320, slg: 0.420 },
  ],
  'Pittsburgh Pirates': [
    { name: 'Oneil Cruz',        bats: 'L', obp: 0.340, slg: 0.500 },
    { name: 'Bryan Reynolds',    bats: 'S', obp: 0.325, slg: 0.450 },
    { name: 'Andrew McCutchen',  bats: 'R', obp: 0.330, slg: 0.420 },
    { name: 'KeBryan Hayes',     bats: 'R', obp: 0.295, slg: 0.390 },
    { name: 'Joey Bart',         bats: 'R', obp: 0.310, slg: 0.430 },
    { name: 'Isiah Kiner-Falefa',bats: 'R', obp: 0.300, slg: 0.380 },
  ],
  'San Francisco Giants': [
    { name: 'LaMonte Wade Jr.', bats: 'L', obp: 0.360, slg: 0.410 },
    { name: 'Heliot Ramos',     bats: 'R', obp: 0.330, slg: 0.470 },
    { name: 'Matt Chapman',     bats: 'R', obp: 0.335, slg: 0.470 },
    { name: 'Jung Hoo Lee',     bats: 'L', obp: 0.345, slg: 0.450 },
    { name: 'Willy Adames',     bats: 'R', obp: 0.325, slg: 0.450 },
    { name: 'Patrick Bailey',   bats: 'S', obp: 0.300, slg: 0.380 },
  ],
};

// --- Tonight's matchups (away @ home) + probable starters. ---------------------------------
export const MATCHUPS = [
  { away: 'Chicago White Sox',   home: 'Baltimore Orioles',      awaySP: 'Sean Burke',        homeSP: 'Shane Baz' },
  { away: 'Pittsburgh Pirates',  home: 'Philadelphia Phillies',  awaySP: 'Braxton Ashcraft',  homeSP: 'Aaron Nola' },
  { away: 'Detroit Tigers',      home: 'New York Yankees',       awaySP: 'Casey Mize',        homeSP: 'Ryan Weathers' },
  { away: 'New York Mets',       home: 'Toronto Blue Jays',      awaySP: 'Sean Manaea',       homeSP: 'Trey Yesavage' },
  { away: 'Texas Rangers',       home: 'Cleveland Guardians',    awaySP: 'Tyler Alexander',   homeSP: 'Parker Messick' },
  { away: 'Washington Nationals',home: 'Boston Red Sox',         awaySP: 'Miles Mikolas',     homeSP: 'Ranger Suarez' },
  { away: 'Cincinnati Reds',     home: 'Milwaukee Brewers',      awaySP: 'Nick Lodolo',       homeSP: 'Robert Gasser' },
  { away: 'San Diego Padres',    home: 'Chicago Cubs',           awaySP: 'Griffin Canning',   homeSP: 'Shota Imanaga' },
  { away: 'Minnesota Twins',     home: 'Houston Astros',         awaySP: 'Zebby Matthews',    homeSP: 'Peter Lambert' },
  { away: 'Miami Marlins',       home: 'Colorado Rockies',       awaySP: 'Sandy Alcantara',   homeSP: 'Sean Sullivan' },
  { away: 'Los Angeles Dodgers', home: 'Athletics',              awaySP: 'Eric Lauer',        homeSP: 'Gage Jump' },
  { away: 'San Francisco Giants',home: 'Arizona Diamondbacks',   awaySP: 'Tyler Mahle',       homeSP: 'Eduardo Rodriguez' },
  { away: 'Los Angeles Angels',  home: 'Seattle Mariners',       awaySP: 'Ryan Johnson',      homeSP: 'George Kirby' },
];

// For a given batting team, the opposing starter is whoever pitches the other half.
export function opposingStarter(team) {
  for (const m of MATCHUPS) {
    if (m.away === team) return { pitcher: m.homeSP, home: m.home };
    if (m.home === team) return { pitcher: m.awaySP, home: m.home };
  }
  return null;
}
