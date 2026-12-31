/**
 * The wire contract between src/web and src/worker. PLAN.md §11.
 *
 * OWNERSHIP: written in M2d and FROZEN at the end of M2d. Changes go through a
 * single PR owned by the M2d track (PLAN.md §16).
 *
 * Every timestamp is epoch ms UTC. Every money value is integer cents. Lines are
 * integer tenths. Nothing here is ever a float except `roi`, which is a
 * display-only statistic.
 */

import type {
  AmericanPrice,
  BankrollKind,
  BetLeague,
  BetStatus,
  BetType,
  Cents,
  EpochMs,
  GameStatus,
  League,
  LedgerKind,
  LegGrade,
  LineTenths,
  Market,
  Side,
  UserSummary,
} from './types.js';

// ---------------------------------------------------------------------------
// meta
// ---------------------------------------------------------------------------

export interface HealthResponse {
  readonly ok: true;
  readonly version: string;
  readonly now: EpochMs;
  readonly inviteRequired: boolean;
  /** False when `GITHUB_TOKEN` is unset; the UI then hides "Report a bug". */
  readonly bugReportsEnabled: boolean;
}

export interface ConfigResponse {
  readonly leagues: readonly League[];
  readonly currentSeason: Readonly<Record<League, number | null>>;
  readonly minStakeCents: Cents;
  readonly maxParlayLegs: number;
  readonly cutoffBufferMs: number;
  readonly initialBankrollCents: Cents;
  /**
   * MAX_PAYOUT_CENTS. The bet slip needs it for pre-flight `exceedsPayoutCap()`
   * so a user is told "over the payout cap" before submitting rather than after
   * a 409. Echoed by the server so a stale client cannot disagree with it.
   */
  readonly maxPayoutCents: Cents;
  /** TEASER_POINTS_TENTHS — the tiers the slip's points selector offers (3 … 14 pt). */
  readonly teaserPoints: readonly number[];
  /**
   * TEASER_PAYOUTS, keyed `[pointsTenths][legCount]`. Echoed in full so the slip
   * prices a teaser from SERVER TRUTH rather than from its own bundled copy of
   * `constants.ts`: a deployed client whose card disagreed with the deployed
   * server would quote a price the bet was never booked at, and unlike a parlay
   * there is no per-leg price for `expected` to catch the difference.
   *
   * Indexed loosely (`number`) because JSON object keys are strings; the client
   * looks a value up and renders "—" if it is missing rather than asserting the
   * shape of a payload it did not author.
   */
  readonly teaserPayouts: Readonly<Record<number, Readonly<Record<number, AmericanPrice>>>>;
}

export interface KdfParamsResponse {
  readonly version: number;
  readonly algorithm: 'PBKDF2';
  readonly hash: 'SHA-256';
  readonly iterations: number;
  readonly keyLengthBytes: number;
  readonly saltPrefix: string;
}

// ---------------------------------------------------------------------------
// auth
// ---------------------------------------------------------------------------

export interface SignupRequest {
  readonly username: string;
  readonly displayName?: string;
  /** 64 lowercase hex chars. NOT the password — see PLAN.md §10.2. */
  readonly dk: string;
  readonly inviteCode?: string;
}

export interface LoginRequest {
  readonly username: string;
  readonly dk: string;
}

/** `POST /api/auth/display-name` — the caller renames themself. */
export interface DisplayNameRequest {
  readonly displayName: string;
}

export interface UserResponse {
  readonly user: UserSummary;
}

// ---------------------------------------------------------------------------
// games
// ---------------------------------------------------------------------------

export interface GameTeamView {
  readonly teamId: string;
  readonly abbr: string;
  readonly name: string;
  readonly logo: string | null;
  readonly rank: number | null;
  /** ESPN conference id, see `CFB_CONFERENCES`; null for the NFL. */
  readonly conferenceId: string | null;
  readonly score: number | null;
}

