/**
 * Alternate spreads in the slip (PLAN.md §5.2e): the picker's rungs, the
 * reducer's move, the wire body, persistence, and re-pricing on edit. Prices
 * are the NFL −3.5 (−110/−110) ladder `scripts/alt-spread-model.mjs` prints.
 */

import { describe, expect, it } from 'vitest';

import { altRungLabel } from '../../src/web/lib/labels.js';
import { altBookFor } from '../../src/web/lib/lines.js';
import { refreshSlipLegs } from '../../src/web/state/edit-bet.js';
import {
  applyLineChange,
  buildPlaceBetRequest,
  computePreview,
} from '../../src/web/state/slip-preview.js';
import {
  altResetNotice,
  altRungs,
  emptySlipState,
  isAltLeg,
  isAltRungOf,
  parlayFullNotice,
  parseStoredSlip,
  serialiseSlip,
  slipReducer,
} from '../../src/web/state/slip-reducer.js';
import type { SlipLeg, SlipState } from '../../src/web/state/slip-reducer.js';
import { betView, gameCard, localMs } from './factories.js';
import type { GameLinesView } from '../../src/shared/api-types.js';
import type { League, Side } from '../../src/shared/types.js';

const KICKOFF = localMs(2026, 11, 29, 13);
const MAX_LEGS = 25;

function lines(homeTenths = -35): GameLinesView {
  return {
    provider: 'DraftKings',
    capturedAt: KICKOFF - 7_200_000,
    seenAt: KICKOFF - 60_000,
    stale: false,
    spread: {
      homeTenths,
      homePrice: -110,
      awayTenths: -homeTenths,
      awayPrice: -110,
      provider: 'DraftKings',
    },
    total: { tenths: 455, overPrice: -110, underPrice: -110, provider: 'DraftKings' },
    moneyline: { homePrice: -198, awayPrice: 164, provider: 'DraftKings' },
  };
}

/** A spread leg as the board hands it to the slip: at the book line, with its ladder. */
function spreadLeg(gameId: string, side: Side = 'home', league: League = 'nfl'): SlipLeg {
  const altBook = altBookFor(league, lines(), 'spread', side);
  const lineTenths = side === 'home' ? -35 : 35;
  return {
    ...(altBook === null ? {} : { altBook }),
    gameId,
    league,
    market: 'spread',
    side,
    lineTenths,
    americanPrice: -110,
    label: side === 'home' ? 'HOME -3.5' : 'AWAY +3.5',
    kickoffAt: KICKOFF,
    homeAbbr: 'HOME',
    awayAbbr: 'AWAY',
  };
}

function totalLeg(gameId: string): SlipLeg {
  return {
    gameId,
    league: 'nfl',
    market: 'total',
    side: 'over',
    lineTenths: 455,
    americanPrice: -110,
    label: 'Over 45.5',
    kickoffAt: KICKOFF,
    homeAbbr: 'HOME',
    awayAbbr: 'AWAY',
  };
}

function withLegs(...legs: readonly SlipLeg[]): SlipState {
  return legs.reduce<SlipState>(
    (state, leg) => slipReducer(state, { type: 'TOGGLE_LEG', leg, maxLegs: MAX_LEGS }),
    emptySlipState('nfl'),
  );
}

function move(state: SlipState, lineTenths: number, gameId = 'g1', side: Side = 'home'): SlipState {
  return slipReducer(state, { type: 'SET_ALT_LINE', gameId, side, lineTenths });
}

describe('altBookFor', () => {
  it('is the book spread from one side, for a league with a ladder', () => {
    expect(altBookFor('nfl', lines(), 'spread', 'home')).toEqual({
      lineTenths: -35,
      americanPrice: -110,
      otherPrice: -110,
      // This side's moneyline: what a pick'em rung pays.
      moneylinePrice: -198,
    });
    expect(altBookFor('nfl', lines(), 'spread', 'away')?.moneylinePrice).toBe(164);
    expect(altBookFor('nfl', { ...lines(), moneyline: null }, 'spread', 'home')).toEqual({
      lineTenths: -35,
      americanPrice: -110,
      otherPrice: -110,
    });
    expect(altBookFor('nba', lines(), 'spread', 'away')?.lineTenths).toBe(35);
  });

  it('is null for MLB, for another market, and with no spread posted', () => {
    expect(altBookFor('mlb', lines(), 'spread', 'home')).toBeNull();
    expect(altBookFor('nfl', lines(), 'total', 'over')).toBeNull();
    expect(altBookFor('nfl', lines(), 'moneyline', 'home')).toBeNull();
    expect(altBookFor('nfl', { ...lines(), spread: null }, 'spread', 'home')).toBeNull();
    expect(altBookFor('nfl', null, 'spread', 'home')).toBeNull();
  });
});

