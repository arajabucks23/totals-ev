// ============================================================================
//  FULL-GAME TOTALS — EV MODEL (orchestration)
// ============================================================================
//  Pulls live full-game Over/Under prices (RapidOddsAPI `alternate_total_runs`),
//  runs the Monte-Carlo game simulator for each matchup (lineups + starters from
//  the MLB Stats API, real bullpen lines, park factor, game-time temperature),
//  and evaluates EV on every offered line — reporting the best +EV side/line per
//  game. Plays are logged to data/totals-predictions.jsonl for forward CLV.
//
//  Usage:
//    node index.mjs                     # today's slate
//    node index.mjs --date=2026-07-04   # a specific slate
//    node index.mjs --json              # machine-readable (bot/watcher)
//    node index.mjs --refresh-odds      # force a live odds pull (spends a credit)
//    node index.mjs --no-log            # don't append to the CLV ledger
// ============================================================================

import { readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { loadOdds } from './src/odds.mjs';
import { consensusNoVig, bestUnder, bestOver, fmtAmerican } from './src/devig.mjs';
import { simulateTotals, overUnderCal, DEFAULT_SIMS } from './src/gamesim.mjs';
import {
  fetchLiveLineups, liveLineupFor, projLineupFor, livePitcherFor, liveMatchupFor, normalizeTeam,
} from './src/lineups_live.mjs';
import { loadBullpens, penFor } from './src/bullpen.mjs';
import { parkFactorFor } from './src/parkfactors.mjs';
import { loadWeather, weatherFeatures } from './src/weather.mjs';
import { localDate } from './src/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LEDGER = join(__dirname, 'data', 'totals-predictions.jsonl');       // +EV plays I would bet
const BOARD_LEDGER = join(__dirname, 'data', 'totals-board.jsonl');       // full slate (every game's pick + EV)

// If the model's projected total disagrees with the market's main total by more than this, the
// "edge" is a central-tendency disagreement (a season-line model overruling a sharp market that
// prices recent form / exact matchup / weather) — almost always the model's blind spot, not value.
// We still show the game, but keep it out of playable picks.
const MAX_MODEL_MARKET_GAP = 1.25;
// Only bet at books you actually have. The line, best price, and no-vig fair are all taken from
// these books, so the EV reflects a bet you can really place (not a sharp/low-vig book you can't).
const MY_BOOKS = new Set(['fanduel', 'draftkings']);
// Minimum edge (model prob - market fair prob) to flag a play, on top of positive EV.
const MIN_EDGE = 0.03;
// A starter whose season opponent line is a small sample gets shrunk almost all the way to league
// (see effectiveOppLine's K_P_* priors), so the model's number for that game is really "league
// pitcher" while the sharp market has priced the actual arm. That gap is a blind spot, not an edge.
// Below this many season batters faced we still show the game but keep it OUT of playable picks.
const THIN_BF = 200;

function loadEnv() {
  const p = join(__dirname, '.env');
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([\w.]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}

const pct = (x, d = 1) => (x == null ? '  —  ' : `${(x * 100).toFixed(d)}%`);
const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);
const r = (x, d = 3) => (x == null ? null : Number(x.toFixed(d)));

// Distribution summary from the sim histogram (SD + a few percentiles), for the detailed read.
function distStats(sim) {
  const entries = [...sim.hist.entries()].sort((a, b) => a[0] - b[0]);
  const n = sim.n || entries.reduce((s, [, c]) => s + c, 0) || 1;
  let m2 = 0;
  for (const [t, c] of entries) m2 += c * (t - sim.mean) ** 2;
  const pct = (q) => { let cum = 0; const tgt = q * n; for (const [t, c] of entries) { cum += c; if (cum >= tgt) return t; } return entries.length ? entries[entries.length - 1][0] : null; };
  return { sd: Math.sqrt(m2 / n), p10: pct(0.10), p50: pct(0.50), p90: pct(0.90) };
}
const spLine = (p) => (p && p.oppOBP != null && p.oppSLG != null)
  ? { throws: p.throws || 'R', obpAllowed: p.oppOBP, slgAllowed: p.oppSLG, bf: p.bf || 350 }
  : null;

// Resolve everything the simulator needs for one odds game, from the live schedule.
function resolveGame(og, live, bullpens) {
  const { away, home } = og;
  const awayLineup = liveLineupFor(live, away) || projLineupFor(live, away);
  const homeLineup = liveLineupFor(live, home) || projLineupFor(live, home);
  const homeSP = spLine(livePitcherFor(live, liveMatchupFor(live, away)?.oppSP));  // home's own starter
  const awaySP = spLine(livePitcherFor(live, liveMatchupFor(live, home)?.oppSP));  // away's own starter
  const gameTime = liveMatchupFor(live, home)?.gameTime ?? null;
  const spNames = { away: liveMatchupFor(live, home)?.oppSP ?? null, home: liveMatchupFor(live, away)?.oppSP ?? null };
  const minBf = Math.min(awaySP?.bf ?? 0, homeSP?.bf ?? 0);
  return {
    away, home, gameTime, spNames,
    awayLineup, homeLineup, awaySP, homeSP,
    awayPen: penFor(bullpens, away), homePen: penFor(bullpens, home),
    park: parkFactorFor(home),
    lineupsPosted: !!(liveLineupFor(live, away) && liveLineupFor(live, home)),
    thin: minBf < THIN_BF, minBf,
  };
}

// Evaluate EV on every offered line for one game. Returns { mean, mainLine, atMain, best, offers }.
function evaluateGame(sim, gameBooks) {
  // Union of offered points, and per-point book prices.
  const points = new Set();
  for (const perPoint of Object.values(gameBooks)) for (const pt of Object.keys(perPoint)) points.add(Number(pt));

  const offers = [];
  for (const point of [...points].sort((a, b) => a - b)) {
    const booksAt = {};
    for (const [bk, perPoint] of Object.entries(gameBooks)) {
      if (!MY_BOOKS.has(bk.toLowerCase())) continue;   // price/line/fair from my books only
      const o = perPoint[point];
      if (o && (o.over || o.under)) booksAt[bk] = { over: o.over, under: o.under };
    }
    const { over: modelOver, under: modelUnder, push } = overUnderCal(sim, point); // P(over) calibrated
    const cn = consensusNoVig(booksAt);                            // no-vig consensus across MY books
    const fairUnder = cn?.fair ?? null;                            // market no-vig P(under)
    const nBooks = cn?.nBooks ?? 0;                                // how many of MY books quote this point
    const bU = bestUnder(booksAt), bO = bestOver(booksAt);
    const evUnder = bU ? bU.dec * modelUnder - (1 - push) : null;
    const evOver = bO ? bO.dec * modelOver - (1 - push) : null;
    offers.push({ point, modelOver, modelUnder, push, fairUnder, nBooks, bU, bO, evUnder, evOver });
  }

  // MAIN LINE — two steps, because neither "closest to 50%" nor a single book-set is robust alone:
  //
  // STEP 1 — find the TRUE market main total: the point quoted (two-way) by the MOST books across the
  // WHOLE market, tie-broken by no-vig fair closest to 0.5. Broad consensus is what actually identifies
  // the featured number and immunises us from a book's thin alternate — e.g. FanDuel/DraftKings each
  // posting an extra 8 next to the field's 9. Nine of nine books at 9 ⇒ the market main is 9, even
  // though the 8 alternate happens to be priced nearer to 50/50.
  let marketMain = null, mBestN = -1, mBestBal = Infinity;
  for (const point of points) {
    const at = {};
    for (const [bk, perPoint] of Object.entries(gameBooks)) {
      const o = perPoint[point];
      if (o && o.over && o.under) at[bk] = { over: o.over, under: o.under };
    }
    const cn = consensusNoVig(at);
    if (!cn) continue;
    const bal = Math.abs(cn.fair - 0.5);
    if (cn.nBooks > mBestN || (cn.nBooks === mBestN && bal < mBestBal)) { mBestN = cn.nBooks; mBestBal = bal; marketMain = point; }
  }

  // STEP 2 — pick the line I actually bet: the market main if my books quote it (Padres → 9), else the
  // nearest point my books DO quote (Rays → field drifts to 10.5 but FanDuel/DraftKings sit on 10, so
  // I bet 10). This keeps me on the real main total yet never kills a play just because my books are a
  // half-point off the offshore field.
  let mainLine = marketMain;
  let atMain = offers.find((o) => o.point === marketMain && o.nBooks > 0) ?? null;
  let staleLine = false;
  if (!atMain) {
    let bestDist = Infinity, bestBal = Infinity, cand = null;
    for (const o of offers) {
      if (o.nBooks === 0 || o.fairUnder == null) continue;
      const dist = Math.abs(o.point - marketMain);
      const bal = Math.abs(o.fairUnder - 0.5);
      if (dist < bestDist || (dist === bestDist && bal < bestBal)) { bestDist = dist; bestBal = bal; cand = o; }
    }
    // Accept a nearest-line fallback ONLY within a half-point of the true market main. My books being a
    // full run off the market (e.g. the feed stuck at 9.5 while every book sits on 10.5) is a stale/outlier
    // tick, not a real line — betting it surfaces a phantom edge on a number that doesn't exist. In that
    // case skip the game (leave atMain null → no play) and flag it so the board shows why.
    if (cand && bestDist <= 0.5) { atMain = cand; mainLine = cand.point; }
    else if (cand) { staleLine = true; mainLine = cand.point; }
  }

  // Best +EV play — MAIN LINE ONLY (no alternates). We only bet the balanced total the market
  // actually centers on; the model's value must come from that line's price, not from cherry-picking
  // a generous alternate out on the tail (where both the book's price and the sim are least reliable).
  let best = null;
  if (atMain) {
    const o = atMain;
    const cands = [];
    if (o.evUnder != null) cands.push({ side: 'Under', point: o.point, dec: o.bU.dec, book: o.bU.book, ev: o.evUnder, model: o.modelUnder, fairUnder: o.fairUnder });
    if (o.evOver != null) cands.push({ side: 'Over', point: o.point, dec: o.bO.dec, book: o.bO.book, ev: o.evOver, model: o.modelOver, fairUnder: o.fairUnder });
    for (const c of cands) {
      c.edge = c.fairUnder == null ? null : (c.side === 'Under' ? c.model - c.fairUnder : c.model - (1 - c.fairUnder));
      if (!best || c.ev > best.ev) best = c;
    }
  }
  return { mean: sim.mean, mainLine, marketMain, staleLine, atMain, best, offers };
}

function logRows(file, date, plays) {
  if (!plays.length) return 0;
  mkdirSync(dirname(file), { recursive: true });
  const ts = new Date().toISOString();
  let n = 0;
  for (const p of plays) {
    appendFileSync(file, JSON.stringify({ date, ts, ...p }) + '\n');
    n++;
  }
  return n;
}

async function main() {
  loadEnv();
  const KEY = process.env.ODDS_API_KEY;
  if (!KEY) { console.error('Missing ODDS_API_KEY (the-odds-api.com key; put it in .env). See .env.example.'); process.exit(1); }

  const oddsTtlArg = process.argv.find((a) => a.startsWith('--odds-ttl='));
  const oddsTtl = oddsTtlArg ? Number(oddsTtlArg.slice('--odds-ttl='.length)) : undefined;
  const odds = await loadOdds(KEY, { force: process.argv.includes('--refresh-odds'), ttlMin: oddsTtl });
  const dateArg = process.argv.find((a) => a.startsWith('--date='))?.slice('--date='.length) || null;
  const today = dateArg || localDate();
  const live = await fetchLiveLineups(today, { force: process.argv.includes('--refresh-lineups') });
  const bullpens = await loadBullpens(Number(String(today).slice(0, 4)));
  const sims = Number(process.argv.find((a) => a.startsWith('--sims='))?.slice(7)) || DEFAULT_SIMS;

  // Resolve + simulate each odds game.
  const rows = [];
  const resolved = [];
  for (const og of odds.values()) {
    const g = resolveGame(og, live, bullpens);
    if (!g.awaySP || !g.homeSP) continue;   // no starter signal -> skip (market knows more than us)
    resolved.push({ og, g });
  }

  // Game-time temperature (validated ~2%/10F run term). Best-effort; skipped gracefully on failure.
  const tempByHome = new Map();
  const windByHome = new Map();   // out-to-CF carry component (mph); null = dome/retract/unknown -> neutral
  try {
    const wx = await loadWeather(resolved.map(({ g }) => ({ home: g.home, gameTime: g.gameTime })), today);
    for (const { g } of resolved) {
      const f = weatherFeatures(wx.get(g.home));
      tempByHome.set(g.home, f ? (f.dome === 1 ? 72 : f.tempF) : null);
      windByHome.set(g.home, f && f.dome !== 1 && f.roofRetract !== 1 ? (f.windOutMph ?? null) : null);
    }
  } catch { /* no weather -> sim uses neutral run environment */ }

  const nowMs = Date.now();
  let startedExcluded = 0;
  for (const { og, g } of resolved) {
    // Drop games already underway (stale in-play lines would read as phantom edges).
    if (g.gameTime && Number.isFinite(Date.parse(g.gameTime)) && Date.parse(g.gameTime) <= nowMs) { startedExcluded++; continue; }

    const sim = simulateTotals({
      awayLineup: g.awayLineup, homeLineup: g.homeLineup,
      awaySP: g.awaySP, homeSP: g.homeSP, awayPen: g.awayPen, homePen: g.homePen,
      park: g.park, tempF: tempByHome.get(g.home) ?? null, windOut: windByHome.get(g.home) ?? null, sims,
      seed: 0x51ab ^ [...`${og.away}|${og.home}|${today}`].reduce((h, c) => (Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0), 2166136261),
    });
    const evalr = evaluateGame(sim, og.books);
    rows.push({ og, g, sim, ...evalr, tempF: tempByHome.get(g.home) ?? null, windOut: windByHome.get(g.home) ?? null });
  }

  // Flag games where the model's total disagrees with the market's main total by too much.
  for (const x of rows) x.gap = x.mainLine != null ? Math.abs(x.mean - x.mainLine) : null;

  // Playable = positive EV AND enough edge AND not a thin-SP blind spot AND model≈market on the total.
  const playable = rows
    .filter((x) => x.best && x.best.ev > 0 && x.best.edge != null && x.best.edge >= MIN_EDGE
      && !x.g.thin && x.gap != null && x.gap <= MAX_MODEL_MARKET_GAP)
    .sort((a, b) => b.best.ev - a.best.ev);

  // Board display order: real plays (clear every guard) first, then everything else by EV. A game the
  // model WON'T bet — thin SP, a big model/market gap, or a stale/outlier line — must never headline the
  // board above an actual pick, or a high-EV-but-excluded game (e.g. a 1.6-run gap) reads as "the pick".
  const playableSet = new Set(playable);
  const boardOrder = [...rows].sort((a, b) =>
    (Number(playableSet.has(b)) - Number(playableSet.has(a))) || (b.best?.ev ?? -9) - (a.best?.ev ?? -9));

  if (process.argv.includes('--json')) {
    const bt = (b) => (b ? { name: b.name, bats: b.bats, obp: r(b.obp, 3), slg: r(b.slg, 3), pa: b.pa ?? null } : null);
    const spj = (name, s) => ({ name: name ?? null, throws: s?.throws ?? null, oppOBP: r(s?.obpAllowed, 3), oppSLG: r(s?.slgAllowed, 3), bf: s?.bf ?? null });
    const penj = (p) => ({ oppOBP: r(p?.obpAllowed, 3), oppSLG: r(p?.slgAllowed, 3), bf: p?.bf ?? null });
    const gj = (x) => {
      const d = distStats(x.sim);
      return {
        game: `${x.og.away} @ ${x.og.home}`, away: x.og.away, home: x.og.home, gameTime: x.g.gameTime,
        awaySP: x.g.spNames.away, homeSP: x.g.spNames.home,
        meanTotal: r(x.mean, 2), mainLine: x.mainLine, marketMain: x.marketMain ?? null, staleLine: x.staleLine ?? false, park: r(x.g.park, 3), tempF: x.tempF, windOut: x.windOut != null ? r(x.windOut, 1) : null,
        lineupsPosted: x.g.lineupsPosted, thin: x.g.thin, minSpBf: x.g.minBf, gap: r(x.gap, 2),
        modelUnderMain: x.atMain ? r(x.atMain.modelUnder, 4) : null,
        modelOverMain: x.atMain ? r(x.atMain.modelOver, 4) : null,
        marketFairUnderMain: x.atMain ? r(x.atMain.fairUnder, 4) : null,
        best: x.best ? { side: x.best.side, line: x.best.point, american: fmtAmerican(x.best.dec), dec: r(x.best.dec), book: x.best.book, model: r(x.best.model, 4), edgePts: x.best.edge == null ? null : r(x.best.edge * 100, 1), evPct: r(x.best.ev * 100, 1) } : null,
        dist: { sd: r(d.sd, 2), p10: d.p10, p50: d.p50, p90: d.p90 },
        detail: {
          lineups: { away: (x.g.awayLineup ?? []).map(bt), home: (x.g.homeLineup ?? []).map(bt) },
          sp: { away: spj(x.g.spNames.away, x.g.awaySP), home: spj(x.g.spNames.home, x.g.homeSP) },
          pen: { away: penj(x.g.awayPen), home: penj(x.g.homePen) },
        },
      };
    };
    process.stdout.write(JSON.stringify({
      date: today, generatedAt: new Date().toISOString(),
      games: rows.length, startedExcluded,
      board: boardOrder.map(gj),
      plusEV: playable.map(gj),
    }));
    return;
  }

  console.log('\n=== FULL-GAME TOTALS — EV MODEL ===');
  console.log(`Slate: ${today}${dateArg ? '  (probables from live schedule)' : ''}`);
  if (startedExcluded) console.log(`Excluded ${startedExcluded} game(s) already underway (stale in-play line).`);
  console.log('Model = Monte-Carlo game sim (lineups + starters + real bullpen + park + temperature). EV = best price × model prob − 1.');
  console.log(`Sims/game: ${sims}.  MAIN LINE only, priced at ${[...MY_BOOKS].join('/')}; need ≥${(MIN_EDGE * 100).toFixed(0)}pt edge and model within ${MAX_MODEL_MARKET_GAP} of the market total.\n`);

  console.log(pad('MATCHUP', 34) + padL('proj', 6) + padL('line', 6) + padL('mdlU', 7) + padL('mktU', 7) + '   ' + pad('BEST PLAY', 22) + padL('edge', 7) + padL('EV', 8));
  console.log('-'.repeat(113));
  for (const x of boardOrder) {
    const bp = x.best ? `${x.best.side} ${x.best.point} ${fmtAmerican(x.best.dec)} [${x.best.book}]` : '—';
    console.log(
      pad(`${x.og.away} @ ${x.og.home}`, 34) +
      padL(x.mean.toFixed(2), 6) + padL(x.mainLine ?? '—', 6) +
      padL(x.atMain ? pct(x.atMain.modelUnder) : '—', 7) + padL(x.atMain ? pct(x.atMain.fairUnder) : '—', 7) + '   ' +
      pad(bp, 22) +
      padL(x.best?.edge == null ? '—' : (x.best.edge >= 0 ? '+' : '') + (x.best.edge * 100).toFixed(1), 7) +
      padL(x.best ? (x.best.ev >= 0 ? '+' : '') + (x.best.ev * 100).toFixed(1) + '%' : '—', 8) +
      (x.g.thin ? `  ~thin SP (bf ${x.g.minBf})` : '') +
      (x.gap != null && x.gap > MAX_MODEL_MARKET_GAP ? `  ~gap ${x.gap.toFixed(1)}` : '') +
      (x.staleLine ? `  ~STALE LINE (my books ${x.mainLine} vs market ${x.marketMain}) — skipped` : ''),
    );
  }

  if (playable.length) {
    console.log('\n--- PLAYABLE (+EV, edge ≥ ' + (MIN_EDGE * 100).toFixed(0) + 'pts) ---');
    for (const x of playable) {
      console.log(`  ${x.og.away} @ ${x.og.home}:  ${x.best.side} ${x.best.point} ${fmtAmerican(x.best.dec)} [${x.best.book}]  ` +
        `model ${pct(x.best.model)} vs market ${pct(x.best.side === 'Under' ? x.best.fairUnder : 1 - x.best.fairUnder)}  edge +${(x.best.edge * 100).toFixed(1)}pts  EV +${(x.best.ev * 100).toFixed(1)}%`);
    }
  } else {
    console.log('\n--- PLAYABLE --- none clear the edge threshold (totals markets are sharp; this is normal).');
  }

  if (!process.argv.includes('--no-log')) {
    const rowOf = (x, playableFlag) => ({
      game: `${x.og.away} @ ${x.og.home}`, home: x.og.home, away: x.og.away, gameTime: x.g.gameTime,
      side: x.best.side, line: x.best.point, dec: r(x.best.dec), book: x.best.book,
      model: r(x.best.model, 4), fairUnder: r(x.atMain?.fairUnder, 4), evPct: r(x.best.ev * 100, 1),
      edgePts: x.best.edge == null ? null : r(x.best.edge * 100, 1),
      meanTotal: r(x.mean, 2), mainLine: x.mainLine, thin: x.g.thin, gap: r(x.gap, 2), playable: playableFlag,
    });

    // FULL board (closing-EV recap source): every game with a priced main-line play, flagged
    // playable/watch so /recap can show the whole slate, not just the bets.
    const boardRows = rows.filter((x) => x.best).map((x) => rowOf(x, playableSet.has(x)));
    const nb = logRows(BOARD_LEDGER, today, boardRows);

    // BET ledger (my real record): playable +EV plays only.
    const np = playable.length ? logRows(LEDGER, today, playable.map((x) => rowOf(x, true))) : 0;
    console.log(`\nLogged ${nb} board pick(s) -> data/totals-board.jsonl, ${np} +EV play(s) -> data/totals-predictions.jsonl (settle later vs final totals).`);
  }
  console.log('');
}

main().catch((e) => { console.error(e); process.exit(1); });
