// Backtest / calibration / CLV harness for logged first-inning predictions.
//
//   node backtest.mjs                      # report: fit pitcher k to outcomes, calibration, ROI, CLV
//   node backtest.mjs autosettle [date]    # pull real 1st-inning results from MLB Stats API and settle
//   node backtest.mjs autoclose  [date]    # snapshot current best Under as the closing line (for CLV)
//   node backtest.mjs settle <date> "Team=1" "Team=0" ...   # 1 = scored in 1st (under lost), 0 = under won
//   node backtest.mjs close  <date> "Team=-150" ...         # record closing odds (American) for CLV
//
// This is how the model stops guessing: log nightly, settle the next day, and after a few weeks
// the harness fits pitcher k to REAL outcomes (not the market) and tells you if you beat the close.

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { u05Prob } from './src/model.mjs';
import { americanToDecimal, fmtAmerican, bestUnder } from './src/devig.mjs';
import { loadOdds } from './src/odds.mjs';
import { loadPredictions, settleOutcomes, recordClosing, localDate, logParlay, loadParlays, saveParlays } from './src/store.mjs';
import { normalizeTeam } from './src/lineups_live.mjs';

const pct = (x, d = 1) => (x == null ? '—' : `${(x * 100).toFixed(d)}%`);
const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);

const __dirname = dirname(fileURLToPath(import.meta.url));
function loadEnv() {
  const p = join(__dirname, '.env');
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([\w.]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}

function parsePairs(rest) {
  return rest.map((s) => {
    const i = s.lastIndexOf('=');
    return [s.slice(0, i).trim(), s.slice(i + 1).trim()];
  }).filter(([k, v]) => k && v !== '');
}

// Run the live model for `date` and return team -> { model, evPct, offSource, conf, thin }.
// This is the exact number the model shows at the moment you call it, so if you log AFTER
// lineups post it captures the confirmed-lineup probability (--refresh-lineups forces the
// freshest posted orders). Returns null if the model can't be run (e.g. no odds cache).
function modelLegProbs(date) {
  try {
    const out = execFileSync('node', [join(__dirname, 'index.mjs'), '--json', `--date=${date}`, '--refresh-lineups'], { maxBuffer: 1 << 26 }).toString();
    const j = JSON.parse(out);
    const m = new Map();
    for (const l of [...(j.actionable || []), ...(j.details || [])]) {
      const k = normalizeTeam(l.team);
      if (!m.has(k)) m.set(k, { model: l.model ?? null, evPct: l.evPct ?? null, offSource: l.offSource ?? null, conf: l.conf ?? null, thin: !!l.thin });
    }
    return m;
  } catch { return null; }
}

const logloss = (p, y) => -(y * Math.log(Math.min(0.999, Math.max(0.001, p))) + (1 - y) * Math.log(Math.min(0.999, Math.max(0.001, 1 - p))));

function metricsAt(rows, kPitcher) {
  let ll = 0, brier = 0;
  for (const r of rows) {
    const { u05 } = u05Prob({ ...r.inputs, kTeam: r.kTeam, kPitcher });
    const y = 1 - r.scoredFirst; // 1 = under won
    ll += logloss(u05, y);
    brier += (u05 - y) ** 2;
  }
  return { ll: ll / rows.length, brier: brier / rows.length };
}

function fitKPitcher(rows) {
  let best = null;
  for (let k = 2; k <= 250; k += 1) {
    const m = metricsAt(rows, k);
    if (!best || m.ll < best.ll) best = { k, ...m };
  }
  return best;
}

function calibrationTable(rows, kPitcher) {
  const buckets = [[0, 0.6], [0.6, 0.65], [0.65, 0.7], [0.7, 0.75], [0.75, 0.8], [0.8, 1]];
  const out = [];
  for (const [lo, hi] of buckets) {
    const inB = rows.filter((r) => {
      const { u05 } = u05Prob({ ...r.inputs, kTeam: r.kTeam, kPitcher });
      return u05 >= lo && u05 < hi;
    });
    if (!inB.length) continue;
    const predicted = inB.reduce((a, r) => a + u05Prob({ ...r.inputs, kTeam: r.kTeam, kPitcher }).u05, 0) / inB.length;
    const actual = inB.reduce((a, r) => a + (1 - r.scoredFirst), 0) / inB.length;
    out.push({ range: `${(lo * 100).toFixed(0)}-${(hi * 100).toFixed(0)}%`, n: inB.length, predicted, actual });
  }
  return out;
}

function roi(rows, filter = () => true) {
  const bets = rows.filter(filter);
  if (!bets.length) return { n: 0, roi: null };
  let profit = 0;
  for (const r of bets) profit += (r.scoredFirst === 0 ? r.bestDec - 1 : -1);
  return { n: bets.length, roi: profit / bets.length };
}

function clv(rows) {
  const withClose = rows.filter((r) => r.closingDec != null);
  if (!withClose.length) return null;
  let beat = 0, sumEdge = 0;
  for (const r of withClose) {
    const impliedYou = 1 / r.bestDec;
    const impliedClose = 1 / r.closingDec;
    if (r.bestDec > r.closingDec) beat++; // you got a better (higher) price than the close
    sumEdge += impliedClose - impliedYou; // positive = your price implied a lower prob = value vs close
  }
  return { n: withClose.length, beatRate: beat / withClose.length, avgEdge: sumEdge / withClose.length };
}

// A team's half of the 1st is final once play has moved past it (so the run count can't change).
//   away bats top: done at Middle/Bottom/End of the 1st, or any later inning, or game over.
//   home bats bottom: done at End of the 1st, or any later inning, or game over.
function firstInningComplete(side, ls, detailedState) {
  if (/final|game over|completed/i.test(detailedState || '')) return true;
  const cur = ls?.currentInning ?? 0;
  if (cur > 1) return true;
  if (cur === 1) {
    const st = (ls?.inningState || '').toLowerCase();
    if (side === 'away') return st === 'middle' || st === 'bottom' || st === 'end';
    if (side === 'home') return st === 'end';
  }
  return false;
}

// Pull each team's 1st-inning runs (and whether that half is final) from the MLB Stats API.
async function fetchFirstInningResults(date) {
  const url = `https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=${date}&hydrate=linescore`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`MLB schedule ${r.status}`);
  const d = await r.json();
  const games = d.dates?.[0]?.games ?? [];
  const map = new Map();
  for (const g of games) {
    const ls = g.linescore;
    const inn1 = ls?.innings?.[0];
    const status = g.status?.detailedState || '';
    for (const side of ['away', 'home']) {
      const team = g.teams?.[side]?.team?.name;
      if (!team) continue;
      const runs = inn1?.[side]?.runs;
      map.set(normalizeTeam(team), {
        side,
        opp: g.teams?.[side === 'away' ? 'home' : 'away']?.team?.name,
        status,
        currentInning: ls?.currentInning ?? null,
        inningState: ls?.inningState ?? null,
        runs1st: runs == null ? null : runs,
        complete: firstInningComplete(side, ls, status),
      });
    }
  }
  return map;
}