describe('altRungs', () => {
  it('is 5 points either side of the book line, the book price in the middle', () => {
    const rungs = altRungs(spreadLeg('g1'));
    expect(rungs).toHaveLength(21);
    expect(rungs[0]).toEqual({ lineTenths: -85, americanPrice: 186 });
    expect(rungs[10]).toEqual({ lineTenths: -35, americanPrice: -110 });
    expect(rungs[20]).toEqual({ lineTenths: 15, americanPrice: -218 });
  });

  it('the pick-em rung is the book moneyline; without one it is the model price', () => {
    const leg = spreadLeg('g1');
    expect(leg.altBook?.moneylinePrice).toBe(-198);
    expect(altRungs(leg).find((r) => r.lineTenths === 0)?.americanPrice).toBe(-198);
    const { moneylinePrice: _none, ...bare } = leg.altBook ?? {
      lineTenths: 0,
      americanPrice: 0,
      otherPrice: 0,
    };
    const modelled = altRungs({ ...leg, altBook: bare }).find((r) => r.lineTenths === 0);
    expect(modelled?.americanPrice).toBe(-196);
    // The away side reads the away moneyline.
    expect(altRungs(spreadLeg('g1', 'away')).find((r) => r.lineTenths === 0)?.americanPrice).toBe(
      164,
    );
  });

  it('is empty for a leg with no ladder', () => {
    expect(altRungs(totalLeg('g1'))).toEqual([]);
    expect(altRungs(spreadLeg('g1', 'home', 'mlb'))).toEqual([]);
  });

  it('labels a rung, and marks the book line', () => {
    expect(altRungLabel({ lineTenths: -25, americanPrice: -159 }, -35)).toBe('-2.5 · -159');
    expect(altRungLabel({ lineTenths: -35, americanPrice: -110 }, -35)).toBe('-3.5 · -110 (book)');
    expect(altRungLabel({ lineTenths: 15, americanPrice: -218 }, -35)).toBe('+1.5 · -218');
  });
});

describe('SET_ALT_LINE', () => {
  it('moves the leg to the rung: line, price and label', () => {
    const moved = move(withLegs(spreadLeg('g1')), -25);
    const leg = moved.slip.legs[0];
    expect(leg).toMatchObject({ lineTenths: -25, americanPrice: -159, label: 'HOME -2.5' });
    expect(leg !== undefined && isAltLeg(leg)).toBe(true);
    // …and back to the book line is the book price again.
    const back = move(moved, -35).slip.legs[0];
    expect(back).toMatchObject({ lineTenths: -35, americanPrice: -110, label: 'HOME -3.5' });
    expect(back !== undefined && isAltLeg(back)).toBe(false);
  });

  it('moves the away side from the away line', () => {
    const moved = move(withLegs(spreadLeg('g1', 'away')), 45, 'g1', 'away');
    expect(moved.slip.legs[0]).toMatchObject({ lineTenths: 45, americanPrice: -125 });
  });

  it('changes nothing for a rung off the ladder, another leg, or a leg with no ladder', () => {
    const state = withLegs(spreadLeg('g1'), totalLeg('g2'));
    expect(move(state, -90)).toBe(state); // 5.5 points away
    expect(move(state, -27)).toBe(state); // off the half-point grid
    expect(move(state, -25, 'g9')).toBe(state);
    expect(move(state, 445, 'g2', 'over')).toBe(state);
    const mlb = withLegs(spreadLeg('g1', 'home', 'mlb'));
    expect(move(mlb, -25)).toBe(mlb);
  });

  it('keeps the slip a straight, and parlays with the same game total', () => {
    const straight = move(withLegs(spreadLeg('g1')), -25);
    expect(straight.slip.mode).toBe('straight');
    const parlay = move(withLegs(spreadLeg('g1'), totalLeg('g1')), -25);
    expect(parlay.slip.mode).toBe('parlay');
    expect(parlay.slip.legs.map((l) => l.americanPrice)).toEqual([-159, -110]);
  });
});

