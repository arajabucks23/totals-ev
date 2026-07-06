@echo off
REM Nightly record logger — appends running record + CI to data\record-log.txt
cd /d "C:\Users\arajagopalan\Projects\totals-ev"
"C:\Program Files\nodejs\node.exe" scripts\nightly-record.mjs >> "data\nightly-cron.out" 2>&1
