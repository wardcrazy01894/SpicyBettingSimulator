import { describe, expect, it } from 'vitest';
import { TEASER_PAYOUTS, TEASER_POINTS_TENTHS } from '../../src/shared/constants.js';
import { LEAGUES } from '../../src/shared/types.js';
import {
  BET_LEAGUE_LABEL,
  LEAGUE_BADGE,
  LEAGUE_LABEL,
  LEDGER_KIND_LABEL,
  MARKET_HEAD_LABEL,
  betShapeLabel,
  BUST_BADGE_IMAGE_SRC,
  bustBadgeGlyph,
  bustBadgeTitle,
  bustSummary,
  gameClockLabel,
  hasSameGameLegs,
  refillReceipt,
  teaserPointsLabel,
  teaserTierOptionLabel,
} from '../../src/web/lib/labels.js';

describe('league labels (M12a)', () => {
  it('MLB is in all three tables, and a mixed bet is labelled "Mixed"', () => {
    expect(LEAGUE_LABEL.mlb).toBe('MLB');
    expect(LEAGUE_BADGE.mlb).toBe('MLB');
    expect(BET_LEAGUE_LABEL.mlb).toBe('MLB');
    // 'NFL + NCAAF' would be false for an MLB + NFL parlay (PLAN.md §23.12).
    expect(BET_LEAGUE_LABEL.mixed).toBe('Mixed');
  });

  it('every League has a non-empty label and badge', () => {
    for (const league of LEAGUES) {
      expect(LEAGUE_LABEL[league]).not.toBe('');
      expect(LEAGUE_BADGE[league]).not.toBe('');
      expect(BET_LEAGUE_LABEL[league]).toBe(LEAGUE_LABEL[league]);
    }
  });
});

describe('teaserTierOptionLabel', () => {
  it("shows the tier and its card price for the slip's leg count", () => {
    expect(teaserTierOptionLabel(30, 3, TEASER_PAYOUTS)).toBe('3-pt · +325');
    expect(teaserTierOptionLabel(140, 3, TEASER_PAYOUTS)).toBe('14-pt · -350');
    expect(teaserTierOptionLabel(65, 2, TEASER_PAYOUTS)).toBe('6.5-pt · -130');
  });

  it('a slip below the teaser minimum previews the smallest row; beyond the card it shows no price', () => {
    expect(teaserTierOptionLabel(60, 1, TEASER_PAYOUTS)).toBe('6-pt · -120');
    expect(teaserTierOptionLabel(60, 0, TEASER_PAYOUTS)).toBe('6-pt · -120');
    // Eleven legs is not on the card: never quote the 10-leg price for it.
    expect(teaserTierOptionLabel(60, 11, TEASER_PAYOUTS)).toBe('6-pt');
  });

  it('falls back to the bare points label when the card has no such cell', () => {
    expect(teaserTierOptionLabel(95, 2, TEASER_PAYOUTS)).toBe(teaserPointsLabel(95));
    expect(teaserTierOptionLabel(60, 2, {})).toBe('6-pt');
  });

  it('has a price for every offered tier at every leg count', () => {
    for (const tenths of TEASER_POINTS_TENTHS) {
      for (let legs = 2; legs <= 10; legs += 1) {
        expect(teaserTierOptionLabel(tenths, legs, TEASER_PAYOUTS)).toMatch(/ · [+-]\d+$/);
      }
    }
  });
});

describe('hasSameGameLegs', () => {
  it('is true only when two legs share a game', () => {
    expect(hasSameGameLegs([{ gameId: 'a' }, { gameId: 'b' }])).toBe(false);
    expect(hasSameGameLegs([{ gameId: 'a' }, { gameId: 'b' }, { gameId: 'a' }])).toBe(true);
    expect(hasSameGameLegs([{ gameId: 'a' }])).toBe(false);
    expect(hasSameGameLegs([])).toBe(false);
  });
});

describe('betShapeLabel', () => {
  const legs = (...gameIds: string[]) => gameIds.map((gameId) => ({ gameId }));
  it('names the shape, the tier and the leg count', () => {
    expect(betShapeLabel({ betType: 'straight', teaserPoints: null, legs: legs('a') })).toBe(
      'Straight',
    );
    expect(
      betShapeLabel({ betType: 'parlay', teaserPoints: null, legs: legs('a', 'b', 'c') }),
    ).toBe('Parlay · 3 legs');
    expect(betShapeLabel({ betType: 'teaser', teaserPoints: 65, legs: legs('a', 'b') })).toBe(
      '6.5-pt teaser · 2 legs',
    );
  });
  it('says "Same game" when a multi holds two legs on one game', () => {
    expect(betShapeLabel({ betType: 'parlay', teaserPoints: null, legs: legs('a', 'a') })).toBe(
      'Same game parlay · 2 legs',
    );
    expect(
      betShapeLabel({ betType: 'parlay', teaserPoints: null, legs: legs('a', 'a', 'b') }),
    ).toBe('Same game parlay · 3 legs');
    expect(betShapeLabel({ betType: 'teaser', teaserPoints: 60, legs: legs('a', 'a') })).toBe(
      'Same game 6-pt teaser · 2 legs',
    );
  });
});

