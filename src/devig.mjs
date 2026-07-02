// Odds conversion + vig removal helpers.

export function americanToDecimal(a) {
  return a > 0 ? 1 + a / 100 : 1 + 100 / -a;
}

export function decimalToAmerican(d) {
  return d >= 2 ? Math.round((d - 1) * 100) : -Math.round(100 / (d - 1));
}

export function fmtAmerican(d) {
  const a = decimalToAmerican(d);
  return a > 0 ? `+${a}` : `${a}`;
}

export const impliedFromDecimal = (d) => 1 / d;

// Two-way no-vig fair probability of the "under" side, given both decimal prices.
export function noVigTwoWay(decUnder, decOver) {
  const pu = 1 / decUnder;
  const po = 1 / decOver;
  return pu / (pu + po);
}

// Consensus no-vig fair across multiple books (only those quoting both sides).
// Returns { fair, nBooks } or null if no book has a two-way market.
export function consensusNoVig(books) {
  const fairs = [];
  for (const b of Object.values(books)) {
    if (b.under && b.over) fairs.push(noVigTwoWay(b.under, b.over));
  }
  if (!fairs.length) return null;
  return { fair: fairs.reduce((a, c) => a + c, 0) / fairs.length, nBooks: fairs.length };
}

// Best (highest decimal => best payout) under price across books.
export function bestUnder(books) {
  let best = 0, book = null;
  for (const [name, b] of Object.entries(books)) {
    if (b.under && b.under > best) { best = b.under; book = name; }
  }
  return best ? { dec: best, book } : null;
}

// Best (highest decimal => best payout) over price across books.
export function bestOver(books) {
  let best = 0, book = null;
  for (const [name, b] of Object.entries(books)) {
    if (b.over && b.over > best) { best = b.over; book = name; }
  }
  return best ? { dec: best, book } : null;
}
