/**
 * The bet slip's pure reducer, its storage key and its (de)serialisation.
 *
 * ONE SLIP, NOT ONE PER LEAGUE (M5b). The slip used to be a
 * `Record<League, LeagueSlip>` with the league tab selecting which one you were
 * looking at, because a bet belonged to exactly one `(league, season)` bankroll
 * and a cross-league parlay was a 409. Neither is true any more: there is one
 * account balance, and the server derives `bets.league` from the legs
 * (`'mixed'` when they span both). So there is ONE draft, legs may come from
 * either league, and **the league tabs move the BOARD only** — they never touch
 * the slip. Teasing Michigan and the Steelers together is the point.
 *
 * Pure and DOM-free so `tests/web/slip-reducer.spec.ts` can exercise it in the
 * node vitest project; `BetSlipProvider` owns the `localStorage` side effects.
 */

import { isTeaserPoints, MAX_TEASER_LEGS } from '../../shared/constants.js';
import { LEAGUES } from '../../shared/types.js';
import {
  isMiddlePair,
  isTeasableLeague,
  legsConflict,
  sameGameConflict,
} from '../../shared/validate.js';
import { altSpreadLadder } from '../../shared/alt-lines.js';
import type { AltSpreadRung } from '../../shared/alt-lines.js';
import { pickLabel } from '../lib/labels.js';
import type {
  AmericanPrice,
  League,
  LineTenths,
  Market,
  Side,
  SpreadMarket,
} from '../../shared/types.js';

export interface SlipLeg {
  readonly gameId: string;
  /** The leg's OWN league. A slip may hold legs from both. */
  readonly league: League;
  readonly market: Market;
  readonly side: Side;
  readonly lineTenths: LineTenths | null;
  readonly americanPrice: AmericanPrice;
  /** Pre-rendered pick text, e.g. "MIA -3.5". Kept so the slip survives a reload. */
  readonly label: string;
  readonly kickoffAt: number;
  /**
   * The two abbreviations `label` was built from, so the label can be REBUILT
   * when the line moves under the slip (accepting a 409 LINE_CHANGED rewrites
   * `lineTenths`, and "MIA -3.5" must not keep saying -3.5 afterwards).
   */
  readonly homeAbbr: string;
  readonly awayAbbr: string;
  /**
   * The BOOK's spread for this pick, present on a spread leg whose league has
   * an alternate ladder (PLAN.md §5.2e). `lineTenths` / `americanPrice` above
   * are the rung the user CHOSE; this is what the ladder is priced from, and
   * the leg is an alternate one exactly when the two lines differ (`isAltLeg`).
   */
  readonly altBook?: AltBook;
}

/**
 * The book's spread from ONE side: its line, its price, the other side's price
 * — and that side's moneyline when the book posts one, which is what a pick'em
 * rung pays (`altSpreadPrice`).
 */
export interface AltBook {
  readonly lineTenths: LineTenths;
  readonly americanPrice: AmericanPrice;
  readonly otherPrice: AmericanPrice;
  readonly moneylinePrice?: AmericanPrice;
}

/** True when the leg sits on a rung other than the book's own line. */
export function isAltLeg(leg: SlipLeg): boolean {
  return leg.altBook !== undefined && leg.lineTenths !== leg.altBook.lineTenths;
}

/** Whether two legs' ladders are anchored to the same book numbers. */
function sameAltBook(a: SlipLeg, b: SlipLeg): boolean {
  const x = a.altBook;
  const y = b.altBook;
  if (x === undefined || y === undefined) return x === y;
  return (
    x.lineTenths === y.lineTenths &&
    x.americanPrice === y.americanPrice &&
    x.otherPrice === y.otherPrice &&
    x.moneylinePrice === y.moneylinePrice
  );
}

/**
 * True when `leg` sits on an alternate rung OF THE LADDER THE BOARD IS SHOWING,
 * i.e. its ladder is anchored to `bookLineTenths` and its own line is another
 * rung. False for a leg on the book line, and — the case that matters — for a
 * leg whose line merely differs because the board moved after it was added:
 * that one is a stale ordinary pick, and the board treats it exactly as it
 * always has (lit, and a tap takes it off).
 */
