# Running on another machine (migration guide)

How to move — or spin up — the bot + model pipeline on a different computer
(another laptop, a desktop, etc.). For a permanent 24/7 cloud host instead, see
[`DEPLOY.md`](./DEPLOY.md).

---

## First, do you even need to clone it?

You interact with the bot **through Discord**, and the bot connects *out* to Discord.
So the bot only runs on **one** machine at a time, and you can send `/board`, `/team`,
and `/parlay` from Discord on **any** device.

| What you want | What to do |
|---|---|
| Just type commands from another laptop/phone | **Nothing.** Open Discord there and use the slash commands. |
| Make another laptop the machine that *runs/hosts* the bot | Clone + set up (below). |

> **The one rule that matters:** never run the bot on two machines at once. Two
> instances on the same bot token cause `10062 "Unknown interaction"` errors and
> double your API-credit usage. Stop it on the old machine before starting it on the new one.

---

## Setup on the new machine

### 1. Prerequisites
- **Node.js LTS** — <https://nodejs.org>
- **git** — <https://git-scm.com/downloads>

### 2. Clone and install
```bash
git clone https://github.com/arajabucks23/first-inning-ev.git
cd first-inning-ev
npm install
```

### 3. Recreate `.env` (the important step)
`.env` holds your secrets and is intentionally **not** in git, so a fresh clone won't
have it. Either copy your existing `.env` over from the old machine (USB, cloud drive,
a private note to yourself), or create it from the template:
```bash
cp .env.example .env
# then edit .env and fill in:
#   DISCORD_BOT_TOKEN, DISCORD_APP_ID, DISCORD_GUILD_ID, RAPIDODDS_KEY
```
Windows PowerShell equivalent for the copy:
```powershell
Copy-Item .env.example .env
notepad .env
```

### 4. (Optional) Carry over your history
Your logged predictions live in `data/predictions.jsonl`, which is also not in git.
Copy that one file into the new machine's `data/` folder to keep your backtest and
calibration history continuous:
```bash
mkdir -p data   # if it doesn't exist yet
# then copy data/predictions.jsonl from the old machine into data/
```

### 5. Run the bot
```bash
node bot.mjs
# or:  npm run bot
```
Leave that process running while you use the slash commands. To keep it alive across
reboots/crashes without babysitting, use a real 24/7 host — see [`DEPLOY.md`](./DEPLOY.md).

---

## Optional: the scheduled jobs

The bot (`bot.mjs`) is the interactive, on-demand piece. The automated pipeline —
lineup watcher, nightly model log, autoclose, autosettle — is separate and also only
needs to run on **one** machine.

- **Windows:** recreate the scheduled tasks (see the schedule in [`DEPLOY.md`](./DEPLOY.md)
  under the cron section — same times).
- **Linux/macOS:** `deploy/setup.sh` installs them as cron jobs automatically.

If you only want interactive reads, you can skip this — `node bot.mjs` is all you need.

---

## Keeping machines in sync

Because the code lives on GitHub, moving updates around is just:
```bash
git pull            # on whichever machine you're on
npm install         # only if dependencies changed
```
Your `.env` and `data/` stay local to each machine (they're gitignored), so pulling
never touches your secrets or history.