export interface GameLinesView {
  readonly provider: string;
  /** When the book's price last CHANGED (game_lines.captured_at). */
  readonly capturedAt: EpochMs;
  /** When we last CONFIRMED the line exists (game_lines.seen_at). Staleness keys off THIS. */
  readonly seenAt: EpochMs;
  /**
   * True once the line has gone unconfirmed for longer than its staleness
   * window: 3 refresh cycles at the tier that applied when it was last seen,
   * never under `LINE_STALE_MS` (3 h) — 3 h if seen inside 48 h of kickoff,
   * 18 h if further out (`lineStaleAfterMs`). Such markets are not bettable.
   */
  readonly stale: boolean;
  /**
   * Each market carries ITS OWN provenance (`'DraftKings'`, or
   * `'odds-api:<bookmaker>'` for a market the secondary provider filled): with
   * a merged line the spread can be one book's and the total another's, and
   * this is the exact string `bet_legs.provider` records for a leg on that
   * market (PLAN.md §21.4). The headline `provider` above is the source of the
   * highest-priority market that survived.
   */
  readonly spread: {
    readonly homeTenths: LineTenths;
    readonly homePrice: AmericanPrice;
    readonly awayTenths: LineTenths;
    readonly awayPrice: AmericanPrice;
    readonly provider: string;
  } | null;
  readonly total: {
    readonly tenths: LineTenths;
    readonly overPrice: AmericanPrice;
    readonly underPrice: AmericanPrice;
    readonly provider: string;
  } | null;
  readonly moneyline: {
    readonly homePrice: AmericanPrice;
    readonly awayPrice: AmericanPrice;
    readonly provider: string;
  } | null;
}

export interface GameCard {
  readonly id: string;
  readonly league: League;
  readonly season: number;
  /** ESPN season type: 1 pre, 2 regular, 3 post. Needed to label "Week 1" vs "Wild Card". */
  readonly seasonType: number;
  readonly week: number | null;
  readonly kickoffAt: EpochMs;
  readonly status: GameStatus;
  readonly statusDetail: string | null;
  readonly period: number | null;
  readonly displayClock: string | null;
  readonly neutralSite: boolean;
  readonly home: GameTeamView;
  readonly away: GameTeamView;
  /** kickoffAt - cutoffBufferMs. The UI shows this; the SERVER enforces it. */
  readonly lockAt: EpochMs;
  /** Server's verdict right now. The client must not compute this itself. */
  readonly bettable: boolean;
  /** null means "no line posted yet" — a NORMAL state for CFB early in the week. */
  readonly lines: GameLinesView | null;
}

export interface GamesResponse {
  readonly league: League;
  readonly season: number | null;
  readonly week: number | null;
  readonly games: readonly GameCard[];
}

// ---------------------------------------------------------------------------
// bets
// ---------------------------------------------------------------------------

export interface PlaceBetLegRequest {
  readonly gameId: string;
  readonly market: Market;
  readonly side: Side;
  /**
   * An ALTERNATE SPREAD (PLAN.md §5.2e): the line the bettor wants instead of
   * the book's, in tenths from their own side. Spread legs only, never in a
   * teaser, a half-point step at most `ALT_SPREAD_MAX_SHIFT_TENTHS` from the
   * book's line. Like `teaserPoints` it is an instruction, not a price: the
   * server computes the price (`altSpreadPrice`) from the current book line,
   * and `expected` then compares against THAT line and price. Equal to the
   * book's line it is an ordinary leg; a rung that is not offered is
   * `409 MARKET_UNAVAILABLE`.
   */
  readonly altLineTenths?: LineTenths;
  /**
   * Optimistic-concurrency check. When present and different from the server's
   * current line, the request fails 409 LINE_CHANGED unless `acceptLineChange`.
   */
  readonly expected?: {
    readonly americanPrice: AmericanPrice;
    readonly lineTenths: LineTenths | null;
  };
}

export interface PlaceBetRequest {
  /**
   * ADVISORY ONLY since M5b. The server derives the bet's league from the legs'
   * own `games` rows (`'mixed'` when they span both) and never compares the two:
   * a balance is no longer scoped to a league, so a disagreement has no money
   * consequence to protect against. Still validated as a legal value, and still
   * sent by the slip, so the field keeps its meaning for a reader of the logs.
   */
  readonly league: BetLeague;
  readonly betType: BetType;
  readonly stakeCents: Cents;
  readonly acceptLineChange?: boolean;
  /**
   * Required iff `betType === 'teaser'`, rejected otherwise. TENTHS of a point,
   * one of `TEASER_POINTS_TENTHS` (30 … 140 — 3 to 14 points, plus 65). Unlike
   * a price, this IS a client instruction — it selects a row of the server's
   * card, and the server re-reads the price from that card. Anything off the
   * card is `400 TEASER_INVALID`.
   */
  readonly teaserPoints?: number;
  /**
   * Which account balance to charge. Absent means the caller's `main` balance.
   * A balance that is not the caller's is `404 BANKROLL_NOT_FOUND` — never 403,
   * for the same no-existence-oracle reason `GET /api/bets/:id` is a 404.
   */
  readonly bankrollId?: string;
  readonly legs: readonly PlaceBetLegRequest[];
}

