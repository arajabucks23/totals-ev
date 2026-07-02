// Prediction store: persists each night's rated legs so they can later be settled against real
// first-inning outcomes and used to calibrate the model (fit pitcher k) and measure CLV.
// One JSON object per line in data/predictions.jsonl, keyed by `${date}:${team}`.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', 'data');
export const PRED_FILE = join(DATA_DIR, 'predictions.jsonl');
export const PARLAY_FILE = join(DATA_DIR, 'parlays.jsonl');

export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function loadPredictions() {
  if (!existsSync(PRED_FILE)) return [];
  return readFileSync(PRED_FILE, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

export function savePredictions(rows) {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const sorted = rows.slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.team.localeCompare(b.team)));
  writeFileSync(PRED_FILE, sorted.map((r) => JSON.stringify(r)).join('\n') + (sorted.length ? '\n' : ''));
  return sorted;
}

// Upsert one row per (date, team). Refreshes price/model; preserves settlement + closing fields.
export function logPredictions(date, legs, { kTeam, kPitcher }) {
  const byId = new Map(loadPredictions().map((r) => [r.id, r]));
  let added = 0, updated = 0;
  for (const l of legs) {
    const id = `${date}:${l.team}`;
    const snapshot = {
      id, date, team: l.team, game: l.game, pitcher: l.sp,
      bestDec: l.bestDec, bestBook: l.bestBook,
      novigFair: l.novigFair, model: l.model, edge: l.edge, evPct: l.evPct,
      kTeam, kPitcher, spConf: l.spConf, inputs: l.inputs,
      wx: l.wx ?? null, // bet-time weather features (descriptive; for weather-eval.mjs only)
    };
    if (byId.has(id)) { Object.assign(byId.get(id), snapshot); updated++; }
    else { byId.set(id, { ...snapshot, scoredFirst: null, closingDec: null }); added++; }
  }
  const merged = savePredictions([...byId.values()]);
  return { added, updated, total: merged.length };
}

// Match logged rows for a date by exact or fuzzy team name.
function findRows(rows, date, name) {
  const n = name.toLowerCase().trim();
  return rows.filter((r) => r.date === date &&
    (r.team.toLowerCase() === n || r.team.toLowerCase().includes(n) || n.includes(r.team.toLowerCase())));
}

// Record outcomes. scoredFirst = 1 if the team scored in the 1st (U0.5 LOST), 0 if not (U0.5 WON).
export function settleOutcomes(date, pairs) {
  const rows = loadPredictions();
  const results = [];
  for (const [name, val] of pairs) {
    const matched = findRows(rows, date, name);
    for (const r of matched) r.scoredFirst = val;
    results.push({ name, n: matched.length, val });
  }
  savePredictions(rows);
  return results;
}

// Record closing decimal odds (for CLV), passed as American odds.
export function recordClosing(date, pairs) {
  const rows = loadPredictions();
  const results = [];
  for (const [name, dec] of pairs) {
    const matched = findRows(rows, date, name);
    for (const r of matched) r.closingDec = dec;
    results.push({ name, n: matched.length, dec });
  }
  savePredictions(rows);
  return results;
}

// ============================================================================
//  PARLAY LEDGER  —  tracks the multi-leg tickets you actually bet (e.g. the
//  "top 2 plays" parlay), so we can measure whether that habit beats flat singles.
//  One JSON object per line in data/parlays.jsonl, keyed by `${date}:${legs}`.
// ============================================================================
export function loadParlays() {
  if (!existsSync(PARLAY_FILE)) return [];
  return readFileSync(PARLAY_FILE, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

export function saveParlays(rows) {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const sorted = rows.slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id.localeCompare(b.id)));
  writeFileSync(PARLAY_FILE, sorted.map((r) => JSON.stringify(r)).join('\n') + (sorted.length ? '\n' : ''));
  return sorted;
}

// Upsert a parlay ticket. `legs` is an array of team names; priceDec is the COMBINED
// decimal price of the ticket; stake is in units. Settlement fields start null.
export function logParlay(date, { legs, priceDec, stake = 1, model = null, evPct = null, book = null, note = null }) {
  const id = `${date}:${legs.join(' + ')}`;
  const byId = new Map(loadParlays().map((r) => [r.id, r]));
  const snapshot = { id, date, legs, priceDec, stake, model, evPct, book, note };
  let added = 0, updated = 0;
  if (byId.has(id)) { Object.assign(byId.get(id), snapshot); updated++; }
  else { byId.set(id, { ...snapshot, result: null, legResults: null, plUnits: null }); added++; }
  const merged = saveParlays([...byId.values()]);
  return { id, added, updated, total: merged.length };
}
