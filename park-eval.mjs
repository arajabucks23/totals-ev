// ============================================================================
//  PARK EVAL  —  validate & expand the 1st-inning park factors from real games
// ============================================================================
//  The model's PARK table (src/data.mjs) scales a batting team's 1st-inning
//  scoring odds by ballpark. This harness checks those hand-set numbers against
//  the season and fills in the missing parks — the RIGHT way, controlling for
//  team quality with a home-vs-road split.
//
//  Method (classic "basic park factor", adapted to the binary "team scores in 1st"):
//    • For each park's home team T, collect every 1st-inning team-outcome (BOTH teams)
//      in T's HOME games, and separately in T's ROAD games.
//    • Park factor = odds(homeScoreRate) / odds(roadScoreRate). Because the same team T
//      appears home and away, its own offense/defense largely cancels; opponents average
//      out over a season. >1 = this park inflates 1st-inning scoring.
//    • Shrink the log-odds effect toward 0 (neutral) by sample size, so one noisy season
//      can't produce a wild multiplier. Suggested parkMult = exp(shrunk log-odds).
//
//  This is offline analysis. It PRINTS a suggested table; it does not edit the model.
//
//  Run:
//    node park-eval.mjs                 # full season to date (from ~opening day)
//    node park-eval.mjs --days=90
//    node park-eval.mjs --k=120         # shrinkage strength (events); higher = more toward 1.0
// ============================================================================

import { PARK } from './src/data.mjs';
import { normalizeTeam } from './src/lineups_live.mjs';
import { STADIUMS } from './src/weather.mjs';

const args = process.argv.slice(2);
const flag = (p, d) => { const a = args.find((s) => s.startsWith(p)); return a ? a.slice(p.length) : d; };
const flagNum = (p, d) => { const v = flag(p, null); return v == null ? d : Number(v); };

const K = flagNum('--k=', 120);           // shrinkage strength, in team-inning events
const iso = (d) => d.toISOString().slice(0, 10);
function dateRange() {
  const start = flag('--start=', null), end = flag('--end=', null);
  if (start && end) return { start, end };
  const days = flagNum('--days=', 130);
  const e = new Date(); e.setUTCDate(e.getUTCDate() - 1);
  const s = new Date(e); s.setUTCDate(s.getUTCDate() - (days - 1));
  return { start: start || iso(s), end: end || iso(e) };
}
function eachDate(start, end) {
  const out = []; const d = new Date(start + 'T00:00:00Z'); const last = new Date(end + 'T00:00:00Z');
  while (d <= last) { out.push(iso(d)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}
async function fetchJson(url, ms = 15000) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), ms);
  try { const r = await fetch(url, { signal: ctrl.signal }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return await r.json(); }
  finally { clearTimeout(t); }
}
async function pool(items, size, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx]); } }));
  return out;
}

// canonical park key: match STADIUMS/PARK naming
function parkKey(name) {
  if (!name) return null;
  if (STADIUMS[name]) return name;
  const n = normalizeTeam(name);
  return STADIUMS[n] ? n : name; // fall back to raw name so we still see it
}

// one day's completed games -> { home, away, homeScored1st, awayScored1st }
async function gamesOn(date) {
  const url = `https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=${date}&hydrate=linescore`;
  const d = await fetchJson(url).catch(() => null);
  const out = [];
  for (const g of d?.dates?.[0]?.games ?? []) {
    if (!/final|game over|completed/i.test(g.status?.detailedState || '')) continue;
    const inn1 = g.linescore?.innings?.[0]; if (!inn1) continue;
    const home = g.teams?.home?.team?.name, away = g.teams?.away?.team?.name;
    const hr = inn1?.home?.runs, ar = inn1?.away?.runs;
    if (!home || !away || hr == null || ar == null) continue;
    out.push({ park: parkKey(home), home: parkKey(home), away: parkKey(away), homeScored: hr >= 1 ? 1 : 0, awayScored: ar >= 1 ? 1 : 0 });
  }
  return out;
}

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const odds = (p) => p / (1 - p);
const clamp = (p, lo = 0.02, hi = 0.98) => Math.min(hi, Math.max(lo, p));
const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);

