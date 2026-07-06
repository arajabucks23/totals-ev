// One-off: list a date's slate with finals + probable pitchers.  Usage: node scripts/slate.mjs 2026-07-05
const API = 'https://statsapi.mlb.com/api/v1';
const date = process.argv[2];
const r = await fetch(`${API}/schedule?sportId=1&date=${date}&hydrate=probablePitcher`);
const j = await r.json();
for (const d of j.dates ?? []) {
  for (const g of d.games ?? []) {
    const a = g.teams.away, h = g.teams.home;
    const st = g.status?.abstractGameState;
    const tot = (a.score != null && h.score != null) ? a.score + h.score : '-';
    const asp = a.probablePitcher?.fullName || '?';
    const hsp = h.probablePitcher?.fullName || '?';
    console.log(`${a.team.name} @ ${h.team.name} | ${st} ${a.score}-${h.score} (tot ${tot}) | ${asp} vs ${hsp}`);
  }
}
