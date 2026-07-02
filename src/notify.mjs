// ============================================================================
//  NOTIFIER  —  push a message to Slack / Discord / Telegram (whatever is set)
// ============================================================================
//
//  Configure ONE (or more) in .env; anything unset is skipped. With nothing
//  configured it just prints to the console, so the watcher still works.
//
//    SLACK_WEBHOOK_URL=https://hooks.slack.com/services/XXX/YYY/ZZZ
//    DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/XXX/YYY
//    TELEGRAM_BOT_TOKEN=123456:ABC...   TELEGRAM_CHAT_ID=987654321
//
//  Slack is the quickest: create an app -> Incoming Webhooks -> Add to a channel
//  -> copy the webhook URL. Telegram is best for phone push (BotFather + your
//  chat id). Discord webhooks need no app approval at all.
// ============================================================================

const TIMEOUT_MS = 10000;

// Discord renders ANSI SGR colors inside ```ansi blocks; Slack/Telegram do not, so for them we strip
// the escape codes and downgrade the fence to a plain block (otherwise they'd show raw [1;32m noise).
const stripAnsi = (s) => s.replace(/\u001b\[[0-9;]*m/g, '').replace(/```ansi/g, '```');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function postOnce(url, body) {
  // Manual AbortController + clearTimeout (not AbortSignal.timeout) so no timer handle is left
  // pending — on Windows a dangling timer + process exit triggers a libuv assertion crash.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

// POST with Discord-style 429 handling: on a rate-limit, honour `retry_after` and retry a few
// times. Multi-part alerts fire several messages fast, so this keeps them from being dropped.
async function postJSON(url, body, { retries = 4 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await postOnce(url, body);
    if (res.ok) return true;
    if (res.status === 429 && attempt < retries) {
      let wait = 1000;
      try { const j = await res.clone().json(); if (j?.retry_after != null) wait = Math.ceil(j.retry_after * 1000) + 100; } catch { /* header fallback */ }
      const hdr = Number(res.headers.get('retry-after'));
      if (Number.isFinite(hdr) && hdr > 0) wait = Math.max(wait, hdr * 1000 + 100);
      await sleep(Math.min(wait, 8000));
      continue;
    }
    throw new Error(`${res.status} ${await res.text().catch(() => '')}`.trim());
  }
}

export function configuredChannels() {
  const c = [];
  if (process.env.SLACK_WEBHOOK_URL) c.push('slack');
  if (process.env.DISCORD_WEBHOOK_URL) c.push('discord');
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) c.push('telegram');
  return c;
}

// Send an ORDERED list of messages to every configured channel: each part posts as its own
// message, in order. Used for long alerts (board + parlay detail) so code blocks stay intact and
// nothing is truncated. Parts are awaited in sequence within a channel (to preserve order);
// channels run in parallel. Returns { sent:[...], failed:[{channel,error}] }.
export async function sendNotificationParts(parts) {
  const clean = (Array.isArray(parts) ? parts : [parts]).map((s) => String(s ?? '')).filter((s) => s.trim());
  const sent = [], failed = [];
  if (!clean.length) return { sent, failed };
  const jobs = [];

  if (process.env.SLACK_WEBHOOK_URL) {
    jobs.push((async () => { for (const p of clean) await postJSON(process.env.SLACK_WEBHOOK_URL, { text: stripAnsi(p), mrkdwn: true }); })()
      .then(() => sent.push('slack')).catch((e) => failed.push({ channel: 'slack', error: e.message })));
  }
  if (process.env.DISCORD_WEBHOOK_URL) {
    // Discord bold is **x** (Slack/Telegram use *x*); convert so emphasis renders correctly.
    jobs.push((async () => {
      let first = true;
      for (const p of clean) {
        if (!first) await sleep(400);   // gently pace multi-part alerts under the per-webhook rate limit
        first = false;
        const discordText = p.replace(/\*([^*\n]+)\*/g, '**$1**').slice(0, 1990);
        await postJSON(process.env.DISCORD_WEBHOOK_URL, { content: discordText });
      }
    })().then(() => sent.push('discord')).catch((e) => failed.push({ channel: 'discord', error: e.message })));
  }
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
    const url = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`;
    jobs.push((async () => { for (const p of clean) await postJSON(url, { chat_id: process.env.TELEGRAM_CHAT_ID, text: stripAnsi(p), parse_mode: 'Markdown', disable_web_page_preview: true }); })()
      .then(() => sent.push('telegram')).catch((e) => failed.push({ channel: 'telegram', error: e.message })));
  }

  if (!jobs.length) {
    console.log('\n[notify] no channel configured (set SLACK_WEBHOOK_URL / DISCORD_WEBHOOK_URL / TELEGRAM_* in .env). Message was:\n' + clean.join('\n\n———\n\n') + '\n');
    return { sent, failed };
  }
  await Promise.all(jobs);
  for (const f of failed) console.error(`[notify] ${f.channel} failed: ${f.error}`);
  return { sent, failed };
}

// Convenience: send a single message (delegates to the ordered multi-part sender).
export async function sendNotification(text) {
  return sendNotificationParts([text]);
}
