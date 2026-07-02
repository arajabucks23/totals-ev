// ============================================================================
//  WEATHER VALIDATION  —  does a weather term actually earn its place?
// ============================================================================
//
//  The live model NEVER uses weather (src/weather.mjs is context only). This
//  harness answers ONE question with data, before weather is ever allowed to
//  move a number:
//
//      If we added a weather adjustment on top of the model, would it improve
//      out-of-sample calibration — or just overfit noise?
//
//  Method (deliberately conservative):
//    - Use only SETTLED logged legs that carry bet-time weather (open-air parks;
//      domes excluded). Each leg already stores the model's P(no run) + outcome.
//    - Treat the model's logit(P) as a FIXED OFFSET. On top of it we fit a small
//      L2-penalized logistic with the weather features, PLUS a recalibration
//      intercept. The null model gets the same intercept but no weather, so the
//      head-to-head isolates exactly what the weather features add.
//    - Compare NULL vs WEATHER by CROSS-VALIDATED log-loss + Brier (leave-one-out
//      for small samples, 5-fold once large). Improvement must clear a noise
//      threshold before we'd even consider shipping a (shrunk) term.
//
//  Run:
//    node weather-eval.mjs                          # features: windOutMph, tempF (free-fit probe)
//    node weather-eval.mjs windOutMph tempF precipPct --lambda=2 --min=30
//    node weather-eval.mjs --rule                   # test the SHIPPED fixed rule vs the null
//    node weather-eval.mjs --selftest               # synthetic check of the math
//
//  Two complementary tests:
//    (default) FREE-FIT PROBE — fits L2 logistic weather coefficients (upper bound on what ANY
//      weather term could add here). Answers "is there a signal to chase?"
//    (--rule)  FIXED-RULE TEST — applies the exact, zero-free-parameter rule that index.mjs
//      --weather would ship (weatherScoringOddsMult) and asks "does turning it on beat leaving it
//      off, out-of-sample?" Because nothing is fit, there's no overfitting: in-sample == honest.
//
//  Weather logging began when this harness was added — the sample builds forward
//  from that day (no historical backfill), so expect "collecting" for a while.
// ============================================================================

import { loadPredictions } from './src/store.mjs';
import { weatherScoringOddsMult } from './src/weather.mjs';

const ALL_FEATURES = ['windOutMph', 'windCrossMph', 'windMph', 'tempF', 'precipPct', 'roofRetract'];

const args = process.argv.slice(2);
const flagNum = (p, d) => { const a = args.find((s) => s.startsWith(p)); return a ? Number(a.slice(p.length)) : d; };
const LAMBDA = flagNum('--lambda=', 1.0);
const MIN_USABLE = flagNum('--min=', 30);
let FEATURES = args.filter((s) => !s.startsWith('--'));
if (!FEATURES.length) FEATURES = ['windOutMph', 'tempF'];

const clamp = (p, lo = 0.02, hi = 0.98) => Math.min(hi, Math.max(lo, p));
const logit = (p) => Math.log(clamp(p) / (1 - clamp(p)));
const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const logloss = (p, y) => { const q = clamp(p, 0.001, 0.999); return -(y * Math.log(q) + (1 - y) * Math.log(1 - q)); };
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const std1 = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))) || 1; };
const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);

// ---- usable data ---------------------------------------------------------
// settled (0/1) + open-air weather record carrying every chosen feature.
function usableRows() {
  return loadPredictions().filter((r) => {
    if (r.scoredFirst !== 0 && r.scoredFirst !== 1) return false;
    if (r.model == null) return false;
    const w = r.wx;
    if (!w || w.dome === 1) return false;
    return FEATURES.every((f) => typeof w[f] === 'number' && Number.isFinite(w[f]));
  }).map((r) => ({
    date: r.date,
    team: r.team,
    y: 1 - r.scoredFirst,          // 1 = no run scored = U0.5 won
    offset: logit(r.model),        // base model P(no run), as a fixed offset
    x: FEATURES.map((f) => r.wx[f]),
  }));
}

// ---- L2-penalized logistic with a fixed offset ---------------------------
// Intercept `a` is unpenalized; weather coefficients `beta` carry L2 (lambda).
// Plain batch gradient descent — n is small, so this converges fine.
function fit(rows, fitBeta, lambda) {
  const n = rows.length, d = fitBeta ? rows[0].x.length : 0;
  let a = 0; const beta = new Array(d).fill(0);
  const lr = 0.3, iters = 3000;
  for (let it = 0; it < iters; it++) {
    let ga = 0; const gb = new Array(d).fill(0);
    for (const r of rows) {
      let z = r.offset + a;
      for (let j = 0; j < d; j++) z += beta[j] * r.x[j];
      const e = sigmoid(z) - r.y;
      ga += e;
      for (let j = 0; j < d; j++) gb[j] += e * r.x[j];
    }
    a -= lr * (ga / n);
    for (let j = 0; j < d; j++) beta[j] -= lr * (gb[j] / n + lambda * beta[j]);
  }
  return { a, beta };
}