describe('PICK_ALT_LINE — a tap on the game card’s alternate-spread panel', () => {
  function pick(state: SlipState, leg: SlipLeg, lineTenths: number, maxLegs = MAX_LEGS): SlipState {
    return slipReducer(state, { type: 'PICK_ALT_LINE', leg, lineTenths, maxLegs });
  }

  it('adds the pick at that rung, straight from an empty slip', () => {
    const state = pick(emptySlipState('nfl'), spreadLeg('g1'), -25);
    expect(state.slip.mode).toBe('straight');
    expect(state.slip.legs).toHaveLength(1);
    expect(state.slip.legs[0]).toMatchObject({
      lineTenths: -25,
      americanPrice: -159,
      label: 'HOME -2.5',
    });
  });

  it('the book rung adds an ordinary leg', () => {
    const leg = pick(emptySlipState('nfl'), spreadLeg('g1'), -35).slip.legs[0];
    expect(leg).toMatchObject({ lineTenths: -35, americanPrice: -110 });
    expect(leg !== undefined && isAltLeg(leg)).toBe(false);
  });

  it('moves a pick already in the slip, keeping its place, and a second tap removes it', () => {
    const held = withLegs(spreadLeg('g1'), totalLeg('g2'));
    const moved = pick(held, spreadLeg('g1'), -45);
    expect(moved.slip.legs.map((l) => [l.gameId, l.lineTenths, l.americanPrice])).toEqual([
      ['g1', -45, 102],
      ['g2', 455, -110],
    ]);
    const removed = pick(moved, spreadLeg('g1'), -45);
    expect(removed.slip.legs.map((l) => l.gameId)).toEqual(['g2']);
    expect(removed.slip.mode).toBe('straight');
  });

  it('a tap on the book rung moves an alternate pick back to the book line', () => {
    const alt = pick(emptySlipState('nfl'), spreadLeg('g1'), -25);
    // What the card's main spread cell sends: the board's leg and its line.
    const back = pick(alt, spreadLeg('g1'), -35);
    expect(back.slip.legs).toHaveLength(1);
    expect(back.slip.legs[0]).toMatchObject({ lineTenths: -35, americanPrice: -110 });
  });

  describe('the board moved under the slip', () => {
    /** The board's leg for home after the book moved to `homeTenths`. */
    function movedLeg(homeTenths: number): SlipLeg {
      const altBook = altBookFor('nfl', lines(homeTenths), 'spread', 'home');
      if (altBook === null) throw new Error('unreachable');
      return { ...spreadLeg('g1'), altBook, lineTenths: homeTenths, label: 'HOME moved' };
    }

    it('a rung tap REPLACES the stale pick, priced from the ladder on screen', () => {
      // Held: -3.5 from the old book. The board now shows -4.5; tap its -2.5.
      const stale = withLegs(spreadLeg('g1'), totalLeg('g2'));
      const next = pick(stale, movedLeg(-45), -25);
      expect(next.slip.legs.map((l) => l.gameId)).toEqual(['g1', 'g2']); // keeps its place
      expect(next.slip.legs[0]).toMatchObject({
        lineTenths: -25,
        americanPrice: -180, // two points off -4.5, not one point off -3.5 (-159)
        altBook: { lineTenths: -45, americanPrice: -110, otherPrice: -110 },
      });
    });

    it('a tap on the rung equal to the stale line re-anchors it instead of removing it', () => {
      const stale = withLegs(spreadLeg('g1'));
      const next = pick(stale, movedLeg(-45), -35);
      expect(next.slip.legs).toHaveLength(1);
      expect(next.slip.legs[0]).toMatchObject({
        lineTenths: -35,
        altBook: { lineTenths: -45 },
      });
      const leg = next.slip.legs[0];
      expect(leg !== undefined && isAltLeg(leg)).toBe(true);
    });

    it('a lit rung still deselects when only the book PRICES moved', () => {
      // Picked -2.5 off a -3.5 (-110/-110) book; the book is now -3.5 at
      // -120/+100. The panel lights -2.5 by the book line, so the tap removes.
      const alt = pick(emptySlipState('nfl'), spreadLeg('g1'), -25);
      const repriced: SlipLeg = {
        ...spreadLeg('g1'),
        americanPrice: -120,
        altBook: { lineTenths: -35, americanPrice: -120, otherPrice: 100 },
      };
      expect(pick(alt, repriced, -25).slip.legs).toEqual([]);
      // Another rung on the re-priced book: replaced, priced from it.
      const moved = pick(alt, repriced, -45).slip.legs[0];
      expect(moved).toMatchObject({ lineTenths: -45, altBook: repriced.altBook });
    });

    it('isAltRungOf: only a rung of the ladder the board is showing', () => {
      const onBook = spreadLeg('g1');
      const alt = pick(emptySlipState('nfl'), spreadLeg('g1'), -25).slip.legs[0];
      if (alt === undefined) throw new Error('unreachable');
      expect(isAltRungOf(alt, -35)).toBe(true);
      // On the book line: the main cell is lit and a tap toggles it off.
      expect(isAltRungOf(onBook, -35)).toBe(false);
      // The board moved (near or far): a stale ordinary pick, never "alt".
      expect(isAltRungOf(onBook, -45)).toBe(false);
      expect(isAltRungOf(onBook, -105)).toBe(false);
      // An alternate pick whose book has since moved is stale too.
      expect(isAltRungOf(alt, -45)).toBe(false);
      // No ladder at all (MLB, a total): never.
      expect(isAltRungOf(spreadLeg('g1', 'home', 'mlb'), -15)).toBe(false);
      expect(isAltRungOf(totalLeg('g1'), 465)).toBe(false);
    });
  });

  it('replaces the other side of the spread — never the middle shortcut', () => {
    const state = pick(withLegs(spreadLeg('g1')), spreadLeg('g1', 'away'), 45);
    expect(state.slip.mode).toBe('straight');
    expect(state.slip.legs).toHaveLength(1);
    expect(state.slip.legs[0]).toMatchObject({ side: 'away', lineTenths: 45, americanPrice: -125 });
  });

  it('adds beside the same game’s total, as a parlay', () => {
    const state = pick(withLegs(totalLeg('g1')), spreadLeg('g1'), -25);
    expect(state.slip.mode).toBe('parlay');
    expect(state.slip.legs.map((l) => l.market)).toEqual(['total', 'spread']);
  });

  it('changes nothing for a rung off the ladder, or in teaser mode', () => {
    const empty = emptySlipState('nfl');
    expect(pick(empty, spreadLeg('g1'), -90)).toBe(empty);
    expect(pick(empty, spreadLeg('g1', 'home', 'mlb'), -25)).toBe(empty);
    const teaser = slipReducer(withLegs(spreadLeg('g1'), spreadLeg('g2')), {
      type: 'SET_MODE',
      mode: 'teaser',
    });
    expect(pick(teaser, spreadLeg('g3'), -25)).toBe(teaser);
  });

  it('refuses a new pick when the slip is full, and says so', () => {
    const full = withLegs(spreadLeg('g1'), spreadLeg('g2'));
    const state = pick(full, spreadLeg('g3'), -25, 2);
    expect(state.slip).toBe(full.slip);
    expect(state.notice).toBe(parlayFullNotice(2));
  });
});