export function isAltRungOf(leg: SlipLeg, bookLineTenths: LineTenths | null): boolean {
  return isAltLeg(leg) && leg.altBook?.lineTenths === bookLineTenths;
}

/** The `SpreadMarket` an `AltBook` was cut from, or null for a non-spread side. */
function spreadOf(leg: SlipLeg): SpreadMarket | null {
  const book = leg.altBook;
  if (book === undefined || leg.market !== 'spread') return null;
  if (leg.side === 'home') {
    return {
      homeTenths: book.lineTenths,
      homePrice: book.americanPrice,
      awayTenths: -book.lineTenths,
      awayPrice: book.otherPrice,
    };
  }
  if (leg.side === 'away') {
    return {
      homeTenths: -book.lineTenths,
      homePrice: book.otherPrice,
      awayTenths: book.lineTenths,
      awayPrice: book.americanPrice,
    };
  }
  return null;
}

/**
 * Every rung this leg may sit on, lowest line first, the book's own included.
 * Empty for a leg with no ladder. The SAME `altSpreadLadder` the server prices
 * with, so the picker cannot show a number placement would not charge.
 */
export function altRungs(leg: SlipLeg): readonly AltSpreadRung[] {
  const spread = spreadOf(leg);
  if (spread === null || (leg.side !== 'home' && leg.side !== 'away')) return [];
  return altSpreadLadder(leg.league, spread, leg.side, leg.altBook?.moneylinePrice ?? null);
}

/** `leg` moved to the rung at `lineTenths`, or `leg` itself when there is none. */
function atRung(leg: SlipLeg, lineTenths: LineTenths): SlipLeg {
  if (leg.lineTenths === lineTenths) return leg;
  const rung = altRungs(leg).find((r) => r.lineTenths === lineTenths);
  if (rung === undefined) return leg;
  return {
    ...leg,
    lineTenths: rung.lineTenths,
    americanPrice: rung.americanPrice,
    label: pickLabel(leg.market, leg.side, rung.lineTenths, leg.homeAbbr, leg.awayAbbr),
  };
}

/**
 * The legs a TEASER may hold: every alternate line back on the book's own. A
 * teaser moves the book's line and pays off the card, so an alternate leg's
 * price would be thrown away — the server refuses the combination outright.
 * Identity in, identity out when nothing moved.
 */
function atBookLines(legs: readonly SlipLeg[]): readonly SlipLeg[] {
  if (!legs.some(isAltLeg)) return legs;
  return legs.map((leg) => (leg.altBook === undefined ? leg : atRung(leg, leg.altBook.lineTenths)));
}

/** The copy shown when entering teaser mode puts an alternate line back. */
export function altResetNotice(): string {
  return 'Alternate lines cannot be teased — put your pick back on the book line.';
}

export type SlipMode = 'straight' | 'parlay' | 'teaser';

export interface Slip {
  readonly mode: SlipMode;
  readonly legs: readonly SlipLeg[];
  readonly stakeCents: number;
  /**
   * The teaser tier in TENTHS (60/65/70). Carried on every slip, not only a
   * teaser one, so switching Parlay → Teaser → Parlay remembers the selector
   * instead of snapping back to 6 points each time.
   */
  readonly teaserPointsTenths: number;
}

export interface SlipState {
  /**
   * Which league the BOARD is showing. A view setting, NOT a property of the
   * slip: changing it must never add, remove or hide a leg.
   */
  readonly board: League;
  readonly slip: Slip;
  /** Set while editing an existing bet; `submit` then PUTs instead of POSTing. */
  readonly editingBetId: string | null;
  /**
   * Editing a bet would otherwise OVERWRITE whatever the user was building. The
   * edit takes over the one slip and this holds the displaced draft; ending the
   * edit — cancelled or submitted — restores it. Nothing the user typed is lost.
   */
  readonly editBackup: Slip | null;
  /**
   * One line of transient feedback for an action that deliberately did nothing,
   * e.g. tapping a price when the parlay is already at `maxParlayLegs`. Cleared
   * by the next action.
   */
  readonly notice: string | null;
}

