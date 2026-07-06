// ============================================================================
//  RENDER  —  shared message formatting for the watcher AND the Discord bot
// ============================================================================
//
//  Pure formatting only (no I/O, no side effects), so both watch.mjs (webhook
//  push) and bot.mjs (slash commands) render IDENTICAL output. It consumes the
//  JSON that `index.mjs --json` emits. Each game carries a summary (meanTotal,
//  mainLine, best play, edge, EV, guard flags) PLUS a `detail` block (both
//  lineups with OBP/SLG, the starters' opponent lines, bullpen lines) and a
//  `dist` block (SD + p10/median/p90 of the simulated total).
//
//  COLOR: numbers are colour-coded with ANSI SGR inside ```ansi code blocks,
//  which Discord renders in colour. src/notify.mjs strips the codes for
//  Slack/Telegram. Heat scale for offense/run-environment stats:
//    red = hot (more runs)  ·  yellow = warm  ·  white = league-avg  ·
//    cyan = cool  ·  blue = cold.  EV/edge: green = +, red = -.
//  IMPORTANT: always pad the VISIBLE text FIRST, then wrap in colour — the
//  escape codes are invisible but count as characters, so colouring before
//  padding would break column alignment.
// ============================================================================

export const TOP_N = 8;
const DISCORD_MAX = 1990;
const PARLAY_LEGS = 3;

export const sign = (x) => (x == null ? '' : x >= 0 ? `+${x}` : `${x}`);
const fx = (x, d = 1) => (x == null ? '—' : Number(x).toFixed(d));
const pctf = (p, d = 0) => (p == null ? '—' : `${(p * 100).toFixed(d)}%`);
const pad = (s, n) => String(s ?? '').padEnd(n);
const padL = (s, n) => String(s ?? '').padStart(n);

export const toDiscordContent = (s) => String(s ?? '').replace(/\*([^*\n]+)\*/g, '**$1**').slice(0, DISCORD_MAX);

// ---- ANSI colour (green / yellow / red heatmap, like the NRFI reads) ------------------------
const ESC = '\u001b';
const ansi = (code, s) => `${ESC}[${code}m${s}${ESC}[0m`;
const GRN = '1;32', YEL = '0;33', RED = '0;31', GRY = '0;30';
// Colour is RELATIVE TO THE BET: green = helps the pick win (good for the total), red = hurts it,
// yellow = ~neutral. A stat's "lean" is whether it pushes the game toward MORE runs ('more', helps
// the Over) or FEWER ('less', helps the Under). league anchors: 2026 MLB OBP ~.311, SLG ~.407.
const leanCode = (lean, side) => (lean == null ? GRY : lean === 'avg' ? YEL : ((lean === 'more') === (side === 'Over') ? GRN : RED));
const obpLean = (v) => (v == null ? null : v >= 0.33 ? 'more' : v < 0.295 ? 'less' : 'avg');
const slgLean = (v) => (v == null ? null : v >= 0.43 ? 'more' : v < 0.375 ? 'less' : 'avg');
const hotOBP = (v, side) => ansi(leanCode(obpLean(v), side), sl(v));
const hotSLG = (v, side) => ansi(leanCode(slgLean(v), side), sl(v));
// EV / edge: green = + (good bet), red = - (bad bet), yellow = flat.
const evc = (v, str) => (v == null ? ansi(GRY, str) : v > 0 ? ansi(GRN, str) : v < 0 ? ansi(RED, str) : ansi(YEL, str));
const HEAT_LEGEND = '_Colour = good for your bet: \u{1F7E9} helps · \u{1F7E8} neutral · \u{1F7E5} hurts_';

// Two-word MLB nicknames; everything else is just the last word of the full name.
const TWO_WORD = ['Red Sox', 'White Sox', 'Blue Jays'];
export function nick(full) {
  if (!full) return '';
  for (const t of TWO_WORD) if (full.endsWith(t)) return t;
  const parts = String(full).trim().split(/\s+/);
  return parts[parts.length - 1];
}
const matchup = (g) => `${nick(g.away)} @ ${nick(g.home)}`;
const decToAmerican = (dec) => (dec == null ? '—' : dec >= 2 ? `+${Math.round((dec - 1) * 100)}` : `${Math.round(-100 / (dec - 1))}`);
// Slash-line (.OBP/.SLG) — strip the leading "0." to ".NNN" (baseball convention).
const sl = (x) => (x == null ? '—' : Number(x).toFixed(3).replace(/^0\./, '.'));
const BOOK_ABBR = { fanduel: 'FD', draftkings: 'DK', betmgm: 'MG', caesars: 'CZ', pointsbetus: 'PB' };
const bookAbbr = (b) => BOOK_ABBR[String(b || '').toLowerCase()] || String(b || '').slice(0, 2).toUpperCase();
const firstPitch = (iso) => {
  if (!iso || !Number.isFinite(Date.parse(iso))) return '';
  try { return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }); }
  catch { return ''; }
};

