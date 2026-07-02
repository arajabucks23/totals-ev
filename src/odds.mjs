// Live FULL-GAME total-runs odds from The Odds API (the-odds-api.com).
// The `totals` market returns each book's MAIN Over/Under line (one point per book) — exactly what
// we want to bet, and the free tier avoids per-credit costs. One call (regions=us & markets=totals)
// returns every game across all US books and costs 1 request; loadOdds() disk-caches it so the
// board/bot/scheduled jobs share a single upstream call (tune with ODDS_CACHE_MIN).
//
// Cost model: [markets] × [regions] per call. totals × us = 1 request; free tier ~500/month.

import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = 'https://api.the-odds-api.com/v4/sports/baseball_mlb/odds';
export const MARKET = 'totals';

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const CACHE_FILE = join(DATA_DIR, 'odds-totals-latest.json');

// Fetch full-game totals (main line). Returns Map(gameKey -> { away, home, commence_time, books })
// where books = { BookTitle: { [point]: { over, under } } } (decimal prices). `books` (optional)
// filters to specific book titles; default keeps every US book returned (better consensus + price).
export async function fetchGameTotals(apiKey, { regions = 'us', books = null } = {}) {
  const params = new URLSearchParams({ apiKey, regions, markets: MARKET, oddsFormat: 'decimal', dateFormat: 'iso' });
  const res = await fetch(`${BASE}?${params.toString()}`);
  if (!res.ok) throw new Error(`The Odds API ${res.status}: ${await res.text()}`);
  const remaining = res.headers.get('x-requests-remaining');
  if (remaining != null) console.error(`[odds] the-odds-api: ${remaining} requests remaining this period`);
  const json = await res.json();

  const allow = books ? new Set(books.map((b) => b.toLowerCase())) : null;
  const games = new Map();
  for (const g of json ?? []) {
    const home = g.home_team, away = g.away_team;
    if (!home || !away) continue;
    const key = `${away} @ ${home}`;
    if (!games.has(key)) games.set(key, { away, home, commence_time: g.commence_time ?? null, books: {} });
    const rec = games.get(key);
    for (const bk of g.bookmakers ?? []) {
      if (allow && !allow.has((bk.title || bk.key || '').toLowerCase())) continue;
      const title = bk.title || bk.key;
      for (const mk of bk.markets ?? []) {
        if (mk.key !== MARKET) continue;
        for (const oc of mk.outcomes ?? []) {
          if (oc.point == null || (oc.name !== 'Over' && oc.name !== 'Under')) continue;
          rec.books[title] ??= {};
          rec.books[title][oc.point] ??= {};
          rec.books[title][oc.point][oc.name === 'Over' ? 'over' : 'under'] = oc.price;
        }
      }
    }
  }
  return games;
}

// Disk-cached wrapper: serves a recent cached snapshot (< ttlMin) so repeated runs across processes
// reuse one upstream request. Cache notes go to STDERR so they never pollute --json stdout.
export async function loadOdds(apiKey, { regions = 'us', books = null, ttlMin, force = false } = {}) {
  const ttl = ttlMin ?? (Number(process.env.ODDS_CACHE_MIN) || 15);
  if (!force && ttl > 0 && existsSync(CACHE_FILE)) {
    try {
      const ageMin = (Date.now() - statSync(CACHE_FILE).mtimeMs) / 60000;
      if (ageMin < ttl) {
        const cached = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
        if (Array.isArray(cached?.games) && cached.games.length) {
          console.error(`[odds] cache hit — ${cached.games.length} games, ${ageMin.toFixed(0)}m old (<${ttl}m TTL), 0 requests`);
          return new Map(cached.games.map((r) => [`${r.away} @ ${r.home}`, r]));
        }
      }
    } catch { /* fall through */ }
  }
  const map = await fetchGameTotals(apiKey, { regions, books });
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(CACHE_FILE, JSON.stringify({ fetchedAt: Date.now(), games: [...map.values()] }));
  } catch { /* best-effort */ }
  console.error(`[odds] fetched live — ${map.size} games (the-odds-api, main totals)`);
  return map;
}
