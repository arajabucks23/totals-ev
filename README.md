# first-inning-ev

A calibrated **Expected-Value model for first-inning "team Under 0.5" bets** (a.k.a. team NRFI:
"this team scores 0 runs in the top/bottom of the 1st"). It pulls **live Fanatics + DraftKings**
odds, removes the vig to get a fair line, runs an independent data-driven probability model, and
ranks every leg + parlays by EV.

It is built to give an **honest** answer to "is this bet +EV?" — not to manufacture edges.

## What it does

1. **Pulls live odds** for the market `alternate_team_total_runs_1st_1_innings` (per-team
   first-inning Over/Under 0.5) from RapidOddsAPI, for Fanatics and DraftKings.
2. **De-vigs** each team's Under using the two-sided price (and averages across books) to get the
   market's **no-vig fair probability** — the sharpest single estimate available.
3. **Models** each leg independently from real first-inning data, treating both sides the same way:
   - the batting team's offense is estimated **lineup-first**: it pulls the **confirmed lineup live
     from the MLB Stats API** — or, before it posts, the team's **most recent posted order as a
     projection** — and runs an exact first-inning model over the **top of the order's OBP/SLG vs the
     starter's hand** (platoon-adjusted) to get P(score in 1st); with no lineup at all it falls back to
     the team's **1st-inning runs/game** mapped through a league-anchored Poisson link and regressed to league,
  - the opposing **starter is folded in at the component level**: his opponent OBP/SLG-allowed adjusts
    each hitter's line via log5/ratio, so the pitcher lives *inside* the same lineup engine. The model
    prefers his **first-inning opponent line** (MLB sitCode `i01` — the frame the bet is actually about),
    shrunk toward his **full-season line** by first-inning batters faced, so a "slow starter" shows up
    without a tiny sample running away. With no opponent line on file it falls back to his noisier
    **1st-inning runs/start** mapped through the same link and regressed,
   - combined with the Bill James **odds-ratio (log5)** method vs the league baseline, park-adjusted.
4. Reports each leg's **edge** (model − market no-vig) and **EV** at the best available price, the
   best 2-leg parlay, and any parlay you ask about. The no-vig market is used only to grade EV and
   as a diagnostic — **never to fit the model**.

## The core idea: regression strength `k` (read this)

First-inning samples are tiny and noisy (a pitcher with "0 runs in 16 first innings" has thrown
~16 innings; a team's "1st-inning runs/game" is ~68 games). The single most important modeling
choice is **how hard to regress those samples toward league average** — the parameter `k` (in
league-average sample units). Low `k` trusts the samples (big, often illusory edges); high `k`
regresses to league.

**The key design choice: `k` is set from data, not from the betting line.** Fitting `k` to the
market is circular (you can't beat what you're copying). Instead:

- **Team `k` is *measured*** from the **year-over-year reliability** of 1st-inning runs/game — how
  well last season's team rate predicts this season's. On the current data that correlation is
  **r ≈ 0**, i.e. team first-inning offense is almost pure noise season-to-season ⇒ team `k` is
  huge (regress nearly fully to league). This is computed at runtime in `estimateTeamK`.
- **Pitcher `k`** is a documented prior (default **60**) because we lack a clean two-year
  first-inning sample per pitcher. Tune it with `--kp`, or replace it with a backtest.

As a **sanity check**, the model also prints the **market-implied `k`** (the single `k` that would
best fit the no-vig line). Right now the data-driven `k` (~2200) and the market-implied `k` (~400)
**independently agree**: first-inning info is mostly noise and must be regressed hard.

The same slate under three lenses (best 2-leg parlay EV):

| View                                         | how `k` is chosen           | best-parlay EV |
| -------------------------------------------- | --------------------------- | -------------- |
| Aggressive `--k=20`                          | trust small samples         | **+9%**        |
| **Default (reliability-based, recommended)** | measured from data          | **≈ −2.5%**    |
| Market-fit (old, circular) `--k=300`         | copy the line               | −8%            |

The honest verdict from the data-driven default: these unders are **roughly break-even at best**,
not the +EV the small samples pretend.

## The offense term: lineup-aware (the 1st inning lives at the top of the order)

A team-season "1st-inning runs/game" is both noisy (≈0 year-over-year reliability ⇒ regressed almost
fully to league) **and** blind to *who actually bats in the first*. But the first inning is the one
inning you're guaranteed to face the **1-2-3 hitters** — it's the most lineup-dependent inning in
baseball. So when a projected order is available, the model estimates offense from the lineup itself:

- Each top-of-order hitter's **OBP/SLG** is shrunk toward league, then **platoon-adjusted** for the
  starter's hand (e.g. a lefty-heavy order vs a LHP gets penalized — a classic "under" spot).
- OBP/SLG are converted into a per-PA event vector `{out, BB, 1B, 2B, 3B, HR}` that reproduces both
  numbers, and an **exact half-inning Markov propagation** (no Monte-Carlo) computes
  P(≥1 run scores before 3 outs).
- The result is **anchored in odds space** so a league-average lineup maps to exactly `pL = 0.293`,
  keeping it consistent with the pitcher/park odds-ratio combine.

This recovers real signal the team rate throws away — and it matters even more with *live* data:
the **Yankees** "trap" leg flips depending on who actually bats. The team-rate model flagged it as
the biggest edge on the board (73.8%, +4.2) by regressing an elite offense to league-average; once
the model sees the **confirmed** lineup (which on the build night had **no Aaron Judge in the top
6**), it lands near fair (~69%, −0.4). The lineup term **removes phantom edges** created by treating
every offense as average — and the live feed catches the rest (stars resting, call-ups, platoons).

**Offense source priority (per team, per run):**

1. **`live`** — the confirmed batting order from the MLB Stats API (see below). Preferred.
2. **`proj`** — an **auto-projected order**: the team's *most recent posted lineup* (pulled from the
   schedule over the last ~12 days), used until tonight's card is confirmed. Teams run nearly identical
   orders day to day, so this gives a real lineup read hours early; the confirmed order overrides it the
   moment it posts. No hand-maintenance.