async function autosettle(date) {
  const rows = loadPredictions().filter((r) => r.date === date);
  if (!rows.length) { console.error(`no logged predictions for ${date}`); return; }

  let results;
  try { results = await fetchFirstInningResults(date); }
  catch (e) { console.error(`could not fetch results from MLB Stats API: ${e.message}`); return; }

  const toSettle = [], pending = [];
  for (const r of rows) {
    const g = results.get(normalizeTeam(r.team));
    if (!g) { pending.push({ team: r.team, why: 'no game found on MLB schedule' }); continue; }
    if (!g.complete || g.runs1st == null) {
      pending.push({ team: r.team, why: `${g.status}${g.currentInning ? ` (${g.inningState} ${g.currentInning})` : ''}` });
      continue;
    }
    toSettle.push([r.team, g.runs1st >= 1 ? 1 : 0, g.runs1st]);
  }

  if (toSettle.length) {
    settleOutcomes(date, toSettle.map(([t, v]) => [t, v]));
    console.log(`\nauto-settled ${toSettle.length} leg(s) for ${date} from MLB Stats API:`);
    for (const [team, val, runs] of toSettle) {
      console.log(`  ${pad(team, 22)} 1st-inn runs=${runs}  ->  ${val === 1 ? 'U0.5 LOST' : 'U0.5 WON'}`);
    }
  } else {
    console.log(`\nnothing newly settable for ${date} (no 1st innings final yet).`);
  }
  if (pending.length) {
    console.log(`\nstill pending (1st inning not final):`);
    for (const p of pending) console.log(`  ${pad(p.team, 22)} ${p.why}`);
  }

  // Also settle any parlay tickets logged for this date, from the same results.
  settleParlays(date, results);
}

