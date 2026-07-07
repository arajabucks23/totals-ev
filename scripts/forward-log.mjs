// ============================================================================
//  FORWARD LOG  —  clean, honest, out-of-sample tracking of the FROZEN rule
// ============================================================================
//  The backtest is done. From here we only judge the strategy on games that
//  happen AFTER it was frozen. This script captures one pick per day using the
//  frozen rule, records the line/odds we would have bet, then later captures the
//  CLOSING line (for CLV) and the final (for W/L). Nothing here is ever tuned —
//  it only records. That is the whole point: no more fitting, just forward proof.
//
//  THE FROZEN RULE (do not change — changing it restarts the forward sample):
//    • side  = OVER only
//    • line  >= 8.5
//    • park  >= 0.97   (home run park factor)
//    • edge  >= 6%     (model EV at the best book)
//    • never a line the model flagged stale
//    • among everything that clears the gates, take the single highest-EV Over.
//
//  DAILY WORKFLOW (schedule these, or run by hand):
//    1) after lineups post (~1-2h pre-game):  node scripts/forward-log.mjs log
//    2) ~5 min before first pitch:            node scripts/forward-log.mjs close
//    3) after all games final (late night):   node scripts/forward-log.mjs settle
//
//  Files (append-only, never overwritten):
//    data/forward-log.jsonl   one JSON record per pick (machine)
//    data/forward-log.txt     human-readable running ledger + record/CLV summary
// ============================================================================

import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runModelJson } from '../src/runmodel.mjs';
import { normalizeTeam } from '../src/lineups_live.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const JSONL = join(ROOT, 'data', 'forward-log.jsonl');
const TXT = join(ROOT, 'data', 'forward-log.txt');
const API = 'https://statsapi.mlb.com/api/v1';

// ---- THE FROZEN RULE (constants, not tunable knobs) ------------------------
const RULE = { minLine: 8.5, minPark: 0.97, minEvPct: 6 };

const americanToImplied = (a) => (a == null ? null : (a >= 0 ? 100 / (a + 100) : -a / (-a + 100)));
const todayLocal = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dateArg = () => process.argv.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)) ?? todayLocal();