export type SlipAction =
  /** Move the BOARD to another league. The slip is untouched. */
  | { readonly type: 'SET_BOARD'; readonly league: League }
  | { readonly type: 'TOGGLE_LEG'; readonly leg: SlipLeg; readonly maxLegs: number }
  | {
      /**
       * Pick one rung of a spread's alternate ladder straight from the board:
       * adds `leg` at `lineTenths`, moves it there if it is already in the
       * slip, or removes it when that rung is the one already picked.
       */
      readonly type: 'PICK_ALT_LINE';
      readonly leg: SlipLeg;
      readonly lineTenths: LineTenths;
      readonly maxLegs: number;
    }
  | {
      readonly type: 'REMOVE_LEG';
      readonly gameId: string;
      readonly market: Market;
      readonly side: Side;
    }
  | { readonly type: 'SET_MODE'; readonly mode: SlipMode }
  | { readonly type: 'SET_TEASER_POINTS'; readonly pointsTenths: number }
  /** Move a spread leg to another rung of its alternate ladder (§5.2e). */
  | {
      readonly type: 'SET_ALT_LINE';
      readonly gameId: string;
      readonly side: Side;
      readonly lineTenths: LineTenths;
    }
  | { readonly type: 'SET_STAKE'; readonly stakeCents: number }
  /** Re-price the legs in place, e.g. after accepting a 409 LINE_CHANGED. */
  | { readonly type: 'SET_LEGS'; readonly legs: readonly SlipLeg[] }
  | { readonly type: 'CLEAR' }
  | {
      readonly type: 'START_EDIT';
      readonly betId: string;
      readonly mode: SlipMode;
      readonly legs: readonly SlipLeg[];
      readonly stakeCents: number;
      /** Present when the bet being edited is a teaser. */
      readonly teaserPointsTenths?: number;
    }
  /** Leave edit mode (cancelled OR submitted) and restore the displaced draft. */
  | { readonly type: 'END_EDIT' }
  | { readonly type: 'DISMISS_NOTICE' }
  | { readonly type: 'HYDRATE'; readonly slip: Slip };

/** The default tier, in tenths: 6 points. Mirrors TEASER_POINTS_TENTHS[0]. */
export const DEFAULT_TEASER_POINTS_TENTHS = 60;

export const EMPTY_SLIP: Slip = {
  mode: 'straight',
  legs: [],
  stakeCents: 0,
  teaserPointsTenths: DEFAULT_TEASER_POINTS_TENTHS,
};

export function emptySlipState(board: League): SlipState {
  return { board, slip: EMPTY_SLIP, editingBetId: null, editBackup: null, notice: null };
}

/** The copy shown when a tap is refused because the parlay is full. */
export function parlayFullNotice(maxLegs: number): string {
  return `A parlay can hold at most ${String(maxLegs)} legs — remove one first.`;
}

/** The same refusal for a teaser, whose ceiling is the card's width, not the parlay cap. */
export function teaserFullNotice(): string {
  return `A teaser can hold at most ${String(MAX_TEASER_LEGS)} legs — remove one first.`;
}

export function legKey(leg: Pick<SlipLeg, 'gameId' | 'market' | 'side'>): string {
  return `${leg.gameId}|${leg.market}|${leg.side}`;
}

/**
 * `localStorage` key. ONE slot, not one per league.
 *
 * v3 because the shape changed from per-league to a single cross-league draft.
 * A v2 entry cannot be migrated honestly — there were two of them and they may
 * hold conflicting modes, stakes and picks — so `staleSlipKeys()`
 * lists the old keys for the provider to delete rather than leaving two dead
 * entries in every user's browser forever.
 */
export const SLIP_STORAGE_KEY = 'sbs.slip.v3';

/** The abandoned per-league v1/v2 keys, for one-time cleanup on hydrate. */
export function staleSlipKeys(): readonly string[] {
  return LEAGUES.flatMap((league) => [`sbs.slip.v1.${league}`, `sbs.slip.v2.${league}`]);
}