const predict = (m, r) => {
  let z = r.offset + m.a;
  for (let j = 0; j < m.beta.length; j++) z += m.beta[j] * r.x[j];
  return sigmoid(z);
};

// standardize x using stats computed on `train` only (no leakage), return a mapper.
function standardizer(train) {
  const d = train[0].x.length;
  const mu = [], sd = [];
  for (let j = 0; j < d; j++) { const col = train.map((r) => r.x[j]); mu.push(mean(col)); sd.push(std1(col)); }
  const map = (rows) => rows.map((r) => ({ ...r, x: r.x.map((v, j) => (v - mu[j]) / sd[j]) }));
  return { map, mu, sd };
}

function crossValidate(rows, lambda) {
  const k = rows.length <= 80 ? rows.length : 5; // LOO for small samples, else 5-fold
  const folds = Array.from({ length: k }, () => []);
  rows.forEach((r, i) => folds[i % k].push(r));
  const acc = { nullLL: 0, wxLL: 0, nullBr: 0, wxBr: 0, n: 0 };
  for (let f = 0; f < k; f++) {
    const test = folds[f];
    const train = folds.filter((_, i) => i !== f).flat();
    if (!test.length || train.length < 5) continue;
    const std = standardizer(train);
    const trS = std.map(train), teS = std.map(test);
    const mNull = fit(trS, false, lambda);
    const mWx = fit(trS, true, lambda);
    for (const r of teS) {
      const pN = predict(mNull, r), pW = predict(mWx, r);
      acc.nullLL += logloss(pN, r.y); acc.wxLL += logloss(pW, r.y);
      acc.nullBr += (pN - r.y) ** 2; acc.wxBr += (pW - r.y) ** 2;
      acc.n++;
    }
  }
  return {
    folds: k, n: acc.n,
    nullLL: acc.nullLL / acc.n, wxLL: acc.wxLL / acc.n,
    nullBr: acc.nullBr / acc.n, wxBr: acc.wxBr / acc.n,
  };
}

// ---- report --------------------------------------------------------------
function report() {
  const all = loadPredictions();
  const settled = all.filter((r) => r.scoredFirst === 0 || r.scoredFirst === 1);
  const withWx = settled.filter((r) => r.wx && r.wx.dome !== 1);
  const domes = settled.filter((r) => r.wx && r.wx.dome === 1).length;
  const rows = usableRows();

  console.log('\n=== WEATHER VALIDATION (does a weather term earn its place?) ===');
  console.log(`features: ${FEATURES.join(' + ')}    L2 lambda: ${LAMBDA}`);
  console.log(`logged ${all.length}   settled ${settled.length}   settled+open-air-wx ${withWx.length}   usable ${rows.length}${domes ? `   (excluded ${domes} dome)` : ''}`);

  if (rows.length) {
    const tail = rows.slice(-Math.min(12, rows.length));
    console.log('\nmost recent usable games:');
    console.log('  ' + pad('date', 12) + pad('team', 22) + FEATURES.map((f) => padL(f, 13)).join('') + padL('result', 10));
    for (const r of tail) {
      console.log('  ' + pad(r.date, 12) + pad(r.team, 22) +
        r.x.map((v) => padL(v.toFixed(1), 13)).join('') + padL(r.y === 1 ? 'no run' : 'scored', 10));
    }
  }

  if (rows.length < Math.max(8, MIN_USABLE)) {
    console.log(`\nNot enough settled games carry weather yet — have ${rows.length}, want >= ${MIN_USABLE} (ideally 100+).`);
    console.log('Nightly loop that fills this:');
    console.log('  node index.mjs                 # logs tonight\'s legs WITH bet-time weather');
    console.log('  node backtest.mjs autosettle   # next day: grade them from the MLB Stats API');
    console.log('  node weather-eval.mjs          # re-run once the sample grows');
    console.log('');
    return;
  }

  const cv = crossValidate(rows, LAMBDA);
  const dLL = cv.nullLL - cv.wxLL;  // > 0 => weather lowered log-loss (better)
  const dBr = cv.nullBr - cv.wxBr;
  const fmtD = (d) => `${d >= 0 ? '-' : '+'}${Math.abs(d).toFixed(4)} ${d > 0 ? '(better)' : d < 0 ? '(worse)' : ''}`;

  console.log(`\ncross-validated (${cv.folds === rows.length ? 'leave-one-out' : cv.folds + '-fold'}, n=${cv.n}):`);
  console.log(`  log-loss   base ${cv.nullLL.toFixed(4)}    +weather ${cv.wxLL.toFixed(4)}    Δ ${fmtD(dLL)}`);
  console.log(`  Brier      base ${cv.nullBr.toFixed(4)}    +weather ${cv.wxBr.toFixed(4)}    Δ ${fmtD(dBr)}`);

  // full-sample fit, de-standardized, for a directional read on each coefficient.
  const std = standardizer(rows);
  const m = fit(std.map(rows), true, LAMBDA);
  const pbar = mean(rows.map((r) => sigmoid(r.offset)));
  console.log('\nfitted weather effect (L2-shrunk — trust the sign only when Δlog-loss is real):');
  FEATURES.forEach((f, j) => {
    const betaRaw = m.beta[j] / std.sd[j];           // per raw unit
    const pts = betaRaw * pbar * (1 - pbar) * 100;    // ≈ Δ pts of P(no run) per +1 unit near the base
    console.log(`  ${pad(f, 13)} ${(betaRaw >= 0 ? '+' : '') + betaRaw.toFixed(4)} logit/unit  ≈ ${(pts >= 0 ? '+' : '') + pts.toFixed(2)} pts P(no run) per +1 ${f}`);
  });

  console.log('');
  if (dLL <= 0) {
    console.log('VERDICT: weather does NOT help out-of-sample here. Keep it descriptive — it does not belong in the number.');
  } else if (dLL < 0.005) {
    console.log(`VERDICT: only a marginal gain (Δlog-loss ${dLL.toFixed(4)} < 0.005) — within noise at n=${cv.n}. Keep collecting; do NOT ship.`);
  } else {
    console.log(`VERDICT: weather improves out-of-sample calibration (Δlog-loss ${dLL.toFixed(4)}). A SHRUNK term is worth trialing — confirm it holds as n grows first.`);
  }
  console.log('Note: offline test only. The live model (src/model.mjs) stays weather-free until this clearly and repeatedly passes.\n');
}

