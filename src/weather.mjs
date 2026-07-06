// ============================================================================
//  WEATHER  —  descriptive game-conditions layer (does NOT move the model)
// ============================================================================
//
//  Like the pitch-arsenal scout, this is a PRESENTATION layer only: it shows the
//  temperature + wind (and whether wind helps/hurts offense, relative to the park's
//  orientation) so you have situational awareness — extreme heat, a stiff wind out
//  at a hitter's park, a cold night, etc. It NEVER touches the probability, because
//  there are no backtested 1st-inning weather coefficients here and inventing them
//  would manufacture false EV.
//
//  Source: Open-Meteo (https://open-meteo.com) — free, no API key. We fetch the
//  hourly forecast for the home park and read the row nearest first pitch.
//  Cached per slate to data/weather-<date>.json (short TTL). Domes report "n/a".
//
//  Honesty notes:
//   • temp + wind speed + the compass direction the wind blows FROM are exact.
//   • the field-relative call ("out to CF" / "in from LF") uses an APPROXIMATE
//     home-plate→center-field bearing per park — treat it as a guide, not gospel.
//   • retractable roofs are flagged (we can't know open/closed), domes are skipped.
// ============================================================================

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const TTL_MIN = 120; // forecasts barely move within a slate; refetch a park at most ~every 2h

// Home park per team. lat/lon = home-plate area (forecast-grade precision is plenty).
// cf = APPROXIMATE compass bearing from home plate toward center field (for wind in/out).
// roof: 'open' | 'dome' (fixed, weather n/a) | 'retract' (open-air read, but may be closed).
// 2026 venues: Athletics play in West Sacramento (Sutter Health Park); Rays are back in
// the Tropicana Field dome. Keep this table in sync as teams relocate.
export const STADIUMS = {
  'Arizona Diamondbacks': { lat: 33.4453, lon: -112.0667, cf: 23, roof: 'retract' },
  'Atlanta Braves':       { lat: 33.8908, lon: -84.4678,  cf: 25, roof: 'open' },
  'Baltimore Orioles':    { lat: 39.2839, lon: -76.6217,  cf: 30, roof: 'open' },
  'Boston Red Sox':       { lat: 42.3467, lon: -71.0972,  cf: 45, roof: 'open' },
  'Chicago Cubs':         { lat: 41.9484, lon: -87.6553,  cf: 36, roof: 'open' },
  'Chicago White Sox':    { lat: 41.8299, lon: -87.6338,  cf: 30, roof: 'open' },
  'Cincinnati Reds':      { lat: 39.0975, lon: -84.5067,  cf: 105, roof: 'open' },
  'Cleveland Guardians':  { lat: 41.4962, lon: -81.6852,  cf: 0,  roof: 'open' },
  'Colorado Rockies':     { lat: 39.7559, lon: -104.9942, cf: 0,  roof: 'open' },
  'Detroit Tigers':       { lat: 42.3390, lon: -83.0485,  cf: 30, roof: 'open' },
  'Houston Astros':       { lat: 29.7570, lon: -95.3555,  cf: 200, roof: 'retract' },
  'Kansas City Royals':   { lat: 39.0517, lon: -94.4803,  cf: 10, roof: 'open' },
  'Los Angeles Angels':   { lat: 33.8003, lon: -117.8827, cf: 25, roof: 'open' },
  'Los Angeles Dodgers':  { lat: 34.0739, lon: -118.2400, cf: 25, roof: 'open' },
  'Miami Marlins':        { lat: 25.7780, lon: -80.2197,  cf: 40, roof: 'retract' },
  'Milwaukee Brewers':    { lat: 43.0280, lon: -87.9712,  cf: 0,  roof: 'retract' },
  'Minnesota Twins':      { lat: 44.9817, lon: -93.2776,  cf: 90, roof: 'open' },
  'New York Mets':        { lat: 40.7571, lon: -73.8458,  cf: 25, roof: 'open' },
  'New York Yankees':     { lat: 40.8296, lon: -73.9262,  cf: 5,  roof: 'open' },
  'Athletics':            { lat: 38.5800, lon: -121.5130, cf: 0,  roof: 'open' }, // Sutter Health Park, West Sacramento
  'Philadelphia Phillies':{ lat: 39.9061, lon: -75.1665,  cf: 15, roof: 'open' },
  'Pittsburgh Pirates':   { lat: 40.4469, lon: -80.0057,  cf: 115, roof: 'open' },
  'San Diego Padres':     { lat: 32.7073, lon: -117.1566, cf: 0,  roof: 'open' },
  'San Francisco Giants': { lat: 37.7786, lon: -122.3893, cf: 90, roof: 'open' },
  'Seattle Mariners':     { lat: 47.5914, lon: -122.3326, cf: 0,  roof: 'retract' },
  'St. Louis Cardinals':  { lat: 38.6226, lon: -90.1928,  cf: 0,  roof: 'open' },
  'Tampa Bay Rays':       { lat: 27.7683, lon: -82.6534,  cf: null, roof: 'dome' },
  'Texas Rangers':        { lat: 32.7473, lon: -97.0832,  cf: 0,  roof: 'retract' },
  'Toronto Blue Jays':    { lat: 43.6414, lon: -79.3894,  cf: 0,  roof: 'retract' },
  'Washington Nationals': { lat: 38.8730, lon: -77.0074,  cf: 30, roof: 'open' },
};

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const compass8 = (deg) => COMPASS[Math.round(((deg % 360) + 360) % 360 / 45) % 8];

