// ============================================================================
//  LINEUP WATCHER  —  auto-rerun the totals model + notify when lineups post
// ============================================================================
//
//  Polls the MLB Stats API. Each time a team's CONFIRMED lineup appears it
//  re-runs the totals EV model and (if a channel is configured) pushes the
//  updated board to Slack / Discord / Telegram. Until a game is confirmed the
//  model uses a PROJECTED order, so you always have a read; the alert fires on
//  the upgrade to confirmed lineups.
//
//   A) Leave it running (long poll). Stops itself once the slate is locked:
//        node watch.mjs                       # today, poll every 5 min
//        node watch.mjs --date=2026-07-04     # a specific slate
//        node watch.mjs --every=3             # poll every 3 minutes
//
//   B) Scheduled single pass (Windows Task Scheduler / cron): node watch.mjs --once
//
//  Flags: --no-notify (console only) · --test-notify (tiny channel-test ping) ·
//         --send-now (build TODAY's real board now and push it once) ·
//         --teams="Astros,Rangers" (push the single-game read for teams you name).
//
//  For INTERACTIVE slash commands (/board, /game) run the bot: `node bot.mjs`.
//  The watcher (push) and the bot (pull) share src/render.mjs + src/runmodel.mjs.
// ============================================================================

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { fetchLiveLineups } from './src/lineups_live.mjs';
import { localDate } from './src/store.mjs';
import { sendNotification, sendNotificationParts, configuredChannels } from './src/notify.mjs';
import { runModelJson } from './src/runmodel.mjs';
import { buildBoardParts, buildGameReadParts, consoleTop } from './src/render.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, 'data');
const arg = (flag) => process.argv.find((a) => a.startsWith(flag))?.slice(flag.length);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Load .env so webhook vars (and anything else) are visible to this process.
(function loadEnv() {
  const p = join(__dirname, '.env');
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([\w.]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
})();

const dateArg = arg('--date=') || null;
const date = dateArg || localDate();
const everyMin = Math.max(1, Number(arg('--every=') || 5));
const once = process.argv.includes('--once');
const notifyOn = !process.argv.includes('--no-notify');

const PRE_GAME = /scheduled|pre-game|warmup|delayed start|postponed|suspended/i;
const stateFile = join(DATA_DIR, `notify-state-${date}.json`);

function loadState() {
  try { return JSON.parse(readFileSync(stateFile, 'utf8')); } catch { return { notified: [], startupSent: false }; }
}
function saveState(s) {
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(stateFile, JSON.stringify(s)); } catch { /* best-effort */ }
}

function summarize(live) {
  const total = live.games || 0;
  const totalTeams = total * 2;
  const confirmed = new Set(live.posted ?? []);
  const states = Object.values(live.statuses ?? {});
  const pending = states.filter((s) => !s || PRE_GAME.test(s)).length;
  const allStarted = states.length > 0 && pending === 0;
  return { total, totalTeams, confirmed, allStarted };
}

// ---- startup ----
const channels = configuredChannels();
console.log(`Totals watcher: slate ${date}, every ${everyMin} min${once ? ' (single pass)' : ''}.`);
console.log(notifyOn
  ? `Notify: ${channels.length ? channels.join(' + ') : 'console only (no channel in .env)'}.`
  : 'Notify: disabled (--no-notify).');