export interface BetLegView {
  readonly id: string;
  readonly legIndex: number;
  readonly gameId: string;
  /**
   * The leg's OWN league. Always a real one — a leg is a game, and a game is
   * never `'mixed'`. Needed since M5b because `BetView.league` may be `'mixed'`,
   * so it is no longer a per-leg answer: rebuilding a cross-league bet's slip
   * for an edit has to read each leg's league from here.
   */
  readonly league: League;
  readonly market: Market;
  readonly side: Side;
  /** The line this leg is GRADED on — for a teaser leg, the teased one. */
  readonly lineTenths: LineTenths | null;
  /**
   * The book's line BEFORE the tease, so My Bets can render "-7.5 → -1.5" —
   * or, on a straight or parlay leg, the book's line an ALTERNATE spread was
   * moved from (PLAN.md §5.2e). `null` for a leg at the book's own line.
   */
  readonly originalLineTenths: LineTenths | null;
  /**
   * For a teaser leg this is the placeholder +100 the schema requires, NOT a
   * price: a teaser is priced once, at the bet level, from the card.
   */
  readonly americanPrice: AmericanPrice;
  readonly provider: string;
  readonly lineCapturedAt: EpochMs;
  readonly snapshotAt: EpochMs;
  readonly kickoffAtSnapshot: EpochMs;
  readonly homeAbbr: string;
  readonly awayAbbr: string;
  /**
   * Persisted result once the leg is graded. NULL on an open bet, and on the
   * legs an early loss left open until their games finish (PLAN.md §7.1b).
   */
  readonly result: 'win' | 'loss' | 'push' | 'void' | null;
  /**
   * Live projection while `result` is NULL (open bets, and the open legs of an
   * early-lost bet). Computed on read, never persisted.
   */
  readonly projected: LegGrade | null;
  /**
   * Current game state, for rendering "MIA 14 - 10 NE, Q3". Never null:
   * bet_legs.game_id is NOT NULL with ON DELETE RESTRICT, so the row exists.
   */
  readonly game: {
    readonly status: GameStatus;
    readonly statusDetail: string | null;
    readonly kickoffAt: EpochMs;
    readonly homeScore: number | null;
    readonly awayScore: number | null;
  };
}

export interface BetView {
  readonly id: string;
  /** The account balance this bet is staked against. */
  readonly bankrollId: string;
  /** `'mixed'` when the legs span both leagues. Informational — see §11.4. */
  readonly league: BetLeague;
  /** Season of the earliest-kickoff leg. Informational. */
  readonly season: number;
  readonly betType: BetType;
  /** Tenths (one of TEASER_POINTS_TENTHS) for a teaser, `null` for every other bet type. */
  readonly teaserPoints: number | null;
  readonly stakeCents: Cents;
  /**
   * THE EFFECTIVE price. While `status === 'pending'` this is the price the bet
   * was placed at. Once it settles, settlement WRITES BACK the price of the
   * surviving (won) legs, so a push-repriced parlay displays what it actually
   * paid instead of the price it was placed at. PLAN.md §7.4.
   */
  readonly americanPrice: AmericanPrice;
  /** Display string, e.g. "9.112", derived from `americanPrice`. Never parsed back. */
  readonly decimalOdds: string;
  readonly potentialPayoutCents: Cents;
  readonly toWinCents: Cents;
  readonly status: BetStatus;
  readonly payoutCents: Cents | null;
  readonly placedAt: EpochMs;
  readonly earliestKickoffAt: EpochMs;
  readonly lockAt: EpochMs;
  readonly settledAt: EpochMs | null;
  readonly cancelledAt: EpochMs | null;
  /** Server's verdict: may this bet still be cancelled or edited? */
  readonly cancellable: boolean;
  readonly replacesBetId: string | null;
  readonly replacedByBetId: string | null;
  readonly legs: readonly BetLegView[];
}

