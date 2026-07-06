// ============================================================================
//  SETTLE (shared)  —  grade logged plays vs final scores (record + ROI)
// ============================================================================
//  Shared by the CLI (totals-settle.mjs) and the Discord bot (/recap) so both
//  grade the SAME way. Two ledgers, both written by index.mjs / the daily logger,
//  each deduped to the LATEST entry seen before first pitch — our best available
//  proxy for the CLOSING number:
//
//    data/totals-predictions.jsonl  — only the +EV PLAYS I would actually bet
//                                     (deduped by date,game,side,line)
//    data/totals-board.jsonl        — the FULL slate: every game's best main-line
//                                     play + its EV (deduped by date,game)
//
//  settle()      grades the bet ledger  (my real record).
//  settleBoard() grades the full board  (every game's closing-EV pick + result).
//  Both fetch finals from the free MLB Stats API.
// ============================================================================

import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeTeam } from './lineups_live.mjs';

const DATA = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const BET_LEDGER = join(DATA, 'totals-predictions.jsonl');
const BOARD_LEDGER = join(DATA, 'totals-board.jsonl');
const API = 'https://statsapi.mlb.com/api/v1';

async function getJSON(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'totals-ev/1.0' } });
  if (!r.ok) throw new Error(`MLB API ${r.status}`);
  return r.json();
}

// Final total by normalized "away@home" for a date (only games that reached Final).
async function finalsFor(date) {
  const out = new Map();
  try {
    const sched = await getJSON(`${API}/schedule?sportId=1&date=${date}`);
    for (const d of sched.dates ?? []) for (const g of d.games ?? []) {
      if (g.status?.abstractGameState !== 'Final') continue;
      const aS = g.teams?.away?.score, hS = g.teams?.home?.score;
      if (aS == null || hS == null) continue;
      out.set(`${normalizeTeam(g.teams.away.team.name)}@${normalizeTeam(g.teams.home.team.name)}`, aS + hS);
    }
  } catch { /* leave empty -> those plays stay pending */ }
  return out;
}

// Read a JSONL ledger, dedupe by the given key, keeping the LATEST entry per key.
function loadLedger(file, keyOf, onlyDate) {
  if (!existsSync(file)) return [];
  const byKey = new Map();
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let p; try { p = JSON.parse(line); } catch { continue; }
    if (onlyDate && p.date !== onlyDate) continue;
    byKey.set(keyOf(p), p);
  }
  return [...byKey.values()];
}

// One bet per (date,game,side,line); one board pick per (date,game).
export const loadPlays = ({ onlyDate = null } = {}) =>
  loadLedger(BET_LEDGER, (p) => `${p.date}|${p.game}|${p.side}|${p.line}`, onlyDate);
export const loadBoard = ({ onlyDate = null } = {}) =>
  loadLedger(BOARD_LEDGER, (p) => `${p.date}|${p.game}`, onlyDate);

const gameKey = (p) => {
  const [away, home] = p.game.split(' @ ');
  return `${normalizeTeam(away)}@${normalizeTeam(home)}`;
};

// Grade a set of plays vs finals. Returns { graded, summary }.
//   graded: [{ ...play, total, res:'WIN'|'LOSS'|'PUSH', pl } | { ...play, pending:true }]
//   summary: { w, l, push, pending, staked, profit, roi, winPct }
async function gradePlays(plays) {
  const dates = [...new Set(plays.map((p) => p.date))].sort();
  const finals = new Map();
  for (const d of dates) finals.set(d, await finalsFor(d));

  let staked = 0, profit = 0, w = 0, l = 0, push = 0, pending = 0;
  const graded = [];
  for (const p of plays) {
    const total = finals.get(p.date)?.get(gameKey(p));
    if (total == null) { pending++; graded.push({ ...p, pending: true }); continue; }
    let res, pl;
    if (total === p.line) { res = 'PUSH'; pl = 0; push++; }
    else {
      const won = p.side === 'Over' ? total > p.line : total < p.line;
      res = won ? 'WIN' : 'LOSS'; pl = won ? p.dec - 1 : -1; won ? w++ : l++;
    }
    staked += 1; profit += pl;
    graded.push({ ...p, total, res, pl });
  }
  const decisions = w + l;
  return {
    graded,
    summary: { w, l, push, pending, staked, profit, roi: staked ? profit / staked : 0, winPct: decisions ? w / decisions : 0 },
  };
}

// Grade my actual logged bets (the +EV plays).
export const settle = ({ onlyDate = null } = {}) => gradePlays(loadPlays({ onlyDate }));
// Grade the full slate at the closing-proxy line: every game's model pick + result.
export const settleBoard = ({ onlyDate = null } = {}) => gradePlays(loadBoard({ onlyDate }));