3. **`lineup`** — a static projected order in `LINEUPS` ([`src/data.mjs`](src/data.mjs)), if for some
   reason no recent order could be fetched. Realistic placeholders; edit freely.
4. **`team`** — the regressed team-season 1st-inning rate (`TEAM_R1`) when no lineup exists at all.

## The pitcher term: folded into the lineup (not a noisy runs stat)

"First-inning runs allowed per start" is one of the noisiest signals in baseball — ~10-16 innings of
sample, contaminated by defense, sequencing, and luck. So when the starter's **season opponent line**
(OBP/SLG-allowed) is known, the model puts *him inside the same lineup engine* instead:

- His opponent OBP/SLG-allowed is **shrunk toward league by batters faced**, then applied to **each
  hitter**: OBP via **log5** (odds-ratio, since OBP is a probability) and SLG via a **league ratio**
  (relative power suppression). The platoon-adjusted, pitcher-adjusted order is then propagated through
  the exact Markov — so the pitcher's quality is already in the offense number and the combine's
  pitcher term is neutral (no double-counting).
- With **no batting lineup** but a known arm, he's run vs a **league-average lineup** to produce the
  pitcher term directly (`sp = cmp`). With **neither** opponent line nor lineup, the model falls back
  to the legacy **1st-inning runs/start** path (`sp = run`), regressed by `kPitcher`.

This is why a pitcher like **Parker Messick** ("0 runs in 16 first innings") doesn't get an inflated
number: the model ignores that tiny first-inning sample and uses his **stable .288 OBP / .360 SLG
allowed**, landing a good-but-not-mythical line. The `sp` column shows how each leg's pitcher entered:
`mkv` (folded into the lineup), `cmp` (vs a league lineup), `run` (1st-inning runs), `lg` (baseline).

### First-inning opponent line (the frame the bet is about)

A starter's full-game line is the *prior*, but the bet is specifically about the **first inning**, and
many arms behave very differently there (settling in, always facing the top of the order). So the model
pulls each starter's **first-inning opponent line** (MLB sitCode `i01`) and uses it as a Bayesian
**update** on the full-season line, weighted by first-inning batters faced:

```
effective_opp = shrink( firstInning_line , toward = fullSeason_line , by = firstInning_BF )
fullSeason_line = shrink( season_opp_line , toward = league , by = season_BF )
```

