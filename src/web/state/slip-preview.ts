/**
 * The slip's pure arithmetic: the wire body it would send, the live
 * price/to-win/payout, and the single reason the submit button is disabled.
 *
 * THE PREVIEW IS ADVISORY. It is computed with the SAME pure functions the
 * Worker uses (`validatePlaceBet`, `priceFromLegs`, `exceedsPayoutCap`,
 * `payoutCents`, `profitCents`) so the two agree to the cent, but the server
 * re-reads the line, re-prices the bet and is the only authority (CLAUDE.md §8).
 *
 * Kept free of React AND of `api/client.ts` (which touches `fetch`/`Response`)
 * so `tests/web/slip-preview.spec.ts` can run in the DOM-free node project.
 */

import {
  americanToPrice,
  exceedsPayoutCap,
  formatDecimalOdds,
  payoutCents,
  priceFromLegs,
  priceToAmerican,
  profitCents,
  teasedLineTenths,
} from '../../shared/odds.js';
import { formatLineTenths, isTeasableLeague, validatePlaceBet } from '../../shared/validate.js';
import { messageForCode } from '../api/messages.js';
import { LEAGUE_LABEL, pickLabel } from '../lib/labels.js';
import { isAltLeg } from './slip-reducer.js';
import type { AltBook, Slip, SlipLeg } from './slip-reducer.js';
import type { LineChangedDetails, PlaceBetRequest } from '../../shared/api-types.js';
import type { AmericanPrice, BetLeague, Cents, Price } from '../../shared/types.js';

export interface SlipPreview {
  /** null when there are no legs, or the parlay is too long to express. */
  readonly americanPrice: AmericanPrice | null;
  /** Exact decimal odds as a display string, e.g. "9.112". */
  readonly decimalOdds: string | null;
  readonly toWinCents: Cents;
  readonly payoutCents: Cents;
  /** Why the slip cannot be submitted, or null when it can. */
  readonly error: string | null;
}

/**
 * The league LABEL for a slip: the legs' one league, or `'mixed'` when they span
 * both. Mirrors the server's `betLeagueOf` so the advisory field the client
 * sends is the same value the server will derive and store.
 *
 * An empty slip reports `'nfl'` purely so the body is a legal shape; a slip with
 * no legs fails `validatePlaceBet` on `legs` long before `league` matters.
 */
export function slipLeague(legs: readonly SlipLeg[]): BetLeague {
  const first = legs[0]?.league;
  if (first === undefined) return 'nfl';
  return legs.every((leg) => leg.league === first) ? first : 'mixed';
}

/**
 * Why a TEASER slip cannot be sent on league grounds, or null. Teasers are
 * football only (PLAN.md §23.8): the server's `applyTease` refuses an MLB leg
 * with `TEASER_INVALID`, and it uses the same `isTeasableLeague`, so this is
 * that refusal said before the tap rather than after a 400. Slip legs carry
 * their own `league`, which is what makes the check possible here.
 */
function teaserLeagueError(slip: Slip): string | null {
  if (slip.mode !== 'teaser') return null;
  // Names the first unteasable leg's league: "remove the MLB pick" exactly as
  // since M12c, "remove the NBA pick" for basketball (§24.12).
  const bad = slip.legs.find((leg) => !isTeasableLeague(leg.league));
  return bad === undefined
    ? null
    : `Teasers are football only — remove the ${LEAGUE_LABEL[bad.league]} pick, or switch to a parlay.`;
}

/**
 * The slip row's price column in teaser mode: "-7.5 → -1.5" for a teasable
 * leg, or the reason it cannot be teased.
 *
 * A moneyline or MLB leg already in the slip when the user switches to Teaser
 * is NOT silently dropped — deleting somebody's pick to make their slip valid
 * is worse than telling them — so it renders its reason and the preview's own
 * error blocks the submit until they remove it. The league reason comes first:
 * an MLB moneyline is not teasable for either reason, and "MLB" is the one that
 * holds for every MLB leg.
 */
export function teaseText(leg: SlipLeg, pointsTenths: number): string {
  if (!isTeasableLeague(leg.league)) return `${LEAGUE_LABEL[leg.league]} can't be teased`;
  if (leg.market === 'moneyline' || leg.lineTenths === null) return 'no line to tease';
  const signed = leg.market === 'spread';
  const teased = teasedLineTenths(leg.market, leg.side, leg.lineTenths, pointsTenths);
  return `${formatLineTenths(leg.lineTenths, signed)} → ${formatLineTenths(teased, signed)}`;
}

/**
 * The wire body for the current slip. `expected` is the §11.4 optimistic check.
 *
 * `league` is ADVISORY (PLAN.md §11.4): the server derives the bet's league from
 * the legs' own game rows and never compares it. It is sent anyway, correctly
 * computed, so a reader of the request log sees what the client believed.
 */