// Grade parlay tickets for a date against the fetched 1st-inning results. A leg wins
// if that team did NOT score in the 1st; the ticket wins only if EVERY leg wins.
function settleParlays(date, results) {
  const parlays = loadParlays();
  const todays = parlays.filter((p) => p.date === date && p.result == null);
  if (!todays.length) return;

  const settled = [];
  for (const p of todays) {
    const legResults = [];
    let allComplete = true, anyLost = false;
    for (const team of p.legs) {
      const g = results.get(normalizeTeam(team));
      if (!g || !g.complete || g.runs1st == null) { allComplete = false; legResults.push({ team, runs1st: g?.runs1st ?? null, won: null }); continue; }
      const won = g.runs1st < 1;
      if (!won) anyLost = true;
      legResults.push({ team, runs1st: g.runs1st, won });
    }
    // We can grade a LOSS as soon as one leg loses, even if others are pending.
    if (!allComplete && !anyLost) continue;
    p.result = anyLost ? 'lost' : 'won';
    p.legResults = legResults;
    p.plUnits = p.result === 'won' ? (p.priceDec - 1) * p.stake : -p.stake;
    settled.push(p);
  }
  if (settled.length) {
    saveParlays(parlays);
    console.log(`\nsettled ${settled.length} parlay ticket(s) for ${date}:`);
    for (const p of settled) {
      console.log(`  ${pad(p.legs.join(' + '), 44)} ${p.result === 'won' ? 'WON ' : 'LOST'}  ${(p.plUnits >= 0 ? '+' : '') + p.plUnits.toFixed(2)}u`);
    }
  }
}

// Snapshot the current best Under price per logged leg as its CLOSING line (for CLV). Run this at
// game time for a true close; run after games and the feed serves the last/frozen line.
async function autoclose(date) {
  loadEnv();
  const key = process.env.RAPIDODDS_KEY;
  if (!key) { console.error('Missing RAPIDODDS_KEY (.env) — needed to fetch closing odds.'); return; }
  const rows = loadPredictions().filter((r) => r.date === date);
  if (!rows.length) { console.error(`no logged predictions for ${date}`); return; }

  let teams;
  // Reuse the shared odds cache (the 12:05/18:05/21:05 autoclose runs fire ~5 min after a log run,
  // so they pay 0 credits). Pass --refresh-odds for a guaranteed-fresh closing snapshot.
  try { teams = await loadOdds(key, { force: process.argv.includes('--refresh-odds') }); }
  catch (e) { console.error(`could not fetch closing odds: ${e.message}`); return; }

  const priceByTeam = new Map();
  for (const rec of teams.values()) {
    const best = bestUnder(rec.books);
    if (best) priceByTeam.set(normalizeTeam(rec.team), best.dec);
  }
  const pairs = [], missing = [];
  for (const r of rows) {
    const dec = priceByTeam.get(normalizeTeam(r.team));
    if (dec) pairs.push([r.team, dec]); else missing.push(r.team);
  }
  if (pairs.length) {
    recordClosing(date, pairs);
    console.log(`\nrecorded ${pairs.length} closing line(s) for ${date} (best Under across books):`);
    for (const [t, d] of pairs) console.log(`  ${pad(t, 22)} ${fmtAmerican(d)} (dec ${d.toFixed(3)})`);
  } else {
    console.log(`\nno matching closing lines found for ${date}.`);
  }
  if (missing.length) console.log(`  (no current line for: ${missing.join(', ')})`);
}

