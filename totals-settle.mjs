// ============================================================================
//  TOTALS SETTLE  —  grade logged plays vs final scores (record + ROI)
// ============================================================================
//  Reads data/totals-predictions.jsonl (written by index.mjs), fetches final
//  totals from the MLB Stats API, and grades each unique play (win/loss/push)
//  at the logged price. This is the forward record: the only real proof the
//  totals model clears the vig.
//
//  Usage:
//    node totals-settle.mjs                 # grade every logged play with a final
//    node totals-settle.mjs 2026-07-02      # only that date
// ============================================================================

import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeTeam } from './src/lineups_live.mjs';

const LEDGER = join(dirname(fileURLToPath(import.meta.url)), 'data', 'totals-predictions.jsonl');
const API = 'https://statsapi.mlb.com/api/v1';
const onlyDate = process.argv[2] || null;

if (!existsSync(LEDGER)) { console.log('No ledger yet (data/totals-predictions.jsonl).'); process.exit(0); }

// Load + dedupe plays by (date, game, side, line) — keep the latest logged entry.
const byKey = new Map();
for (const line of readFileSync(LEDGER, 'utf8').split(/\r?\n/)) {
  if (!line.trim()) continue;
  let p; try { p = JSON.parse(line); } catch { continue; }
  if (onlyDate && p.date !== onlyDate) continue;
  byKey.set(`${p.date}|${p.game}|${p.side}|${p.line}`, p);
}
const plays = [...byKey.values()];
if (!plays.length) { console.log('No plays to settle.'); process.exit(0); }

async function getJSON(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'totals-ev/1.0' } });
  if (!r.ok) throw new Error(`MLB API ${r.status}`);
  return r.json();
}

// final total by normalized "away@home" for a date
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
  } catch { /* leave empty */ }
  return out;
}

const dates = [...new Set(plays.map((p) => p.date))].sort();
const finals = new Map();
for (const d of dates) finals.set(d, await finalsFor(d));

const gameKey = (p) => {
  const [away, home] = p.game.split(' @ ');
  return `${normalizeTeam(away)}@${normalizeTeam(home)}`;
};

let staked = 0, profit = 0, w = 0, l = 0, push = 0, pending = 0;
const graded = [];
for (const p of plays) {
  const total = finals.get(p.date)?.get(gameKey(p));
  if (total == null) { pending++; continue; }
  const dec = p.dec;
  let res, pl;
  if (total === p.line) { res = 'PUSH'; pl = 0; push++; }
  else {
    const won = p.side === 'Over' ? total > p.line : total < p.line;
    res = won ? 'WIN' : 'LOSS';
    pl = won ? dec - 1 : -1;
    won ? w++ : l++;
  }
  staked += 1; profit += pl;
  graded.push({ ...p, total, res, pl });
}

console.log(`\n=== TOTALS SETTLE ${onlyDate ? onlyDate : '(all logged)'} ===`);
console.log(pad('DATE', 11) + pad('MATCHUP', 34) + pad('PLAY', 16) + padL('final', 6) + padL('res', 7) + padL('P/L', 8));
console.log('-'.repeat(82));
for (const g of graded.sort((a, b) => (a.date + a.game).localeCompare(b.date + b.game))) {
  console.log(pad(g.date, 11) + pad(g.game, 34) + pad(`${g.side} ${g.line} ${fmt(g.dec)}`, 16) +
    padL(g.total, 6) + padL(g.res, 7) + padL((g.pl >= 0 ? '+' : '') + g.pl.toFixed(2) + 'u', 8));
}
const n = w + l + push;
console.log('-'.repeat(82));
console.log(`Record: ${w}-${l}${push ? `-${push}` : ''}  (${n ? (w / (w + l) * 100 || 0).toFixed(1) : '0'}% of decisions)`);
console.log(`Staked ${staked.toFixed(0)}u  |  P/L ${(profit >= 0 ? '+' : '') + profit.toFixed(2)}u  |  ROI ${staked ? (profit / staked * 100 >= 0 ? '+' : '') + (profit / staked * 100).toFixed(1) + '%' : '—'}`);
if (pending) console.log(`(${pending} logged play(s) still pending a final)`);
console.log('');

function pad(s, n) { return String(s).padEnd(n); }
function padL(s, n) { return String(s).padStart(n); }
function fmt(dec) { const a = dec >= 2 ? Math.round((dec - 1) * 100) : -Math.round(100 / (dec - 1)); return a > 0 ? `+${a}` : `${a}`; }
