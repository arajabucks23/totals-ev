// ============================================================================
//  DISCORD BOT  —  interactive, on-demand totals reads typed in the channel
// ============================================================================
//
//  The watcher (watch.mjs) PUSHES a board when lineups post (one-way webhook).
//  This bot is the PULL side: it stays connected to Discord and answers slash
//  commands you type in any channel it can see. Same model, same rendering.
//
//    /board                              today's totals board + +EV plays
//    /game  teams:Astros, Rangers        detailed read for specific matchup(s)
//
//  Each command also takes an optional `date:YYYY-MM-DD` (defaults to today).
//
//  Setup (one-time) — use a SEPARATE Discord app/token from the NRFI bot:
//    1. Create an app + bot at https://discord.com/developers/applications
//    2. Put DISCORD_BOT_TOKEN, DISCORD_APP_ID, (and DISCORD_GUILD_ID for instant
//       command registration) in totals-ev/.env
//    3. Invite the bot with the applications.commands + bot scopes (URL printed
//       on start if it isn't in your server yet)
//    4. Run it (keep it alive):  node bot.mjs
// ============================================================================

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Events, GatewayIntentBits, REST, Routes, SlashCommandBuilder } from 'discord.js';
import { localDate } from './src/store.mjs';
import { runModelJsonAsync } from './src/runmodel.mjs';
import { settleBoard } from './src/settle.mjs';
import { buildBoardParts, buildGameReadParts, buildRecapParts, toDiscordContent } from './src/render.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

(function loadEnv() {
  const p = join(__dirname, '.env');
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([\w.]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
})();

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const APP_ID = process.env.DISCORD_APP_ID || process.env.DISCORD_CLIENT_ID;
const GUILD_ID = process.env.DISCORD_GUILD_ID || null; // set for INSTANT command registration

if (!TOKEN || !APP_ID) {
  console.error('Missing DISCORD_BOT_TOKEN and/or DISCORD_APP_ID in .env — see .env.example / README.');
  process.exit(1);
}

const dateOpt = (o) => o.setName('date').setDescription('Slate date YYYY-MM-DD (default: today)');
const commands = [
  new SlashCommandBuilder()
    .setName('board')
    .setDescription("Today's full-game totals board + +EV plays")
    .addStringOption(dateOpt),
  new SlashCommandBuilder()
    .setName('game')
    .setDescription('Detailed totals read for specific matchup(s)')
    .addStringOption((o) => o.setName('teams').setDescription('Comma-separated teams, e.g. Astros, Rangers').setRequired(true))
    .addStringOption(dateOpt),
  new SlashCommandBuilder()
    .setName('recap')
    .setDescription("Closing-EV recap: every game's pick + result at the closing-proxy line")
    .addStringOption(dateOpt),
].map((c) => c.toJSON());

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  const route = GUILD_ID ? Routes.applicationGuildCommands(APP_ID, GUILD_ID) : Routes.applicationCommands(APP_ID);
  await rest.put(route, { body: commands });
  console.log(`Registered ${commands.length} commands ${GUILD_ID ? `to guild ${GUILD_ID} (instant)` : 'globally (can take ~1h to appear)'}.`);
}

async function replyParts(interaction, parts) {
  if (!parts.length) { await interaction.editReply('No data for that request.'); return; }
  await interaction.editReply(toDiscordContent(parts[0]));
  for (const p of parts.slice(1)) await interaction.followUp(toDiscordContent(p));
}

const names = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);

async function handle(interaction) {
  // /recap grades the FULL logged board vs finals — no model run, no Odds API credits. `date` is
  // OPTIONAL: omit to recap every logged slate, or pass one to recap a single day.
  if (interaction.commandName === 'recap') {
    const only = interaction.options.getString('date') || null;
    const result = await settleBoard({ onlyDate: only });
    await replyParts(interaction, buildRecapParts(result, { onlyDate: only, allGames: true }));
    return;
  }

  const date = interaction.options.getString('date') || localDate();
  // Pull lineups live (free MLB API), and refresh odds at most once every 5 minutes: a command
  // reuses the shared snapshot if it's < 5 min old, else fetches fresh — keeping lines current while
  // capping Odds API credit usage at ~1 per 5 minutes no matter how often commands are run.
  const j = await runModelJsonAsync(date, null, { refreshLineups: true, oddsTtlMin: 5 });
  if (!j) { await interaction.editReply(`Couldn't run the totals model for ${date}. Check the bot's server logs.`); return; }

  if (interaction.commandName === 'board') {
    await replyParts(interaction, buildBoardParts(j, {}));
    return;
  }
  if (interaction.commandName === 'game') {
    const { parts, found, missing } = buildGameReadParts(j, names(interaction.options.getString('teams')));
    if (!found) { await interaction.editReply(`No game on the ${date} slate matched: ${missing.join(', ')}. Use team names as they appear today.`); return; }
    await replyParts(interaction, parts);
  }
}

async function warmUp() {
  try {
    const date = localDate();
    await runModelJsonAsync(date, null);
    console.log('Warm-up complete — caches primed.');
  } catch { /* best-effort; commands still work cold */ }
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.once(Events.ClientReady, (c) => {
  console.log(`Totals bot online as ${c.user.tag} — slash commands ready.`);
  warmUp();
  setInterval(() => { client.rest.get(Routes.user('@me')).catch(() => {}); }, 120000).unref();
});
client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  const acked = await interaction.deferReply().then(() => true).catch((e) => {
    console.error('[bot] could not ack interaction (expired/transient):', e.code ?? e.message);
    return false;
  });
  if (!acked) return;
  try {
    await handle(interaction);
  } catch (e) {
    console.error('[bot] handler error:', e);
    try { await interaction.editReply(`Something went wrong: ${e.message}`); }
    catch { /* interaction may have expired */ }
  }
});

const inviteUrl = `https://discord.com/api/oauth2/authorize?client_id=${APP_ID}&permissions=19456&scope=bot%20applications.commands`;

async function main() {
  try {
    await registerCommands();
  } catch (e) {
    if (/missing access/i.test(e.message)) {
      console.error('Missing Access — the bot is not in your server yet (or lacks the applications.commands scope).');
      console.error('Invite it with this URL, pick your server, then re-run `node bot.mjs`:\n  ' + inviteUrl);
    } else {
      console.error('Command registration failed (check DISCORD_APP_ID / token / bot permissions):', e.message);
    }
    process.exitCode = 1;
    return;
  }
  await client.login(TOKEN);
}

main();