function report() {
  const all = loadPredictions();
  const settled = all.filter((r) => (r.scoredFirst === 0 || r.scoredFirst === 1) && r.inputs && r.inputs.pitcherStarts > 0);
  const unsettled = all.filter((r) => r.scoredFirst == null);

  console.log('\n=== FIRST-INNING MODEL BACKTEST ===');
  console.log(`logged: ${all.length}   settled (usable): ${settled.length}   unsettled: ${unsettled.length}`);

  // Scoreboard of every settled leg — useful read even at a tiny sample (record / P&L / model vs reality).
  const settledAll = all.filter((r) => r.scoredFirst === 0 || r.scoredFirst === 1)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.team.localeCompare(b.team)));
  if (settledAll.length) {
    const anyClose = settledAll.some((r) => r.closingDec != null);
    console.log('\nsettled legs (U0.5 = team did NOT score in the 1st):');
    console.log(pad('  date', 13) + pad('team', 22) + padL('model', 8) + padL('result', 9) + padL('P/L(u)', 9) + (anyClose ? padL('P/L@close', 11) : ''));
    let won = 0, units = 0, brier = 0, sumModel = 0, unitsClose = 0, nClose = 0;
    for (const r of settledAll) {
      const win = r.scoredFirst === 0;
      const pl = win ? r.bestDec - 1 : -1;
      won += win ? 1 : 0; units += pl; sumModel += r.model;
      brier += (r.model - (win ? 1 : 0)) ** 2;
      let clStr = '';
      if (r.closingDec != null) { const plc = win ? r.closingDec - 1 : -1; unitsClose += plc; nClose++; clStr = padL((plc >= 0 ? '+' : '') + plc.toFixed(2), 11); }
      console.log(pad('  ' + r.date, 13) + pad(r.team, 22) + padL(pct(r.model), 8) +
        padL(win ? 'WON' : 'LOST', 9) + padL((pl >= 0 ? '+' : '') + pl.toFixed(2), 9) + clStr);
    }
    const n = settledAll.length;
    console.log(`  -> record ${won}-${n - won} (${pct(won / n)})   flat-1u @ your price ${(units >= 0 ? '+' : '') + units.toFixed(2)}u (ROI ${pct(units / n)})`);
    if (anyClose) {
      const wc = settledAll.filter((r) => r.closingDec != null);
      let beat = 0, sumEdge = 0;
      for (const r of wc) { if (r.bestDec > r.closingDec) beat++; sumEdge += (1 / r.closingDec) - (1 / r.bestDec); }
      console.log(`     flat-1u @ CLOSE ${(unitsClose >= 0 ? '+' : '') + unitsClose.toFixed(2)}u over ${nClose} priced (ROI ${pct(unitsClose / nClose)})`);
      console.log(`     CLV: your logged price beat the close ${pct(beat / wc.length)} of the time (n=${wc.length}), avg ${(sumEdge / wc.length * 100).toFixed(2)} pts vs close`);
    }
    console.log(`     avg model said ${pct(sumModel / n)} would stay scoreless; ${pct(won / n)} actually did   Brier ${(brier / n).toFixed(3)}`);
    if (n < 20) console.log('     (tiny sample — directional only, not yet enough to trust)');
  }

  if (settled.length < 20) {
    console.log('\nNot enough settled results yet to calibrate (need ~20+, ideally 100+).');
    console.log('Daily loop:  run `node index.mjs` at night  ->  next day `node backtest.mjs settle <date> "Team=0|1" ...`');
    if (unsettled.length) {
      const dates = [...new Set(unsettled.map((r) => r.date))].sort();
      console.log(`\nUnsettled dates awaiting outcomes: ${dates.join(', ')}`);
      const d = dates[0];
      const ex = unsettled.filter((r) => r.date === d).slice(0, 3).map((r) => `"${r.team}=0"`).join(' ');
      console.log(`e.g.  node backtest.mjs settle ${d} ${ex}`);
    }
    console.log('');
    parlayReport();
    return;
  }

  const defaultKp = settled[settled.length - 1].kPitcher ?? 60;
  const cur = metricsAt(settled, defaultKp);
  const best = fitKPitcher(settled);
  const leagueLL = metricsAt(settled.map((r) => ({ ...r, inputs: { ...r.inputs, pitcherStarts: 0, teamGames: 0 } })), 1).ll;

  console.log(`\nlog-loss  league-only ${leagueLL.toFixed(4)}  |  current kP=${defaultKp} ${cur.ll.toFixed(4)}  |  best-fit kP=${best.k} ${best.ll.toFixed(4)}`);
  console.log(`Brier     current ${cur.brier.toFixed(4)}  |  best-fit ${best.brier.toFixed(4)}`);
  const impr = leagueLL - best.ll;
  if (impr <= 0) console.log('=> the SP signal does NOT beat league-only here; first innings look ~random at this sample.');
  else if (impr < 0.005) console.log(`=> SP signal helps only marginally (\u0394log-loss ${impr.toFixed(4)}); k is weakly identified at n=${settled.length} \u2014 keep collecting before trusting kPitcher\u2248${best.k}.`);
  else console.log(`=> the SP first-inning signal clearly helps. Suggested kPitcher \u2248 ${best.k} (set with --kp).`);

  console.log('\ncalibration (best-fit kP):');
  console.log(pad('  model U0.5', 14) + padL('n', 5) + padL('predicted', 11) + padL('actual', 9));
  for (const b of calibrationTable(settled, best.k)) {
    console.log(pad('  ' + b.range, 14) + padL(b.n, 5) + padL(pct(b.predicted), 11) + padL(pct(b.actual), 9));
  }

  const all_ = roi(settled);
  const pos = roi(settled, (r) => r.evPct > 0);
  console.log(`\nrealized ROI (flat 1u, best price):  all rated unders ${pct(all_.roi)} (n=${all_.n})  |  model EV>0 only ${pct(pos.roi)} (n=${pos.n})`);

  const c = clv(settled);
  if (c) console.log(`CLV: beat the close ${pct(c.beatRate)} of the time (n=${c.n}), avg ${(c.avgEdge * 100).toFixed(2)} pts vs closing implied.`);
  else console.log('CLV: no closing odds recorded yet (use `node backtest.mjs close <date> "Team=-150" ...`).');
  console.log('');

  parlayReport();
}

