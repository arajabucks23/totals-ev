// ============================================================================
//  FULL-GAME RUN PARK FACTORS  (totals model)
// ============================================================================
//  Multiplier on total run scoring by HOME park, 1.0 = neutral. These are
//  approximate multi-year run park factors (not the 1st-inning table in
//  data.mjs). Applied in gamesim to BOTH lineups (it's the ballpark), split
//  across OBP/SLG so `park` behaves as an overall run multiplier.
// ============================================================================

import { normalizeTeam } from './lineups_live.mjs';

const PARK_TOTALS = {
  'Colorado Rockies': 1.15,
  'Boston Red Sox': 1.06,
  'Cincinnati Reds': 1.06,
  'Philadelphia Phillies': 1.04,
  'Chicago White Sox': 1.03,
  'Arizona Diamondbacks': 1.03,
  'Kansas City Royals': 1.02,
  'Texas Rangers': 1.02,
  'Baltimore Orioles': 1.02,
  'New York Yankees': 1.02,
  'Toronto Blue Jays': 1.01,
  'Los Angeles Angels': 1.01,
  'Atlanta Braves': 1.00,
  'Minnesota Twins': 1.00,
  'Washington Nationals': 1.00,
  'Houston Astros': 1.00,
  'Chicago Cubs': 1.00,
  'Milwaukee Brewers': 0.99,
  'St. Louis Cardinals': 0.98,
  'Los Angeles Dodgers': 0.98,
  'Detroit Tigers': 0.98,
  'Cleveland Guardians': 0.98,
  'Pittsburgh Pirates': 0.97,
  // Sutter Health Park (West Sacramento) plays hot: small MiLB park, hitter-friendly
  // dimensions/air. Prior 0.98 caused the model to spam losing Unders here; bumped to 1.07.
  'Athletics': 1.07,
  'New York Mets': 0.97,
  'Miami Marlins': 0.97,
  'Tampa Bay Rays': 0.96,
  'San Diego Padres': 0.95,
  'Seattle Mariners': 0.95,
  'San Francisco Giants': 0.93,
};

// normalized-name lookup so odds/API/data all resolve
const BY_NORM = new Map(Object.entries(PARK_TOTALS).map(([k, v]) => [normalizeTeam(k), v]));

export function parkFactorFor(homeTeam) {
  return BY_NORM.get(normalizeTeam(homeTeam)) ?? 1.0;
}