export interface BetResponse {
  readonly bet: BetView;
  readonly replacedBetId?: string;
}

export interface BetsResponse {
  readonly bets: readonly BetView[];
  readonly nextCursor: string | null;
}

/**
 * `details` of a 409 LINE_CHANGED. A `type` alias, NOT an interface: TS gives
 * aliases an implicit index signature, which is what lets it be passed as
 * `AppError`'s `Readonly<Record<string, unknown>>` details. An interface here
 * fails to compile at the one call site that exists to use it.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- must be a type alias: see above
export type LineChangedDetails = {
  readonly legs: readonly {
    readonly gameId: string;
    readonly market: Market;
    readonly side: Side;
    readonly expected: {
      readonly americanPrice: AmericanPrice;
      readonly lineTenths: LineTenths | null;
    };
    readonly current: {
      readonly americanPrice: AmericanPrice;
      readonly lineTenths: LineTenths | null;
    } | null;
    /**
     * On a spread leg whose league has an alternate ladder (PLAN.md §5.2e): the
     * BOOK's current spread from this leg's side — its line, its price and the
     * other side's price. `current` on an alternate leg is the rung's price,
     * which does not say where the book now is; the slip needs this to
     * re-anchor its picker after accepting the change. Absent otherwise.
     * `moneylinePrice` is the book's current moneyline for this leg's side,
     * when it posts one: a pick'em rung pays exactly that (`altSpreadPrice`).
     */
    readonly book?: {
      readonly lineTenths: LineTenths;
      readonly americanPrice: AmericanPrice;
      readonly otherPrice: AmericanPrice;
      readonly moneylinePrice?: AmericanPrice;
    };
  }[];
};

// ---------------------------------------------------------------------------
// bankroll / ledger / leaderboard
// ---------------------------------------------------------------------------

export interface BettingRecord {
  readonly won: number;
  readonly lost: number;
  readonly push: number;
  readonly void: number;
}

/**
 * One account balance plus its statistics. Replaces M5's `BankrollResponse`,
 * which was keyed on (league, season) — a balance is neither, now.
 *
 * `balanceCents` is the whole account and is never filtered; `record`, `roi` and
 * `settledCount` ARE filterable by `?league=`, because "how did I do in college
 * football" is a real question and "how much money do I have, in college
 * football" is not.
 *
 * THERE IS NO `?season=` — on this endpoint or any other. The product has no
 * concept of a season (PLAN.md §19 Q5): a balance never rolls over, so a
 * per-season slice of one would describe a reset that never happened.
 */
export interface BankrollView {
  readonly id: string;
  readonly name: string;
  readonly kind: BankrollKind;
  /** Settled cash. Pending stakes are ALREADY DEDUCTED. */
  readonly balanceCents: Cents;
  /**
   * Sum of stakes on this balance's pending bets ("exposure").
   *
   * NOT filtered by `?league=` — deliberately, and it is the one field where
   * that matters: `balanceCents` is never filtered either, so filtering the
   * exposure alone would break `equityCents === balanceCents +
   * pendingStakeCents` under every tab but "all".
   */
  readonly pendingStakeCents: Cents;
  /** balanceCents + pendingStakeCents. Holds under every filter. */
  readonly equityCents: Cents;
  /**
   * What the house has put in, NET of what was paid back (PLAN.md §4.5):
   * Σ `deposit_initial` + Σ `deposit_refill` + Σ `bust_buyout` on this
   * balance, the last being negative rows. `admin_adjust` is NOT a deposit —
   * it is a correction and counts as profit or loss. A `bust_buyout` REPAYS
   * the refill it retires (decided 2026-10-20), so it lowers this and equity
   * by the same amount and `netCents` does not move.
   */
  readonly depositedCents: Cents;
  /**
   * `equityCents − depositedCents`: what the player's BETS have made or lost
   * (plus adjustments). **THE RANKED COLUMN** on the leaderboard (decided
   * 2026-10-05, superseding equity, PLAN.md §11.5): with every account
   * opened at the same amount it orders identically to equity, a refilled
   * account keeps carrying the money it lost before the refill, and buying a
   * badge off neither helps nor hurts it.
   */
  readonly netCents: Cents;
  /**
   * Bust badges currently on the name: refills minus buyouts. Never negative
   * (a buyout retires one specific refill row). The history behind the
   * number — every bust ever and when each badge went — is
   * `GET /api/users/:id/busts` (`PlayerBustsResponse`).
   */
  readonly bustCount: number;
  readonly record: BettingRecord;
  /** (Σ payout − Σ stake) / Σ stake over won+lost bets only. null when no action. */
  readonly roi: number | null;
  /**
   * Σ payout − Σ stake over won+lost bets, in cents: the ROI numerator before
   * the division, so "how much have I made on MLB" has an exact integer
   * answer. A push or void refunds the stake and contributes nothing.
   * Narrowed by `?league=` exactly as `record` and `roi` are (added
   * 2026-10-11, stats by sport). NOT `netCents`: that is equity less what the
   * house put in, so it also carries open stakes and adjustments.
   */
  readonly profitCents: Cents;
  readonly settledCount: number;
}