// Split a list of pre-formatted lines into code-block parts under Discord's cap. `lang` sets the
// fence language ('ansi' for colour). Escape codes are counted toward the length budget.
function chunkBlock(lines, lang = '') {
  const open = '```' + (lang || '') + '\n';
  const parts = [];
  let buf = '';
  const flush = () => { if (buf) { parts.push(open + buf + '```'); buf = ''; } };
  for (const ln of lines) {
    if ((open.length + buf.length + ln.length + 8) > DISCORD_MAX) flush();
    buf += ln + '\n';
  }
  flush();
  return parts;
}

// Title (Markdown) prepended onto its first code-block part, so a section is 1 message when it fits.
function section(title, lines, lang = '') {
  const blocks = chunkBlock(lines, lang);
  if (!blocks.length) return [title];
  blocks[0] = `${title}\n${blocks[0]}`;
  return blocks;
}

// ---- PARLAY ---------------------------------------------------------------------------------
// Build the recommended parlay from the +EV (playable) legs: these already pass every guard
// (positive EV, edge >= 3pts, no thin-SP blind spot, model within 1.25 of the market). We take
// the biggest edges (up to 3) and combine them assuming independent games (they are).
export function pickParlay(j, maxLegs = PARLAY_LEGS) {
  const pool = (j?.plusEV ?? []).filter((g) => g.best && g.best.dec && g.best.model != null);
  const legs = pool.slice(0, maxLegs);                 // plusEV is already sorted by EV desc
  if (legs.length < 2) return { legs, dec: null, model: null, ev: null };
  const dec = legs.reduce((m, g) => m * g.best.dec, 1);
  const model = legs.reduce((m, g) => m * g.best.model, 1);   // P(all legs hit), independent
  return { legs, dec, model, ev: dec * model - 1, american: decToAmerican(dec) };
}

function parlayHeaderParts(p) {
  if (p.legs.length < 2) return ['*RECOMMENDED PARLAY:* need ≥2 +EV legs — not enough qualify today (bet the singles below instead).'];
  const title = `*RECOMMENDED ${p.legs.length}-LEG PARLAY* — ${p.american}  ·  win prob ${pctf(p.model, 1)}  ·  EV ${sign(Number((p.ev * 100).toFixed(1)))}%`;
  const legLines = p.legs.map((g, i) => {
    const play = `${g.best.side} ${g.best.line} ${g.best.american} (${bookAbbr(g.best.book)})`;
    return `  ${i + 1}. ${pad(matchup(g), 22)} ${evc(g.best.evPct, pad(play, 24))} win ${ansi(GRN, pctf(g.best.model, 0))}  EV ${evc(g.best.evPct, sign(g.best.evPct) + '%')}`;
  });
  const block = '```ansi\n' + legLines.join('\n') + '\n```';
  return [`${title}\n${block}\n_${p.legs.length} legs · pays ${p.american} on a win · full stats for each leg below._`];
}

// ---- FULL STAT READ (one game) --------------------------------------------------------------
function batterLines(list, side) {
  return (list ?? []).map((b, i) => b
    ? `  ${i + 1} ${pad((b.name || '').slice(0, 17), 18)}${b.bats || '?'}  ${hotOBP(b.obp, side)}/${hotSLG(b.slg, side)}  ${padL((b.pa ?? '?') + 'pa', 6)}`
    : `  ${i + 1} —`);
}
// A pitcher/bullpen opponent line (.OBP/.SLG), coloured relative to the pick (higher opp = more runs).
const oppStr = (obp, slg, side) => `${hotOBP(obp, side)}/${hotSLG(slg, side)}`;