export function buildPlaceBetRequest(slip: Slip, acceptLineChange: boolean): PlaceBetRequest {
  return {
    league: slipLeague(slip.legs),
    betType: slip.mode,
    stakeCents: slip.stakeCents,
    acceptLineChange,
    // Tenths, and only on a teaser — the server rejects it on anything else.
    // Sent AS STORED: the server is the authority on which tiers exist
    // (`isTeaserPoints`), and a client-side narrowing here once silently
    // turned every non-classic tier into a 6-point bet.
    ...(slip.mode === 'teaser' ? { teaserPoints: slip.teaserPointsTenths } : {}),
    legs: slip.legs.map((leg) => ({
      gameId: leg.gameId,
      market: leg.market,
      side: leg.side,
      // An ALTERNATE spread names its line (PLAN.md §5.2e); the server prices
      // it and `expected` below then compares against that rung. Never in a
      // teaser — the reducer puts those legs back on the book line, and the
      // server would refuse one.
      ...(slip.mode !== 'teaser' && isAltLeg(leg) && leg.lineTenths !== null
        ? { altLineTenths: leg.lineTenths }
        : {}),
      // The BOOK's line and price, even in teaser mode. `expected` is an
      // optimistic check against what the BOARD showed; the tease is applied by
      // the server afterwards, so sending the teased number would make every
      // teaser a false LINE_CHANGED.
      expected: {
        americanPrice: leg.americanPrice,
        lineTenths: leg.market === 'moneyline' ? null : leg.lineTenths,
      },
    })),
  };
}

/**
 * The price a slip is quoting, as an exact rational.
 *
 * A TEASER IS PRICED FROM THE SERVER'S CARD, not from the legs: `config.
 * teaserPayouts` is echoed by `GET /api/config` precisely so the slip and the
 * server cannot disagree. A cell the server did not send yields `null`, which
 * renders as "—" rather than as a number this client invented.
 */
function slipPrice(slip: Slip, card: TeaserCard | null): Price | null {
  if (slip.mode !== 'teaser') return priceFromLegs(slip.legs.map((leg) => leg.americanPrice));
  const american = card?.[slip.teaserPointsTenths]?.[slip.legs.length];
  if (american === undefined) return null;
  try {
    return americanToPrice(american);
  } catch {
    return null;
  }
}

/** `ConfigResponse['teaserPayouts']`, named so the signatures stay readable. */
type TeaserCard = Readonly<Record<number, Readonly<Record<number, AmericanPrice>>>>;

/**
 * The price to SHOW, or null when there is nothing honest to show. `null` means
 * either "no price yet" or "past what an American integer can express" — the
 * latter only for an absurd parlay, which the payout cap rejects anyway.
 */
function displayAmerican(price: Price | null): AmericanPrice | null {
  if (price === null) return null;
  try {
    return priceToAmerican(price);
  } catch {
    return null;
  }
}

/** Why a one-leg teaser cannot be placed yet, and the two ways to finish it. */
export const ONE_LEG_TEASER_HINT =
  'A teaser needs 2 legs — add another pick, or tap the other side of this one to tease the middle.';

export function computePreview(
  slip: Slip,
  availableCents: Cents | null,
  teaserPayouts: TeaserCard | null = null,
): SlipPreview {
  if (slip.legs.length === 0) {
    return {
      americanPrice: null,
      decimalOdds: null,
      toWinCents: 0,
      payoutCents: 0,
      error: 'Tap a price to start a bet.',
    };
  }

  const price = slipPrice(slip, teaserPayouts);
  const decimalOdds = price === null ? null : formatDecimalOdds(price);
  const americanPrice = displayAmerican(price);

  // Before the shared validator, so a one-leg MLB teaser is told the rule that
  // no second leg would fix rather than "add another leg".
  const leagueError = teaserLeagueError(slip);
  if (leagueError !== null) {
    return { americanPrice, decimalOdds, toWinCents: 0, payoutCents: 0, error: leagueError };
  }

  // A one-leg teaser is a slip on its way to two legs (the reducer keeps the
  // mode so a middle can be built), so it gets the next step, not a range.
  if (slip.mode === 'teaser' && slip.legs.length === 1) {
    return {
      americanPrice,
      decimalOdds,
      toWinCents: 0,
      payoutCents: 0,
      error: ONE_LEG_TEASER_HINT,
    };
  }

  const validation = validatePlaceBet(buildPlaceBetRequest(slip, false));
  if (!validation.ok) {
    return { americanPrice, decimalOdds, toWinCents: 0, payoutCents: 0, error: validation.message };
  }
  if (price === null) {
    return {
      americanPrice,
      decimalOdds,
      toWinCents: 0,
      payoutCents: 0,
      error: 'That teaser is not priced right now — reload and try again.',
    };
  }

  // Cap FIRST, in BigInt, before any Number conversion (PLAN.md §5.2b).
  if (exceedsPayoutCap(slip.stakeCents, price)) {
    return {
      americanPrice,
      decimalOdds,
      toWinCents: 0,
      payoutCents: 0,
      error: messageForCode('PAYOUT_LIMIT_EXCEEDED'),
    };
  }

  const payout = payoutCents(slip.stakeCents, price);
  const toWin = profitCents(slip.stakeCents, price);
  const insufficient = availableCents !== null && slip.stakeCents > availableCents;
  return {
    americanPrice,
    decimalOdds,
    toWinCents: toWin,
    payoutCents: payout,
    error: insufficient ? messageForCode('INSUFFICIENT_FUNDS') : null,
  };
}