// ============================================================================
//  FIXED-RULE TEST  (--rule)  —  does the SHIPPED rule beat leaving it off?
// ============================================================================
//  This grades the exact rule index.mjs --weather uses: weatherScoringOddsMult()
//  applied to the model's P(score) odds. It has ZERO free parameters fit to this
//  data, so in-sample metrics are honest (no CV needed, nothing can overfit).
const oddsOf = (p) => p / (1 - p);

// Apply the fixed weather rule to a stored base P(no run), returning the nudged P(no run).
function applyRule(baseNoRun, wx) {
  const mult = weatherScoringOddsMult(wx);
  if (mult === 1) return baseNoRun;
  const O = oddsOf(clamp(1 - baseNoRun)) * mult;   // nudge the SCORING odds
  const pScore = O / (1 + O);
  return 1 - pScore;
}

function ruleRows() {
  return loadPredictions().filter((r) =>
    (r.scoredFirst === 0 || r.scoredFirst === 1) && r.model != null && r.wx && r.wx.dome !== 1
  ).map((r) => ({
    date: r.date, team: r.team,
    y: 1 - r.scoredFirst,          // 1 = no run = Under won
    base: clamp(r.model, 0.02, 0.98),
    adj: clamp(applyRule(r.model, r.wx), 0.02, 0.98),
    mult: weatherScoringOddsMult(r.wx),
    wx: r.wx,
  }));
}