// One game's complete read as an ordered array of message parts (summary text + ansi code block).
export function gameReadParts(g) {
  const b = g.best;
  const d = g.detail || {};
  const dist = g.dist || {};
  // Colour everything relative to the pick side (so green = helps this bet). With no pick, colour
  // relative to the model's own lean vs the market line.
  const side = b ? b.side : (g.meanTotal != null && g.mainLine != null ? (g.meanTotal < g.mainLine ? 'Under' : 'Over') : 'Under');
  const parkLean = g.park == null ? null : g.park >= 1.03 ? 'more' : g.park <= 0.97 ? 'less' : 'avg';
  const tempLean = g.tempF == null ? null : g.tempF >= 85 ? 'more' : g.tempF <= 55 ? 'less' : 'avg';
  const windLean = g.windOut == null ? null : g.windOut >= 5 ? 'more' : g.windOut <= -5 ? 'less' : 'avg';
  const cond = [
    g.park != null ? ansi(leanCode(parkLean, side), `park ${fx(g.park, 2)}×`) : null,
    g.tempF != null ? ansi(leanCode(tempLean, side), `${Math.round(g.tempF)}°F`) : null,
    g.windOut != null ? ansi(leanCode(windLean, side), `wind ${g.windOut >= 0 ? 'out' : 'in'} ${Math.abs(g.windOut).toFixed(0)}mph`) : ansi(GRY, 'wind n/a'),
  ].filter(Boolean).join(' · ');

  const pickTxt = b
    ? `${b.side} ${b.line} ${b.american} (${b.book})   edge ${sign(b.edgePts)}pts   EV ${sign(b.evPct)}%`
    : (g.staleLine ? `no play — stale/outlier line (my books ${g.mainLine} vs market ${g.marketMain})` : 'no priced side at FanDuel/DraftKings');
  const pModel = b ? (b.side === 'Under' ? g.modelUnderMain : g.modelOverMain) : g.modelUnderMain;
  const pMkt = g.marketFairUnderMain == null ? null : (b && b.side === 'Over' ? 1 - g.marketFairUnderMain : g.marketFairUnderMain);

  const summary = [
    `*${matchup(g)}*  ${firstPitch(g.gameTime)}`,
    `*Pick:* ${pickTxt}`,
    HEAT_LEGEND,
  ].join('\n');

  // away lineup faces the HOME starter; home lineup faces the AWAY starter.
  const spHome = d.sp?.home, spAway = d.sp?.away, penAway = d.pen?.away, penHome = d.pen?.home;
  const block = [
    `MODEL   ${fx(g.meanTotal, 2)} runs (sd ${fx(dist.sd, 1)})   line ${g.mainLine ?? '—'}`,
    `        P(${b ? b.side : 'Under'}) ${evc(pModel != null && pMkt != null ? (pModel - pMkt) : null, pctf(pModel, 0))} vs market ${pctf(pMkt, 0)}   range p10 ${dist.p10 ?? '—'} / med ${dist.p50 ?? '—'} / p90 ${dist.p90 ?? '—'}`,
    `COND    ${cond}`,
    (g.thin ? ansi(YEL, `⚠ thin starter sample (bf ${g.minSpBf}) — excluded from playable`) : null),
    (g.gap != null && g.gap > 1.25 ? ansi(YEL, `⚠ model/market gap ${fx(g.gap, 1)} runs — excluded from playable`) : null),
    (g.staleLine ? ansi(YEL, `⚠ stale/outlier line — my books ${g.mainLine} vs market ${g.marketMain}; skipped (no play)`) : null),
    '',
    `${pad(nick(g.away) + ' bats', 20)} vs ${spHome?.name || 'TBD'} (${spHome?.throws || '?'})  opp ${oppStr(spHome?.oppOBP, spHome?.oppSLG, side)} bf ${spHome?.bf ?? '?'}`,
    ...batterLines(d.lineups?.away, side),
    `  ${nick(g.away)} pen: opp ${oppStr(penAway?.oppOBP, penAway?.oppSLG, side)}  bf ${penAway?.bf ?? '?'}`,
    '',
    `${pad(nick(g.home) + ' bats', 20)} vs ${spAway?.name || 'TBD'} (${spAway?.throws || '?'})  opp ${oppStr(spAway?.oppOBP, spAway?.oppSLG, side)} bf ${spAway?.bf ?? '?'}`,
    ...batterLines(d.lineups?.home, side),
    `  ${nick(g.home)} pen: opp ${oppStr(penHome?.oppOBP, penHome?.oppSLG, side)}  bf ${penHome?.bf ?? '?'}`,
  ].filter((x) => x !== null);

  // Prefer ONE message per game (summary text + one ansi code block) to stay well under Discord's
  // per-webhook rate limit; only split if the block is unusually long.
  const one = `${summary}\n\`\`\`ansi\n${block.join('\n')}\n\`\`\``;
  if (one.length <= DISCORD_MAX) return [one];
  return [summary, ...chunkBlock(block, 'ansi')];
}