function loadLog() {
  if (!existsSync(JSONL)) return [];
  return readFileSync(JSONL, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function saveLog(rows) {
  writeFileSync(JSONL, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
async function getJSON(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'totals-ev/1.0' } });
  if (!r.ok) throw new Error(`MLB ${r.status}`); return r.json();
}

// Apply the frozen rule to a live model board and return the single chosen Over (or null).
// We scan the FULL board (not just the "playable" subset) so thin/wide-gap Overs are eligible,
// exactly as the frozen backtest counted them — but we still refuse any stale-line game.
function rulePick(model) {
  const cands = (model?.board ?? [])
    .filter((x) => x.best && x.best.side === 'Over' && !x.staleLine)
    .filter((x) => x.best.line >= RULE.minLine && (x.park ?? 0) >= RULE.minPark && (x.best.evPct ?? -99) >= RULE.minEvPct);
  cands.sort((a, b) => (b.best.evPct ?? 0) - (a.best.evPct ?? 0));
  return cands[0] ?? null;
}

function keyOf(away, home) { return `${normalizeTeam(away)}@${normalizeTeam(home)}`; }

// ---- mode: log -------------------------------------------------------------
async function doLog() {
  const date = dateArg();
  const rows = loadLog();
  if (rows.some((r) => r.date === date)) {
    console.log(`[forward-log] ${date} already logged (${rows.find((r) => r.date === date).game}). Skipping.`);
    return;
  }
  const model = runModelJson(date, null, { refreshLineups: true });
  if (!model) { console.log(`[forward-log] model run failed for ${date}; nothing logged.`); return; }
  const pick = rulePick(model);
  if (!pick) {
    const rec = { date, capturedAt: new Date().toISOString(), noPick: true };
    appendFileSync(JSONL, JSON.stringify(rec) + '\n');
    appendFileSync(TXT, `${date}  NO QUALIFYING OVER (no game cleared line>=8.5 / park>=0.97 / edge>=6%).\n`);
    console.log(`[forward-log] ${date}: no qualifying Over under the frozen rule.`);
    return;
  }
  const rec = {
    date, capturedAt: new Date().toISOString(),
    game: pick.game, away: pick.away, home: pick.home, key: keyOf(pick.away, pick.home),
    side: 'Over', openLine: pick.best.line, openOdds: pick.best.american, openBook: pick.best.book,
    openEvPct: pick.best.evPct, openMarketMain: pick.marketMain ?? null, park: pick.park,
    mean: pick.meanTotal, lineupsPosted: pick.lineupsPosted ?? null,
    closeLine: null, closeOdds: null, closeMarketMain: null, closedAt: null,
    final: null, result: null, plUnits: null, clvPts: null, settledAt: null,
  };
  appendFileSync(JSONL, JSON.stringify(rec) + '\n');
  appendFileSync(TXT, `${date}  PICK  ${rec.game}  Over ${rec.openLine} ${rec.openOdds >= 0 ? '+' : ''}${rec.openOdds} (${rec.openBook})  EV ${rec.openEvPct}%  [lineups ${rec.lineupsPosted ? 'CONFIRMED' : 'projected'}]\n`);
  console.log(`[forward-log] ${date}: logged Over ${rec.openLine} ${rec.openOdds} on ${rec.game} (EV ${rec.openEvPct}%).`);
}

// ---- mode: close  (capture the closing number for CLV) ---------------------
async function doClose() {
  const date = dateArg();
  const rows = loadLog();
  const rec = rows.find((r) => r.date === date && !r.noPick && r.closeLine == null);
  if (!rec) { console.log(`[forward-log] ${date}: nothing to close (no open, unclosed pick).`); return; }
  const model = runModelJson(date, null, { refreshOdds: true });
  const item = (model?.board ?? []).find((x) => keyOf(x.away, x.home) === rec.key);
  if (!item) { console.log(`[forward-log] ${date}: ${rec.game} not on the board at close; leaving open line as CLV baseline.`); return; }
  // Closing line = the market main total + our best Over price at that number right now.
  rec.closeMarketMain = item.marketMain ?? item.mainLine ?? null;
  rec.closeLine = item.best && item.best.side === 'Over' ? item.best.line : (item.mainLine ?? rec.openLine);
  rec.closeOdds = item.best && item.best.side === 'Over' ? item.best.american : null;
  rec.closedAt = new Date().toISOString();
  saveLog(rows);
  appendFileSync(TXT, `${date}  CLOSE ${rec.game}  mkt ${rec.openMarketMain} -> ${rec.closeMarketMain}\n`);
  console.log(`[forward-log] ${date}: closed ${rec.game} at market ${rec.closeMarketMain} (opened ${rec.openMarketMain}).`);
}

// ---- mode: settle  (grade W/L + compute CLV once final) --------------------
async function finalsFor(d) {
  const out = new Map();
  const sched = await getJSON(`${API}/schedule?sportId=1&date=${d}`);
  for (const dd of sched.dates ?? []) for (const g of dd.games ?? []) {
    if (g.status?.abstractGameState !== 'Final') continue;
    const a = g.teams?.away?.score, h = g.teams?.home?.score;
    if (a == null || h == null) continue;
    out.set(`${normalizeTeam(g.teams.away.team.name)}@${normalizeTeam(g.teams.home.team.name)}`, a + h);
  }
  return out;
}

async function doSettle() {
  const rows = loadLog();
  const pend = rows.filter((r) => !r.noPick && r.result == null);
  if (!pend.length) { console.log('[forward-log] nothing pending to settle.'); return; }
  const byDate = new Map();
  for (const r of pend) { if (!byDate.has(r.date)) byDate.set(r.date, []); byDate.get(r.date).push(r); }
  let settled = 0;
  for (const [date, recs] of byDate) {
    let finals; try { finals = await finalsFor(date); } catch (e) { console.log(`[forward-log] finals fetch failed for ${date}: ${e.message}`); continue; }
    for (const rec of recs) {
      const final = finals.get(rec.key);
      if (final == null) continue;                       // not final yet
      rec.final = final;
      const dec = rec.openOdds >= 0 ? 1 + rec.openOdds / 100 : 1 + 100 / -rec.openOdds;
      if (final === rec.openLine) { rec.result = 'PUSH'; rec.plUnits = 0; }
      else { const won = final > rec.openLine; rec.result = won ? 'WIN' : 'LOSS'; rec.plUnits = won ? +(dec - 1).toFixed(2) : -1; }
      // CLV in points: for an Over, a HIGHER closing total means our lower number was the better bet.
      const closeLine = rec.closeMarketMain ?? rec.closeLine;
      rec.clvPts = closeLine != null && rec.openLine != null ? +(closeLine - rec.openLine).toFixed(2) : null;
      rec.settledAt = new Date().toISOString();
      appendFileSync(TXT, `${date}  SETTLE ${rec.game}  Over ${rec.openLine} -> final ${final}  ${rec.result} ${rec.plUnits >= 0 ? '+' : ''}${rec.plUnits}u  CLV ${rec.clvPts == null ? '?' : (rec.clvPts >= 0 ? '+' : '') + rec.clvPts}pts\n`);
      settled++;
    }
  }
  saveLog(rows);
  summarize(rows);
  console.log(`[forward-log] settled ${settled} pick(s).`);
}

// ---- running summary (printed after settle; also `node forward-log.mjs report`)
function summarize(rows) {
  const done = rows.filter((r) => !r.noPick && r.result && r.result !== 'PUSH');
  const push = rows.filter((r) => r.result === 'PUSH').length;
  const noPick = rows.filter((r) => r.noPick).length;
  const w = done.filter((r) => r.result === 'WIN').length, l = done.filter((r) => r.result === 'LOSS').length;
  const pl = rows.reduce((s, r) => s + (r.plUnits ?? 0), 0);
  const n = w + l, roi = (w + l + push) ? pl / (w + l + push) * 100 : 0;
  const clvArr = rows.filter((r) => r.clvPts != null).map((r) => r.clvPts);
  const clvAvg = clvArr.length ? clvArr.reduce((a, b) => a + b, 0) / clvArr.length : null;
  const clvBeat = clvArr.filter((c) => c > 0).length;
  const block = [
    `\n================ FORWARD-LOG SUMMARY (frozen rule) ================`,
    `record ${w}-${l}${push ? `-${push}` : ''}  win% ${n ? (w / n * 100).toFixed(1) : '0'}%  P/L ${(pl >= 0 ? '+' : '') + pl.toFixed(2)}u  ROI ${(roi >= 0 ? '+' : '') + roi.toFixed(1)}%`,
    `CLV: avg ${clvAvg == null ? '?' : (clvAvg >= 0 ? '+' : '') + clvAvg.toFixed(2)} pts  |  beat close ${clvBeat}/${clvArr.length}  |  no-pick days ${noPick}`,
    `(break-even @ -110 is 52.4% win; positive CLV is the early signal an edge is real)`,
  ].join('\n');
  console.log(block);
  return block;
}

const mode = process.argv[2];
if (mode === 'log') await doLog();
else if (mode === 'close') await doClose();
else if (mode === 'settle') await doSettle();
else if (mode === 'report') summarize(loadLog());
else console.log('usage: node scripts/forward-log.mjs <log|close|settle|report> [YYYY-MM-DD]');
