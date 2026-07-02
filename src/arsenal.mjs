// ============================================================================
//  PITCH-ARSENAL SCOUTING  (Baseball Savant / Statcast)
// ============================================================================
//
//  DESCRIPTIVE LAYER ONLY — this does NOT feed the probability model. It exists
//  so the alert can explain *how* a starter is likely to retire the top of the
//  order: his pitch mix, the pitch each hitter handles worst (the "out pitch"),
//  and any pitch the hitter punishes (the "danger"). The bet's number still comes
//  entirely from the OBP/SLG engine; this is just the scouting colour on top.
//
//  Source : https://baseballsavant.mlb.com/leaderboard/pitch-arsenal-stats
//  Keyed  : MLBAM player_id (identical ids to the MLB Stats API lineups).
//  Columns: pitch_type, pitch_name, pitch_usage, pa, woba, whiff_percent,
//           run_value_per_100, pitches  (pitcher rows = results allowed;
//           batter rows = that hitter's results vs the pitch type).
// ============================================================================

import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const BASE = 'https://baseballsavant.mlb.com/leaderboard/pitch-arsenal-stats';
const TTL_MIN = 12 * 60;   // season-to-date data; refresh ~twice a day
const FETCH_MS = 15000;

const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : null; };

// Friendly short labels for Statcast pitch_type codes.
const PITCH_LABEL = {
  FF: '4-seam', FA: 'fastball', SI: 'sinker', FT: 'sinker', FC: 'cutter',
  SL: 'slider', ST: 'sweeper', SV: 'slurve', CU: 'curve', KC: 'curve', CS: 'curve',
  CH: 'change', FS: 'splitter', FO: 'splitter', SC: 'screwball', KN: 'knuckle', EP: 'eephus',
};
export const pitchLabel = (t) => PITCH_LABEL[t] || (t ? t.toLowerCase() : 'pitch');
const r3s = (x) => (x == null ? '—' : x.toFixed(3).replace(/^0(?=\.)/, ''));

// --- CSV parsing (the first column "last_name, first_name" is quoted w/ a comma) -------------
function parseCsvLine(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

function parseCsv(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  if (lines.length < 2) return [];
  const header = parseCsvLine(lines[0]).map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = parseCsvLine(line);
    const obj = {};
    header.forEach((h, j) => { obj[h] = cells[j]; });
    return obj;
  });
}

// player_id -> [{ type, name, usage, pa, pitches, woba, whiff, rv100 }]  (sorted by usage desc)
function indexByPlayer(rows) {
  const m = new Map();
  for (const row of rows) {
    const id = num(row.player_id);
    if (!id) continue;
    const rec = {
      type: row.pitch_type, name: row.pitch_name,
      usage: num(row.pitch_usage), pa: num(row.pa), pitches: num(row.pitches),
      woba: num(row.woba), whiff: num(row.whiff_percent), rv100: num(row.run_value_per_100),
    };
    if (!m.has(id)) m.set(id, []);
    m.get(id).push(rec);
  }
  for (const arr of m.values()) arr.sort((a, b) => (b.usage ?? 0) - (a.usage ?? 0));
  return m;
}

async function fetchCsv(type, year, min) {
  const url = `${BASE}?type=${type}&pitchType=&year=${year}&team=&min=${min}&csv=true`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_MS);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'first-inning-ev/1.0' }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`savant ${type} HTTP ${res.status}`);
    return parseCsv(await res.text());
  } finally { clearTimeout(timer); }
}

async function loadSide(type, year, min) {
  const file = join(DATA_DIR, `arsenal-${type}-${year}.json`);
  if (existsSync(file)) {
    const ageMin = (Date.now() - statSync(file).mtimeMs) / 60000;
    if (ageMin < TTL_MIN) {
      try { return new Map(JSON.parse(readFileSync(file, 'utf8'))); } catch { /* refetch */ }
    }
  }
  const idx = indexByPlayer(await fetchCsv(type, year, min));
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(file, JSON.stringify([...idx])); } catch { /* best-effort */ }
  return idx;
}

let _cache = null;
// Load (and disk-cache) both leaderboards for a season. Never throws — on failure returns ok:false
// so the caller silently falls back to the rate-only read.
export async function loadArsenals(year) {
  if (_cache && _cache.year === year) return _cache;
  try {
    const [pitchers, batters] = await Promise.all([loadSide('pitcher', year, 25), loadSide('batter', year, 25)]);
    _cache = { year, pitchers, batters, ok: pitchers.size > 0 && batters.size > 0 };
  } catch (e) {
    _cache = { year, pitchers: new Map(), batters: new Map(), ok: false, error: e.message };
  }
  return _cache;
}

// Top-N pitch mix for the SP, e.g. "4-seam 52% · slider 24% · curve 14%".
export function arsenalMix(spArsenal, n = 3) {
  if (!spArsenal?.length) return null;
  return spArsenal.slice(0, n).map((p) => `${pitchLabel(p.type)} ${Math.round(p.usage ?? 0)}%`).join(' · ');
}

// Intersect the SP's real weapons (usage >= minUse) with how THIS hitter does against those exact
// pitch types. Returns a short scouting string, or null if the hitter lacks an adequate sample.
//   coldest = SP weapon the hitter handles worst (lowest wOBA) -> the SP's best lane to retire him
//   hot     = a weapon the hitter punishes (wOBA >= dangerWoba) -> the risk
//   thin book = a heavily-used SP pitch the hitter has barely faced (no reliable read either way)
// Honest by construction: wOBA carries the magnitude (a ".312 coldest" tells you there's no real hole).
export function scoutBatterVsPitcher(spArsenal, batterStats, { minUse = 8, minPitches = 25, dangerWoba = 0.34 } = {}) {
  if (!spArsenal?.length || !batterStats?.length) return null;
  const byType = new Map(batterStats.map((r) => [r.type, r]));
  const used = spArsenal.filter((p) => (p.usage ?? 0) >= minUse);
  const cand = used
    .map((p) => ({ sp: p, b: byType.get(p.type) }))
    .filter((x) => x.b && (x.b.pitches ?? 0) >= minPitches && x.b.woba != null);
  if (!cand.length) return null;
  const worst = [...cand].sort((a, b) => a.b.woba - b.b.woba)[0];
  const best = [...cand].sort((a, b) => b.b.woba - a.b.woba)[0];
  const whiff = worst.b.whiff != null ? `, ${Math.round(worst.b.whiff)}% whiff` : '';
  const parts = [`coldest vs ${pitchLabel(worst.sp.type)} ${r3s(worst.b.woba)} wOBA${whiff} (SP throws ${Math.round(worst.sp.usage)}%)`];
  if (best.sp.type !== worst.sp.type && best.b.woba >= dangerWoba) parts.push(`hot vs ${pitchLabel(best.sp.type)} ${r3s(best.b.woba)}`);
  const gap = used.find((p) => (p.usage ?? 0) >= 20 && !cand.some((c) => c.sp.type === p.type));
  if (gap) parts.push(`thin book vs his ${pitchLabel(gap.type)} (${Math.round(gap.usage)}%)`);
  return parts.join(' · ');
}