// ---------------------------------------------------------------------------
// M12c: the innings clock and the Run-line head (PLAN.md §23.12). The
// statusDetail strings are ESPN's own `status.type.detail`, copied from
// docs/samples/espn-mlb-scoreboard-2026-09-2{2,4}.json.
// ---------------------------------------------------------------------------

describe('gameClockLabel — MLB innings (M12c)', () => {
  it('renders an in-progress game from statusDetail, never "Q7 · 0:00"', () => {
    expect(gameClockLabel('mlb', 'in_progress', 'Top 7th', 7, '0:00')).toBe('Top 7th');
    expect(gameClockLabel('mlb', 'in_progress', 'Bottom 1st', 1, '0:00')).toBe('Bottom 1st');
  });

  it('falls back to "Inning N" when a live game has no detail', () => {
    expect(gameClockLabel('mlb', 'in_progress', null, 5, '0:00')).toBe('Inning 5');
    expect(gameClockLabel('mlb', 'in_progress', null, null, null)).toBe('Live');
  });

  it('renders finals, extra-inning finals and postponements as ESPN says them', () => {
    expect(gameClockLabel('mlb', 'final', 'Final', 9, '0:00')).toBe('Final');
    expect(gameClockLabel('mlb', 'final', 'Final/12', 12, '0:00')).toBe('Final/12');
    expect(gameClockLabel('mlb', 'postponed', 'Postponed', 0, '0:00')).toBe('Postponed');
  });

  it('renders a scheduled game as Scheduled', () => {
    expect(gameClockLabel('mlb', 'scheduled', 'Scheduled', 0, '0:00')).toBe('Scheduled');
    expect(gameClockLabel('mlb', 'scheduled', null, null, null)).toBe('Scheduled');
  });
});

describe('gameClockLabel — football is byte-identical (M12c)', () => {
  // The pre-M12c output, pinned literally: M12c must not move a football label.
  const cases: readonly [
    Parameters<typeof gameClockLabel>[1],
    string | null,
    number | null,
    string | null,
    string,
  ][] = [
    ['in_progress', '3rd Quarter', 3, '4:12', 'Q3 · 4:12'],
    ['in_progress', 'Halftime', 2, '0:00', 'Q2 · 0:00'],
    ['in_progress', 'End of 1st', null, null, 'End of 1st'],
    ['in_progress', null, null, null, 'Live'],
    ['final', 'Final', 4, '0:00', 'Final'],
    ['final', 'Final/OT', 5, '0:00', 'Final/OT'],
    ['scheduled', null, null, null, 'Scheduled'],
    ['postponed', null, null, null, 'Postponed'],
  ];
  for (const league of ['nfl', 'ncaaf'] as const) {
    it(`${league}: every status renders exactly as before`, () => {
      for (const [status, detail, period, clock, expected] of cases) {
        expect(gameClockLabel(league, status, detail, period, clock)).toBe(expected);
      }
    });
  }
});

describe('basketball labels (M13c, PLAN.md §24.14)', () => {
  it('NCAAB and NBA in every table — no "CBB" badge (the owner, 2026-11-07)', () => {
    expect([LEAGUE_LABEL.ncaab, LEAGUE_BADGE.ncaab, BET_LEAGUE_LABEL.ncaab]).toEqual([
      'NCAAB',
      'NCAAB',
      'NCAAB',
    ]);
    expect([LEAGUE_LABEL.nba, LEAGUE_BADGE.nba, BET_LEAGUE_LABEL.nba]).toEqual([
      'NBA',
      'NBA',
      'NBA',
    ]);
    expect(MARKET_HEAD_LABEL.ncaab).toEqual(MARKET_HEAD_LABEL.nfl);
    expect(MARKET_HEAD_LABEL.nba).toEqual(MARKET_HEAD_LABEL.nfl);
  });
});

