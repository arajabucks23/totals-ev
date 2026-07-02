// ============================================================================
//  TEAM BULLPEN LINES  (MLB Stats API, reliever-only split)
// ============================================================================
//  Each team's opponents' OBP/SLG allowed by its RELIEVERS (sitCode `rp`), so
//  the game simulator uses a real pen quality for the innings after the starter
//  exits (~1/3 of a game). One call per team per season, cached to disk.
//
//  Returns a Map(normalizedTeam -> { throws:'R', obpAllowed, slgAllowed, bf }).
//  `throws` defaults to 'R' (a pen is mixed-handed; the platoon term averages
//  out over a full game). Falls back to the league pen line when a team's split
//  is missing.
// ============================================================================

import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { normalizeTeam } from './lineups_live.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', 'data');
const API = 'https://statsapi.mlb.com/api/v1';
const num = (s) => { const v = parseFloat(s); return Number.isFinite(v) ? v : null; };

async function getJSON(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'totals-ev/1.0' } });
  if (!r.ok) throw new Error(`MLB API ${r.status}`);
  return r.json();
}

// League-average reliever line (fallback / neutral pen).
export const LEAGUE_PEN = { throws: 'R', obpAllowed: 0.312, slgAllowed: 0.395, bf: 2200 };

// Fetch every team's reliever opponent line for a season. Cached to data/bullpen-<season>.json.
export async function loadBullpens(season, { force = false, ttlMin = 60 * 24 } = {}) {
  const cacheFile = join(DATA_DIR, `bullpen-${season}.json`);
  if (!force && existsSync(cacheFile)) {
    const ageMin = (Date.now() - statSync(cacheFile).mtimeMs) / 60000;
    if (ageMin < ttlMin) {
      try {
        const obj = JSON.parse(readFileSync(cacheFile, 'utf8'));
        return new Map(Object.entries(obj).map(([k, v]) => [k, v]));
      } catch { /* refetch */ }
    }
  }

  const teams = (await getJSON(`${API}/teams?sportId=1&season=${season}`)).teams ?? [];
  const out = new Map();
  const jobs = teams.map(async (t) => {
    try {
      const d = await getJSON(`${API}/teams/${t.id}/stats?season=${season}&group=pitching&stats=statSplits&sitCodes=rp&gameType=R`);
      const s = d.stats?.[0]?.splits?.[0]?.stat;
      if (s && num(s.obp) != null && num(s.slg) != null) {
        out.set(normalizeTeam(t.name), {
          throws: 'R', obpAllowed: num(s.obp), slgAllowed: num(s.slg), bf: Number(s.battersFaced) || 2000,
        });
      }
    } catch { /* team missing -> league fallback at lookup time */ }
  });
  await Promise.all(jobs);

  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(cacheFile, JSON.stringify(Object.fromEntries(out)));
  } catch { /* best-effort */ }
  return out;
}

export function penFor(bullpens, teamName) {
  return bullpens?.get(normalizeTeam(teamName)) ?? LEAGUE_PEN;
}