/**
 * A slip with ≤1 leg IS a straight and one with 2+ legs is a MULTI — that is what
 * `validatePlaceBet` enforces — so the mode follows the leg count after any
 * structural change instead of letting the user hold an unsubmittable slip.
 *
 * Which multi it is stays the USER'S choice: adding a third leg to a teaser
 * leaves it a teaser. Only `straight` is overridden upward, because there is no
 * such thing as a two-leg straight; and a parlay is forced back to `straight`
 * below two legs, because there is no one-leg parlay.
 *
 * A ONE-LEG TEASER IS KEPT (PLAN.md §5.2d). It is not placeable either, but it
 * is a way INTO a middle: in parlay mode a tap on the other side of a market
 * REPLACES the pick, so the user has to be able to say "teaser" while holding
 * one leg and then tap the other side. (From a one-leg STRAIGHT that tap
 * starts the middle by itself — the shortcut in `TOGGLE_LEG`.) The preview
 * tells them what to add; an empty slip is always `straight`.
 */
function modeFor(legs: readonly SlipLeg[], current: SlipMode): SlipMode {
  if (legs.length === 0) return 'straight';
  if (legs.length === 1) return current === 'teaser' ? 'teaser' : 'straight';
  return current === 'straight' ? 'parlay' : current;
}

/**
 * The legs a NON-teaser slip may keep: a middle (both sides of one market) is
 * teaser-only, so leaving teaser mode keeps the LATER pick of each pair —
 * the same "the newest tap wins" rule a tap on an occupied slot follows.
 * Identity in, identity out when nothing is dropped.
 */
function withoutMiddles(legs: readonly SlipLeg[]): readonly SlipLeg[] {
  const kept = legs.filter(
    (leg, index) => !legs.slice(index + 1).some((later) => legsConflict(leg, later)),
  );
  return kept.length === legs.length ? legs : kept;
}

/** The copy shown when leaving teaser mode drops half of a middle. */
export function middleDroppedNotice(): string {
  return 'Both sides of one market only work in a teaser — kept your latest pick.';
}

/** The copy shown when a second tap turns a straight slip into a middle. */
export function middleStartedNotice(): string {
  return 'Both sides of one market — made it a teaser to tease the middle. Tap a pick again to drop it.';
}

/** Every structural write also clears the transient notice. */
function withSlip(state: SlipState, slip: Slip): SlipState {
  return { ...state, notice: null, slip };
}

/** Put the displaced draft back and leave edit mode. A no-op when not editing. */
function endEdit(state: SlipState): SlipState {
  const backup = state.editBackup;
  if (backup === null) {
    return state.editingBetId === null ? state : { ...state, editingBetId: null, notice: null };
  }
  return { ...state, slip: backup, editingBetId: null, editBackup: null, notice: null };
}