/**
 * `GET /api/bankroll` → every balance the caller owns, `main` first.
 *
 * A LIST even though v1 always returns exactly one, because the schema models
 * balances as a list for future side pots and a single-object response would
 * have to be replaced (not extended) the day a second one exists.
 */
export interface BankrollsResponse {
  readonly balances: readonly BankrollView[];
}

export interface LedgerEntry {
  readonly id: string;
  readonly kind: LedgerKind;
  readonly betId: string | null;
  readonly amountCents: Cents;
  readonly createdAt: EpochMs;
  readonly memo: string | null;
}

/** `GET /api/ledger?bankrollId=&limit=&cursor=`. Defaults to the main balance. */
export interface LedgerResponse {
  readonly entries: readonly LedgerEntry[];
  readonly nextCursor: string | null;
}

/** `POST /api/admin/users/:id/adjust`. Either sign; an overdraft is a 409. */
export interface AdminAdjustRequest {
  readonly amountCents: Cents;
  readonly memo?: string;
}

/**
 * `POST /api/admin/users/:id/refill` — re-fund a BUSTED account (PLAN.md §4.5).
 * `amountCents` is optional and defaults to `REFILL_DEFAULT_CENTS`; when sent
 * it must be a positive integer no larger than `MAX_PAYOUT_CENTS`. The account
 * must be busted — balance under `MIN_STAKE_CENTS` with no pending bet — or
 * the server answers `409 NOT_BUSTED`; a plain top-up is `/adjust`.
 */
export interface AdminRefillRequest {
  readonly amountCents?: Cents;
  readonly memo?: string;
}

/*
 * `POST /api/bankroll/refill` — the caller re-funds their OWN busted main
 * balance (PLAN.md §4.5, 2026-10-28). It has NO request body and no response
 * body (`204`): the amount is always `REFILL_DEFAULT_CENTS` and the memo is
 * `SELF_REFILL_MEMO`, so there is nothing for a type to carry. Same ledger
 * kind as the admin's refill — same badge, same "bought in" — and the same
 * `409 NOT_BUSTED` when the account can still bet.
 */

export interface LeaderboardRow {
  readonly userId: string;
  readonly username: string;
  readonly displayName: string;
  /**
   * The user's MAIN account balance, always — never a per-league subtotal, and
   * never affected by `?league=`, which filters the record and ROI only.
   * Ranking on a filtered balance would be ranking on a number that does not
   * exist anywhere in the ledger.
   *
   * NOT the ranked column: see `netCents`.
   */
  readonly balanceCents: Cents;
  readonly pendingStakeCents: Cents;
  /**
   * `balanceCents + pendingStakeCents` — what the account is worth if every open
   * bet were voided. Was the ranked column from 2026-09-14 until 2026-10-05,
   * when refills arrived: a stake in flight should neither help nor hurt your
   * position, and that reasoning survives in `netCents`, which is equity less
   * what the house put in.
   */
  readonly equityCents: Cents;
  /**
   * What the house has put in, NET of what was paid back: Σ `deposit_initial`
   * + Σ `deposit_refill` + Σ `bust_buyout` (negative rows) on the MAIN
   * balance (PLAN.md §4.5). `admin_adjust` is NOT a deposit — it is a
   * correction and counts as profit or loss. A `bust_buyout` repays the
   * refill it retires (decided 2026-10-20): it lowers this and equity by the
   * same amount, so `netCents` does not move.
   */
  readonly depositedCents: Cents;
  /**
   * `equityCents − depositedCents`: what the player's bets have made or lost.
   * **THE RANKED COLUMN** on the leaderboard (decided 2026-10-05, superseding
   * equity, PLAN.md §11.5): with every account opened at the same amount it
   * orders identically to equity, a refilled account keeps carrying the money
   * it lost before the refill, and a badge buyout leaves it where it was.
   */
  readonly netCents: Cents;
  /**
   * Bust badges currently on the name: refills minus buyouts. Never negative
   * (a buyout retires one specific refill row).
   */
  readonly bustCount: number;
  readonly record: BettingRecord;
  readonly roi: number | null;
  /** Settled P&L in cents over won+lost bets, under the same `?league=` as `record`. */
  readonly profitCents: Cents;
  readonly rank: number;
}