// Arrow points the way the wind BLOWS TOWARD (travel direction); the label still says the
// compass it comes FROM. e.g. wind "from SW" travels toward NE -> ↗️.
const WIND_ARROWS = ['\u2B06\uFE0F', '\u2197\uFE0F', '\u27A1\uFE0F', '\u2198\uFE0F', '\u2B07\uFE0F', '\u2199\uFE0F', '\u2B05\uFE0F', '\u2196\uFE0F'];
const windArrow = (fromDeg) => (fromDeg == null ? '' : WIND_ARROWS[Math.round((((fromDeg + 180) % 360)) / 45) % 8]);

// WMO weather code -> a condition emoji + word (Discord/Slack/Telegram all render the emoji).
function wmoEmoji(code) {
  if (code == null) return '\u{1F321}\uFE0F';   // 🌡️
  if (code === 0) return '\u2600\uFE0F';         // ☀️ clear
  if (code === 1) return '\u{1F324}\uFE0F';      // 🌤️ mainly clear
  if (code === 2) return '\u26C5';               // ⛅ partly cloudy
  if (code === 3) return '\u2601\uFE0F';         // ☁️ overcast
  if (code <= 48) return '\u{1F32B}\uFE0F';      // 🌫️ fog
  if (code <= 57) return '\u{1F326}\uFE0F';      // 🌦️ drizzle
  if (code <= 67) return '\u{1F327}\uFE0F';      // 🌧️ rain
  if (code <= 77) return '\u{1F328}\uFE0F';      // 🌨️ snow
  if (code <= 82) return '\u{1F326}\uFE0F';      // 🌦️ rain showers
  if (code <= 86) return '\u{1F328}\uFE0F';      // 🌨️ snow showers
  return '\u26C8\uFE0F';                         // ⛈️ thunderstorm
}

// Wind relative to the field: is it helping the hitters (out) or the pitcher (in)?
// fromDeg = direction wind blows FROM (meteorological). cf = home->CF bearing.
function windField(fromDeg, cf) {
  if (cf == null || fromDeg == null) return null;
  const toward = (fromDeg + 180) % 360;            // direction the air moves toward
  const d = (((toward - cf) % 360) + 540) % 360 - 180; // -180..180; 0 = straight out to CF
  const out = Math.cos((d * Math.PI) / 180);       // >0 carrying out, <0 knocking down
  const cross = Math.sin((d * Math.PI) / 180);     // >0 toward right field
  if (Math.abs(out) <= 0.34) return cross >= 0 ? 'crosswind L→R' : 'crosswind R→L';
  if (out > 0) return 'out to ' + (Math.abs(cross) <= 0.34 ? 'CF' : cross > 0 ? 'RF' : 'LF');
  return 'in from ' + (Math.abs(cross) <= 0.34 ? 'CF' : cross > 0 ? 'LF' : 'RF');
}

// One-line, human description led by a weather emoji, with a wind-direction arrow.
// e.g. "⛈️ 93°F · 💨 ↗️ 13 mph from SW (out to CF) · ☔ 60%". Returns null if nothing useful.
export function weatherLine(w) {
  if (!w) return null;
  if (w.roof === 'dome') return '\u{1F3DF}\uFE0F indoors (fixed dome) \u2014 weather n/a';
  const bits = [];
  const emoji = wmoEmoji(w.code);
  bits.push(w.tempF != null ? `${emoji} ${Math.round(w.tempF)}\u00B0F` : emoji);
  if (w.windMph != null) {
    if (w.windMph < 4) bits.push('\u{1F4A8} calm');
    else {
      const rel = windField(w.windFromDeg, w.cf);
      bits.push(`\u{1F4A8} ${windArrow(w.windFromDeg)} ${Math.round(w.windMph)} mph from ${compass8(w.windFromDeg)}${rel ? ` (${rel})` : ''}`);
    }
  }
  if (w.precipPct != null && w.precipPct >= 30) bits.push(`\u2614 ${w.precipPct}%`);
  if (w.roof === 'retract') bits.push('retractable roof (may be closed)');
  return bits.join(' \u00B7 ');
}