describe('alternate lines and teasers', () => {
  it('entering teaser mode puts every alternate line back on the book line, and says so', () => {
    const alt = move(withLegs(spreadLeg('g1'), spreadLeg('g2')), -25);
    const teaser = slipReducer(alt, { type: 'SET_MODE', mode: 'teaser' });
    expect(teaser.slip.mode).toBe('teaser');
    expect(teaser.slip.legs.map((l) => [l.lineTenths, l.americanPrice, l.label])).toEqual([
      [-35, -110, 'HOME -3.5'],
      [-35, -110, 'HOME -3.5'],
    ]);
    expect(teaser.notice).toBe(altResetNotice());
    // No alternate line in the slip: no notice.
    const plain = slipReducer(withLegs(spreadLeg('g1'), spreadLeg('g2')), {
      type: 'SET_MODE',
      mode: 'teaser',
    });
    expect(plain.notice).toBeNull();
  });

  it('is refused in teaser mode', () => {
    const teaser = slipReducer(withLegs(spreadLeg('g1'), spreadLeg('g2')), {
      type: 'SET_MODE',
      mode: 'teaser',
    });
    expect(move(teaser, -25)).toBe(teaser);
  });

  it('the middle shortcut also drops the alternate line', () => {
    const alt = move(withLegs(spreadLeg('g1')), -25);
    const middle = slipReducer(alt, {
      type: 'TOGGLE_LEG',
      leg: spreadLeg('g1', 'away'),
      maxLegs: MAX_LEGS,
    });
    expect(middle.slip.mode).toBe('teaser');
    expect(middle.slip.legs.map((l) => l.lineTenths)).toEqual([-35, 35]);
  });
});