/** Narrow a 409's `details` to `LineChangedDetails` without trusting the server blindly. */
export function asLineChangedDetails(details: unknown): LineChangedDetails | null {
  if (typeof details !== 'object' || details === null) return null;
  const legs: unknown = (details as { legs?: unknown }).legs;
  return Array.isArray(legs) ? (details as LineChangedDetails) : null;
}

/**
 * Can "accept the new line" even be offered? Only if the server still quotes
 * EVERY changed leg. A `current: null` means the market was pulled, and
 * resubmitting with `acceptLineChange` would just earn a 409 MARKET_UNAVAILABLE.
 */
export function lineChangeIsAcceptable(details: LineChangedDetails): boolean {
  return details.legs.length > 0 && details.legs.every((leg) => leg.current !== null);
}

/**
 * A leg's `altBook` after the server reported a change, as a spreadable patch.
 * The server's `book` is the truth when it sent one. Without it (a server that
 * predates the field), a leg that sat ON the book line follows it to the new
 * one — `current` is then the book's own quote — and an alternate leg keeps
 * what it had, because `current` there is only the rung's price.
 */
function reanchored(
  leg: SlipLeg,
  book: AltBook | undefined,
  current: { readonly americanPrice: AmericanPrice; readonly lineTenths: number | null },
): { readonly altBook?: AltBook } {
  if (leg.altBook === undefined) return {};
  if (book !== undefined) return { altBook: book };
  if (isAltLeg(leg) || current.lineTenths === null) return {};
  return {
    altBook: {
      lineTenths: current.lineTenths,
      americanPrice: current.americanPrice,
      otherPrice: leg.altBook.otherPrice,
      ...(leg.altBook.moneylinePrice === undefined
        ? {}
        : { moneylinePrice: leg.altBook.moneylinePrice }),
    },
  };
}

/**
 * Rewrite the slip's legs to the prices the server just quoted back in a 409
 * LINE_CHANGED.
 *
 * This is what makes "Accept new line & place" honest. Without it the retry
 * resubmitted the STALE `expected` alongside `acceptLineChange: true`: the bet
 * went through at a price the slip never showed, and the summary went on
 * quoting the old one. The legs are re-priced first — which re-prices the
 * preview the user is looking at — and the resubmitted `expected` is then the
 * value the server itself reported.
 */
export function applyLineChange(slip: Slip, details: LineChangedDetails): Slip {
  const byKey = new Map(
    details.legs.map((leg) => [`${leg.gameId}|${leg.market}|${leg.side}`, leg]),
  );
  const legs = slip.legs.map((leg) => {
    const changed = byKey.get(`${leg.gameId}|${leg.market}|${leg.side}`);
    const current = changed?.current;
    // `undefined`: the server did not flag this leg. `null`: the market is gone,
    // and there is no new price to move to — leave it for the user to remove.
    if (changed === undefined || current === undefined || current === null) return leg;
    if (current.americanPrice === leg.americanPrice && current.lineTenths === leg.lineTenths) {
      return leg;
    }
    const lineTenths = leg.market === 'moneyline' ? null : current.lineTenths;
    return {
      ...leg,
      lineTenths,
      americanPrice: current.americanPrice,
      label: pickLabel(leg.market, leg.side, lineTenths, leg.homeAbbr, leg.awayAbbr),
      // RE-ANCHOR THE LADDER (PLAN.md §5.2e). The book moved, so the numbers
      // the picker was priced from are stale — and on an ordinary leg a stale
      // `altBook` would make the new book line read as an "alternate" one.
      ...reanchored(leg, changed.book, current),
    };
  });
  // Identity in, identity out when nothing moved: the preview is memoised on
  // the slip object, and a gratuitously new one would re-price for no reason.
  return legs.some((leg, index) => leg !== slip.legs[index]) ? { ...slip, legs } : slip;
}
