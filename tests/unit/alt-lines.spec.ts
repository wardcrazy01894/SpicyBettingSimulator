/**
 * Synthetic alternate spreads (PLAN.md §5.2e). The pinned prices are the output
 * of `node scripts/alt-spread-model.mjs`, whose float re-implementation is
 * independent of the BigInt one under test.
 */
import { describe, expect, it } from 'vitest';

import {
  ALT_SPREAD_LEAGUES,
  ALT_SPREAD_MAX_SHIFT_TENTHS,
  ALT_SPREAD_MODEL,
  ALT_SPREAD_STEP_TENTHS,
  altSpreadLadder,
  altSpreadPrice,
  isAltSpreadLeague,
  isMoneylineRung,
} from '../../src/shared/alt-lines.js';
import { americanToPrice } from '../../src/shared/odds.js';
import { validatePlaceBet } from '../../src/shared/validate.js';
import type { League, SpreadMarket } from '../../src/shared/types.js';

function spread(homeTenths: number, homePrice = -110, awayPrice = -110): SpreadMarket {
  return { homeTenths, homePrice, awayTenths: -homeTenths, awayPrice };
}

/** Implied probability of an American price, as a float — assertions only. */
function implied(american: number): number {
  const price = americanToPrice(american);
  return Number(price.den) / Number(price.num);
}

const SIGMA: Readonly<Record<(typeof ALT_SPREAD_LEAGUES)[number], number>> = {
  nfl: 13.5,
  ncaaf: 15.8,
  nba: 13.5,
  ncaab: 12,
};

describe('ALT_SPREAD_MODEL', () => {
  it.each(ALT_SPREAD_LEAGUES)('%s gauss is the normal curve at its sigma', (league) => {
    const sigma = SIGMA[league];
    const { gauss } = ALT_SPREAD_MODEL[league];
    // Four sigmas of reach, sampled every half point.
    expect(gauss.length).toBe(Math.ceil(4 * sigma * 2) + 1);
    gauss.forEach((value, half) => {
      const distance = half / 2;
      const want = Math.round(1_000_000 * Math.exp(-(distance * distance) / (2 * sigma * sigma)));
      expect(value).toBe(want);
    });
  });

  it('puts the football key numbers above their neighbours, and no ties in basketball', () => {
    const { key } = ALT_SPREAD_MODEL.nfl;
    expect(key[3]).toBeGreaterThan(2 * (key[2] ?? 0));
    expect(key[7]).toBeGreaterThan(key[6] ?? 0);
    expect(key[7]).toBeGreaterThan(key[8] ?? 0);
    // College football: the same numbers, at half strength.
    ALT_SPREAD_MODEL.ncaaf.key.forEach((value, margin) => {
      const nfl = ALT_SPREAD_MODEL.nfl.key[margin] ?? 0;
      expect(Math.abs(value - (1000 + (nfl - 1000) / 2))).toBeLessThanOrEqual(1);
    });
    expect(ALT_SPREAD_MODEL.nba.key).toEqual([0]);
    expect(ALT_SPREAD_MODEL.ncaab.key).toEqual([0]);
  });
});