// Compact NUMERIC features for OFFLINE VALIDATION ONLY (weather-eval.mjs) — never read by the live
// model. windOutMph decomposes wind along the home->CF axis: > 0 blows toward center field (carry-
// friendly), < 0 blows in (suppresses). windCrossMph is the orthogonal (L/R) component. Returns null
// when there's no record, or { dome: 1 } for fixed-roof parks (which the evaluator excludes).
export function weatherFeatures(w) {
  if (!w) return null;
  if (w.roof === 'dome') return { dome: 1 };
  const f = {
    dome: 0,
    tempF: w.tempF ?? null,
    windMph: w.windMph ?? null,
    precipPct: w.precipPct ?? null,
    roofRetract: w.roof === 'retract' ? 1 : 0,
    windOutMph: null,
    windCrossMph: null,
  };
  if (w.windMph != null && w.windFromDeg != null && w.cf != null) {
    const toward = (w.windFromDeg + 180) % 360;                 // direction the air moves toward
    const deg = (((toward - w.cf) % 360) + 540) % 360 - 180;    // 0 = straight out to CF
    const rad = (deg * Math.PI) / 180;
    f.windOutMph = Math.round(w.windMph * Math.cos(rad) * 100) / 100;
    f.windCrossMph = Math.round(w.windMph * Math.sin(rad) * 100) / 100;
  }
  return f;
}

// ============================================================================
//  OPTIONAL MODEL NUDGE  —  the ONLY weather function allowed to move a number,
//  and only when explicitly enabled (index.mjs --weather / WEATHER_MODEL=1).
// ============================================================================
//  Shape + thresholds come from published physics + market research, NOT from a
//  fit to our tiny sample, so it can't overfit:
//    • WIND: carry is ~linear in wind speed with no real cutoff (Nathan: a 5 mph out-wind adds
//      ~19 ft / +4% carry). Markets price wind from ~5 mph up (under 5 = baseline gust/measurement
//      noise). So we use a 5 mph DEADBAND, then a linear ramp — not an arbitrary 15 mph cliff.
//      Reference (full-game total): 10–15 mph out ≈ +0.4–0.8 R, 20+ ≈ +0.8–1.5 R (in is symmetric).
//      That shrinks hard for a one-team first-inning binary, so the per-odds slope is small + capped.
//    • TEMP: cold suppresses scoring more than heat boosts it; extremes-only (≤50°F / ≥90°F).
//    • wind OUT to CF boosts scoring; wind IN suppresses it (uses the windOutMph carry component).
//    • fixed-dome and (conservatively) retractable-roof parks stay NEUTRAL — we can't know
//      if the roof is open, so we refuse to inject a false signal there.
//    • the total effect is HARD-CAPPED so weather can never dominate lineup/pitcher.
//  Input is the weatherFeatures() object, so the live model and weather-eval.mjs share ONE rule.
//  Returns a multiplier on the team's P(score) ODDS: >1 = more scoring (worse for the Under).
export function weatherScoringOddsMult(f) {
  if (!f || f.dome === 1 || f.roofRetract === 1) return 1;
  let m = 1;
  const t = f.tempF;
  if (t != null) {
    if (t >= 90) m *= 1 + Math.min((t - 90) * 0.006, 0.08);        // hot: up to +8% by ~103°F
    else if (t <= 50) m *= 1 - Math.min((50 - t) * 0.010, 0.15);   // cold: stronger, up to -15%
  }
  const wo = f.windOutMph; // + = blowing out to CF (scoring up), - = blowing in (scoring down)
  if (wo != null) {
    const DEAD = 5; // below ~5 mph, wind is baseline noise (gusts, shielding, forecast error)
    if (wo > DEAD) m *= 1 + Math.min((wo - DEAD) * 0.007, 0.15);        // out: linear, up to +15% by ~26 mph
    else if (wo < -DEAD) m *= 1 - Math.min((-wo - DEAD) * 0.006, 0.12); // in:  linear, up to -12% by ~25 mph
  }
  return Math.max(0.82, Math.min(1.20, m)); // hard cap: weather never moves scoring odds > ~±20%
}

async function fetchJson(url, ms = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(t); }
}