// Scoreboard for the parlay ledger (the multi-leg tickets you actually bet).
function parlayReport() {
  const all = loadParlays();
  if (!all.length) return;
  const settled = all.filter((p) => p.result === 'won' || p.result === 'lost')
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id.localeCompare(b.id)));
  const pending = all.filter((p) => p.result == null);

  console.log('=== PARLAY LEDGER ===');
  console.log(`logged: ${all.length}   settled: ${settled.length}   pending: ${pending.length}`);
  if (settled.length) {
    console.log(pad('  date', 13) + pad('legs', 46) + padL('price', 8) + padL('result', 9) + padL('P/L(u)', 9));
    let won = 0, units = 0;
    for (const p of settled) {
      won += p.result === 'won' ? 1 : 0;
      units += p.plUnits ?? 0;
      console.log(pad('  ' + p.date, 13) + pad(p.legs.join(' + '), 46) + padL(fmtAmerican(p.priceDec), 8) +
        padL(p.result.toUpperCase(), 9) + padL(((p.plUnits ?? 0) >= 0 ? '+' : '') + (p.plUnits ?? 0).toFixed(2), 9));
    }
    const n = settled.length;
    const totalStake = settled.reduce((a, p) => a + (p.stake ?? 1), 0);
    console.log(`  -> record ${won}-${n - won} (${pct(won / n)})   ${(units >= 0 ? '+' : '') + units.toFixed(2)}u on ${totalStake.toFixed(0)}u staked (ROI ${pct(units / totalStake)})`);
  }
  if (pending.length) for (const p of pending) console.log(`  pending: ${p.date}  ${p.legs.join(' + ')}`);
  console.log('');
}