describe('altSpreadPrice', () => {
  it('returns the book price, untouched, at the book line', () => {
    const book = spread(-35, -115, -105);
    expect(altSpreadPrice('nfl', book, 'home', -35)).toBe(-115);
    expect(altSpreadPrice('nfl', book, 'away', 35)).toBe(-105);
  });

  it('matches the generator script on an NFL -3.5 (-110/-110) ladder', () => {
    const book = spread(-35);
    // Crossing 3 is the expensive step; the script prints these.
    expect(altSpreadPrice('nfl', book, 'home', -30)).toBe(-133);
    expect(altSpreadPrice('nfl', book, 'home', -25)).toBe(-159);
    expect(altSpreadPrice('nfl', book, 'home', -45)).toBe(102);
    expect(altSpreadPrice('nfl', book, 'home', -70)).toBe(153);
    expect(altSpreadPrice('nfl', book, 'home', -85)).toBe(186);
    expect(altSpreadPrice('nfl', book, 'home', 15)).toBe(-218);
  });

  it('matches the generator script in the other three leagues', () => {
    expect(altSpreadPrice('ncaaf', spread(-70), 'home', -30)).toBe(-188);
    expect(altSpreadPrice('ncaaf', spread(-70), 'home', -120)).toBe(150);
    expect(altSpreadPrice('nba', spread(-45), 'home', -95)).toBe(170);
    expect(altSpreadPrice('nba', spread(-45), 'home', -25)).toBe(-143);
    expect(altSpreadPrice('ncaab', spread(-45), 'home', -95)).toBe(185);
    expect(altSpreadPrice('ncaab', spread(-45), 'home', -25)).toBe(-148);
  });

  it('charges more to cross a key number than to move the same distance off one', () => {
    // -3.5 → -2.5 crosses 3; -5.5 → -4.5 crosses 5. Same point, different price.
    const across3 = implied(altSpreadPrice('nfl', spread(-35), 'home', -25) ?? 0) - implied(-110);
    const across5 = implied(altSpreadPrice('nfl', spread(-55), 'home', -45) ?? 0) - implied(-110);
    expect(across3).toBeGreaterThan(2 * across5);
  });

  it.each(ALT_SPREAD_LEAGUES)(
    '%s: more points never pays more, on either side',
    (league: League) => {
      for (const homeTenths of [-140, -70, -35, -30, -10, 0, 25, 65]) {
        for (const side of ['home', 'away'] as const) {
          const ladder = altSpreadLadder(league, spread(homeTenths, -112, -108), side);
          expect(ladder).toHaveLength(21);
          for (let i = 1; i < ladder.length; i++) {
            const easier = ladder[i];
            const harder = ladder[i - 1];
            if (easier === undefined || harder === undefined) throw new Error('unreachable');
            expect(easier.lineTenths - harder.lineTenths).toBe(ALT_SPREAD_STEP_TENTHS);
            expect(implied(easier.americanPrice)).toBeGreaterThanOrEqual(
              implied(harder.americanPrice),
            );
          }
        }
      }
    },
  );

  it.each(ALT_SPREAD_LEAGUES)('%s: both sides of every rung keep a hold', (league: League) => {
    for (const homeTenths of [-140, -70, -35, -30, 0, 25]) {
      const book = spread(homeTenths, -115, -105);
      for (
        let shift = -ALT_SPREAD_MAX_SHIFT_TENTHS;
        shift <= ALT_SPREAD_MAX_SHIFT_TENTHS;
        shift += ALT_SPREAD_STEP_TENTHS
      ) {
        const home = altSpreadPrice(league, book, 'home', homeTenths + shift);
        const away = altSpreadPrice(league, book, 'away', -(homeTenths + shift));
        if (home === null || away === null) throw new Error('rung missing');
        // The two sides of ONE line: their implied probabilities never sum
        // under 1, so no rung can be bet both ways for a guaranteed profit.
        expect(implied(home) + implied(away)).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('prices the away side from the away line', () => {
    const book = spread(-35);
    // Away +3.5 is the book line; +4.5 is one point easier and crosses nothing
    // the home side does not: it mirrors home -4.5 on the other side of 4.
    expect(altSpreadPrice('nfl', book, 'away', 45)).toBeLessThan(-110);
    expect(altSpreadPrice('nfl', book, 'away', 25)).toBeGreaterThan(100);
  });

  describe('with the book moneyline', () => {
    it('a pick-em rung pays exactly the moneyline, on both sides', () => {
      for (const league of ['nfl', 'ncaaf', 'nba', 'ncaab'] as const) {
        const book = spread(-45);
        expect(altSpreadPrice(league, book, 'home', 0, -198)).toBe(-198);
        expect(altSpreadPrice(league, book, 'away', 0, 164)).toBe(164);
      }
    });

    it('in basketball the half point either side of pick-em is the moneyline too', () => {
      for (const league of ['nba', 'ncaab'] as const) {
        const book = spread(-45);
        expect(altSpreadPrice(league, book, 'home', -5, -198)).toBe(-198);
        expect(altSpreadPrice(league, book, 'home', 5, -198)).toBe(-198);
        expect(altSpreadPrice(league, book, 'away', 5, 164)).toBe(164);
        expect(altSpreadPrice(league, book, 'away', -5, 164)).toBe(164);
        expect(isMoneylineRung(league, 5)).toBe(true);
        expect(isMoneylineRung(league, 10)).toBe(false);
      }
      // Football can end level: only the pick-em itself is the moneyline.
      expect(isMoneylineRung('nfl', 0)).toBe(true);
      expect(isMoneylineRung('nfl', 5)).toBe(false);
      expect(isMoneylineRung('ncaaf', -5)).toBe(false);
      expect(isMoneylineRung('mlb', 0)).toBe(false);
    });

    it('leaves the book line and every unaffected rung as they were', () => {
      const book = spread(-45, -112, -108);
      expect(altSpreadPrice('nba', book, 'home', -45, -198)).toBe(-112);
      // A rung the moneyline does not bound prices exactly as it does without one.
      expect(altSpreadPrice('nba', book, 'home', -95, -198)).toBe(
        altSpreadPrice('nba', book, 'home', -95),
      );
      expect(altSpreadPrice('nba', book, 'home', -35, -198)).toBe(
        altSpreadPrice('nba', book, 'home', -35),
      );
    });

    it('no rung with points in hand is cheaper than the moneyline, none laying points dearer', () => {
      const book = spread(-25);
      // The model alone puts NFL home +0.5 at a lower price than a -400 moneyline would.
      const modelled = altSpreadPrice('nfl', book, 'home', 5);
      expect(modelled).not.toBeNull();
      expect(implied(modelled ?? 0)).toBeLessThan(implied(-400));
      expect(altSpreadPrice('nfl', book, 'home', 5, -400)).toBe(-400);
      // And laying half a point cannot cost more than a cheap moneyline.
      const laying = altSpreadPrice('nfl', book, 'home', -5);
      expect(implied(laying ?? 0)).toBeGreaterThan(implied(-112));
      expect(altSpreadPrice('nfl', book, 'home', -5, -112)).toBe(-112);
    });

    it('ignores a moneyline that contradicts the spread, and an absent one', () => {
      const book = spread(-45);
      // Laying 4.5 at -110 but only +120 to win outright: not an anchor.
      expect(altSpreadPrice('nba', book, 'home', 0, 120)).toBe(
        altSpreadPrice('nba', book, 'home', 0),
      );
      // Getting 4.5 at -110 but -150 to win outright: likewise.
      expect(altSpreadPrice('nba', book, 'away', 0, -150)).toBe(
        altSpreadPrice('nba', book, 'away', 0),
      );
      expect(altSpreadPrice('nba', book, 'home', 0, null)).toBe(
        altSpreadPrice('nba', book, 'home', 0),
      );
      // Not a legal American price.
      expect(altSpreadPrice('nba', book, 'home', 0, 50)).toBe(
        altSpreadPrice('nba', book, 'home', 0),
      );
    });

    it('a rung is always the model price or the moneyline, never better than both', () => {
      // An absurdly cheap moneyline for the spread (a 14-point favourite at
      // -140) passes the contradiction check, and the bound then hands rungs
      // that lay points the moneyline's price. That is no gift the moneyline
      // cell is not already giving: the rung is a HARDER bet at the same price.
      const book = spread(-140, -115, -115);
      for (const side of ['home', 'away'] as const) {
        const ml = side === 'home' ? -140 : -130;
        const withMl = altSpreadLadder('nfl', book, side, ml);
        const model = altSpreadLadder('nfl', book, side);
        withMl.forEach((rung, i) => {
          expect([model[i]?.americanPrice, ml]).toContain(rung.americanPrice);
        });
      }
      expect(altSpreadPrice('nfl', book, 'home', -95, -140)).toBe(-140);
    });

    it('when the book line is itself a basketball half point, pick-em still pays the moneyline', () => {
      const book = spread(-5, -110, -110);
      expect(altSpreadPrice('nba', book, 'home', -5, -118)).toBe(-110); // the book's own line
      expect(altSpreadPrice('nba', book, 'home', 0, -118)).toBe(-118);
      expect(altSpreadPrice('nba', book, 'home', 5, -118)).toBe(-118);
    });

    it.each(ALT_SPREAD_LEAGUES)('%s: the ladder stays in order with a moneyline', (league) => {
      const cases: readonly (readonly [number, number, number])[] = [
        [-45, -198, 164],
        [-25, -142, 120],
        [-15, -122, 102],
        [-70, -320, 255],
        [35, 142, -170],
      ];
      for (const [homeTenths, mlHome, mlAway] of cases) {
        for (const side of ['home', 'away'] as const) {
          const ml = side === 'home' ? mlHome : mlAway;
          const ladder = altSpreadLadder(league, spread(homeTenths), side, ml);
          expect(ladder).toHaveLength(21);
          for (let i = 1; i < ladder.length; i++) {
            const easier = ladder[i];
            const harder = ladder[i - 1];
            if (easier === undefined || harder === undefined) throw new Error('unreachable');
            expect(implied(easier.americanPrice)).toBeGreaterThanOrEqual(
              implied(harder.americanPrice),
            );
          }
          const pickem = ladder.find((rung) => rung.lineTenths === 0);
          if (pickem !== undefined) expect(pickem.americanPrice).toBe(ml);
        }
      }
    });
  });

  it('refuses what is not on the ladder', () => {
    const book = spread(-35);
    expect(altSpreadPrice('mlb', spread(-15), 'home', -25)).toBeNull();
    expect(altSpreadPrice('nfl', book, 'home', -32)).toBeNull(); // off the half-point grid
    expect(altSpreadPrice('nfl', book, 'home', -35 + ALT_SPREAD_MAX_SHIFT_TENTHS + 5)).toBeNull();
    expect(altSpreadPrice('nfl', book, 'home', -35 - ALT_SPREAD_MAX_SHIFT_TENTHS - 5)).toBeNull();
    expect(altSpreadPrice('nfl', book, 'home', 1.5)).toBeNull();
    // A book line that is itself off the grid, or whose sides disagree.
    expect(altSpreadPrice('nfl', spread(-33), 'home', -28)).toBeNull();
    expect(
      altSpreadPrice(
        'nfl',
        { homeTenths: -35, homePrice: -110, awayTenths: 40, awayPrice: -110 },
        'home',
        -25,
      ),
    ).toBeNull();
    // A book price that is not a price.
    expect(altSpreadPrice('nfl', spread(-35, 50, -110), 'home', -25)).toBeNull();
  });

  it('never returns a price outside the schema bounds or a float', () => {
    for (const league of ALT_SPREAD_LEAGUES) {
      for (const homeTenths of [-395, -200, -35, 0, 200, 395]) {
        for (const rung of altSpreadLadder(league, spread(homeTenths, -2000, 1100), 'home')) {
          expect(Number.isSafeInteger(rung.americanPrice)).toBe(true);
          expect(Math.abs(rung.americanPrice)).toBeGreaterThanOrEqual(100);
          expect(Math.abs(rung.americanPrice)).toBeLessThanOrEqual(100_000);
        }
      }
    }
  });
});

describe('validatePlaceBet — altLineTenths', () => {
  const body = (leg: Record<string, unknown>, betType = 'straight'): unknown => ({
    league: 'nfl',
    betType,
    stakeCents: 500,
    ...(betType === 'teaser' ? { teaserPoints: 60 } : {}),
    legs: betType === 'straight' ? [leg] : [leg, { gameId: 'g2', market: 'spread', side: 'home' }],
  });
  const spreadLeg = { gameId: 'g1', market: 'spread', side: 'home' };

  it('carries a half-point line through on a spread leg', () => {
    const result = validatePlaceBet(body({ ...spreadLeg, altLineTenths: -25 }));
    expect(result.ok && result.value.legs[0]).toEqual({ ...spreadLeg, altLineTenths: -25 });
    // Whole numbers and pick'em are on the grid too.
    expect(validatePlaceBet(body({ ...spreadLeg, altLineTenths: 0 })).ok).toBe(true);
    expect(validatePlaceBet(body({ ...spreadLeg, altLineTenths: 30 })).ok).toBe(true);
  });

  it('treats null like absent, and leaves an ordinary leg exactly as it was', () => {
    const result = validatePlaceBet(body({ ...spreadLeg, altLineTenths: null }));
    expect(result.ok && result.value.legs[0]).toEqual(spreadLeg);
  });

  it.each([
    ['off the half-point grid', { ...spreadLeg, altLineTenths: -27 }],
    ['a float', { ...spreadLeg, altLineTenths: -2.5 }],
    ['a string', { ...spreadLeg, altLineTenths: '-25' }],
    ['past the line bound', { ...spreadLeg, altLineTenths: 4005 }],
    ['on a total', { gameId: 'g1', market: 'total', side: 'over', altLineTenths: 445 }],
    ['on a moneyline', { gameId: 'g1', market: 'moneyline', side: 'home', altLineTenths: -25 }],
  ])('refuses %s, naming the field', (_name, leg) => {
    const result = validatePlaceBet(body(leg));
    expect(result).toMatchObject({ ok: false, field: 'legs[0].altLineTenths' });
  });

  it('refuses an alternate line in a teaser, and allows it in a parlay', () => {
    const leg = { ...spreadLeg, altLineTenths: -25 };
    expect(validatePlaceBet(body(leg, 'teaser'))).toMatchObject({
      ok: false,
      message: 'an alternate line cannot be teased',
      field: 'legs[0].altLineTenths',
    });
    expect(validatePlaceBet(body(leg, 'parlay')).ok).toBe(true);
  });
});

describe('isAltSpreadLeague', () => {
  it('is football and basketball, never MLB', () => {
    expect(ALT_SPREAD_LEAGUES).toEqual(['nfl', 'ncaaf', 'nba', 'ncaab']);
    expect(isAltSpreadLeague('mlb')).toBe(false);
    expect(isAltSpreadLeague('nba')).toBe(true);
  });
});
