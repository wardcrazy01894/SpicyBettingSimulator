// Generates the two integer tables behind synthetic ALTERNATE SPREADS
// (`ALT_SPREAD_MODEL` in src/shared/alt-lines.ts) and prints sample ladders, so
// every number in that file is a script output, never a guess (CLAUDE.md rule 2).
//
//   node scripts/alt-spread-model.mjs          # the fit, and sample ladders
//   node scripts/alt-spread-model.mjs --json   # the ALT_SPREAD_MODEL literal
//
// THE MODEL (docs/alt-spreads.md). A game's final HOME margin m is an integer
// with weight
//
//     w(m) = exp(-(m - mu)^2 / (2 sigma^2)) * K(|m|)
//
// where mu is the book's own spread (home -3.5 => mu = +3.5), sigma is the
// league's margin-vs-spread standard deviation, and K is a per-margin
// multiplier that puts the football KEY NUMBERS back: a plain normal says a
// 3-point game is as likely as a 2-point one, and the NFL lands on 3 about
// 15% of the time. K is 1 for basketball apart from K(0) = 0 (no ties).
//
// `gauss` below is the first factor sampled every HALF point (index = distance
// from mu in half points), scaled to 1,000,000; `key` is K in thousandths.
// The runtime (src/shared/alt-lines.ts) only ever multiplies and adds them.
//
// K for the NFL is FITTED: iterate K <- K * observed / modelled until the
// model's |margin| frequencies, averaged over an assumed mix of closing
// spreads, reproduce the published table. Margins past the table keep K = 1.

/** % of NFL games by absolute final margin, 1999-2025, 7,276 games (docs/alt-spreads.md). */
const NFL_MARGIN_PCT = [
  0.21, 4.16, 4.05, 15.12, 4.88, 3.57, 5.99, 9.03, 3.72, 1.61, 5.51, 2.35, 1.65, 2.76, 4.88, 1.5,
  2.12, 3.57, 2.32, 1.18, 2.14, 2.65,
];

/**
 * ASSUMED mix of NFL closing spreads (favourite by s points : relative weight).
 * Not measured — a round-number sketch of "most games close between 1 and 7".
 * The fit is insensitive to it: the script prints K under a flat mix beside it.
 */
const NFL_SPREAD_MIX = {
  1: 8,
  2: 9,
  3: 16,
  4: 9,
  5: 6,
  6: 8,
  7: 12,
  8: 5,
  9: 5,
  10: 6,
  11: 3,
  12: 2,
  13: 3,
  14: 4,
};
const FLAT_MIX = Object.fromEntries(Object.keys(NFL_SPREAD_MIX).map((s) => [s, 1]));

/** sigma of (final margin - closing spread), points. Sources in docs/alt-spreads.md. */
const SIGMA = { nfl: 13.5, ncaaf: 15.8, nba: 13.5, ncaab: 12 };

/** How far the tables reach, in sigmas. Past it the weight is treated as zero. */
const REACH_SIGMAS = 4;
const GAUSS_SCALE = 1_000_000;
const KEY_SCALE = 1000;

const density = (distance, sigma) => Math.exp(-(distance * distance) / (2 * sigma * sigma));

function fitKey(sigma, observedPct, mix) {
  const top = observedPct.length - 1;
  const reach = Math.ceil(REACH_SIGMAS * sigma) + 20;
  let key = observedPct.map(() => 1);
  const k = (m) => (Math.abs(m) <= top ? key[Math.abs(m)] : 1);
  const mixTotal = Object.values(mix).reduce((a, b) => a + b, 0);
  for (let pass = 0; pass < 200; pass++) {
    const modelled = observedPct.map(() => 0);
    for (const [spread, weight] of Object.entries(mix)) {
      const mu = Number(spread);
      let total = 0;
      const w = new Map();
      for (let m = -reach; m <= reach; m++) {
        const value = density(m - mu, sigma) * k(m);
        w.set(m, value);
        total += value;
      }
      for (const [m, value] of w) {
        if (Math.abs(m) <= top) modelled[Math.abs(m)] += ((weight / mixTotal) * value) / total;
      }
    }
    key = key.map((value, a) => (value * (observedPct[a] / 100)) / modelled[a]);
  }
  return key;
}

const nflKey = fitKey(SIGMA.nfl, NFL_MARGIN_PCT, NFL_SPREAD_MIX);
const nflKeyFlat = fitKey(SIGMA.nfl, NFL_MARGIN_PCT, FLAT_MIX);

/**
 * College football has NO published margin table we could find, so its key
 * numbers are the NFL's at HALF strength: K = 1 + (K_nfl - 1) / 2. The same
 * scoring makes the same numbers matter; wider talent gaps make them matter
 * less. An assumption, stated as one in docs/alt-spreads.md.
 */