describe('the wire body', () => {
  it('names the alternate line, and `expected` is that rung', () => {
    const state = move(withLegs(spreadLeg('g1'), totalLeg('g1')), -25);
    const body = buildPlaceBetRequest({ ...state.slip, stakeCents: 1000 }, false);
    expect(body.betType).toBe('parlay');
    expect(body.legs).toEqual([
      {
        gameId: 'g1',
        market: 'spread',
        side: 'home',
        altLineTenths: -25,
        expected: { americanPrice: -159, lineTenths: -25 },
      },
      {
        gameId: 'g1',
        market: 'total',
        side: 'over',
        expected: { americanPrice: -110, lineTenths: 455 },
      },
    ]);
  });

  it('sends no `altLineTenths` for a leg on the book line', () => {
    const body = buildPlaceBetRequest(
      { ...withLegs(spreadLeg('g1')).slip, stakeCents: 500 },
      false,
    );
    expect(body.legs[0]).not.toHaveProperty('altLineTenths');
  });

  it('previews the alternate price, to the cent', () => {
    const state = move(withLegs(spreadLeg('g1')), -25);
    const preview = computePreview({ ...state.slip, stakeCents: 1590 }, 100_000);
    expect(preview.error).toBeNull();
    expect(preview.americanPrice).toBe(-159);
    expect(preview.toWinCents).toBe(1000);
  });
});

describe('accepting a line change', () => {
  const key = { gameId: 'g1', market: 'spread', side: 'home' } as const;

  it('an ORDINARY leg follows the book and is not mislabelled an alternate', () => {
    // The book moved -3.5 → -4.5 under a leg that sat on the book line.
    const slip = withLegs(spreadLeg('g1')).slip;
    const next = applyLineChange(slip, {
      legs: [
        {
          ...key,
          expected: { americanPrice: -110, lineTenths: -35 },
          current: { americanPrice: -105, lineTenths: -45 },
          book: { lineTenths: -45, americanPrice: -105, otherPrice: -115 },
        },
      ],
    });
    const leg = next.legs[0];
    expect(leg).toMatchObject({
      lineTenths: -45,
      americanPrice: -105,
      altBook: { lineTenths: -45, americanPrice: -105, otherPrice: -115 },
    });
    expect(leg !== undefined && isAltLeg(leg)).toBe(false);
    expect(buildPlaceBetRequest(next, true).legs[0]).not.toHaveProperty('altLineTenths');
  });

  it('an ALTERNATE leg keeps its line, takes the new price and re-anchors its ladder', () => {
    const slip = move(withLegs(spreadLeg('g1')), -25).slip;
    const next = applyLineChange(slip, {
      legs: [
        {
          ...key,
          expected: { americanPrice: -159, lineTenths: -25 },
          current: { americanPrice: -180, lineTenths: -25 },
          book: { lineTenths: -45, americanPrice: -110, otherPrice: -110 },
        },
      ],
    });
    const leg = next.legs[0];
    expect(leg).toMatchObject({ lineTenths: -25, americanPrice: -180 });
    expect(leg !== undefined && isAltLeg(leg)).toBe(true);
    // The picker now agrees with the price the server quoted.
    expect(leg !== undefined && altRungs(leg).find((r) => r.lineTenths === -25)).toEqual({
      lineTenths: -25,
      americanPrice: -180,
    });
    expect(buildPlaceBetRequest(next, true).legs[0]).toMatchObject({
      altLineTenths: -25,
      expected: { americanPrice: -180, lineTenths: -25 },
    });
  });

  it('without `book` (an older server) an ordinary leg still follows the book line', () => {
    const slip = withLegs(spreadLeg('g1')).slip;
    const next = applyLineChange(slip, {
      legs: [
        {
          ...key,
          expected: { americanPrice: -110, lineTenths: -35 },
          current: { americanPrice: -105, lineTenths: -45 },
        },
      ],
    });
    const leg = next.legs[0];
    expect(leg?.altBook).toEqual({
      lineTenths: -45,
      americanPrice: -105,
      otherPrice: -110,
      moneylinePrice: -198,
    });
    expect(leg !== undefined && isAltLeg(leg)).toBe(false);
  });
});

