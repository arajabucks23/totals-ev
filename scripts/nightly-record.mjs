// ============================================================================
//  NIGHTLY RECORD LOGGER  —  append the running record + CI to a file each night
// ============================================================================
//  Runs the two graders (top-EV pick + all playable singles) over every day that
//  has finals + closing/board lines, and APPENDS a one-block, timestamped summary
//  to data/record-log.txt (human) and data/record-log.jsonl (machine). Nothing is
//  overwritten — the file grows one entry per run so you can watch the record and
//  the Wilson CI converge honestly as the forward sample fills in.
//
//  Schedule this once a day AFTER games go final (see scripts/nightly-record.cmd).
//  Safe to run by hand anytime:  node scripts/nightly-record.mjs
// ============================================================================

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const TXT = join(ROOT, 'data', 'record-log.txt');
const JSONL = join(ROOT, 'data', 'record-log.jsonl');

function run(script) {
  try {
    return execFileSync(process.execPath, [join(__dirname, script)], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  } catch (e) {
    return (e.stdout || '') + `\n[ERROR running ${script}: ${e.message}]`;
  }
}

// Pull the record/ROI/CI numbers out of a grader's output. `after` optionally anchors the search
// to the text following a section header (e.g. "--- GUARDED"), so multi-block output can be split.
function digest(out, after = null) {
  const s = after ? out.slice(Math.max(0, out.indexOf(after))) : out;
  const w = Number(/Record\s+(\d+)-(\d+)/.exec(s)?.[1] ?? 0);
  const l = Number(/Record\s+(\d+)-(\d+)/.exec(s)?.[2] ?? 0);
  const roiPct = Number(/ROI\s*([+-]?[\d.]+)%/.exec(s)?.[1] ?? NaN);
  const plU = Number(/P\/L\s*([+-]?[\d.]+)u/.exec(s)?.[1] ?? NaN);
  const ciLo = Number(/95% CI[^:]*:\s*([\d.]+)%/.exec(s)?.[1] ?? NaN);
  const ciHi = Number(/95% CI[^:]*:.*?\.\.\s*([\d.]+)%/.exec(s)?.[1] ?? NaN);
  const line = `${w}-${l}  ROI ${Number.isNaN(roiPct) ? '?' : (roiPct >= 0 ? '+' : '') + roiPct + '%'}  P/L ${Number.isNaN(plU) ? '?' : (plU >= 0 ? '+' : '') + plU + 'u'}  CI ${ciLo}%..${ciHi}%`;
  return { line, nums: { w, l, roiPct, plU, ciLo, ciHi } };
}

const stamp = new Date().toISOString();
const topOut = run('topev-record.mjs');
const playOut = run('playable-record.mjs');
const top = digest(topOut);
const guarded = digest(playOut, '--- GUARDED');
const unguarded = digest(playOut, '--- UNGUARDED');

const block = [
  `================================================================`,
  `${stamp}`,
  `TOP-EV PICK    ${top.line}`,
  `PLAYABLE GUARD ${guarded.line}`,
  `PLAYABLE NOGRD ${unguarded.line}`,
  ``,
].join('\n');

appendFileSync(TXT, block + '\n');
appendFileSync(JSONL, JSON.stringify({ at: stamp, topEV: top.nums, guarded: guarded.nums, unguarded: unguarded.nums }) + '\n');

process.stdout.write(block);
process.stdout.write(`\nappended -> ${TXT}\n`);