// ---- BOARD (compact, aligned, coloured) -----------------------------------------------------
function boardTableLines(games) {
  const head = pad('MATCHUP', 22) + padL('PROJ', 5) + padL('LINE', 6) + '  ' + pad('BEST PLAY', 22) + padL('EV', 7);
  const rows = games.map((g) => {
    const bp = g.best ? `${g.best.side} ${g.best.line} ${g.best.american} ${bookAbbr(g.best.book)}` : '—';
    const flag = g.staleLine ? ' ⚠stale' : (g.thin ? ' ⚠thin' : (g.gap != null && g.gap > 1.25 ? ' ⚠gap' : ''));
    const evStr = g.best ? sign(Number(g.best.evPct)) + '%' : '—';
    const evVal = g.best ? g.best.evPct : null;
    return pad(matchup(g), 22) + padL(fx(g.meanTotal, 1), 5) + padL(g.mainLine ?? '—', 6) + '  '
      + evc(evVal, pad(bp, 22)) + evc(evVal, padL(evStr, 7)) + ansi(YEL, flag);
  });
  return [head, ...rows];
}

// ---- BOARD ALERT (watcher push + /board) ----------------------------------------------------
export function buildBoardParts(j, { newTeams = null, test = false, withParlayDetail = true } = {}) {
  if (!j) return ['Could not run the totals model — check the server logs.'];
  const parts = [];
  parts.push([
    `*Full-game totals — ${j.date}*${test ? '  _(manual push)_' : ''}`,
    `${j.games} game(s) · priced at FanDuel/DraftKings · main line only`
      + (j.startedExcluded ? ` · ${j.startedExcluded} underway (excluded)` : ''),
    newTeams && newTeams.length ? `_New lineup(s): ${newTeams.join(', ')}_` : null,
  ].filter(Boolean).join('\n'));

  // Recommended parlay (built from +EV legs only).
  const parlay = pickParlay(j);
  parts.push(...parlayHeaderParts(parlay));

  // Full stat read for each parlay leg (lineups + bullpen + distribution).
  if (withParlayDetail && parlay.legs.length >= 2) {
    for (const g of parlay.legs) parts.push(...gameReadParts(g));
  }

  // PLAYABLE quick list.
  const plays = j.plusEV ?? [];
  if (plays.length) {
    parts.push(...section('*PLAYABLE — all +EV singles (edge ≥ 3pts):*',
      plays.map((g) => `${pad(matchup(g), 22)} ${evc(g.best.evPct, pad(`${g.best.side} ${g.best.line} ${g.best.american} (${bookAbbr(g.best.book)})`, 26))} edge ${evc(g.best.edgePts, sign(g.best.edgePts))}  EV ${evc(g.best.evPct, sign(g.best.evPct) + '%')}`), 'ansi'));
  } else {
    parts.push('*PLAYABLE:* none clear the edge threshold today — totals markets are sharp, so this is normal.');
  }

  // Full board (all games), compact aligned table.
  const board = j.board ?? [];
  if (board.length) parts.push(...section('*BOARD — model vs market (all games):*', boardTableLines(board), 'ansi'));
  return parts;
}

// ---- SINGLE-GAME READ (/game teams:...) -----------------------------------------------------
export function buildGameReadParts(j, names) {
  if (!j || !Array.isArray(j.board)) return { parts: ['No slate data.'], found: 0, missing: names };
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
  const wanted = names.map((n) => ({ raw: n, key: norm(n) })).filter((x) => x.key);
  const hit = [], missing = [];
  for (const w of wanted) {
    const g = j.board.find((x) => norm(x.away).includes(w.key) || norm(x.home).includes(w.key)
      || w.key.includes(norm(nick(x.away))) || w.key.includes(norm(nick(x.home)))
      || norm(nick(x.away)) === w.key || norm(nick(x.home)) === w.key);
    if (g && !hit.includes(g)) hit.push(g); else if (!g) missing.push(w.raw);
  }
  if (!hit.length) return { parts: [], found: 0, missing };
  const parts = [];
  for (const g of hit) parts.push(...gameReadParts(g));
  return { parts, found: hit.length, missing };
}