/**
 * `season` is deliberately ABSENT (decided 2026-09-14): the product has no
 * concept of a season. Balances never roll over, so "the 2026 leaderboard" would
 * be a slice of a number that was never reset. A field that could only ever be
 * `null` would be worse than no field. `bets.season` survives internally, for
 * ingestion and the board's week default.
 */
export interface LeaderboardResponse {
  /** The filter echoed back; `'mixed'` is the cross-league bets (2026-12-30). */
  readonly league: BetLeague | 'all';
  /** Ranked by netCents desc, then roi desc, then username. PLAN.md §11.5. */
  readonly rows: readonly LeaderboardRow[];
}

// ---------------------------------------------------------------------------
// players (§11.8)
// ---------------------------------------------------------------------------

/**
 * Who a bet history belongs to. Deliberately NOT `UserSummary`: another
 * player's admin flag and signup date are nobody's business on a bets page,
 * and a shape that carries only what the page prints cannot leak more later
 * by accident.
 */
export interface PlayerView {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
}

/**
 * `GET /api/users/:id/bets` — another player's bets, `BetsResponse` plus who
 * they belong to. Every `BetView` in it is `cancellable: false`, whoever asks:
 * the page is read-only by contract, and the viewer could not act on the bet
 * anyway (`DELETE`/`PUT /api/bets/:id` are scoped to the owner).
 */
export interface PlayerBetsResponse {
  readonly player: PlayerView;
  readonly bets: readonly BetView[];
  readonly nextCursor: string | null;
}

/**
 * One bust: a `deposit_refill` row on the player's main balance and, if the
 * badge has been bought off, the `bust_buyout` row that retired it (PLAN.md
 * §4.5). `refilledAt` is when the admin re-funded the account — the moment
 * the 💀 appeared — and `boughtOutAt` when it went; `null` while it is still
 * on the name. `amountCents` is the refill, positive as in the ledger;
 * `priceCents` is the positive PRICE the buyout paid — named so nobody
 * reconciles it against the ledger's negative `bust_buyout` row by sign.
 */
export interface BustView {
  readonly refillId: string;
  readonly refilledAt: EpochMs;
  readonly amountCents: Cents;
  readonly boughtOutAt: EpochMs | null;
  readonly priceCents: Cents | null;
}

/**
 * `GET /api/users/:id/busts` — every bust a player has ever had, oldest
 * first, under the same visibility rule as their bets (on the board, or
 * `404 NOT_FOUND`). `bustCount` on the leaderboard is the number of entries
 * here whose `boughtOutAt` is `null`.
 */
export interface PlayerBustsResponse {
  readonly player: PlayerView;
  readonly busts: readonly BustView[];
}

// ---------------------------------------------------------------------------
// admin
// ---------------------------------------------------------------------------

export interface JobRunView {
  readonly id: string;
  readonly job: string;
  readonly trigger: 'cron' | 'admin';
  readonly startedAt: EpochMs;
  readonly finishedAt: EpochMs | null;
  readonly status: 'running' | 'ok' | 'skipped' | 'error';
  readonly stats: Readonly<Record<string, unknown>> | null;
  readonly error: string | null;
}

export interface JobRunResponse {
  readonly run: JobRunView;
}

export interface JobRunsResponse {
  readonly runs: readonly JobRunView[];
}

/**
 * Admin user list row. Unlike UserSummary it exposes the disabled flag, and
 * (additively, migration 0002) the soft-delete stamp.
 *
 * The admin list is the ONE surface that still shows deleted accounts: they are
 * gone from the leaderboard and cannot log in, but an operator has to be able to
 * see that the row exists and why a username is now `deleted_<hex>`.
 */