const ncaafKey = nflKey.map((value) => 1 + (value - 1) / 2);
/** Basketball: smooth, and a game cannot end level. */
const basketballKey = [0];

function gaussTable(sigma) {
  const halfPoints = Math.ceil(REACH_SIGMAS * sigma * 2);
  return Array.from({ length: halfPoints + 1 }, (_, h) =>
    Math.round(GAUSS_SCALE * density(h / 2, sigma)),
  );
}
const scaled = (key) => key.map((value) => Math.round(KEY_SCALE * value));

export const MODEL = {
  nfl: { gauss: gaussTable(SIGMA.nfl), key: scaled(nflKey) },
  ncaaf: { gauss: gaussTable(SIGMA.ncaaf), key: scaled(ncaafKey) },
  nba: { gauss: gaussTable(SIGMA.nba), key: scaled(basketballKey) },
  ncaab: { gauss: gaussTable(SIGMA.ncaab), key: scaled(basketballKey) },
};

// --- a float re-implementation of the runtime, for the sample ladders only ---
function weights(league, homeTenths) {
  const { gauss, key } = MODEL[league];
  const centre = -homeTenths / 5; // mu in half points
  const out = [];
  for (let m = Math.ceil((centre - gauss.length + 1) / 2); 2 * m - centre < gauss.length; m++) {
    const g = gauss[Math.abs(2 * m - centre)];
    const k = Math.abs(m) < key.length ? key[Math.abs(m)] : KEY_SCALE;
    out.push([m, g * k]);
  }
  return out;
}
function coverOdds(league, homeTenths, side, lineTenths) {
  let win = 0;
  let lose = 0;
  for (const [m, w] of weights(league, homeTenths)) {
    const edge = side === 'home' ? m * 10 + lineTenths : -m * 10 + lineTenths;
    if (edge > 0) win += w;
    else if (edge < 0) lose += w;
  }
  return win / lose;
}
const implied = (a) => (a > 0 ? 100 / (a + 100) : -a / (-a + 100));
export function price(league, homeTenths, homePrice, awayPrice, side, lineTenths) {
  const own = side === 'home' ? homePrice : awayPrice;
  const other = side === 'home' ? awayPrice : homePrice;
  const mainLine = side === 'home' ? homeTenths : -homeTenths;
  if (lineTenths === mainLine) return own;
  const odds =
    (coverOdds(league, homeTenths, side, lineTenths) * (implied(own) / implied(other))) /
    coverOdds(league, homeTenths, side, mainLine);
  const p = (odds / (1 + odds)) * Math.max(1, implied(own) + implied(other));
  return p >= 0.5 ? -Math.ceil((100 * p) / (1 - p) - 1e-9) : Math.floor((100 * (1 - p)) / p + 1e-9);
}

const fmt = (a) => (a > 0 ? `+${a}` : `${a}`);
const line = (t) => (t > 0 ? `+${t / 10}` : `${t / 10}`);
function ladder(league, homeTenths) {
  const rungs = [];
  for (let shift = -50; shift <= 50; shift += 5) {
    const l = homeTenths + shift;
    rungs.push(`${line(l)} ${fmt(price(league, homeTenths, -110, -110, 'home', l))}`);
  }
  return rungs.join(' | ');
}

// Print only when run as a script; an importer wants `MODEL` and `price`.
const direct = (process.argv[1] ?? '').endsWith('alt-spread-model.mjs');
if (!direct) {
  // imported — nothing to print
} else if (process.argv[2] === '--json') {
  // One league per block, ready to paste over ALT_SPREAD_MODEL's body.
  for (const [league, table] of Object.entries(MODEL)) {
    console.log(`  ${league}: {`);
    console.log(`    gauss: [${table.gauss.join(', ')}],`);
    console.log(`    key: [${table.key.join(', ')}],`);
    console.log('  },');
  }
} else {
  console.log('NFL K (fitted, assumed spread mix) vs K under a flat mix:');
  nflKey.forEach((value, a) =>
    console.log(
      `  |m|=${String(a).padStart(2)}  K=${value.toFixed(3)}  flat=${nflKeyFlat[a].toFixed(3)}`,
    ),
  );
  for (const [league, lines] of Object.entries({
    nfl: [-35, -30, -70, -15, -100],
    ncaaf: [-35, -70, -140],
    nba: [-45],
    ncaab: [-45],
  })) {
    for (const homeTenths of lines) {
      console.log(`\n${league} home ${line(homeTenths)} (-110/-110):`);
      console.log(`  ${ladder(league, homeTenths)}`);
    }
  }
}