First-inning samples are only ~40-80 BF over a full season, so the priors are deliberately strong — a
hot or cold first inning is pulled most of the way back to the full-game profile and **can't run away on
noise** (a 19-BF sample barely moves the number). The effect is real and bidirectional: e.g. Shane Baz
.419→**.549** SLG-allowed in the 1st (slow starter, number goes *up*), Casey Mize .339→**.184** (fast
starter, number goes *down*). `--explain` prints all three lines (season / 1st-inn / blended) per arm.

### Thin-sample guardrail

When a starter's **only** signal is a small opponent line, the fold shrinks him almost entirely to
league — so the model reports ~league while the **market** has already priced in real information (a
rusty arm back from injury, a call-up, an opener). That gap is a **blind spot, not an edge**. Below
`THIN_BF` (120) season batters faced the leg is still rated and shown, but flagged **`thin`** and kept
out of the recommended best parlay, the calibration set, and the watcher's "+EV" count. Example: a
25-BF starter with 3 first-inning BF will surface a fat-looking edge — the guardrail demotes it instead
of headlining it.

The engine is [`src/lineup.mjs`](src/lineup.mjs); the live puller is [`src/lineups_live.mjs`](src/lineups_live.mjs).

### Live lineups (MLB Stats API)

On by default. Each run pulls the day's **confirmed lineups** (ordered, with handedness), every
listed hitter's **season OBP/SLG + PA**, and each probable starter's **season opponent OBP/SLG-allowed
+ batters faced** from the free official API (`statsapi.mlb.com`) in batched calls, and caches them
to `data/lineups-<date>.json` for ~20 minutes. Confirmed lineups post ~2-4 hours before first pitch;
until then each unconfirmed team falls back to its **most recent posted order** (`proj`) so you still
get a real lineup-aware read. The starter's hand (for platoon) and opponent line (for the component
fold) come from the live feed when not hand-entered — which means **every game with a probable pitcher
gets a real pitcher signal**, not just the ones you've hand-loaded.

```bash
node index.mjs                      # live lineups ON (default)
node index.mjs --refresh-lineups    # force a re-fetch (ignore the cache; catch late scratches)
node index.mjs --date=2026-06-30    # run a future slate: matchups/probables come from the live
                                    #   schedule (no static table needed); offense uses projected orders
node index.mjs --no-live-lineups    # disable; use static LINEUPS / team rate only
```

### Auto-rerun + notify as lineups lock in (`watch.mjs`)

Leave the watcher running and it re-runs the model every time a new confirmed lineup posts — starting
from projected orders and sharpening automatically — and **pushes the updated +EV board to your phone**
(Slack / Discord / Telegram). It stops on its own once every game is confirmed (or has started).

```bash
node watch.mjs                       # today, poll every 5 min
node watch.mjs --date=2026-06-30     # a specific slate
node watch.mjs --every=3             # poll every 3 minutes
node watch.mjs --once                # single check + run, then exit (good for cron / Task Scheduler)
node watch.mjs --send-now            # build TODAY's board + parlay detail now and push it once
node watch.mjs --teams="Dodgers,Astros"   # push the FULL rich read (heatmap + top-4 + pitch scouting)
                                     #   for specific teams you name — even if not in the auto-parlay
node watch.mjs --test-notify         # send a test ping to confirm your channel is wired, then exit
node watch.mjs --no-notify           # console only (works with any command above)
```

**Notifications.** Set one (or more) of `SLACK_WEBHOOK_URL`, `DISCORD_WEBHOOK_URL`, or
`TELEGRAM_BOT_TOKEN`+`TELEGRAM_CHAT_ID` in `.env` (see `.env.example`). With none set, the watcher just
prints to the console. Slack is quickest (app → Incoming Webhooks → add to a channel → copy the URL);
Telegram is best for phone push. You get one startup ping, then an alert per newly-posted lineup with the
current +EV plays — low-`bf` (thin pitcher sample) and `proj` (projected lineup) legs are flagged as
provisional.

**What's in the alert.** After the board, each leg of the best parlay gets:

- a one-line **weather** read for the home park (temp / wind in-or-out / roof) — context only, never in the
  number (see *Weather* below);
