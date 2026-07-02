' Hidden launcher for the first-inning-ev lineup watcher (invoked by Task Scheduler).
' Runs `node watch.mjs --once` with no visible console window (style 0), so the 15-min
' scheduled checks never flash a window while you work.
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "C:\Users\arajagopalan\Projects\first-inning-ev"
sh.Run """C:\Program Files\nodejs\node.exe"" watch.mjs --once", 0, False