export function slipReducer(state: SlipState, action: SlipAction): SlipState {
  switch (action.type) {
    case 'SET_BOARD':
      // Deliberately touches NOTHING but `board`. Switching tabs to find a
      // college game to add to an NFL slip is the whole cross-league flow.
      return state.board === action.league
        ? state
        : { ...state, board: action.league, notice: null };

    case 'TOGGLE_LEG': {
      const { slip } = state;
      const key = legKey(action.leg);
      if (slip.legs.some((l) => legKey(l) === key)) {
        const legs = slip.legs.filter((l) => legKey(l) !== key);
        return withSlip(state, { ...slip, legs, mode: modeFor(legs, slip.mode) });
      }
      // A game offers a bet two SLOTS — one side pick (spread or moneyline)
      // and one total (`legsConflict`, the same rule `validatePlaceBet`
      // enforces). A tap on the slot a game already occupies REPLACES that
      // pick (the other side of the spread, or the moneyline for the spread);
      // a tap on the game's other slot ADDS a leg, which is a same-game parlay.
      // IN TEASER MODE the other side of a market ADDS too: that is a middle
      // (PLAN.md §5.2d), and `legsConflict` lets the pair through.
      //
      // THE SHORTCUT: a ONE-leg straight slip plus the other side of that
      // leg's spread or total is taken as a middle too, and the slip becomes
      // a teaser — the way a second GAME makes it a parlay. Only from
      // `straight` (a parlay never changes what it pays on its own; there the
      // tap still swaps) and only for a league that can be teased.
      const only = slip.legs.length === 1 ? slip.legs[0] : undefined;
      const startsMiddle =
        slip.mode === 'straight' &&
        only !== undefined &&
        isMiddlePair(only, action.leg) &&
        isTeasableLeague(action.leg.league);
      const teaser = slip.mode === 'teaser' || startsMiddle;
      const others = slip.legs.filter((l) => !legsConflict(l, action.leg, teaser));
      // `action.maxLegs` is the server's PARLAY cap (25). A teaser stops at the
      // card's width, MAX_TEASER_LEGS (10), which the shared validator enforces
      // on submit — refusing the tap here says so before the user builds past it.
      const cap = teaser ? Math.min(action.maxLegs, MAX_TEASER_LEGS) : action.maxLegs;
      if (others.length >= cap) {
        // Full. Change NOTHING — no new arrays, no re-render churn — and say so
        // out loud; this used to be a silent no-op that looked like a dead tap.
        return { ...state, notice: teaser ? teaserFullNotice() : parlayFullNotice(cap) };
      }
      // A middle makes the slip a teaser, and a teaser holds no alternate line.
      const legs = startsMiddle ? atBookLines([...others, action.leg]) : [...others, action.leg];
      const next = withSlip(state, {
        ...slip,
        legs,
        mode: modeFor(legs, startsMiddle ? 'teaser' : slip.mode),
      });
      return startsMiddle ? { ...next, notice: middleStartedNotice() } : next;
    }

    case 'SET_ALT_LINE': {
      const { slip } = state;
      // Never in a teaser: the picker is not shown there, and this is the
      // reducer's own copy of the rule.
      if (slip.mode === 'teaser') return state;
      const legs = slip.legs.map((leg) =>
        leg.gameId === action.gameId && leg.market === 'spread' && leg.side === action.side
          ? atRung(leg, action.lineTenths)
          : leg,
      );
      // An unknown leg or a rung off the ladder changes nothing at all.
      if (legs.every((leg, index) => leg === slip.legs[index])) return state;
      return withSlip(state, { ...slip, legs });
    }

    case 'PICK_ALT_LINE': {
      // A tap on one rung of a game card's alternate-spread panel (§5.2e):
      // the board's way of doing TOGGLE_LEG + SET_ALT_LINE in one move.
      const { slip } = state;
      if (slip.mode === 'teaser') return state; // the panel is disabled there
      const key = legKey(action.leg);
      const held = slip.legs.find((l) => legKey(l) === key);
      // `action.leg` carries the book's numbers AS THE BOARD SHOWS THEM NOW.
      // A held leg anchored to the same numbers is simply moved; one anchored
      // to an older book line (the board moved under the slip) is REPLACED by
      // the fresh leg, so the rung is priced from the ladder on screen and
      // never from the stale one.
      const current = held !== undefined && sameAltBook(held, action.leg) ? held : undefined;
      // The rung already picked: a second tap takes the pick back off, the
      // way a second tap on a board price does. Judged on the book LINE alone
      // — the same test the panel lights a rung by — so a lit rung always
      // deselects, even when only the book's prices have moved since.
      if (
        held?.lineTenths === action.lineTenths &&
        held.altBook?.lineTenths === action.leg.altBook?.lineTenths
      ) {
        const legs = slip.legs.filter((l) => l !== held);
        return withSlip(state, { ...slip, legs, mode: modeFor(legs, slip.mode) });
      }
      const picked = atRung(current ?? action.leg, action.lineTenths);
      // Off the ladder (and not the book line the leg arrives on): nothing.
      if (picked.lineTenths !== action.lineTenths) return state;
      if (held !== undefined) {
        // Same pick, another rung: it keeps its place in the slip.
        const legs = slip.legs.map((l) => (l === held ? picked : l));
        return withSlip(state, { ...slip, legs });
      }
      // A new pick REPLACES whatever holds the game's side slot — the other
      // side of the spread, or its moneyline. Never the middle shortcut: an
      // alternate line cannot be teased, so this tap is never a teaser.
      const others = slip.legs.filter((l) => !legsConflict(l, picked));
      if (others.length >= action.maxLegs) {
        return { ...state, notice: parlayFullNotice(action.maxLegs) };
      }
      const legs = [...others, picked];
      return withSlip(state, { ...slip, legs, mode: modeFor(legs, slip.mode) });
    }

    case 'REMOVE_LEG': {
      const { slip } = state;
      const key = legKey(action);
      const legs = slip.legs.filter((l) => legKey(l) !== key);
      return withSlip(state, { ...slip, legs, mode: modeFor(legs, slip.mode) });
    }

    case 'SET_MODE': {
      const { slip } = state;
      // A parlay below two legs is not a bet anyone can place, and persisting
      // one resurrected an unsubmittable slip on the next reload. A teaser is
      // allowed at ONE leg — the way into a middle, see `modeFor`.
      if (action.mode === 'teaser') {
        // An alternate line cannot be teased: back to the book's.
        const legs = atBookLines(slip.legs);
        const next = withSlip(state, { ...slip, legs, mode: modeFor(legs, 'teaser') });
        return legs === slip.legs ? next : { ...next, notice: altResetNotice() };
      }
      // Leaving teaser mode: a middle cannot follow.
      const legs = withoutMiddles(slip.legs);
      const mode = action.mode === 'parlay' && legs.length < 2 ? 'straight' : action.mode;
      const next = withSlip(state, { ...slip, legs, mode });
      return legs === slip.legs ? next : { ...next, notice: middleDroppedNotice() };
    }

    case 'SET_TEASER_POINTS':
      return withSlip(state, { ...state.slip, teaserPointsTenths: action.pointsTenths });

    case 'SET_STAKE':
      return withSlip(state, { ...state.slip, stakeCents: action.stakeCents });

    case 'SET_LEGS':
      return withSlip(state, {
        ...state.slip,
        legs: action.legs,
        mode: modeFor(action.legs, state.slip.mode),
      });

    case 'CLEAR':
      return { ...withSlip(state, EMPTY_SLIP), editingBetId: null, editBackup: null };

    case 'START_EDIT': {
      // Starting a second edit ends the first one first, so the backup always
      // holds the user's own draft rather than another bet's legs.
      const base = endEdit(state);
      return {
        ...withSlip(base, {
          mode: modeFor(action.legs, action.mode),
          legs: action.legs,
          stakeCents: action.stakeCents,
          // A non-teaser edit keeps whatever tier the displaced draft had, so
          // cancelling the edit restores a slip that looks exactly as it did.
          teaserPointsTenths: action.teaserPointsTenths ?? base.slip.teaserPointsTenths,
        }),
        editingBetId: action.betId,
        editBackup: base.slip,
      };
    }

    case 'END_EDIT':
      return endEdit(state);

    case 'DISMISS_NOTICE':
      return state.notice === null ? state : { ...state, notice: null };

    case 'HYDRATE':
      return withSlip(state, action.slip);
  }
}

