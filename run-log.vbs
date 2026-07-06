' Hidden launcher for the totals-ev DAILY PREDICTION LOGGER (invoked by Task Scheduler).
' Runs `node index.mjs --refresh-lineups --refresh-odds` with no visible console window
' (style 0). Logging is ON by default (we do NOT pass --no-log), so each run appends the
' day's +EV playable plays to data/totals-predictions.jsonl. Games already underway are
' skipped by the model, and totals-settle.mjs dedupes by (date,game,side,line) keeping the
' LATEST entry — so running twice a day just refines each play toward its pre-game line.
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "C:\Users\arajagopalan\Projects\totals-ev"
sh.Run """C:\Program Files\nodejs\node.exe"" index.mjs --refresh-lineups --refresh-odds", 0, False