if (process.argv.includes('--test-notify')) {
  const { sent, failed } = await sendNotification(`\u{1F44B} Test from totals-ev watcher (slate ${date}). Channel is wired.`);
  console.log(`test-notify -> sent: [${sent.join(', ') || 'none'}]${failed.length ? `  failed: ${failed.map((f) => `${f.channel} (${f.error})`).join(', ')}` : ''}`);
  process.exitCode = sent.length ? 0 : 1;
} else if (process.argv.includes('--send-now') || process.argv.includes('--test-board')) {
  console.log(`[send-now] running totals model for ${date}…`);
  const j = runModelJson(date);
  if (!j) { process.exitCode = 1; }
  else {
    const parts = buildBoardParts(j, { test: true });
    console.log('\n' + parts.join('\n\n———\n\n') + '\n');
    if (notifyOn) {
      const { sent, failed } = await sendNotificationParts(parts);
      console.log(`send-now -> sent: [${sent.join(', ') || 'none'}]${failed.length ? `  failed: ${failed.map((f) => `${f.channel} (${f.error})`).join(', ')}` : ''}`);
      process.exitCode = sent.length ? 0 : 1;
    } else {
      console.log('send-now -> notify disabled (--no-notify); printed above only.');
    }
  }
} else if (arg('--teams=') != null) {
  const names = arg('--teams=').split(',').map((s) => s.trim()).filter(Boolean);
  if (!names.length) { console.error('[teams] give at least one team, e.g. --teams="Astros,Rangers"'); process.exitCode = 1; }
  else {
    console.log(`[teams] running totals model for ${date}, reading: ${names.join(', ')}…`);
    const j = runModelJson(date);
    if (!j) { process.exitCode = 1; }
    else {
      const { parts, found, missing } = buildGameReadParts(j, names);
      console.log('\n' + parts.join('\n\n———\n\n') + '\n');
      if (!found) { console.error(`[teams] no matches${missing.length ? ` (${missing.join(', ')})` : ''} — use names as they appear on the slate.`); process.exitCode = 1; }
      else if (notifyOn) {
        const { sent, failed } = await sendNotificationParts(parts);
        console.log(`teams -> sent: [${sent.join(', ') || 'none'}]${failed.length ? `  failed: ${failed.map((f) => `${f.channel} (${f.error})`).join(', ')}` : ''}`);
        process.exitCode = sent.length ? 0 : 1;
      } else {
        console.log('teams -> notify disabled (--no-notify); printed above only.');
      }
    }
  }
} else {
  await mainLoop();
}

async function mainLoop() {
  let state = loadState();
  let lastKey = null;

  for (;;) {
    let live;
    try { live = await fetchLiveLineups(date, { force: true }); }
    catch (e) {
      console.log(`[${new Date().toLocaleTimeString()}] fetch error: ${e.message} — retry next cycle.`);
      if (once) break; await sleep(everyMin * 60000); continue;
    }

    const { total, totalTeams, confirmed, allStarted } = summarize(live);
    const newTeams = [...confirmed].filter((t) => !state.notified.includes(t));
    const key = [...confirmed].sort().join('|');

    if (notifyOn && !state.startupSent) {
      await sendNotification(`\u{1F440} Watching totals ${date}: ${total || '?'} games, ${confirmed.size} lineup(s) confirmed so far. I'll alert as lineups post.`);
      state.startupSent = true; saveState(state);
    }

    if (newTeams.length) {
      console.log(`\n[${new Date().toLocaleTimeString()}] NEW lineup(s): ${newTeams.join(', ')}  (${confirmed.size} lineups / ${total || '?'} games) — rerunning totals model…`);
      const j = runModelJson(date);
      if (j) {
        console.log(`  ${consoleTop(j)}`);
        if (notifyOn) {
          const { sent } = await sendNotificationParts(buildBoardParts(j, { newTeams }));
          if (sent.length) console.log(`  notified: ${sent.join(', ')}`);
        }
        state.notified = [...new Set([...state.notified, ...newTeams])];
        saveState(state);
      }
    } else if (key !== lastKey) {
      console.log(`[${new Date().toLocaleTimeString()}] ${confirmed.size} lineups / ${total || '?'} games (no new since last alert).`);
    }
    lastKey = key;

    if (once) break;
    if (totalTeams && (confirmed.size >= totalTeams || allStarted)) {
      console.log(`\nAll lineups locked (${confirmed.size}/${totalTeams} lineups). Watcher done.`);
      break;
    }
    await sleep(everyMin * 60000);
  }
}
