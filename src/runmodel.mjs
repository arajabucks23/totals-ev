// Run the EV model in JSON mode and return the parsed board.
// Shared by watch.mjs (webhook push) and bot.mjs (slash commands) so both evaluate
// the SAME live slate the exact same way. We always pin --date so matchups/probables
// resolve from the LIVE schedule (never the shipped static fallback), and --no-log so
// ad-hoc/interactive runs don't pollute the backtest prediction log.
import { spawnSync, execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pexec = promisify(execFile);
const MAX_BUFFER = 8 * 1024 * 1024;

function modelArgs(date, book, { refreshLineups = false, refreshOdds = false, oddsTtlMin = null } = {}) {
  const args = [join(__dirname, '..', 'index.mjs'), '--json', '--no-log', `--date=${date}`];
  if (book) args.push(`--book=${book}`);
  // Interactive bot reads pass this so an on-demand /game or /board pulls lineups LIVE (free MLB
  // API) instead of a cache that may predate a just-posted lineup.
  if (refreshLineups) args.push('--refresh-lineups');
  // Force a live Odds API pull (spends one credit), bypassing the cache entirely.
  if (refreshOdds) args.push('--refresh-odds');
  // Per-command odds freshness (minutes): reuse the shared snapshot if it's younger than this, else
  // fetch once. The bot passes 5 so commands show ≤5-min-old lines while capping credits (~1/5min).
  if (oddsTtlMin != null) args.push(`--odds-ttl=${oddsTtlMin}`);
  return args;
}

// Synchronous — fine for the CLI watcher (a short-lived process that just blocks until done).
export function runModelJson(date, book, opts = {}) {
  const res = spawnSync(process.execPath, modelArgs(date, book, opts), { encoding: 'utf8', maxBuffer: MAX_BUFFER });
  if (res.status !== 0) { console.error('[model] run failed:', (res.stderr || '').trim()); return null; }
  try { return JSON.parse(res.stdout); }
  catch (e) { console.error('[model] could not parse JSON:', e.message); return null; }
}

// Async — use this in the long-lived bot so the model run (a few seconds of API calls)
// never blocks the event loop / Discord gateway heartbeat.
export async function runModelJsonAsync(date, book, opts = {}) {
  try {
    const { stdout } = await pexec(process.execPath, modelArgs(date, book, opts), { maxBuffer: MAX_BUFFER });
    return JSON.parse(stdout);
  } catch (e) {
    console.error('[model] async run failed:', (e.stderr?.toString?.() || e.message || '').trim());
    return null;
  }
}