// ---------------------------------------------------------------------------
// persistence
// ---------------------------------------------------------------------------

const MARKETS: readonly Market[] = ['moneyline', 'spread', 'total'];
const SIDES: readonly Side[] = ['home', 'away', 'over', 'under'];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isLeague(v: unknown): v is League {
  return typeof v === 'string' && (LEAGUES as readonly string[]).includes(v);
}

/** `undefined` when absent, `null` when present but not safe integers (the moneyline is optional). */
function parseAltBook(raw: unknown): AltBook | null | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return null;
  const { lineTenths, americanPrice, otherPrice, moneylinePrice } = raw;
  if (typeof lineTenths !== 'number' || !Number.isSafeInteger(lineTenths)) return null;
  if (typeof americanPrice !== 'number' || !Number.isSafeInteger(americanPrice)) return null;
  if (typeof otherPrice !== 'number' || !Number.isSafeInteger(otherPrice)) return null;
  if (moneylinePrice === undefined) return { lineTenths, americanPrice, otherPrice };
  if (typeof moneylinePrice !== 'number' || !Number.isSafeInteger(moneylinePrice)) return null;
  return { lineTenths, americanPrice, otherPrice, moneylinePrice };
}

/**
 * A persisted leg. `league` is now PART OF THE ENTRY rather than supplied by the
 * caller: with one shared slot there is no per-league key to re-stamp it from,
 * and a leg whose league were guessed would send an NFL game to the CFB board.
 * An entry without a legal one is corrupt and the whole slip is abandoned.
 */