- a **color heatmap** of the full batting order (Discord ` ```ansi ` blocks): 🟩 strong / 🟨 ~league /
  🟥 weak on raw OBP/SLG and the matchup-adjusted `aOBP`/`aSLG` the engine actually used (Slack/Telegram
  get the ANSI codes stripped automatically);
- a **top-4 breakdown** of how the SP is expected to retire the hitters you're guaranteed to face: the
  model's per-PA `out ~X%` (= 1 − adjusted OBP), the platoon hand, and a **pitch read** — the SP's pitch
  mix, the pitch each hitter handles worst (`coldest`, the SP's best lane), and any pitch he punishes
  (`hot`, the danger). The pitch read is real Statcast per-pitch-type wOBA/whiff (see *Pitch-arsenal
  scouting* below); when a hitter lacks an adequate pitch-type sample it falls back to the OBP/SLG read.

### Pitch-arsenal scouting (descriptive only — does NOT move the number)

`src/arsenal.mjs` pulls each starter's pitch mix + results and each hitter's performance by pitch type from
**Baseball Savant** (`pitch-arsenal-stats`, Statcast), keyed by the same MLBAM ids as the lineups. It is a
**presentation layer**: it explains *how* a start might go, but the bet's probability still comes entirely
from the OBP/SLG engine. The scout is honest by construction — wOBA carries the magnitude (a `.312 coldest`
tells you there's no real hole), it flags a `thin book` when a hitter has barely faced one of the SP's main
pitches, and it never invents pitch-by-pitch plans. The two leaderboards are disk-cached per season
(`data/arsenal-{pitcher,batter}-<year>.json`, ~12 h TTL); if Savant is unreachable the alert silently uses
the rate-only read.

### Weather (descriptive only — also does NOT move the number)

`src/weather.mjs` adds a one-line game-conditions read to each leg — e.g. `wx @ Chicago Cubs: ⛈️ 93°F ·
💨 ↗️ 13 mph from SW (out to CF) · ☔ 60%`, led by a weather emoji with a wind-direction arrow (the arrow
points the way the wind blows; the label is the compass it comes *from*). It pulls the hourly forecast for the home park from
**[Open-Meteo](https://open-meteo.com)** (free, no API key) and reads the row nearest first pitch. Like the
pitch scout, it is **context only** — the probability is unchanged — because there are no backtested
1st-inning weather coefficients here, and inventing one would manufacture false EV. What's shown is honest:
temperature, wind speed, and the compass direction the wind blows *from* are exact; the field-relative call
(`out to CF` / `in from LF`) uses an **approximate** home-plate→center-field bearing per park, so treat it as
a guide. Fixed domes report `weather n/a`, retractable roofs are flagged (open/closed is unknown), and the
weather is keyed to the **home stadium** (so a road team's leg shows the park it's playing in). Cached per
slate (`data/weather-<date>.json`, ~2 h TTL); if the feed is down the line is simply omitted. Stadium
coordinates/roofs live in `STADIUMS` — keep it current as teams relocate (2026: A's in West Sacramento,
Rays back in the Trop dome).

**Proving whether it should *ever* move the number (`weather-eval.mjs`).** Rather than guess, the model now
**logs the bet-time forecast** with every rated leg in `data/predictions.jsonl` — temperature, precip, and wind
decomposed along the park's axis into `windOutMph` (+ blowing out to CF, − blowing in) and `windCrossMph`. Once
you've settled enough **open-air** games, `node weather-eval.mjs` fits a small **L2-penalized logistic weather
term on top of the model** (the model's probability enters as a fixed offset, so the test isolates exactly what
weather *adds*) and compares it to the base by **cross-validated log-loss / Brier**. Only if weather improves
*out-of-sample* calibration past a noise threshold does it earn a (shrunk) place in the number — otherwise it
stays descriptive. The math ships with a synthetic check (`node weather-eval.mjs --selftest`); real data builds
forward from the day logging was added (no historical backfill), so expect a "collecting" message for a while.

**Run it across the release window automatically.** Lineups post ~2-4 hrs before first pitch, so the
window runs roughly **late morning → evening ET**. Either leave the long-poll running from late morning,
or schedule the single-pass version every ~15 min (state is persisted, so you're only alerted on *new*
lineups). On Windows (PowerShell, adjust the path):

```powershell
schtasks /create /tn "first-inning-ev" /sc minute /mo 15 /st 10:00 /et 22:30 ^
  /tr "cmd /c cd /d C:\Users\arajagopalan\Projects\first-inning-ev && node watch.mjs --once" /f
```

### Ask on demand in Discord (slash commands — `bot.mjs`)

The watcher above *pushes* a board when lineups lock. The **bot** is the *pull* side: it stays connected to
Discord and answers commands you type in the channel — same model, same rich read (heatmap + top-4 + pitch
scouting). A Discord **webhook can't do this** (webhooks only send), so this is a real bot you run.

```
/team   name:Dodgers              full read for a team (comma-separate for several)
/board                            today's top U0.5 plays + best 2-leg parlay
/parlay teams:Dodgers, Astros     combined model / EV + each leg's rich read
```

Each command also takes an optional `date:YYYY-MM-DD` (defaults to today's slate).

**One-time setup (~3 min):**

1. **Create the app + bot.** Go to the [Discord Developer Portal](https://discord.com/developers/applications)
   → **New Application** → name it → open it.
   - **Bot** tab → **Reset Token** → copy it → this is `DISCORD_BOT_TOKEN`.
   - **General Information** tab → copy **Application ID** → this is `DISCORD_APP_ID`.
   - Slash commands need **no privileged intents** — nothing else to toggle.
2. **Get your server ID** (optional but recommended for *instant* commands): in Discord, enable
   **Settings → Advanced → Developer Mode**, then right-click your server icon → **Copy Server ID** →
   this is `DISCORD_GUILD_ID`. (Leave it blank to register globally, which can take up to ~1 hour to appear.)
3. **Invite the bot** to your server: Dev Portal → **OAuth2 → URL Generator** → scopes
   `bot` + `applications.commands` → bot permissions: **Send Messages** (+ **Embed Links**) → open the
   generated URL → pick your server.
4. **Fill `.env`** with `DISCORD_BOT_TOKEN`, `DISCORD_APP_ID`, and (recommended) `DISCORD_GUILD_ID`
   (see `.env.example`). Optionally set `BOOK=` to pin a sportsbook for the bot's reads.
5. **Run it** (it must stay running to answer commands):

```bash
npm run bot        # or: node bot.mjs
```

On start it registers the commands and prints `Bot online as …`. To keep it alive without a terminal,
run it from Task Scheduler **At log on** (no `/et` end time — unlike the watcher, the bot is long-lived):

```powershell
schtasks /create /tn "first-inning-ev-bot" /sc onlogon ^
  /tr "cmd /c cd /d C:\Users\arajagopalan\Projects\first-inning-ev && node bot.mjs" /f
```

> The watcher and the bot are independent — run either or both. The bot adds one dependency
> (`discord.js`); the core model + watcher stay dependency-free.

## Setup

Requires Node 18+ (uses global `fetch`). The model, watcher, and backtest need **no npm install**.
Only the optional Discord **bot** (`bot.mjs`) has a dependency — run `npm install` for that.

```bash
cp .env.example .env      # then put your RapidOddsAPI key in .env
node index.mjs
npm run verify            # health check: math invariants + live data pipeline
npm install               # ONLY if you want the Discord slash-command bot (installs discord.js)
```

`.env`:

```
RAPIDODDS_KEY=your_key_here
```

## Usage

```bash
node index.mjs                                   # full slate, live lineups + data-driven regression
node index.mjs --refresh-lineups                 # force re-fetch live lineups (catch late scratches)
node index.mjs --no-live-lineups                 # disable live lineups (static/team offense only)
node index.mjs --kp=120                          # heavier pitcher regression (more conservative)
node index.mjs --kt=200                          # override team k (e.g. if you trust current roster)
node index.mjs --k=20                            # override BOTH k's (aggressive small-sample view)
node index.mjs --parlay="Texas Rangers,Pittsburgh Pirates"   # EV of a specific parlay
node index.mjs --parlay="NY Yankees,San Diego" --book=DraftKings
```

Output sections:

- **ACTIONABLE** — legs with a real starter signal (opponent line or first-inning runs): best price,
  no-vig fair, model %, edge, EV, offense source (`off`), pitcher mode (`sp`), confidence.
- **BEST 2-LEG** — best EV pair from actionable legs in different games.
- **REQUESTED PARLAY** — only with `--parlay`; prices the exact combo at one book, shows model EV
  and the "vig-only" EV (how bad the price is vs the no-vig fair, independent of the model).
- **INSUFFICIENT DATA** — legs whose starter has neither an opponent line nor first-inning runs
  loaded (e.g. an unannounced arm). These are **not rated**, only the market fair is shown. With live
  data on, this bucket is usually empty — every probable pitcher carries a season opponent line.

Confidence flags: `real` = actual 1st-inning runs counted · `approx` = 1st-inning runs estimated ·
`comp` = opponent-line only (no hand-loaded runs) · `thin` = opponent sample below `THIN_BF` (rated but
kept out of recommendations) · `*opener` = bullpen/opener game (unreliable). The `sp` column shows how
the pitcher entered: `mkv` (folded into the lineup) · `cmp` (vs a league lineup) · `run` (1st-inning
runs) · `lg` (baseline).

## Updating for a new slate (daily)

**With live data on, the daily slate is mostly automatic.** Matchups and probable starters resolve from
the live MLB schedule (so `--date=YYYY-MM-DD` runs any slate with no edits), each pitcher's opponent line
comes from the API, and offense uses confirmed-or-projected lineups. You typically don't need to touch
anything. The static tables below are the **offline fallback** and the source for hand-curated `real`
pitcher signals:

1. **`MATCHUPS`** — tonight's `away @ home` plus each probable starter. *(Auto-derived from the live
   schedule when live data is on; only needed for offline runs of the shipped slate.)*
2. **`PITCHERS`** — *(optional with live data on; the API supplies opponent lines automatically.)*
   For each starter: `throws` (`'L'`/`'R'`, platoon), and **either** the preferred opponent line
   `obpAllowed`/`slgAllowed` (+ `bf` batters faced, for shrinkage) **or** the legacy `firstInnRuns`
   (total 1st-inning runs) + `starts`. `confidence: 'real'` when you counted runs, `'approx'` when
   estimated; with only an opponent line the leg auto-labels `comp`. These are the offline fallback.
3. **`LINEUPS`** *(optional now)* — confirmed lineups are pulled **live** by default, so you usually
   don't touch this. It's the fallback when a lineup isn't posted yet: a projected order
   `{ name, bats:'L'|'R'|'S', obp, slg, pa? }` per team. A team with no live order and no entry here
   falls back to `TEAM_R1` automatically.
4. **`TEAM_R1`** — each team's 1st-inning runs/game (TeamRankings → "1st Inning Runs per Game"); the
   fallback offense when no lineup is on file. Refresh `LEAGUE_R1` to the league average.
5. **`TEAM_R1_2025`** — prior-season 1st-inning runs/game (same table's prior-year column). Drives
   the year-over-year reliability that sets team `k`. Refresh once per season.
6. **`OPENERS`** — names pitching as openers / bullpen games.

The engine (`src/`) does not need editing for daily use.

## How the probability is computed (methodology)

Let `pL` = league P(a team scores in the 1st) ≈ **0.293** (from NRFI ≈ 50% ⇒ `1 − √0.50`).

1. **Offense P(score):** if a lineup is on file, `src/lineup.mjs` returns it directly (exact
   first-inning Markov over the platoon-adjusted top of the order, odds-anchored to `pL`). Otherwise
   **map runs → P(score)** with the league-anchored complementary-log-log link
   `p = 1 − exp(−C·rate)`, `C = −ln(1−pL)/leagueR1`, applied to the team's 1st-inning runs/game.
2. **Pitcher:** when his opponent OBP/SLG-allowed is known, it's shrunk by batters faced — preferring
   his **first-inning line** (sitCode `i01`) updated onto the full-season prior — and folded into
   **each hitter** (OBP via log5, SLG via league ratio) *before* the Markov, so the pitcher term in the
   combine is neutral. With no lineup, the same fold is run vs a league-average lineup to get the
   pitcher P(score); with neither, the legacy 1st-inning runs/start path is used. Arms with a season
   opponent sample below `THIN_BF` are flagged `thin` and held out of recommendations.
3. **Regress** each toward `pL`: `(p·n + pL·k)/(n + k)`, with `n` = its sample size and `k` its
   regression strength (team `k` from reliability, pitcher `k` the prior for the runs path).
4. **Combine (odds-ratio / log5):** `O = oddsTeam · parkMult · oddsPitcher / oddsLeague`, then
   `pScore = O/(1+O)`.
5. **Leg probability:** `U0.5 = 1 − pScore`. **EV** = `decimalOdds · U0.5 − 1`.

**Setting team `k` (market-independent):** reliability `r = corr(r1_lastYear, r1_thisYear)` across
teams; then `k = GP·(1 − r)/r` (test–retest shrinkage). Low `r` ⇒ large `k` ⇒ heavy regression.
The market no-vig fair is used only to grade EV and as the printed *market-implied `k`* diagnostic.

## Measuring & calibrating (backtest + CLV)

A model you can't verify is just a guess. The tool logs every rated leg and lets you settle it
against the real first-inning result, so over time it **calibrates pitcher `k` to actual outcomes**
(not the market) and measures whether you beat the closing line.

Daily loop:

```bash
# 1) at night: run the model — it auto-logs rated legs to data/predictions.jsonl
node index.mjs

# 2) next day: record what happened (1 = team scored in the 1st / under LOST, 0 = no run / under WON)
node backtest.mjs settle 2026-06-29 "New York Yankees=0" "Texas Rangers=1" "San Diego Padres=0"

# 3) optional: record closing odds for CLV (American)
node backtest.mjs close 2026-06-29 "New York Yankees=-285"

# 4) anytime: see the report
node backtest.mjs

# 5) (weather question) once enough open-air games are settled, test whether a weather
#    term would actually improve calibration — before it's ever allowed to move a number
node weather-eval.mjs
```

The report fits `kPitcher` by log-loss against outcomes, compares it to a **league-only** baseline
(does the starter signal help at all?), prints a **calibration** table (predicted vs actual under
rate), realized **ROI** of flat-betting the rated unders, and **CLV** (how often you beat the
close). Expect `k` to stay **weakly identified** until you have many hundreds of settled legs — the
report says so when the signal is marginal. Logging is skipped on `--k/--kt/--kp` overrides and with
`--no-log`. The `data/` folder is git-ignored (it's your personal record).

## Honest limitations

- Single-team first-inning unders are **heavily juiced** (−250 to −370 is common = 5–11% vig).
  You need a real, persistent edge just to break even; this market rarely offers one.
- **The pitcher term keys on the first-inning opponent line** (sitCode `i01`) updated onto the
  full-season line and shrunk by batters faced — now first-inning-specific, which is the right frame
  for this bet. But the shrinkage strengths (`K_P1_*`, `THIN_BF`) are **reasoned priors, not fitted**,
  and the *predictive edge is still unbacktested*. Large disagreements with a sharp −400+ favorite are
  more likely the model overshooting than alpha. The most valuable next step remains a **backtest** that
  grades these component-driven legs against realized 1st-inning outcomes (CLV especially) before
  trusting the bigger edges.
- **First-inning splits are small.** A full-season starter has only ~40-80 first-inning batters faced,
  so the 1st-inning line is a *nudge* on the full-season prior, not a takeover. The `thin` guardrail
  catches arms with almost no sample, but mid-sample arms still carry real estimation noise.
- **Year-over-year team reliability conflates roster turnover**, so it may *over*-regress true
  current-roster talent. Use `--kt` if you have reason to trust the current lineup more.
- `approx` pitcher inputs are estimates; `INSUFFICIENT` legs are unrated by design.
- **Live lineups depend on timing.** Confirmed orders post ~2-4 hours pre-game; until then unconfirmed
  teams use a **projected order** (their most recent posted lineup), which is close but not exact —
  managers shuffle for platoons, rest, and call-ups. Treat a pre-lineup board as provisional and let
  `watch.mjs` (or `--refresh-lineups`) sharpen it as the real cards drop.
- **The lineup model uses season OBP/SLG**, not batter-vs-this-pitcher history, recent form, or
  weather. It's a real improvement over a team aggregate, but still a coarse, league-average-shaped
  approximation of how the top of the order scores in one inning.
- **Pitch-arsenal scouting is descriptive, not predictive.** The Statcast pitch-type read in the alert
  explains *how* a hitter tends to fare against the SP's mix, but it does **not** feed the probability —
  the number is still pure OBP/SLG. Per-pitch-type samples are also noisy mid-season, so treat the pitch
  read as colour, not a separate edge.
- **Weather is descriptive, not predictive — same rule (but now measurable).** The conditions line (temp / wind /
  roof) is shown for situational awareness only and does **not** move the number; there are no backtested 1st-inning
  weather coefficients here. Wind in/out uses an approximate park orientation, so read it as a cue (e.g. a stiff wind
  out at a hitters' park, a cold night) rather than a precise factor. The bet-time forecast is now logged per leg and
  `weather-eval.mjs` will tell you — via cross-validated log-loss — *if and when* a weather term ever earns its place.
- Parlays multiply both probabilities **and** vig — they are almost always worse EV than singles.
- The real scoreboard for edge is **CLV vs a sharp book** (Pinnacle/Circa), not a retail no-vig.

## Data sources

- Live odds: RapidOddsAPI (`alternate_team_total_runs_1st_1_innings`, Fanatics + DraftKings).
- Team 1st-inning runs/game (2026 + 2025 columns): TeamRankings "1st Inning Runs per Game".
- Matchups + probable starters: live MLB schedule (any date) or `data.mjs` `MATCHUPS` (offline fallback).
- Starter opponent OBP/SLG-allowed (full-season **and** first-inning split, sitCode `i01`) + handedness:
  MLB Stats API (live) or `data.mjs` (offline fallback).
- Starter first-inning runs/starts (legacy fallback): Baseball Savant, CBS, MLB.com (entered in `data.mjs`).
- Game weather (descriptive only): **Open-Meteo** hourly forecast (temp / wind / precip) for the home park.
- Lineups + hitter OBP/SLG + handedness: **live** from the MLB Stats API (`statsapi.mlb.com`); confirmed
  orders, or each team's most recent posted order as a projection until then. Cached daily.
- Pitch arsenals + per-pitch-type wOBA/whiff (pitchers and batters): **Baseball Savant** / Statcast
  (`pitch-arsenal-stats`), keyed by MLBAM id. Used for the alert's scouting read only — never the number.
  Cached per season (`data/arsenal-*.json`).

## Project layout

```
index.mjs            # orchestration + CLI + output (auto-logs rated legs)
watch.mjs            # lineup watcher: auto-rerun the model as confirmed lineups post (PUSH)
bot.mjs              # discord.js slash-command bot: /team /board /parlay on demand (PULL)
verify.mjs           # health check: math invariants + live data pipeline (npm run verify)
backtest.mjs         # settle outcomes, fit pitcher k, calibration, ROI, CLV
weather-eval.mjs     # offline test: does a weather term improve OOS calibration? (logistic + CV)
src/odds.mjs         # live RapidOddsAPI fetch + parse
src/devig.mjs        # odds conversion, no-vig, best price
src/model.mjs        # odds-ratio model, runs->prob link, regression, EV
src/lineup.mjs       # lineup-aware first-inning offense (exact Markov, platoon, league-anchored)
src/lineups_live.mjs # live confirmed lineups + hitter splits from the MLB Stats API (cached)
src/arsenal.mjs      # pitch-arsenal scouting (Baseball Savant); alert colour only, not the number
src/weather.mjs      # descriptive game weather (Open-Meteo); context only, not the number
src/calibrate.mjs    # data-driven team k (reliability) + market-implied k diagnostic
src/render.mjs       # shared message rendering (heatmap / top-4 / board) — used by watch + bot
src/runmodel.mjs     # run index.mjs in JSON mode (sync for watcher, async for bot)
src/store.mjs        # prediction log: persist / settle / record closing odds
src/data.mjs         # <-- daily-updatable inputs (matchups, pitchers, team offense, parks)
data/predictions.jsonl  # your logged + settled bets (git-ignored)
```

_Not betting advice. For research and entertainment._
