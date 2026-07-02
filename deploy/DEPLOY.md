# Running the bot 24/7 in the cloud

You interact with the bot **through Discord**, and the bot connects *out* to Discord.
So you only need it running on **one** always-on machine — then `/board`, `/team`,
and `/parlay` work from any device (laptop, another PC, the phone app), anywhere.

This folder turns any always-on Ubuntu/Debian box into that home. It installs:

- the **Discord bot** as a systemd service (auto-starts on boot, auto-restarts on crash)
- **cron jobs** that replicate your Windows schedule (watcher, model log, autoclose, autosettle)
- sets the box's clock to **America/Chicago** so those times fire exactly like they do now

---

## Which host?

| Option | Cost | Effort | Truly 24/7? |
|---|---|---|---|
| **Oracle Cloud "Always Free" VM** | **$0 forever** | Medium (fiddly signup) | Yes |
| **Cheap VPS** (Hetzner ~€4, DigitalOcean/Vultr ~$4–6/mo) | ~$4–6/mo | **Easiest, most reliable** | Yes |
| **Raspberry Pi / spare PC at home** | hardware only | Medium | Yes (if it stays on) |

**Recommendation:** if you want *free*, use **Oracle Always Free** (steps below). If a few
dollars a month is fine, a **Hetzner/DigitalOcean VPS** is far less hassle and rock-solid —
the setup script is identical on any of them.

---

## A. Oracle Cloud Always Free (free forever)

1. Sign up at <https://www.oracle.com/cloud/free/>. A credit card is required for identity
   (you won't be charged on Always Free). Pick a home region close to you.
2. **Create a VM instance:**
   - Menu → **Compute → Instances → Create instance**
   - Image: **Canonical Ubuntu** (22.04 or 24.04)
   - Shape: **Always Free eligible** — either `VM.Standard.E2.1.Micro` (x86) or an
     `Ampere A1` ARM shape (both are free; if one region says "out of capacity," try another).
   - **Add your SSH key** (or let it generate one and download it).
   - Create.
3. Copy the instance's **public IP**.
4. **Open nothing extra** — the bot needs only outbound internet, so the default
   firewall is fine. (You do *not* need to open any inbound ports.)

Now jump to **"C. Install"** below.

---

## B. Cheap VPS (easiest)

1. Create an **Ubuntu 24.04** server on Hetzner Cloud / DigitalOcean / Vultr (smallest
   size is plenty — 1 vCPU / 1 GB).
2. Add your SSH key during creation, then copy the server's **public IP**.

Now jump to **"C. Install"**.

---

## C. Install (same for every host)

> Do this from your own computer's terminal. Replace `USER@IP` with your box
> (Oracle Ubuntu default user is `ubuntu`; most VPS use `root` or `ubuntu`).

### 1. Get the code onto the server

**Easiest — private GitHub repo:**
```bash
# On your PC (one time): create a private repo, then from the project folder:
git init && git add -A && git commit -m "deploy"
git remote add origin git@github.com:YOURNAME/first-inning-ev.git
git push -u origin main
```
```bash
# On the server:
ssh USER@IP
sudo apt-get update && sudo apt-get install -y git
git clone https://github.com/YOURNAME/first-inning-ev.git
cd first-inning-ev
```

**Or — upload straight from your PC** (no GitHub), run this in PowerShell from the
project folder (needs `scp`, included with Windows OpenSSH):
```powershell
scp -r . USER@IP:~/first-inning-ev
```

### 2. Create your `.env` on the server
`.env` is intentionally NOT in git (it holds your secrets), so create it on the box:
```bash
cd ~/first-inning-ev
cp .env.example .env
nano .env      # paste your DISCORD_BOT_TOKEN, DISCORD_APP_ID, DISCORD_GUILD_ID, RAPIDODDS_KEY
```
*(Optional but nice for calibration continuity: copy your existing `data/predictions.jsonl`
from your PC up to `~/first-inning-ev/data/` so the backtest history carries over.)*

### 3. Run the installer
```bash
chmod +x deploy/setup.sh
./deploy/setup.sh
```
That's it. The bot is now live and will stay up through reboots and crashes.

---

## Managing it

```bash
sudo systemctl status first-inning-bot     # is it running?
sudo systemctl restart first-inning-bot    # restart it
tail -f ~/first-inning-ev/data/bot.out.log # live bot logs
crontab -l                                 # see the scheduled jobs
```

**Updating after code changes:** push from your PC, then on the server:
```bash
cd ~/first-inning-ev && git pull && npm install --omit=dev
sudo systemctl restart first-inning-bot
```

---

## Notes

- **Only one bot instance may run at a time** (two = the `10062` errors you saw). Once this
  cloud instance is live, don't also run `node bot.mjs` on your PC. Stop the Windows Task
  Scheduler jobs too, so the watcher/log/autoclose don't double-run in both places.
- **Timezone:** the script sets the box to `America/Chicago`. If you're in a different zone,
  edit `TZONE` in `deploy/setup.sh` before running (or just accept Central-time schedules).
- **Credits:** the RapidOdds cache/cadence is unchanged, so your ~monthly credit usage is the
  same as today — the jobs just run on the server instead of your PC.