export interface AdminUserView extends UserSummary {
  readonly isDisabled: boolean;
  /**
   * The main balance's settled cash, so the operator can see who is busted
   * without opening the leaderboard. `null` only for an account with no main
   * balance, which signup makes impossible.
   */
  readonly balanceCents: Cents | null;
  /** Bust badges currently on the account (refills minus buyouts). */
  readonly bustCount: number;
  /** Epoch ms of the soft delete, or `null` for a live account. */
  readonly deletedAt: EpochMs | null;
  /** `deletedAt !== null`, precomputed so the UI never compares timestamps. */
  readonly isDeleted: boolean;
}

export interface AdminUsersResponse {
  readonly users: readonly AdminUserView[];
}

/** POST /api/admin/users/:id/password */
export interface AdminSetPasswordRequest {
  /** 64 lowercase hex chars, produced by scripts/admin-hash.mjs or the browser KDF. */
  readonly dk: string;
}

/** POST /api/admin/users/:id/disabled */
export interface AdminSetDisabledRequest {
  readonly disabled: boolean;
}

/**
 * `POST /api/admin/games/:id/void` — body optional (PLAN.md §11.6, F1).
 * Added additively after the M2d freeze, like `AdminRefillRequest`.
 */
export interface AdminVoidGameRequest {
  /** At most `VOID_REASON_MAX` characters; blank means "abandoned game". */
  readonly reason?: string;
}

/**
 * 200 from `POST /api/admin/games/:id/void`: the game row as the void left it
 * (`status` is always `'canceled'`) and how many PENDING bets have a leg on it
 * — the bets the next settle run voids or reprices. No money moves here.
 */
export interface AdminVoidGameResponse {
  readonly id: string;
  readonly status: GameStatus;
  readonly statusDetail: string | null;
  readonly affectedBets: number;
}

export interface ReconcileResponse {
  readonly checked: number;
  readonly drift: readonly {
    readonly bankrollId: string;
    readonly balanceCents: Cents;
    readonly ledgerSumCents: Cents;
  }[];
}

// ---------------------------------------------------------------------------
// §11.7 bug reports
// ---------------------------------------------------------------------------

/** POST /api/bugs */
export interface BugReportRequest {
  readonly title: string;
  readonly description: string;
  /** The SPA path the reporter was on, e.g. `/bets`. Optional. */
  readonly page?: string | null;
  /**
   * The browser's diagnostics log rendered to text (src/web/lib/diagnostics.ts):
   * recent uncaught errors, console errors, API calls with status and timing,
   * route changes, viewport, app version. Optional; at most
   * `BUG_REPORT_DIAGNOSTICS_MAX` chars.
   */
  readonly diagnostics?: string | null;
}

/** POST /api/bugs/client-errors — the uncaught-error beacon. Logged, not stored. */
export interface ClientErrorBeaconRequest {
  readonly diagnostics: string;
}

/** 201 from POST /api/bugs: the GitHub issue that was filed. */
export interface BugReportResponse {
  readonly id: string;
  readonly issueNumber: number;
  readonly issueUrl: string;
}

/** One `bug_reports` row, as `GET /api/admin/bugs` lists them. */
export interface BugReportView {
  readonly id: string;
  readonly userId: string;
  readonly username: string;
  readonly title: string;
  readonly description: string;
  readonly page: string | null;
  readonly diagnostics: string | null;
  readonly appVersion: string;
  readonly createdAt: EpochMs;
  /** Null when filing on GitHub failed; `error` then says why. */
  readonly issueNumber: number | null;
  readonly issueUrl: string | null;
  readonly error: string | null;
}

export interface AdminBugReportsResponse {
  readonly reports: readonly BugReportView[];
}

/**
 * `GET /api/admin/invite` — the shared signup code, so an admin can hand a friend a
 * join link (`/login?invite=<code>`) instead of dictating the code. `inviteCode`
 * is null exactly when `inviteRequired` is false (`INVITE_CODE` unset, signup open);
 * the link is then a valueless `/login?invite`, which still opens on signup.
 * Admin-only: this is the one place the secret is read back out (PLAN.md §10.5).
 */
export interface AdminInviteResponse {
  readonly inviteRequired: boolean;
  readonly inviteCode: string | null;
}