function ruleReport() {
  const rows = ruleRows();
  const moved = rows.filter((r) => Math.abs(r.mult - 1) > 0.001);

  console.log('\n=== FIXED-RULE TEST (does the shipped weather rule earn ON?) ===');
  console.log('rule: weatherScoringOddsMult (extremes-only, capped ±20% scoring odds; dome/retract neutral)');
  console.log(`settled open-air legs: ${rows.length}   moved by the rule: ${moved.length}` +
    (rows.length ? `   (untouched ${rows.length - moved.length})` : ''));

  if (!rows.length) {
    console.log('\nNo settled open-air legs with weather yet. Fill via: node index.mjs  →  node backtest.mjs autosettle\n');
    return;
  }

  if (moved.length) {
    console.log('\nlegs the rule actually moved:');
    console.log('  ' + pad('date', 12) + pad('team', 22) + padL('tempF', 8) + padL('windOut', 9) +
      padL('mult', 8) + padL('base', 9) + padL('nudged', 9) + padL('result', 9));
    for (const r of moved.slice(-15)) {
      console.log('  ' + pad(r.date, 12) + pad(r.team, 22) +
        padL(r.wx.tempF != null ? r.wx.tempF.toFixed(0) : '-', 8) +
        padL(r.wx.windOutMph != null ? r.wx.windOutMph.toFixed(1) : '-', 9) +
        padL(r.mult.toFixed(3), 8) + padL(r.base.toFixed(3), 9) + padL(r.adj.toFixed(3), 9) +
        padL(r.y === 1 ? 'no run' : 'scored', 9));
    }
  }

  // Honest scoring: the rule is parameter-free, so compare base vs nudged directly.
  const baseLL = mean(rows.map((r) => logloss(r.base, r.y)));
  const adjLL = mean(rows.map((r) => logloss(r.adj, r.y)));
  const baseBr = mean(rows.map((r) => (r.base - r.y) ** 2));
  const adjBr = mean(rows.map((r) => (r.adj - r.y) ** 2));
  const dLL = baseLL - adjLL, dBr = baseBr - adjBr;
  const fmtD = (d) => `${d >= 0 ? '-' : '+'}${Math.abs(d).toFixed(4)} ${d > 0 ? '(better)' : d < 0 ? '(worse)' : ''}`;

  // Only the moved legs actually carry information about the rule — report them separately so a
  // few nudged games aren't drowned out by dozens the rule left alone.
  if (moved.length) {
    const mBaseLL = mean(moved.map((r) => logloss(r.base, r.y)));
    const mAdjLL = mean(moved.map((r) => logloss(r.adj, r.y)));
    console.log(`\non the ${moved.length} MOVED legs only:`);
    console.log(`  log-loss   off ${mBaseLL.toFixed(4)}    on ${mAdjLL.toFixed(4)}    Δ ${fmtD(mBaseLL - mAdjLL)}`);
  }

  console.log(`\nall ${rows.length} open-air legs (rule off vs on):`);
  console.log(`  log-loss   off ${baseLL.toFixed(4)}    on ${adjLL.toFixed(4)}    Δ ${fmtD(dLL)}`);
  console.log(`  Brier      off ${baseBr.toFixed(4)}    on ${adjBr.toFixed(4)}    Δ ${fmtD(dBr)}`);

  console.log('');
  if (moved.length < 5) {
    console.log(`VERDICT: only ${moved.length} legs hit an extreme so far — not enough to judge. Keep collecting; leave --weather OFF.`);
  } else if (dLL <= 0) {
    console.log('VERDICT: turning the rule ON does NOT help out-of-sample. Leave --weather OFF.');
  } else if (dLL < 0.005) {
    console.log(`VERDICT: marginal gain (Δ ${dLL.toFixed(4)} < 0.005) — within noise. Keep collecting before flipping --weather on.`);
  } else {
    console.log(`VERDICT: the fixed rule improves calibration (Δlog-loss ${dLL.toFixed(4)}). Worth trialing --weather — confirm it holds as n grows.`);
  }
  console.log('Note: offline test only. index.mjs runs weather-free unless you pass --weather / WEATHER_MODEL=1.\n');
}

// ---- synthetic self-test (validates the math without real data) ----------
function mulberry32(seed) {
  return function () { let t = (seed += 0x6D2B79F5); t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function selftest() {
  const rng = mulberry32(7);
  // Truth: P(no run) really does fall with wind blowing out and rise with heat.
  const rows = [];
  for (let i = 0; i < 400; i++) {
    const base = 0.60 + 0.18 * rng();
    const windOut = rng() * 30 - 15;          // -15..+15 mph
    const temp = 60 + rng() * 40;             // 60..100 F
    const trueLogit = logit(base) - 0.10 * windOut + 0.018 * (temp - 80);
    const y = rng() < sigmoid(trueLogit) ? 1 : 0;
    rows.push({ date: '2026-01-01', team: `T${i}`, y, offset: logit(base), x: [windOut, temp] });
  }
  const cv = crossValidate(rows, LAMBDA);
  const dLL = cv.nullLL - cv.wxLL;
  console.log('\n=== weather-eval SELF-TEST (synthetic data with a REAL weather effect) ===');
  console.log(`n=${cv.n}  log-loss base ${cv.nullLL.toFixed(4)}  +weather ${cv.wxLL.toFixed(4)}  Δ ${dLL.toFixed(4)} (>0 = weather helps OOS)`);
  const std = standardizer(rows);
  const m = fit(std.map(rows), true, LAMBDA);
  console.log(`fitted (standardized) beta: windOut ${m.beta[0].toFixed(3)} (expect <0), temp ${m.beta[1].toFixed(3)} (expect >0)`);
  const pass = dLL > 0 && m.beta[0] < 0 && m.beta[1] > 0;
  console.log(pass ? 'SELF-TEST PASS: the harness recovers a genuine weather signal and it helps out-of-sample.' : 'SELF-TEST FAIL: investigate the fitter/CV.');
  console.log('');
}

if (args.includes('--selftest')) selftest();
else if (args.includes('--rule')) ruleReport();
else report();
