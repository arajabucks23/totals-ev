// ============================================================================
//  TOTALS SETTLE  —  grade logged plays vs final scores (record + ROI)
// ============================================================================
//  Reads data/totals-predictions.jsonl (written by index.mjs / the daily logger),
//  fetches final totals from the MLB Stats API, and grades each unique play
//  (win/loss/push) at the logged price. This is the forward record: the only real
//  proof the totals model clears the vig. Grading logic lives in src/settle.mjs
//  so the Discord bot's /recap grades identically.
//
//  Usage:
//    node totals-settle.mjs                 # grade every logged play with a final
//    node totals-settle.mjs 2026-07-02      # only that date
// ============================================================================

import { settle } from './src/settle.mjs';

const onlyDate = process.argv[2] || null;
const { graded, summary } = await settle({ onlyDate });

const done = graded.filter((g) => !g.pending);
if (!graded.length) { console.log('No plays to settle.'); process.exit(0); }

console.log(`\n=== TOTALS SETTLE ${onlyDate ? onlyDate : '(all logged)'} ===`);
console.log(pad('DATE', 11) + pad('MATCHUP', 34) + pad('PLAY', 16) + padL('final', 6) + padL('res', 7) + padL('P/L', 8));
console.log('-'.repeat(82));
for (const g of done.sort((a, b) => (a.date + a.game).localeCompare(b.date + b.game))) {
  console.log(pad(g.date, 11) + pad(g.game, 34) + pad(`${g.side} ${g.line} ${fmt(g.dec)}`, 16) +
    padL(g.total, 6) + padL(g.res, 7) + padL((g.pl >= 0 ? '+' : '') + g.pl.toFixed(2) + 'u', 8));
}
const { w, l, push, pending, staked, profit, roi, winPct } = summary;
const n = w + l + push;
console.log('-'.repeat(82));
console.log(`Record: ${w}-${l}${push ? `-${push}` : ''}  (${n ? (winPct * 100).toFixed(1) : '0'}% of decisions)`);
console.log(`Staked ${staked.toFixed(0)}u  |  P/L ${(profit >= 0 ? '+' : '') + profit.toFixed(2)}u  |  ROI ${staked ? (roi * 100 >= 0 ? '+' : '') + (roi * 100).toFixed(1) + '%' : '—'}`);
if (pending) console.log(`(${pending} logged play(s) still pending a final)`);
console.log('');

function pad(s, n) { return String(s).padEnd(n); }
function padL(s, n) { return String(s).padStart(n); }
function fmt(dec) { const a = dec >= 2 ? Math.round((dec - 1) * 100) : -Math.round(100 / (dec - 1)); return a > 0 ? `+${a}` : `${a}`; }