async function main() {
  const { start, end } = dateRange();
  const dates = eachDate(start, end);
  console.log(`\n=== PARK EVAL — 1st-inning park factors (home/road split) ===`);
  console.log(`range ${start} .. ${end}  (${dates.length} days)   shrinkage k=${K} events`);
  process.stdout.write('fetching schedules... ');
  const games = (await pool(dates, 6, gamesOn)).flat();
  console.log(`${games.length} completed games`);

  // pooled league base rate over ALL team-first-innings
  const allEvents = [];
  for (const g of games) { allEvents.push(g.homeScored, g.awayScored); }
  const base = mean(allEvents);

  // per-team home/road first-inning outcomes (both teams' halves count as "at this park")
  const teams = new Map(); // key -> { home:[], road:[] }
  const get = (t) => { if (!teams.has(t)) teams.set(t, { home: [], road: [] }); return teams.get(t); };
  for (const g of games) {
    if (g.home) { const h = get(g.home); h.home.push(g.homeScored, g.awayScored); }
    if (g.away) { const a = get(g.away); a.road.push(g.homeScored, g.awayScored); }
  }

  // compute raw + shrunk park factor per park
  const rows = [];
  for (const [team, d] of teams) {
    if (!STADIUMS[team]) continue;           // only real parks
    const nH = d.home.length, nR = d.road.length;
    if (nH < 20 || nR < 20) continue;
    const pH = mean(d.home), pR = mean(d.road);
    const rawLogOdds = Math.log(odds(clamp(pH)) / odds(clamp(pR)));
    const shrunk = rawLogOdds * (nH / (nH + K));   // toward 0 (neutral) by home sample size
    rows.push({
      team, nH, nR, pH, pR,
      rawPF: Math.exp(rawLogOdds),
      pf: Math.exp(shrunk),
      cur: PARK[team] ?? null,
      dome: STADIUMS[team].roof === 'dome' || STADIUMS[team].roof === 'retract',
    });
  }
  rows.sort((a, b) => b.pf - a.pf);

  console.log(`\nleague base P(team scores in 1st): ${(base * 100).toFixed(1)}%   parks: ${rows.length}\n`);
  console.log(pad('park', 24) + padL('homeP', 8) + padL('roadP', 8) + padL('rawPF', 8) + padL('PF*', 8) + padL('current', 9) + padL('flag', 8));
  console.log('-'.repeat(24 + 8 * 5 + 9));
  for (const r of rows) {
    const cur = r.cur == null ? '(none)' : r.cur.toFixed(2);
    let flagStr = '';
    if (r.cur == null) flagStr = 'ADD';
    else if (Math.abs(r.pf - r.cur) >= 0.06) flagStr = (r.pf > r.cur ? 'raise' : 'lower');
    else flagStr = 'ok';
    console.log(
      pad(r.team + (r.dome ? ' °' : ''), 24) +
      padL((r.pH * 100).toFixed(1) + '%', 8) +
      padL((r.pR * 100).toFixed(1) + '%', 8) +
      padL(r.rawPF.toFixed(2), 8) +
      padL(r.pf.toFixed(2), 8) +
      padL(cur, 9) +
      padL(flagStr, 8),
    );
  }

  console.log('\nPF* = raw home/road odds ratio shrunk toward 1.0 by sample size (suggested parkMult).');
  console.log('° = dome / retractable roof (roof state varies; treat park factor as weather-neutral).');

  // emit a ready-to-paste suggested table (all parks we have data for)
  console.log('\n--- suggested PARK block (shrunk; review before pasting) ---');
  console.log('export const PARK = {');
  for (const r of rows) console.log(`  '${r.team}': ${r.pf.toFixed(2)},`);
  console.log('};');

  console.log('\nNotes: one season of 1st-inning-only data is noisy — that is why PF* is shrunk.');
  console.log('Treat this as a directional check + a prior, not gospel; blend with multi-year sources.\n');
}
main().catch((e) => { console.error(e); process.exit(1); });