// ---- RECAP (/recap) -------------------------------------------------------------------------
// Grade picks (deduped to the last line seen before first pitch — our closing-line proxy) against
// final scores, so you can recap results in Discord. `result` is what src/settle.mjs returns
// ({ graded, summary }). Two modes:
//   allGames:false  → the +EV bets I logged (data/totals-predictions.jsonl)
//   allGames:true   → the FULL slate's closing-EV picks (data/totals-board.jsonl)
const recapMatchup = (p) => `${nick((p.away ?? p.game?.split(' @ ')[0]))} @ ${nick((p.home ?? p.game?.split(' @ ')[1]))}`;
const mmdd = (d) => { const [, m, day] = String(d).split('-'); return m && day ? `${+m}/${+day}` : d; };
const resColor = (res) => (res === 'WIN' ? GRN : res === 'LOSS' ? RED : YEL);
const recordLine = (label, list) => {
  const w = list.filter((g) => g.res === 'WIN').length, l = list.filter((g) => g.res === 'LOSS').length;
  const push = list.filter((g) => g.res === 'PUSH').length;
  const profit = list.reduce((s, g) => s + (g.pl || 0), 0), staked = w + l + push;
  const dec = w + l;
  const roiStr = staked ? (profit / staked * 100 >= 0 ? '+' : '') + (profit / staked * 100).toFixed(1) + '%' : '—';
  return `*${label} ${w}-${l}${push ? `-${push}` : ''}* (${dec ? (w / dec * 100).toFixed(0) : '0'}%)  ·  ${staked}u staked  ·  P/L ${(profit >= 0 ? '+' : '') + profit.toFixed(2)}u  ·  ROI ${roiStr}`;
};

export function buildRecapParts(result, { onlyDate = null, allGames = false } = {}) {
  const graded = result?.graded ?? [];
  const done = graded.filter((g) => !g.pending).sort((a, b) => (a.date + a.game).localeCompare(b.date + b.game));
  const pend = graded.filter((g) => g.pending);
  const src = allGames ? 'every game' : 'logged +EV bets';

  if (!graded.length) {
    const noun = allGames ? 'board data logged' : 'logged +EV bets';
    return [`*Totals recap${onlyDate ? ` — ${onlyDate}` : ''}:* no ${noun}${onlyDate ? ' for that date' : ' yet'}. The full-board recap only has data from the day this was enabled onward (the free odds feed can't backfill past closing lines). Results appear here once that day's games go final.`];
  }

  const header = `*Totals closing-EV recap${onlyDate ? ` — ${onlyDate}` : ''}*  ·  ${src}, graded at the logged (closing-proxy) line & price`;
  const parts = [];

  if (done.length) {
    const head = pad('DATE', 6) + pad('MATCHUP', 22) + pad('PLAY', 24) + padL('FIN', 4) + padL('RES', 6) + padL('EV', 7) + padL('P/L', 8) + (allGames ? '  ' : '');
    const rows = done.map((g) => {
      const play = `${g.side} ${g.line} ${decToAmerican(g.dec)} ${bookAbbr(g.book)}`;
      const plStr = (g.pl >= 0 ? '+' : '') + Number(g.pl).toFixed(2) + 'u';
      // In all-games mode, mark picks that DIDN'T clear the guards (thin SP / big model-market gap):
      // shown for the recap but not something the model would actually bet.
      const flag = allGames && g.playable === false ? ansi(YEL, '  ' + (g.gap != null && g.gap > 1.25 ? '⚠gap' : g.thin ? '⚠thin' : '⚠')) : '';
      return pad(mmdd(g.date), 6) + pad(recapMatchup(g), 22) + ansi(resColor(g.res), pad(play, 24))
        + padL(g.total, 4) + ansi(resColor(g.res), padL(g.res, 6)) + evc(g.evPct, padL(sign(g.evPct) + '%', 7))
        + ansi(resColor(g.res), padL(plStr, 8)) + flag;
    });
    parts.push(...section(header, [head, ...rows], 'ansi'));
  } else {
    parts.push(header);
  }

  // Overall record; in all-games mode also break out the PLAYABLE subset (what I'd actually bet).
  parts.push(recordLine(allGames ? 'All games' : 'Record', done));
  if (allGames) {
    const play = done.filter((g) => g.playable !== false);
    if (play.length && play.length !== done.length) parts.push(recordLine('Playable only', play));
  }

  if (pend.length) {
    parts.push(...section(`*Pending — awaiting final (${pend.length}):*`,
      pend.map((g) => `${pad(mmdd(g.date), 6)}${pad(recapMatchup(g), 22)} ${g.side} ${g.line} ${decToAmerican(g.dec)} (${bookAbbr(g.book)})`), 'ansi'));
  }
  return parts;
}

// Compact one-liners for the watcher's own console log (not sent to Discord).
export function consoleTop(j, n = TOP_N) {
  const src = (j?.plusEV?.length ? j.plusEV : j?.board) ?? [];
  return src.slice(0, n).map((g) => g.best
    ? `${matchup(g)} ${g.best.side} ${g.best.line} ${g.best.american} EV${sign(g.best.evPct)}%`
    : `${matchup(g)} (no play)`).join('  |  ') || 'none';
}