describe('gameClockLabel — basketball (M13c, PLAN.md §24.14)', () => {
  it('ncaab plays halves: "1st · 12:34", "2nd · 4:12", "OT · 1:05", "2OT · 0:44"', () => {
    expect(gameClockLabel('ncaab', 'in_progress', '1st Half', 1, '12:34')).toBe('1st · 12:34');
    expect(gameClockLabel('ncaab', 'in_progress', '2nd Half', 2, '4:12')).toBe('2nd · 4:12');
    expect(gameClockLabel('ncaab', 'in_progress', 'OT', 3, '1:05')).toBe('OT · 1:05');
    expect(gameClockLabel('ncaab', 'in_progress', '2OT', 4, '0:44')).toBe('2OT · 0:44');
    expect(gameClockLabel('ncaab', 'in_progress', '3OT', 5, '2:00')).toBe('3OT · 2:00');
  });

  it("ncaab halftime, an ended period and finals read ESPN's statusDetail", () => {
    expect(gameClockLabel('ncaab', 'in_progress', 'Halftime', 1, '0:00')).toBe('Halftime');
    expect(gameClockLabel('ncaab', 'in_progress', 'End of 2nd Half', 2, '0:00')).toBe(
      'End of 2nd Half',
    );
    expect(gameClockLabel('ncaab', 'final', 'Final/OT', 3, '0:00')).toBe('Final/OT');
    expect(gameClockLabel('ncaab', 'scheduled', null, 0, '0:00')).toBe('Scheduled');
    expect(gameClockLabel('ncaab', 'in_progress', null, null, null)).toBe('Live');
  });

  it('nba plays quarters, exactly like football', () => {
    expect(gameClockLabel('nba', 'in_progress', '4th Quarter', 4, '2:31')).toBe('Q4 · 2:31');
    expect(gameClockLabel('nba', 'final', 'Final', 4, '0:00')).toBe('Final');
  });
});

describe('MARKET_HEAD_LABEL (M12c)', () => {
  it('says "Run line" over an MLB spread and "Spread" over a football one', () => {
    expect(MARKET_HEAD_LABEL.mlb.spread).toBe('Run line');
    expect(MARKET_HEAD_LABEL.nfl.spread).toBe('Spread');
    expect(MARKET_HEAD_LABEL.ncaaf.spread).toBe('Spread');
  });

  it('keeps Total and Money for every league', () => {
    for (const league of LEAGUES) {
      expect(MARKET_HEAD_LABEL[league].total).toBe('Total');
      expect(MARKET_HEAD_LABEL[league].moneyline).toBe('Money');
    }
  });
});

describe('bust badges (PLAN.md §4.5)', () => {
  it('the two 0011 ledger kinds have labels a player can read', () => {
    expect(LEDGER_KIND_LABEL.deposit_refill).toBe('Bust refill');
    expect(LEDGER_KIND_LABEL.bust_buyout).toBe('Bust badge removed');
  });

  // The receipt after a refill. A player who already wears a badge is told
  // this one is ANOTHER, and how many that makes — "One bust badge added" on a
  // third bust read as if the count had not moved.
  it('refillReceipt says "One" for a first badge and "Another … you now have N" after that', () => {
    expect(refillReceipt(100_000, 0, 'mine')).toBe(
      'Refilled $1,000.00. One bust badge added beside your name.',
    );
    expect(refillReceipt(100_000, 1, 'mine')).toBe(
      'Refilled $1,000.00. Another bust badge added beside your name — you now have 2.',
    );
    expect(refillReceipt(100_000, 2, 'mine')).toBe(
      'Refilled $1,000.00. Another bust badge added beside your name — you now have 3.',
    );
    expect(refillReceipt(25_000, 0, 'theirs')).toBe('Refilled $250.00. One bust badge added.');
    expect(refillReceipt(25_000, 3, 'theirs')).toBe(
      'Refilled $250.00. Another bust badge added — they now have 4.',
    );
  });

  it('refillReceipt with an unknown count claims neither "One" nor "Another"', () => {
    expect(refillReceipt(100_000, null, 'theirs')).toBe('Refilled $1,000.00. Bust badge added.');
    expect(refillReceipt(100_000, null, 'mine')).toBe(
      'Refilled $1,000.00. Bust badge added beside your name.',
    );
  });

  it('bustSummary counts every bust ever and how many were bought off', () => {
    expect(bustSummary(0, 0)).toBe('—');
    expect(bustSummary(1, 0)).toBe('1 bust');
    expect(bustSummary(1, 1)).toBe('1 bust, 1 bought off');
    expect(bustSummary(3, 2)).toBe('3 busts, 2 bought off');
  });

  it('bust badges show a skull, then a shrimp, then the photo; the sequence is fixed by position', () => {
    expect(bustBadgeGlyph(0)).toEqual({ kind: 'emoji', text: '💀' });
    expect(bustBadgeGlyph(1)).toEqual({ kind: 'emoji', text: '🍤' });
    expect(bustBadgeGlyph(2)).toEqual({ kind: 'image', src: BUST_BADGE_IMAGE_SRC });
    expect(BUST_BADGE_IMAGE_SRC).toBe('/bust-3.png');
    // Defensive: a negative or oversized index never throws.
    expect(bustBadgeGlyph(-1).kind).toBe('emoji');
    expect(bustBadgeGlyph(7).kind).toBe('image');
  });

  it('bustBadgeTitle pluralises by hand and is empty at zero', () => {
    expect(bustBadgeTitle(0)).toBe('');
    expect(bustBadgeTitle(1)).toMatch(/^Busted once/);
    expect(bustBadgeTitle(2)).toMatch(/^Busted twice/);
    expect(bustBadgeTitle(5)).toMatch(/^Busted 5 times/);
  });
});
