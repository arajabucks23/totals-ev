// ============================================================================
//  LIVE LINEUPS  (MLB Stats API)
// ============================================================================
//
//  Pulls tonight's CONFIRMED batting orders + each hitter's season OBP/SLG and
//  handedness from the free, official MLB Stats API, and returns them in the
//  shape src/lineup.mjs expects: { name, bats, obp, slg, pa } in batting order.
//
//  Two calls total (not per-game):
//    1. /schedule?...&hydrate=lineups,probablePitcher  -> ordered player IDs per team
//    2. /people?personIds=...&hydrate=stats(season hitting) -> batSide, OBP/SLG, PA
//
//  Confirmed lineups typically post ~2-4 hours before first pitch; teams without
//  a posted lineup are simply omitted (caller falls back to static/team rate).
//  Results are cached to data/lineups-<date>.json with a short TTL.
// ============================================================================

import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', 'data');
const API = 'https://statsapi.mlb.com/api/v1';

// Normalize team names so the MLB API, the odds feed, and data.mjs all match.
export function normalizeTeam(name) {
  const n = String(name || '').toLowerCase().replace(/[^a-z ]/g, '').trim();
  if (n.includes('athletics')) return 'athletics'; // Oakland/Sacramento/Athletics
  return n;
}

const num = (s) => { const v = parseFloat(s); return Number.isFinite(v) ? v : null; };
const chunk = (arr, n) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };
const addDays = (dateStr, n) => { const d = new Date(`${dateStr}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Projected lineups: when a team has no CONFIRMED lineup yet, use its most recent actual batting
// order (last game it posted one) as a stand-in. Teams run very similar orders day to day, so this
// gives the model real lineup signal hours before the official card drops — and the confirmed lineup
// overrides it the moment it posts. One schedule call over a small date window covers every team.
async function fetchRecentLineups(date, needTeams, days = 12) {
  const out = new Map(); // normTeam -> { players:[{id,fullName}], date }
  if (!needTeams.size) return out;
  try {
    const start = addDays(date, -days), end = addDays(date, -1);
    const sched = await getJSON(`${API}/schedule?sportId=1&startDate=${start}&endDate=${end}&hydrate=lineups`);
    const games = [];
    for (const d of sched.dates ?? []) for (const g of d.games ?? []) games.push(g);
    games.sort((a, b) => new Date(b.gameDate) - new Date(a.gameDate)); // newest first
    for (const g of games) {
      if (out.size === needTeams.size) break;
      const a = normalizeTeam(g.teams?.away?.team?.name), h = normalizeTeam(g.teams?.home?.team?.name);
      const gd = g.officialDate || (g.gameDate ? g.gameDate.slice(0, 10) : null);
      if (needTeams.has(a) && !out.has(a) && g.lineups?.awayPlayers?.length) {
        out.set(a, { players: g.lineups.awayPlayers.map((p) => ({ id: p.id, fullName: p.fullName })), date: gd });
      }
      if (needTeams.has(h) && !out.has(h) && g.lineups?.homePlayers?.length) {
        out.set(h, { players: g.lineups.homePlayers.map((p) => ({ id: p.id, fullName: p.fullName })), date: gd });
      }
    }
  } catch { /* projections are best-effort; caller falls back to static/team rate */ }
  return out;
}

async function getJSON(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'first-inning-ev/1.0' } });
  if (!r.ok) throw new Error(`MLB API ${r.status} for ${url}`);
  return r.json();
}

// Fetch season hitting + pitching stats + handedness for a set of player IDs (batched).
// For pitchers we keep the FULL-SEASON opponent line (OBP/SLG allowed + batters faced) AND the
// FIRST-INNING opponent line (MLB sitCode i01) so the model can fold the starter's first-frame
// profile into the lineup engine — the first inning is exactly what the bet is about, and a
// starter's 1st-inning line often differs sharply from his full-game line.
async function fetchPeople(ids, season) {
  const byId = new Map();
  const sszn = season || new Date().getFullYear();
  // type=[season,statSplits] + sitCodes=[i01] -> each player carries a season split AND a 1st-inning
  // split per group. We disambiguate by (group, type) since there are now two pitching groups.
  const hydrate = `stats(group=[hitting,pitching],type=[season,statSplits],sitCodes=[i01],season=${sszn})`;
  for (const part of chunk(ids, 100)) {
    const url = `${API}/people?personIds=${part.join(',')}&hydrate=${encodeURIComponent(hydrate)}`;
    const data = await getJSON(url);
    for (const p of data.people ?? []) {
      const groups = p.stats ?? [];
      const statOf = (group, type, code) => {
        for (const g of groups) {
          const gn = g.group?.displayName || g.group;
          const tn = g.type?.displayName || g.type;
          if (gn !== group || tn !== type) continue;
          const splits = g.splits ?? [];
          const s = code ? splits.find((x) => x.split?.code === code) : splits[0];
          if (s?.stat) return s.stat;
        }
        return null;
      };
      const hit = statOf('hitting', 'season');
      const pit = statOf('pitching', 'season');
      const pit1 = statOf('pitching', 'statSplits', 'i01'); // opponents in the 1st inning only
      byId.set(p.id, {
        name: p.fullName,
        bats: p.batSide?.code === 'L' || p.batSide?.code === 'R' || p.batSide?.code === 'S' ? p.batSide.code : 'R',
        throws: p.pitchHand?.code === 'L' ? 'L' : (p.pitchHand?.code === 'R' ? 'R' : null),
        obp: hit ? num(hit.obp) : null,
        slg: hit ? num(hit.slg) : null,
        pa: hit ? (Number(hit.plateAppearances) || 0) : 0,
        oppOBP: pit ? num(pit.obp) : null,   // opponents' OBP against this pitcher (full season)
        oppSLG: pit ? num(pit.slg) : null,   // opponents' SLG against this pitcher (full season)
        bf: pit ? (Number(pit.battersFaced) || 0) : 0,
        oppOBP1: pit1 ? num(pit1.obp) : null, // opponents' OBP against this pitcher, 1st inning only
        oppSLG1: pit1 ? num(pit1.slg) : null, // opponents' SLG against this pitcher, 1st inning only
        bf1: pit1 ? (Number(pit1.battersFaced) || 0) : 0,
      });
    }
  }
  return byId;
}

// Build the live-lineup payload for a date. Returns null on any failure.
//   { date, fetchedAt, byTeam:{team:[{name,bats,obp,slg,pa}]}, pitcherHand:{name:'L'|'R'}, posted:[teams], statuses:{team:state} }
export async function fetchLiveLineups(date, { ttlMin = 20, force = false } = {}) {
  // Backtest-only: FORCE_PROJECTED=1 makes the model use each team's most-recent PRIOR batting order
  // (a "pre-lineup" projection) instead of the day's confirmed lineup — to measure how the picks would
  // have done if bet BEFORE lineups posted. Cached separately so it never clobbers the confirmed cache.
  const forceProj = process.env.FORCE_PROJECTED === '1';
  const cacheFile = join(DATA_DIR, `lineups-${date}${forceProj ? '-proj' : ''}.json`);
  if (!force && existsSync(cacheFile)) {
    const ageMin = (Date.now() - statSync(cacheFile).mtimeMs) / 60000;
    if (ageMin < ttlMin) {
      try { return JSON.parse(readFileSync(cacheFile, 'utf8')); } catch { /* refetch */ }
    }
  }

  try {
    const sched = await getJSON(`${API}/schedule?sportId=1&date=${date}&hydrate=lineups,probablePitcher`);
    const games = sched.dates?.[0]?.games ?? [];

    // Which teams already have a confirmed lineup? The rest get a projected order from recent games.
    const confirmed = new Set();
    for (const g of games) {
      if (g.lineups?.awayPlayers?.length) confirmed.add(normalizeTeam(g.teams.away.team.name));
      if (g.lineups?.homePlayers?.length) confirmed.add(normalizeTeam(g.teams.home.team.name));
    }
    const needProj = new Set();
    for (const g of games) {
      const a = normalizeTeam(g.teams.away.team.name), h = normalizeTeam(g.teams.home.team.name);
      if (forceProj || !confirmed.has(a)) needProj.add(a);
      if (forceProj || !confirmed.has(h)) needProj.add(h);
    }
    const projRaw = await fetchRecentLineups(date, needProj);

    // Collect every player id (confirmed hitters + projected hitters + probable pitchers) for a
    // single batched stats call.
    const ids = new Set();
    for (const g of games) {
      for (const side of ['awayPlayers', 'homePlayers']) for (const p of g.lineups?.[side] ?? []) if (p.id) ids.add(p.id);
      for (const side of ['away', 'home']) { const pp = g.teams?.[side]?.probablePitcher; if (pp?.id) ids.add(pp.id); }
    }
    for (const { players } of projRaw.values()) for (const p of players) if (p.id) ids.add(p.id);
    const people = await fetchPeople([...ids], Number(String(date).slice(0, 4)));

    const LG_OBP = 0.311, LG_SLG = 0.407;
    const toHitter = (p) => {
      const info = people.get(p.id);
      if (!info) return { id: p.id ?? null, name: p.fullName, bats: 'R', obp: LG_OBP, slg: LG_SLG, pa: 0 };
      // Missing season line (e.g. just called up) -> treat as league-average via pa:0 (full shrink).
      const hasStats = info.obp != null && info.slg != null && info.pa > 0;
      return {
        id: p.id ?? null, name: info.name, bats: info.bats,
        obp: hasStats ? info.obp : LG_OBP,
        slg: hasStats ? info.slg : LG_SLG,
        pa: hasStats ? info.pa : 0,
      };
    };

    const byTeam = {};
    const statuses = {};
    const posted = [];
    const pitcherHand = {};
    const pitchers = {};
    const matchups = {};
    for (const g of games) {
      const away = g.teams.away.team.name, home = g.teams.home.team.name;
      statuses[away] = g.status?.detailedState; statuses[home] = g.status?.detailedState;
      const spName = {};
      for (const side of ['away', 'home']) {
        const pp = g.teams[side].probablePitcher;
        if (!pp) continue;
        spName[side] = pp.fullName;
        const info = people.get(pp.id);
        pitchers[pp.fullName] = {
          id: pp.id ?? null,
          throws: info?.throws ?? null,
          oppOBP: info?.oppOBP ?? null,
          oppSLG: info?.oppSLG ?? null,
          bf: info?.bf ?? 0,
          oppOBP1: info?.oppOBP1 ?? null,
          oppSLG1: info?.oppSLG1 ?? null,
          bf1: info?.bf1 ?? 0,
        };
        if (info?.throws) pitcherHand[pp.fullName] = info.throws;
      }
      // Per-team matchup so the model can resolve the opposing starter for ANY date (no static table).
      // gameTime (UTC first pitch) is carried for the descriptive weather layer (pick the forecast hour).
      const gameTime = g.gameDate ?? null;
      matchups[normalizeTeam(away)] = { home: false, homeTeam: home, oppTeam: home, oppSP: spName.home ?? null, gameTime };
      matchups[normalizeTeam(home)] = { home: true, homeTeam: home, oppTeam: away, oppSP: spName.away ?? null, gameTime };
      if (g.lineups?.awayPlayers?.length) { byTeam[normalizeTeam(away)] = g.lineups.awayPlayers.map(toHitter); posted.push(away); }
      if (g.lineups?.homePlayers?.length) { byTeam[normalizeTeam(home)] = g.lineups.homePlayers.map(toHitter); posted.push(home); }
    }

    // Projected orders (from each team's most recent posted lineup) for teams still unconfirmed.
    const projByTeam = {};
    const projDate = {};
    for (const [team, { players, date: pd }] of projRaw) {
      if (!forceProj && confirmed.has(team)) continue; // confirmed always wins (unless forcing projected)
      projByTeam[team] = players.map(toHitter);
      projDate[team] = pd;
    }
    // Pre-lineup mode: overwrite the confirmed orders with the projected (prior-game) orders so the
    // grader — which reads byTeam first — simulates what we'd have bet BEFORE lineups were posted.
    if (forceProj) for (const t of Object.keys(projByTeam)) byTeam[t] = projByTeam[t];

    const payload = { date, fetchedAt: new Date().toISOString(), byTeam, projByTeam, projDate, pitcherHand, pitchers, matchups, posted, statuses, games: games.length };
    try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(cacheFile, JSON.stringify(payload)); } catch { /* cache best-effort */ }
    return payload;
  } catch (e) {
    return { error: e.message, byTeam: {}, projByTeam: {}, projDate: {}, pitcherHand: {}, pitchers: {}, matchups: {}, posted: [], statuses: {}, games: 0 };
  }
}

// Resolve a team's CONFIRMED live lineup with name normalization.
export function liveLineupFor(live, teamName) {
  if (!live?.byTeam) return null;
  return live.byTeam[normalizeTeam(teamName)] ?? null;
}

// Resolve a team's PROJECTED lineup (most recent posted order) when no confirmed one exists yet.
export function projLineupFor(live, teamName) {
  if (!live?.projByTeam) return null;
  return live.projByTeam[normalizeTeam(teamName)] ?? null;
}

// Resolve a probable starter's live opponent line by name:
//   { throws, oppOBP, oppSLG, bf, oppOBP1, oppSLG1, bf1 }  (…1 = first-inning split).
export function livePitcherFor(live, name) {
  if (!live?.pitchers || !name) return null;
  return live.pitchers[name] ?? null;
}

// Resolve a team's live matchup { home, homeTeam, oppTeam, oppSP } from the schedule (any date).
export function liveMatchupFor(live, teamName) {
  if (!live?.matchups) return null;
  return live.matchups[normalizeTeam(teamName)] ?? null;
}