async function main() {
  const [, , cmd, date, ...rest] = process.argv;
  if (cmd === 'autosettle' || cmd === 'results') {
    await autosettle(date || localDate());
    report();
  } else if (cmd === 'autoclose' || cmd === 'closenow') {
    await autoclose(date || localDate());
    report();
  } else if (cmd === 'settle') {
    if (!date) return console.error('usage: node backtest.mjs settle <date> "Team=1" "Team=0" ...');
    const pairs = parsePairs(rest).map(([k, v]) => [k, Number(v) ? 1 : 0]);
    const res = settleOutcomes(date, pairs);
    for (const r of res) console.log(`settled ${r.name} -> scoredFirst=${r.val}  (${r.n} row${r.n === 1 ? '' : 's'})`);
  } else if (cmd === 'close') {
    if (!date) return console.error('usage: node backtest.mjs close <date> "Team=-150" ...');
    const pairs = parsePairs(rest).map(([k, v]) => [k, americanToDecimal(Number(v))]);
    const res = recordClosing(date, pairs);
    for (const r of res) console.log(`closing ${r.name} -> ${r.dec.toFixed(3)}  (${r.n} row${r.n === 1 ? '' : 's'})`);
  } else if (cmd === 'parlay') {
    // Log a parlay ticket you bet, then (if the slate is final) grade it right away.
    //   node backtest.mjs parlay <date> "Team A,Team B" <americanPrice> [--stake=1] [--ev=14.4] [--model=63.2] [--book=DK] [--note="afternoon board"]
    if (!date || rest.length < 2) {
      return console.error('usage: node backtest.mjs parlay <date> "Team A,Team B" <americanPrice> [--stake=1] [--ev=14.4] [--model=63.2] [--book=NAME] [--note="..."]');
    }
    const flag = (f) => { const a = rest.find((s) => s.startsWith(f)); return a ? a.slice(f.length) : null; };
    const legs = rest[0].split(',').map((s) => s.trim()).filter(Boolean);
    const american = Number(rest[1]);
    if (legs.length < 2 || !Number.isFinite(american)) {
      return console.error('need at least 2 comma-separated teams and an American price, e.g. parlay 2026-06-30 "Seattle Mariners,Toronto Blue Jays" -125');
    }
    const priceDec = americanToDecimal(american);
    const stake = Number(flag('--stake=')) || 1;
    let evPct = flag('--ev=') != null ? Number(flag('--ev=')) : null;
    let model = flag('--model=') != null ? Number(flag('--model=')) / 100 : null;
    const book = flag('--book=');
    const note = flag('--note=');
    // Auto-capture the POST-LINEUP model EV at log time, unless you pass --ev/--model yourself.
    // This runs the live model NOW, so logging right after you place the parlay (once lineups
    // are posted) records the exact confirmed-lineup probability and EV at your actual price.
    if (evPct == null || model == null) {
      const probs = modelLegProbs(date);
      if (!probs) {
        console.log('(could not run the model to auto-capture EV — logging without it; pass --ev/--model to set manually)');
      } else {
        const picks = legs.map((nm) => ({ nm, p: probs.get(normalizeTeam(nm)) }));
        const missing = picks.filter((x) => !x.p || x.p.model == null).map((x) => x.nm);
        if (missing.length) {
          console.log(`(no live model number for ${missing.join(', ')} — logging without auto-EV; pass --ev/--model to set manually)`);
        } else {
          const combined = picks.reduce((acc, x) => acc * x.p.model, 1); // legs treated as independent
          if (model == null) model = combined;
          if (evPct == null) evPct = (priceDec * combined - 1) * 100; // EV at YOUR actual parlay price
          console.log(`captured post-lineup model:  parlay ${(combined * 100).toFixed(1)}%   EV ${evPct >= 0 ? '+' : ''}${evPct.toFixed(1)}%  @ ${fmtAmerican(priceDec)}`);
          for (const x of picks) console.log(`   ${pad(x.nm, 22)} model ${(x.p.model * 100).toFixed(1)}%  ${x.p.offSource || '?'}${x.p.thin ? '/thin' : ''}`);
          const provisional = picks.filter((x) => x.p.offSource !== 'live' || x.p.thin);
          if (provisional.length) console.log(`   ! not-yet-confirmed legs: ${provisional.map((x) => x.nm).join(', ')} — EV may still move when lineups post`);
        }
      }
    }
    const r = logParlay(date, { legs, priceDec, stake, model, evPct, book, note });
    console.log(`${r.added ? 'added' : 'updated'} parlay  ${legs.join(' + ')}  @ ${fmtAmerican(priceDec)} (dec ${priceDec.toFixed(3)}), ${stake}u  [ledger total ${r.total}]`);
    // Try to grade it immediately from the MLB API (no-op if the 1st innings aren't final yet).
    try { settleParlays(date, await fetchFirstInningResults(date)); }
    catch (e) { console.log(`(couldn't auto-grade yet: ${e.message} — it'll settle on the next autosettle run)`); }
    report();
  } else {
    report();
  }
}

main();