describe('persistence', () => {
  it('round-trips an alternate leg with its book numbers', () => {
    const slip = move(withLegs(spreadLeg('g1')), -25).slip;
    const restored = parseStoredSlip(serialiseSlip(slip));
    expect(restored).toEqual(slip);
    const leg = restored?.legs[0];
    expect(leg !== undefined && isAltLeg(leg)).toBe(true);
  });

  it('still reads an entry written before alternate lines existed', () => {
    const { altBook: _dropped, ...old } = spreadLeg('g1');
    const raw = JSON.stringify({ mode: 'straight', stakeCents: 0, legs: [old] });
    expect(parseStoredSlip(raw)?.legs[0]).not.toHaveProperty('altBook');
  });

  it('reads an `altBook` stored before it carried a moneyline, and refuses a malformed one', () => {
    const leg = spreadLeg('g1');
    const { moneylinePrice: _none, ...bare } = leg.altBook ?? {
      lineTenths: 0,
      americanPrice: 0,
      otherPrice: 0,
    };
    const stored = (altBook: unknown): string =>
      JSON.stringify({ mode: 'straight', stakeCents: 0, legs: [{ ...leg, altBook }] });
    expect(parseStoredSlip(stored(bare))?.legs[0]?.altBook).toEqual(bare);
    expect(parseStoredSlip(stored({ ...bare, moneylinePrice: '-198' }))).toBe(null);
  });

  it('abandons a malformed `altBook`, and un-alts a stored teaser', () => {
    const bad = { ...spreadLeg('g1'), altBook: { lineTenths: '-35' } };
    expect(parseStoredSlip(JSON.stringify({ mode: 'straight', stakeCents: 0, legs: [bad] }))).toBe(
      null,
    );
    const alt = move(withLegs(spreadLeg('g1'), spreadLeg('g2')), -25).slip;
    const teaser = parseStoredSlip(serialiseSlip({ ...alt, mode: 'teaser' }));
    expect(teaser?.legs.map((l) => l.lineTenths)).toEqual([-35, -35]);
  });
});

describe('editing a bet with an alternate leg', () => {
  /** A straight placed at -2.5 (-159) when the book was -3.5. */
  function altBet() {
    const bet = betView({ id: 'b1', legs: [{ gameId: 'g1', kickoffAt: KICKOFF }] });
    return {
      ...bet,
      legs: bet.legs.map((leg) => ({
        ...leg,
        lineTenths: -25,
        originalLineTenths: -35,
        americanPrice: -159,
      })),
    };
  }

  it('keeps the chosen line and re-reads its price from today’s ladder', () => {
    // The book has moved to -4.5: the same -2.5 is now two points off it.
    const game = gameCard({ id: 'g1', kickoffAt: KICKOFF, lines: lines(-45) });
    const { legs, unrefreshed } = refreshSlipLegs(altBet(), new Map([['g1', game]]));
    expect(unrefreshed).toEqual([]);
    expect(legs[0]).toMatchObject({
      lineTenths: -25,
      americanPrice: -180,
      label: 'HOME -2.5',
      altBook: { lineTenths: -45, americanPrice: -110, otherPrice: -110 },
    });
  });

  it('a rung the book has moved out of reach keeps its snapshot and is reported', () => {
    const game = gameCard({ id: 'g1', kickoffAt: KICKOFF, lines: lines(-95) });
    const { legs, unrefreshed } = refreshSlipLegs(altBet(), new Map([['g1', game]]));
    expect(unrefreshed).toEqual(['g1']);
    expect(legs[0]).toMatchObject({ lineTenths: -25, americanPrice: -159 });
  });

  it('with the game unreadable, falls back to the line and price it was placed at', () => {
    const { legs, unrefreshed } = refreshSlipLegs(altBet(), new Map());
    expect(unrefreshed).toEqual(['g1']);
    expect(legs[0]).toMatchObject({ lineTenths: -25, americanPrice: -159, label: 'HOME -2.5' });
  });

  it('a TEASER leg is still seeded from the book line, never as an alternate', () => {
    const bet = { ...altBet(), betType: 'teaser' as const, teaserPoints: 60 };
    const game = gameCard({ id: 'g1', kickoffAt: KICKOFF, lines: lines(-35) });
    const { legs } = refreshSlipLegs(bet, new Map([['g1', game]]));
    expect(legs[0]).toMatchObject({ lineTenths: -35, americanPrice: -110 });
  });

  it('an ordinary spread leg gains its ladder on edit', () => {
    const bet = betView({ id: 'b1', legs: [{ gameId: 'g1', kickoffAt: KICKOFF }] });
    const game = gameCard({ id: 'g1', kickoffAt: KICKOFF, lines: lines(-35) });
    const { legs } = refreshSlipLegs(bet, new Map([['g1', game]]));
    const leg = legs[0];
    expect(leg !== undefined && altRungs(leg)).toHaveLength(21);
    expect(leg !== undefined && isAltLeg(leg)).toBe(false);
  });
});