// Two Open-Meteo endpoints share one shape. The FORECAST API only serves a recent window
// (~short past + 16-day future); anything older silently returns no rows (which is how the
// April backfills came back neutral). The ARCHIVE API (ERA5 reanalysis) serves historical
// actuals but lags ~5 days. So we pick by date age and FALL BACK to the other on empty —
// live slates use forecast, historical backfills use archive, and old dates finally get real
// temp/wind instead of the neutral 1.0 constant.
const OM_FORECAST = 'https://api.open-meteo.com/v1/forecast';
const OM_ARCHIVE = 'https://archive-api.open-meteo.com/v1/archive';
const HOURLY_FC = 'temperature_2m,apparent_temperature,precipitation_probability,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m';
const HOURLY_AR = 'temperature_2m,apparent_temperature,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,precipitation'; // archive has no precip PROBABILITY
const parkUrl = (base, s, date, hourly) => `${base}?latitude=${s.lat}&longitude=${s.lon}`
  + `&hourly=${hourly}&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=GMT&start_date=${date}&end_date=${date}`;

// Read the hourly weather for one park and pick the row nearest first pitch (UTC).
async function fetchPark(s, date, whenISO) {
  const daysOld = (Date.now() - new Date(`${date}T12:00:00Z`).getTime()) / 86400000;
  const order = daysOld > 5
    ? [[OM_ARCHIVE, HOURLY_AR], [OM_FORECAST, HOURLY_FC]]  // old date: archive first
    : [[OM_FORECAST, HOURLY_FC], [OM_ARCHIVE, HOURLY_AR]]; // recent/live: forecast first
  let lastErr;
  for (const [base, hourly] of order) {
    try {
      const j = await fetchJson(parkUrl(base, s, date, hourly));
      const H = j?.hourly;
      const times = H?.time;
      if (!Array.isArray(times) || !times.length) { lastErr = new Error('no hourly data'); continue; }
      if (!Array.isArray(H.temperature_2m) || H.temperature_2m.every((x) => x == null)) { lastErr = new Error('no temps'); continue; }
      const target = whenISO ? new Date(whenISO).getTime() : new Date(`${date}T23:00:00Z`).getTime();
      let bi = 0, bd = Infinity;
      for (let i = 0; i < times.length; i++) {
        const dt = Math.abs(new Date(`${times[i]}:00Z`).getTime() - target); // times are GMT, no zone suffix
        if (dt < bd) { bd = dt; bi = i; }
      }
      return {
        cf: s.cf, roof: s.roof,
        tempF: H.temperature_2m?.[bi] ?? null,
        feelsF: H.apparent_temperature?.[bi] ?? null,
        precipPct: H.precipitation_probability?.[bi] ?? null,
        code: H.weather_code?.[bi] ?? null,
        windMph: H.wind_speed_10m?.[bi] ?? null,
        gustMph: H.wind_gusts_10m?.[bi] ?? null,
        windFromDeg: H.wind_direction_10m?.[bi] ?? null,
        at: times[bi],
      };
    } catch (e) { lastErr = e; }
  }
  throw lastErr ?? new Error('weather fetch failed');
}

// Fetch (and cache) weather for every home park in `details`. Returns a Map home -> w.
// Never throws: any park that fails is simply omitted, so the read degrades gracefully.
export async function loadWeather(details, date, { ttlMin = TTL_MIN } = {}) {
  const byHome = new Map();
  if (!Array.isArray(details) || !details.length) return byHome;

  // unique home parks + a representative first-pitch time
  const want = new Map();
  for (const d of details) {
    const home = d?.home; if (!home || !STADIUMS[home]) continue;
    if (!want.has(home) || (!want.get(home) && d.gameTime)) want.set(home, d.gameTime || want.get(home) || null);
  }
  if (!want.size) return byHome;

  const cacheFile = join(DATA_DIR, `weather-${date}.json`);
  let cache = {};
  try { if (existsSync(cacheFile)) cache = JSON.parse(readFileSync(cacheFile, 'utf8')); } catch { cache = {}; }
  const now = Date.now();
  const fresh = (e) => e && e.fetchedAt && now - e.fetchedAt < ttlMin * 60000;

  await Promise.all([...want.entries()].map(async ([home, whenISO]) => {
    const s = STADIUMS[home];
    if (s.roof === 'dome') { byHome.set(home, { cf: null, roof: 'dome' }); return; }
    if (fresh(cache[home])) { byHome.set(home, cache[home].w); return; }
    try {
      const w = await fetchPark(s, date, whenISO);
      cache[home] = { fetchedAt: now, w };
      byHome.set(home, w);
    } catch { /* leave this park out; render will just skip the weather line */ }
  }));

  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(cacheFile, JSON.stringify(cache)); } catch { /* best-effort */ }
  return byHome;
}