function parseLeg(raw: unknown): SlipLeg | null {
  if (!isRecord(raw)) return null;
  const {
    gameId,
    league,
    market,
    side,
    lineTenths,
    americanPrice,
    label,
    kickoffAt,
    homeAbbr,
    awayAbbr,
  } = raw;
  if (typeof gameId !== 'string' || gameId === '') return null;
  if (!isLeague(league)) return null;
  if (typeof homeAbbr !== 'string' || typeof awayAbbr !== 'string') return null;
  if (typeof market !== 'string' || !(MARKETS as readonly string[]).includes(market)) return null;
  if (typeof side !== 'string' || !(SIDES as readonly string[]).includes(side)) return null;
  if (typeof americanPrice !== 'number' || !Number.isSafeInteger(americanPrice)) return null;
  if (
    lineTenths !== null &&
    (typeof lineTenths !== 'number' || !Number.isSafeInteger(lineTenths))
  ) {
    return null;
  }
  if (typeof label !== 'string') return null;
  if (typeof kickoffAt !== 'number' || !Number.isFinite(kickoffAt)) return null;
  // Absent on every entry written before alternate lines, and on any leg
  // without a ladder; present and malformed is corruption like any other.
  const altBook = parseAltBook(raw['altBook']);
  if (altBook === null) return null;
  return {
    ...(altBook === undefined ? {} : { altBook }),
    gameId,
    league,
    market: market as Market,
    side: side as Side,
    lineTenths,
    americanPrice,
    label,
    kickoffAt,
    homeAbbr,
    awayAbbr,
  };
}

/**
 * Parse the persisted slip. Anything malformed (an old schema, a hand-edited
 * value) yields `null` and the caller starts empty — a corrupt localStorage
 * entry must never be able to crash the board.
 */
export function parseStoredSlip(raw: string | null): Slip | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const mode = parsed['mode'];
  const stake = parsed['stakeCents'];
  const rawLegs = parsed['legs'];
  const points = parsed['teaserPointsTenths'];
  if (mode !== 'straight' && mode !== 'parlay' && mode !== 'teaser') return null;
  if (typeof stake !== 'number' || !Number.isSafeInteger(stake) || stake < 0) return null;
  if (!Array.isArray(rawLegs)) return null;
  // An entry written before teasers existed has no tier at all, and a tier
  // that is no longer on the card (or never was) is not corruption either: the
  // legs and stake are still the person's draft, so either case takes the
  // default rather than losing the whole slip.
  const teaserPointsTenths = isTeaserPoints(points) ? points : DEFAULT_TEASER_POINTS_TENTHS;
  const legs: SlipLeg[] = [];
  for (const rawLeg of rawLegs) {
    const leg = parseLeg(rawLeg);
    if (leg === null) return null;
    // One leg per slot per game is a slip INVARIANT (`TOGGLE_LEG` cannot
    // produce two — bar a teaser's middle), so a hand-edited entry that breaks
    // it is corrupt rather than something to submit and have the server reject.
    if (sameGameConflict(legs, leg, mode === 'teaser') !== null) return null;
    legs.push(leg);
  }
  // Normalise on the way IN, not just on the way out: a slip persisted as a
  // one-leg "parlay" (the mode toggle used to allow it) is not placeable, and
  // rehydrating it put the user back in front of an unsubmittable slip. The
  // stored `mode` is still VALIDATED above; it is just not authoritative.
  const finalMode = modeFor(legs, mode);
  return {
    mode: finalMode,
    // A teaser never holds an alternate line; a hand-edited entry that says
    // otherwise is put right rather than thrown away.
    legs: finalMode === 'teaser' ? atBookLines(legs) : legs,
    stakeCents: stake,
    teaserPointsTenths,
  };
}

export function serialiseSlip(slip: Slip): string {
  return JSON.stringify({
    mode: slip.mode,
    stakeCents: slip.stakeCents,
    teaserPointsTenths: slip.teaserPointsTenths,
    legs: slip.legs.map((l) => ({
      gameId: l.gameId,
      league: l.league,
      market: l.market,
      side: l.side,
      lineTenths: l.lineTenths,
      americanPrice: l.americanPrice,
      label: l.label,
      kickoffAt: l.kickoffAt,
      homeAbbr: l.homeAbbr,
      awayAbbr: l.awayAbbr,
      ...(l.altBook === undefined ? {} : { altBook: l.altBook }),
    })),
  });
}
