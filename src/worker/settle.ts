/**
 * Grading and settlement. PLAN.md §7.
 *
 * THREE independent layers of idempotency, because paying a bet twice is the
 * worst bug this app could have:
 *   1. `UPDATE bets ... WHERE id = ? AND status = 'pending'` — a second run
 *      matches 0 rows.
 *   2. The leg-result and ledger statements are additionally guarded on
 *      `settle_run_id = :runId`, so a run that LOST the race writes nothing.
 *   3. `UNIQUE (bankroll_id, kind, ref_id)` on `ledger` — if 1 and 2 were both
 *      defeated, the INSERT aborts the batch and no money moves.
 *
 * NOTHING in this module reads `game_lines`. The line comes from the `bet_legs`
 * snapshot; only score and status come from `games`. That is asserted by a test
 * that mutates `game_lines` after placement and checks the payout is unchanged,
 * and by a second one that records every SQL string the run prepares and asserts
 * none of them names the table.
 *
 * A parlay with some legs final and some not does not match the selection query
 * at all. It is looked at instead by the EARLY-LOSS pass (PLAN.md §7.1b): if one
 * of its finished legs already lost, the bet settles `lost` right then, with
 * only its decided legs graded; otherwise it stays `pending` with zero writes.
 * The legs left ungraded by an early loss are filled in later by the LEG
 * FOLLOW-UP pass, which writes `bet_legs.result` only and never touches money.
 *
 * HEAD-OF-LINE BLOCKING: a bet CAN be selected (all games final) and still grade
 * `pending` -- e.g. a final game whose score never parsed. Such a bet increments
 * `bets.settle_attempts` and records `settle_error`; selection orders by
 * `settle_attempts ASC` and skips anything at MAX_SETTLE_ATTEMPTS, so a handful
 * of undecidable bets can never starve the queue. Those are the ONLY columns a
 * pending outcome writes, and they carry no money semantics.
 *
 * A bet whose BATCH THROWS takes the same medicine: it is reported in
 * `stats.errors` and its `settle_attempts` is incremented too, because a failing
 * batch that left the counter alone would pin the bet at the head of the same
 * `ORDER BY settle_attempts ASC` forever.
 *
 * PRICE: `bets` stores no rational. The effective price is recomputed inside the
 * job from the SURVIVING (won) legs' `american_price` integers via
 * `priceFromLegs()`, and the resulting American integer is WRITTEN BACK to
 * `bets.american_price` in the same settlement UPDATE. Without that write-back a
 * push-repriced parlay would pay 3644c while still displaying the 3-leg +811 it
 * was placed at. The displayed price must match what was paid.
 *
 * When NO leg survives (all push/void) write `PUSH_AMERICAN_PRICE` (100) from
 * odds.ts — do NOT call `priceToAmerican(priceFromLegs([]))`: even money has no
 * American form and that call throws, which would park every all-push parlay
 * as "stuck". `effectiveAmericanPrice()` in grading.ts handles that for us.
 *
 * PRICING IS AN ARGUMENT, NOT AN INFERENCE (M5b). `gradeBet` takes a fourth
 * parameter, `pricing`, and M6 MUST build it from the BET ROW — never from the
 * legs, which are deliberately indistinguishable:
 *
 *     const pricing = bet.bet_type === 'teaser'
 *       ? { kind: 'teaser', pointsTenths: bet.teaser_points_tenths }
 *       : { kind: 'parlay' };
 *
 * A teaser's legs carry the TEASED line in `bet_legs.line_tenths` (which is what
 * makes grading identical) and a placeholder `american_price` of 100 (which is
 * what makes `priceFromLegs` meaningless for them). Omitting `pricing` defaults
 * to `{kind:'parlay'}` and would pay a 3-leg teaser as 2.0^3 instead of the
 * card's +150 — the one place this change can go silently wrong, so the
 * selection query must read `bet_type` and `teaser_points_tenths` alongside
 * `stake_cents`. Everything downstream — `effectiveAmericanPrice`, the
 * write-back, the ledger row — is unchanged: every card value round-trips
 * through `priceToAmerican` exactly, and a teaser that reduces below two
 * surviving legs comes back as `push` with `payout = stake`, which is already a
 * shape this job handles.
 *
 * Re-pricing can only ever DECREASE the payout: every legal American price has
 * decimal odds strictly greater than 1 (the minimum over the whole legal domain
 * is 1.001, at -100000), so dropping pushed/voided legs strictly shrinks the
 * product. Therefore `payout_cents <= potential_payout_cents <=
 * MAX_PAYOUT_CENTS` always holds and the CHECK constraint can never abort a
 * settlement batch. Stated explicitly so the CHECK does not look like a latent
 * batch-abort.
 *
 * MONEY: every cent here comes out of `gradeBet` (which routes through
 * `payoutCents()` in odds.ts, BigInt end to end). This module never multiplies,
 * divides or rounds a cent of its own.
 */

import { gameAction } from '../shared/action.js';
import { MAX_SETTLE_ATTEMPTS } from '../shared/constants.js';
import { effectiveAmericanPrice, gradeBet, gradeLeg } from '../shared/grading.js';
import { AppError } from '../shared/errors.js';
import type { BetOutcome, BetPricing, GradableGame } from '../shared/grading.js';
import type { BetLegSnapshot, EpochMs, GameStatus, League, Market, Side } from '../shared/types.js';
import { EVEN_MONEY_UNIT } from '../shared/odds.js';
import { changesAt, isUniqueViolation, newId, rowsWrittenAt, runBatch } from './db.js';
import type { Env } from './env.js';

export interface SettleStats {
  /** Bets the §7.1 selection query returned this run. */
  readonly selected: number;
  readonly settled: number;
  /**
   * Selected but GRADED `pending` (undecidable); `settle_attempts` was
   * incremented. A bet whose batch threw also gets its counter incremented but
   * is counted in `errors`, not here — the two are different failures.
   */
  readonly deferred: number;
  /** Deferred bets whose leg games changed, handed a fresh attempt budget. */
  readonly reset: number;
  /** Parked at MAX_SETTLE_ATTEMPTS and reported for a human. */
  readonly stuck: readonly string[];
  /**
   * The games BEHIND `stuck[]` that grading cannot decide — a basketball final
   * short of regulation, an MLB final with no period (`gameAction` says
   * `undecidable`). The admin Jobs page puts a "Void game…" button beside each
   * (F1, PLAN.md §11.6). Empty, at zero extra cost, whenever `stuck[]` is.
   */
  readonly stuckGames: readonly string[];
  readonly won: number;
  readonly lost: number;
  readonly push: number;
  readonly void: number;
  readonly paidCents: number;
  /**
   * Bets settled `lost` by the early-loss pass (§7.1b) before all their games
   * finished. Already counted in `settled` and `lost`; this names the subset.
   */
  readonly earlyLost: number;
  /**
   * Legs of ALREADY-SETTLED bets graded by the follow-up pass (§7.1b): the
   * legs an early loss left open, written once their games finished. No money.
   */
  readonly legsGraded: number;
  readonly skippedAlreadySettled: number;
  /**
   * D1 `meta.rows_written` summed over every statement this run issued — the
   * reset sweep included — which is the unit the hard-enforced
   * 100,000-rows-per-day cap counts, and the field `jobs.ts::dayRowsWritten`
   * sums across jobs (PLAN.md §8.6).
   */
  readonly rowsWritten: number;
  readonly errors: readonly { readonly betId: string; readonly error: string }[];
}

/** The §7.1 selection query's row. Deliberately NOT the whole `bets` row. */
export interface SettleableBet {
  readonly id: string;
  readonly bankrollId: string;
  readonly stakeCents: number;
  readonly betType: string;
  /** Tenths of a point (60/65/70) for a teaser; null otherwise. */
  readonly teaserPointsTenths: number | null;
  readonly legCount: number;
}

/**
 * One leg, plus ONLY the score/status/inning-derived action of its game. Never
 * a line from `games`.
 */
export interface SettleLeg {
  readonly betId: string;
  readonly legIndex: number;
  readonly snapshot: BetLegSnapshot;
  readonly game: GradableGame;
}

/**
 * How the surviving legs are priced. TWO kinds since M5b, and this function is
 * the ONE place that decides between them.
 *
 * It reads the BET ROW, never the legs: a teaser's legs are deliberately
 * indistinguishable from a parlay's (the teased line is already in
 * `line_tenths`, and `american_price` is a +100 placeholder), so `bet_type` and
 * `teaser_points_tenths` are the only evidence there is. `gradeBet` then drops a
 * pushed leg to the card's next tier, and refunds when fewer than two survive.
 */
export type { BetPricing } from '../shared/grading.js';

export function pricingFor(bet: SettleableBet): BetPricing {
  if (bet.betType === 'teaser') {
    if (bet.teaserPointsTenths === null) {
      // The schema CHECK makes this unreachable; refuse to guess a tier.
      throw new AppError('INTERNAL', `teaser ${bet.id} has no teaser_points_tenths`);
    }
    return { kind: 'teaser', pointsTenths: bet.teaserPointsTenths };
  }
  return { kind: 'parlay' };
}

/**
 * How many parked bets `stats.stuck[]` names. It is a human-readable alarm, not
 * a work queue, so it is capped rather than paged.
 */
export const STUCK_REPORT_LIMIT = 50;

/* ------------------------------------------------------------------ *
 * THE LITERAL SQL (PLAN.md §7.1 / §7.4). Kept as named constants so a
 * reviewer can diff them against the plan without reading the code that
 * assembles them, and so tests can assert the guards are present.
 * ------------------------------------------------------------------ */

/**
 * FIRST statement of every settle run. Gives a deferred bet a fresh attempt
 * budget as soon as the underlying data changes, so a transient ESPN glitch
 * cannot park a bet permanently.
 *
 * This relies on `games.updated_at` advancing only on a REAL data change (§8.5
 * lever L1's `CASE`), never on the 6-hour "still here" touch; otherwise the 96
 * cap would be unreachable and `stuck[]` would never fire.
 *
 * One statement per run, and it normally matches zero rows.
 */
export const RESET_DEFERRED_SQL = `
UPDATE bets SET settle_attempts = 0, settle_error = NULL
 WHERE status = 'pending' AND settle_attempts > 0
   AND EXISTS (SELECT 1 FROM bet_legs l JOIN games g ON g.id = l.game_id
                WHERE l.bet_id = bets.id
                  AND g.updated_at > bets.settle_attempted_at)`;

/**
 * Pending bets whose EVERY leg's game is `final` or `canceled`.
 *
 * `postponed` is deliberately absent from the `IN` list: a postponed game keeps
 * its bet pending until it is played (→ `final`) or the maintenance job
 * auto-voids it (§7.5). A PARTIALLY final parlay fails the `NOT EXISTS`, is
 * never selected, and costs zero writes — that is the whole answer to "partially
 * graded parlay".
 *
 * `ORDER BY settle_attempts ASC` is what defeats head-of-line blocking: twenty
 * undecidable bets at the head of the queue drop behind fresh work on the very
 * next run instead of being re-selected forever.
 */
export const SELECT_SETTLEABLE_SQL = `
SELECT b.id, b.bankroll_id, b.stake_cents, b.bet_type, b.teaser_points_tenths, b.leg_count
  FROM bets b
 WHERE b.status = 'pending'
   AND b.settle_attempts < ?1
   AND NOT EXISTS (
     SELECT 1 FROM bet_legs l JOIN games g ON g.id = l.game_id
      WHERE l.bet_id = b.id
        AND g.status NOT IN ('final','canceled')
   )
 ORDER BY b.settle_attempts ASC, b.earliest_kickoff_at ASC
 LIMIT ?2`;

/**
 * §7.1b's early-loss candidates: pending bets with at least one leg on a `final`
 * game AND at least one leg on a game that is NOT yet final/canceled — the
 * exact complement of `SELECT_SETTLEABLE_SQL`'s set, so a bet is never in both.
 * Grading decides which of them actually lost; SQL does not replicate grading.
 *
 * READ-ONLY for every candidate that has not lost: no `settle_attempts`, no
 * `settle_error`, no write of any kind. So a partially final parlay whose
 * finished legs all won costs reads, never writes, and cannot starve §7.1's
 * queue (it is not in it). Ordered by its most recently changed final game,
 * newest first, so the bet whose leg JUST finished is looked at first — that is
 * where a new loss can appear — and a scan cap cannot starve fresh work. A
 * candidate beyond the cap loses nothing: it still settles through §7.1 once
 * its last game finishes.
 */
export const SELECT_EARLY_LOSS_CANDIDATES_SQL = `
SELECT b.id, b.bankroll_id, b.stake_cents, b.bet_type, b.teaser_points_tenths, b.leg_count
  FROM bets b
 WHERE b.status = 'pending'
   AND EXISTS (SELECT 1 FROM bet_legs l JOIN games g ON g.id = l.game_id
                WHERE l.bet_id = b.id AND g.status = 'final')
   AND EXISTS (SELECT 1 FROM bet_legs l JOIN games g ON g.id = l.game_id
                WHERE l.bet_id = b.id AND g.status NOT IN ('final','canceled'))
 ORDER BY (SELECT MAX(g.updated_at) FROM bet_legs l JOIN games g ON g.id = l.game_id
            WHERE l.bet_id = b.id AND g.status = 'final') DESC,
          b.earliest_kickoff_at ASC
 LIMIT ?1`;

/**
 * How many early-loss candidates one run grades. Bounded by D1's 100 bound
 * parameters, because `loadLegsForBets` binds one id per bet.
 */
export const EARLY_LOSS_SCAN_LIMIT = 50;

/**
 * §7.1b's leg follow-up: legs of SETTLED bets (won/lost/push/void — never a
 * cancelled one, whose legs stay NULL forever) that are still ungraded (an early
 * loss left them open) and whose game has since finished, inside a recent
 * kickoff window; a leg whose game finished outside the window keeps its `NULL`
 * (display only — the bet's money settled long ago).
 *
 * DRIVEN FROM THE LEGS, and `CROSS JOIN` is what says so (in SQLite it is an
 * inner join whose table order the planner may not swap). The outer loop is
 * `idx_bet_legs_ungraded` (migration 0015, narrowed by 0016), a partial index
 * of the legs with no result and no `retired_at`: open bets' legs, the ones
 * this pass is after, and a dead leg only until the daily maintenance run
 * retires it (`RETIRE_DEAD_LEGS_SQL` below). `l.retired_at IS NULL` is in the
 * WHERE because SQLite uses a partial index only when the query implies its
 * predicate; it removes no row this query would otherwise return, because a
 * retired leg already fails `b.status IN (…)` or `g.kickoff_at > ?1`.
 * Each is two primary-key probes. Until 0015 the outer loop was
 * `idx_games_status` over the window, which visited every game that finished in
 * the last 14 days — about a thousand in basketball season, on all 480 settle
 * runs a day, to find none (PLAN.md §8.6b). Same WHERE, same rows; pinned by
 * `tests/worker/read-budget.spec.ts`.
 *
 * Same column list as §7.2 so one row mapper serves both.
 */
export const SELECT_LEGS_TO_FOLLOW_UP_SQL = `
SELECT l.bet_id, l.leg_index, l.game_id, l.league, l.market, l.side, l.line_tenths,
       l.american_price, l.provider, l.line_captured_at, l.snapshot_at,
       l.kickoff_at_snapshot, l.home_abbr, l.away_abbr,
       g.status AS g_status, g.home_score AS g_home_score, g.away_score AS g_away_score,
       g.period AS g_period
  FROM bet_legs l
 CROSS JOIN games g ON g.id = l.game_id
  JOIN bets b ON b.id = l.bet_id
 WHERE g.status IN ('final','canceled')
   AND g.kickoff_at > ?1
   AND l.result IS NULL
   AND l.retired_at IS NULL
   AND b.status IN ('won','lost','push','void')
 ORDER BY g.updated_at DESC
 LIMIT ?2`;

/**
 * The follow-up's only write. `result IS NULL` makes it idempotent (a second
 * run matches 0 rows and never re-stamps `graded_at`), and the `bets` guard
 * keeps it to SETTLED bets: never a PENDING one, whose legs are written only by
 * its settlement batch (§7.4) so a pending outcome still writes nothing, and
 * never a CANCELLED one, which had no action and must never show a grade.
 */
export const FOLLOW_UP_LEG_UPDATE_SQL = `
UPDATE bet_legs SET result = ?3, graded_at = ?4
 WHERE bet_id = ?1 AND leg_index = ?2 AND result IS NULL
   AND EXISTS (SELECT 1 FROM bets WHERE id = ?1 AND status IN ('won','lost','push','void'))`;

/** Legs per follow-up run: one `batch()`, inside `runBatch`'s 40-statement budget. */
export const LEG_FOLLOW_UP_LIMIT = 40;

/**
 * How far back (by kickoff) the follow-up looks. Covers a game auto-voided by
 * maintenance (7 days past its original kickoff, §7.5) with a week to spare.
 */
export const LEG_FOLLOW_UP_WINDOW_MS = 14 * 86_400_000;

/**
 * The daily retirement of DEAD legs (migration 0016, PLAN.md §8.6b): legs that
 * keep `result = NULL` for good, which would otherwise sit in
 * `idx_bet_legs_ungraded` and be read by the follow-up on every settle run for
 * ever. It writes `retired_at` and nothing else — never `result`, never a bet,
 * never money — and no read path but the follow-up's index looks at the column.
 *
 * A leg is dead when the follow-up above can never return it again:
 *
 *   1. its bet is `cancelled`. `cancelled` is terminal (no statement moves a
 *      bet out of it) and the follow-up takes settled bets only.
 *   2. its bet is settled, and its game is `canceled` with `kickoff_at <= ?2`
 *      (?2 = now − `LEG_FOLLOW_UP_WINDOW_MS`, the follow-up's own cutoff, which
 *      only moves forward). `canceled` is terminal and FREEZES the game row:
 *      both ingest paths refuse to update a canceled game (`GAME_UPSERT_SQL`'s
 *      (a'), ingest.ts), so `kickoff_at` cannot come back inside the window.
 *
 * Deliberately NOT retired: an ungraded leg of a settled bet on a `final` game
 * outside the window. The follow-up skips it too, but a final game's
 * `kickoff_at` is not frozen (the upsert may still re-date a final), so "never
 * again" is not provable from the row. Such a leg needs a final whose score
 * stayed unusable for 14 days; the documented remedy is the admin void
 * (§24.11), which makes the game `canceled` and the leg case 2.
 *
 * Driven from the same partial index (`result IS NULL AND retired_at IS NULL`
 * implies its predicate), so one run reads about three rows per LIVE ungraded
 * leg, once a day, and is idempotent: a retired leg is no longer in the index.
 * Missing a leg costs reads until the next run, never correctness — which is
 * why this is a sweep and not a statement in the cancel batch.
 *
 * ?1 now, ?2 the follow-up cutoff.
 */
export const RETIRE_DEAD_LEGS_SQL = `
UPDATE bet_legs SET retired_at = ?1
 WHERE result IS NULL AND retired_at IS NULL
   AND (
     EXISTS (SELECT 1 FROM bets b WHERE b.id = bet_legs.bet_id AND b.status = 'cancelled')
     OR (
       EXISTS (SELECT 1 FROM bets b
                WHERE b.id = bet_legs.bet_id AND b.status IN ('won','lost','push','void'))
       AND EXISTS (SELECT 1 FROM games g
                    WHERE g.id = bet_legs.game_id AND g.status = 'canceled'
                      AND g.kickoff_at <= ?2)
     )
   )`;

/**
 * The not-canceled games under the parked bets, for `stats.stuckGames`. The
 * `undecidable` filter is `gameAction` itself, applied in code — SQL does not
 * replicate grading. Read only when `stuck[]` is non-empty.
 */
export const SELECT_STUCK_GAMES_SQL = `
SELECT DISTINCT g.id, g.league, g.status, g.period
  FROM bet_legs l JOIN games g ON g.id = l.game_id
 WHERE l.bet_id IN (SELECT b.id FROM bets b
                     WHERE b.status = 'pending' AND b.settle_attempts >= ?1)
   AND g.status <> 'canceled'
 ORDER BY g.id`;

/** Bets past the attempt budget. They stay `pending`; money is never forfeited. */
export const SELECT_STUCK_SQL = `
SELECT b.id FROM bets b
 WHERE b.status = 'pending' AND b.settle_attempts >= ?1
 ORDER BY b.settle_attempts DESC, b.earliest_kickoff_at ASC
 LIMIT ?2`;

/**
 * The ONLY thing a `pending` outcome writes: three columns, no money, no bet
 * status, no leg results.
 */
export const DEFER_BET_SQL = `
UPDATE bets
   SET settle_attempts     = settle_attempts + 1,
       settle_attempted_at = ?2,
       settle_error        = ?3
 WHERE id = ?1 AND status = 'pending'`;

/**
 * §7.2. The line comes from `l.*` (the immutable snapshot); ONLY
 * `status`/`home_score`/`away_score`/`period` come from `games`. `period` is a
 * GAME fact — the inning count an MLB final ended in — that `gameAction`
 * turns into which markets have action (§23.6). There is no code path in this
 * module that reads `game_lines` (CLAUDE.md rule 7).
 */
function selectLegsSql(count: number): string {
  const placeholders = Array.from({ length: count }, (_v, i) => `?${String(i + 1)}`).join(', ');
  return `
SELECT l.bet_id, l.leg_index, l.game_id, l.league, l.market, l.side, l.line_tenths,
       l.american_price, l.provider, l.line_captured_at, l.snapshot_at,
       l.kickoff_at_snapshot, l.home_abbr, l.away_abbr,
       g.status AS g_status, g.home_score AS g_home_score, g.away_score AS g_away_score,
       g.period AS g_period
  FROM bet_legs l JOIN games g ON g.id = l.game_id
 WHERE l.bet_id IN (${placeholders})
 ORDER BY l.bet_id, l.leg_index`;
}

/**
 * Statement 1 of the settlement batch: the conditional transition, stamped with
 * this run's id. `WHERE status = 'pending'` is idempotency layer 1 — a second
 * (or concurrent) run matches 0 rows and the guarded statements below then write
 * nothing.
 *
 * `american_price = ?4` is the RE-PRICE write-back (§7.4): `bets` holds no
 * rational, so this column is the only persisted price, and a parlay paid at its
 * surviving legs' price must display that price and not the one it was placed
 * at.
 */
export const SETTLE_BET_UPDATE_SQL = `
UPDATE bets
   SET status         = ?2,
       payout_cents   = ?3,
       american_price = ?4,
       settled_at     = ?5,
       settle_run_id  = ?6,
       updated_at     = ?5
 WHERE id = ?1 AND status = 'pending'`;

/**
 * Statement 2..n: per-leg results, written ONLY if this run won the transition.
 * That is idempotency layer 2 — the losing run's `settle_run_id` does not match,
 * so its UPDATE matches 0 rows and the winner's `graded_at` is never stomped.
 */
export const SETTLE_LEG_UPDATE_SQL = `
UPDATE bet_legs SET result = ?3, graded_at = ?4
 WHERE bet_id = ?1 AND leg_index = ?2
   AND EXISTS (SELECT 1 FROM bets WHERE id = ?1 AND settle_run_id = ?5)`;

/**
 * The money. `INSERT … SELECT … WHERE NOT EXISTS`, NEVER `INSERT OR IGNORE`
 * (CLAUDE.md rule 6): `OR IGNORE` suppresses a CHECK violation raised from the
 * `ledger_ai_apply` AFTER trigger, which would land a row with no balance effect
 * permanently in an append-only table and break `SUM(ledger) = balance_cents`
 * forever. The explicit `NOT EXISTS` states the idempotency intent instead, and
 * `UNIQUE (bankroll_id, kind, ref_id)` is the backstop underneath it.
 *
 * `bankroll_id` comes from the BET ROW (`b.bankroll_id`), never from a lookup by
 * league/season: settlement pays the bankroll that was charged, whatever the
 * bankroll model happens to be.
 */
export const SETTLE_PAYOUT_INSERT_SQL = `
INSERT INTO ledger (id, bankroll_id, kind, ref_id, bet_id, amount_cents, created_at, memo)
SELECT ?2, b.bankroll_id, 'bet_payout', b.id, b.id, ?3, ?4, ?5
  FROM bets b
 WHERE b.id = ?1
   AND b.settle_run_id = ?6
   AND b.status = ?7
   AND NOT EXISTS (SELECT 1 FROM ledger le
                    WHERE le.bankroll_id = b.bankroll_id
                      AND le.kind = 'bet_payout'
                      AND le.ref_id = b.id)`;

/** Admin escape hatch (§11.6): zeroes the counter, never touches status or money. */
export const RETRY_SETTLEMENT_SQL = `
UPDATE bets SET settle_attempts = 0, settle_error = NULL
 WHERE id = ?1 AND status = 'pending'`;

/* ------------------------------------------------------------------ *
 * Queries
 * ------------------------------------------------------------------ */

interface SettleableBetDbRow {
  readonly id: string;
  readonly bankroll_id: string;
  readonly stake_cents: number;
  readonly bet_type: string;
  /** Tenths of a point (60/65/70) for a teaser; null otherwise. */
  readonly teaser_points_tenths: number | null;
  readonly leg_count: number;
}

export async function selectSettleableBets(
  env: Env,
  limit: number,
  maxAttempts: number,
): Promise<readonly SettleableBet[]> {
  const res = await env.DB.prepare(SELECT_SETTLEABLE_SQL)
    .bind(maxAttempts, limit)
    .all<SettleableBetDbRow>();
  return res.results.map(toSettleableBet);
}

/** §7.1b: pending bets partly final — the ones an early loss could settle. */
export async function selectEarlyLossCandidates(
  env: Env,
  limit: number,
): Promise<readonly SettleableBet[]> {
  const res = await env.DB.prepare(SELECT_EARLY_LOSS_CANDIDATES_SQL)
    .bind(limit)
    .all<SettleableBetDbRow>();
  return res.results.map(toSettleableBet);
}

function toSettleableBet(row: SettleableBetDbRow): SettleableBet {
  return {
    id: row.id,
    bankrollId: row.bankroll_id,
    stakeCents: row.stake_cents,
    betType: row.bet_type,
    teaserPointsTenths: row.teaser_points_tenths,
    legCount: row.leg_count,
  };
}

export async function selectStuckBetIds(
  env: Env,
  maxAttempts: number,
  limit = STUCK_REPORT_LIMIT,
): Promise<readonly string[]> {
  const res = await env.DB.prepare(SELECT_STUCK_SQL).bind(maxAttempts, limit).all<{ id: string }>();
  return res.results.map((row) => row.id);
}

/** `stats.stuckGames`: see `SELECT_STUCK_GAMES_SQL`. */
export async function selectStuckGameIds(
  env: Env,
  maxAttempts: number,
  limit = STUCK_REPORT_LIMIT,
): Promise<readonly string[]> {
  // No SQL LIMIT: the `undecidable` filter runs in code, and a limit applied
  // before it would let decidable finals under the same parked parlays crowd
  // the undecidable games out. The cap is applied AFTER filtering.
  const res = await env.DB.prepare(SELECT_STUCK_GAMES_SQL)
    .bind(maxAttempts)
    .all<{ id: string; league: League; status: GameStatus; period: number | null }>();
  return res.results
    .filter(
      (g) => gameAction(g.league, { status: g.status, period: g.period }).kind === 'undecidable',
    )
    .map((g) => g.id)
    .slice(0, limit);
}

/**
 * Records that a selected bet could not be graded. One UPDATE of
 * `settle_attempts` / `settle_attempted_at` / `settle_error`. No money, no status
 * change, no leg results. Returns D1's `rows_written` for the run's budget line.
 */
export async function deferBet(
  env: Env,
  betId: string,
  reason: string,
  now: EpochMs,
): Promise<number> {
  const res = await env.DB.prepare(DEFER_BET_SQL).bind(betId, now, reason.slice(0, 500)).run();
  return rowsWrittenAt([res], 0);
}

export interface ResetDeferredResult {
  /** Bets handed a fresh attempt budget — `meta.changes`, the human-facing count. */
  readonly reset: number;
  /**
   * `meta.rows_written` for the sweep. It is SEPARATE from `reset` because the
   * sweep writes `settle_attempts`, which `idx_bets_pending` indexes, so the
   * number the 100k/day cap counts exceeds the bets touched — and because
   * omitting it from the run's `rowsWritten` would under-report the settle job's
   * share of the budget to `jobs.ts::dayRowsWritten` (PLAN.md §8.6).
   */
  readonly rowsWritten: number;
}

/** §7.1's automatic reset. Takes no clock: the predicate compares two stored columns. */
export async function resetDeferredBets(env: Env): Promise<ResetDeferredResult> {
  const res = await env.DB.prepare(RESET_DEFERRED_SQL).run();
  return { reset: changesAt([res], 0), rowsWritten: rowsWrittenAt([res], 0) };
}

interface LegDbRow {
  readonly bet_id: string;
  readonly leg_index: number;
  readonly game_id: string;
  readonly league: string;
  readonly market: string;
  readonly side: string;
  readonly line_tenths: number | null;
  readonly american_price: number;
  readonly provider: string;
  readonly line_captured_at: number;
  readonly snapshot_at: number;
  readonly kickoff_at_snapshot: number;
  readonly home_abbr: string;
  readonly away_abbr: string;
  readonly g_status: string;
  readonly g_home_score: number | null;
  readonly g_away_score: number | null;
  readonly g_period: number | null;
}

/**
 * One query for all legs of the chunk, joined to games for score/status/period
 * ONLY. The league for the action verdict is `bet_legs.league` — the snapshot,
 * one source: a game's league is part of its id and never changes (§23.6).
 */
export async function loadLegsForBets(
  env: Env,
  betIds: readonly string[],
): Promise<readonly SettleLeg[]> {
  if (betIds.length === 0) return [];
  const res = await env.DB.prepare(selectLegsSql(betIds.length))
    .bind(...betIds)
    .all<LegDbRow>();
  return res.results.map(toSettleLeg);
}

/** One §7.2-shaped row to a `SettleLeg`. Score/status/period only from `games`. */
function toSettleLeg(row: LegDbRow): SettleLeg {
  const league = row.league as League;
  const status = row.g_status as GameStatus;
  return {
    betId: row.bet_id,
    legIndex: row.leg_index,
    snapshot: {
      gameId: row.game_id,
      league,
      market: row.market as Market,
      side: row.side as Side,
      lineTenths: row.line_tenths,
      americanPrice: row.american_price,
      provider: row.provider,
      lineCapturedAt: row.line_captured_at,
      snapshotAt: row.snapshot_at,
      kickoffAtSnapshot: row.kickoff_at_snapshot,
      homeAbbr: row.home_abbr,
      awayAbbr: row.away_abbr,
    },
    game: {
      status,
      homeScore: row.g_home_score,
      awayScore: row.g_away_score,
      action: gameAction(league, { status, period: row.g_period }),
    },
  };
}

export interface FollowUpResult {
  /** Legs this run graded — `meta.changes`, the human-facing count. */
  readonly legsGraded: number;
  readonly rowsWritten: number;
}

/**
 * §7.1b's leg follow-up: grade the legs an early loss left open, now that their
 * games have finished. `bet_legs.result` / `graded_at` only — no bet row, no
 * ledger, no money; the bet's outcome was final the moment it lost. A leg that
 * still grades `pending` (a final with an unusable score) is skipped and looked
 * at again next run. One `batch()` of at most `LEG_FOLLOW_UP_LIMIT` UPDATEs.
 */
export async function followUpSettledLegs(env: Env, now: EpochMs): Promise<FollowUpResult> {
  const res = await env.DB.prepare(SELECT_LEGS_TO_FOLLOW_UP_SQL)
    .bind(now - LEG_FOLLOW_UP_WINDOW_MS, LEG_FOLLOW_UP_LIMIT)
    .all<LegDbRow>();
  const statements: D1PreparedStatement[] = [];
  for (const leg of res.results.map(toSettleLeg)) {
    const grade = gradeLeg(leg.snapshot, leg.game);
    if (grade === 'pending') continue;
    statements.push(
      env.DB.prepare(FOLLOW_UP_LEG_UPDATE_SQL).bind(leg.betId, leg.legIndex, grade, now),
    );
  }
  if (statements.length === 0) return { legsGraded: 0, rowsWritten: 0 };
  const results = await runBatch(env.DB, statements);
  let legsGraded = 0;
  let rowsWritten = 0;
  for (let i = 0; i < results.length; i += 1) {
    legsGraded += changesAt(results, i);
    rowsWritten += rowsWrittenAt(results, i);
  }
  return { legsGraded, rowsWritten };
}

/* ------------------------------------------------------------------ *
 * Grading + persistence
 * ------------------------------------------------------------------ */

/**
 * Grade one bet from its loaded legs.
 *
 * THE LEG-COUNT GUARD IS LOAD-BEARING. §7.2's query is an INNER JOIN on `games`,
 * so a leg whose game row is missing silently vanishes from `legs` and
 * `gradeBet` would happily grade — and PAY — a 3-leg parlay as a 2-leg one at a
 * much shorter (i.e. more expensive) price. A count mismatch defers the bet
 * instead, which costs one UPDATE and reports it to a human via `stuck[]`.
 */
export function gradeSettleableBet(bet: SettleableBet, legs: readonly SettleLeg[]): BetOutcome {
  if (legs.length !== bet.legCount) {
    return {
      status: 'pending',
      payoutCents: 0,
      legs: [],
      effectivePrice: EVEN_MONEY_UNIT,
      pendingReason:
        `leg data incomplete: ${String(legs.length)} of ${String(bet.legCount)} legs ` +
        `have a games row; refusing to grade a partial bet`,
    };
  }

  const ordered = [...legs].sort((a, b) => a.legIndex - b.legIndex);
  const games = new Map<string, GradableGame>(ordered.map((l) => [l.snapshot.gameId, l.game]));
  return gradeWithPricing(
    bet.stakeCents,
    ordered.map((l) => l.snapshot),
    games,
    pricingFor(bet),
  );
}

/**
 * The ONE call site of `gradeBet` in the settlement path. It stays a named
 * function rather than being inlined so that "how a bet is priced" enters the
 * settlement path through exactly one door: `pricingFor()` decides, this passes
 * it, and nothing else in this module knows anything about pricing. A second
 * call site is how a teaser would quietly get graded as a parlay.
 */
function gradeWithPricing(
  stakeCents: number,
  snapshots: readonly BetLegSnapshot[],
  games: ReadonlyMap<string, GradableGame>,
  pricing: BetPricing,
): BetOutcome {
  return gradeBet(stakeCents, snapshots, games, pricing);
}

/**
 * The statements of ONE bet's settlement, in order. Exactly one `batch()`, so
 * "the Worker died between grading the legs and paying out" is a state that
 * cannot exist: D1 rolls the whole sequence back.
 *
 * `1 + legCount + (payout > 0 ? 1 : 0)` ≤ 27 for a 25-leg parlay, inside
 * `runBatch`'s 40-statement budget.
 */
export function buildSettleBatch(
  env: Env,
  bet: SettleableBet,
  outcome: BetOutcome,
  runId: string,
  now: EpochMs,
): SettleBatch {
  const american = effectiveAmericanPrice(outcome);
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(SETTLE_BET_UPDATE_SQL).bind(
      bet.id,
      outcome.status,
      outcome.payoutCents,
      american,
      now,
      runId,
    ),
  ];
  for (const leg of outcome.legs) {
    statements.push(
      env.DB.prepare(SETTLE_LEG_UPDATE_SQL).bind(bet.id, leg.legIndex, leg.grade, now, runId),
    );
  }
  let payoutIndex: number | null = null;
  if (outcome.payoutCents > 0) {
    payoutIndex = statements.length;
    statements.push(
      env.DB.prepare(SETTLE_PAYOUT_INSERT_SQL).bind(
        bet.id,
        newId(),
        outcome.payoutCents,
        now,
        `${outcome.status} payout`,
        runId,
        outcome.status,
      ),
    );
  }
  return { statements, payoutIndex };
}

/**
 * The per-bet batch plus the INDEX of its payout INSERT (null when the bet
 * owes nothing). `settleOneBet` reads the payout result by this index, never
 * by `results.length - 1`, so appending a statement later cannot silently
 * make every paying settlement read as "already-settled".
 */
export interface SettleBatch {
  readonly statements: readonly D1PreparedStatement[];
  readonly payoutIndex: number | null;
}

export interface SettleOneResult {
  readonly result: 'settled' | 'already-settled';
  readonly rowsWritten: number;
}

/**
 * Settle exactly one bet in exactly one batch.
 *
 * `'already-settled'` covers all three ways this run can turn out not to be the
 * one that paid: losing the conditional-UPDATE race (layer 1), the payout
 * INSERT's `NOT EXISTS` finding the ledger row already there (layer 2), and the
 * ledger UNIQUE firing (layer 3). None is an error, and none moved any money.
 *
 * Layer 2 is NOT redundant with layer 1. A bet whose row was pushed back to
 * `pending` by hand — an operator repairing a game, `retry-settlement` after a
 * manual edit — wins the conditional UPDATE on the next run even though its
 * `bet_payout` row already exists. Statement 1 reporting `changes = 1` would
 * then have this run claim the payout in `stats.settled`/`stats.paidCents` while
 * the ledger, correctly, did nothing: the operator would read a second payment
 * in `GET /api/admin/jobs` that never happened. So when the outcome owes money,
 * the LAST statement's `changes` is what decides whether this run paid.
 */
export async function settleOneBet(
  env: Env,
  bet: SettleableBet,
  outcome: BetOutcome,
  runId: string,
  now: EpochMs,
): Promise<SettleOneResult> {
  const { statements, payoutIndex } = buildSettleBatch(env, bet, outcome, runId, now);

  // `runBatch` enforces the 40-statement budget for us (27 is the worst case).
  let results: readonly D1Result[];
  try {
    results = await runBatch(env.DB, statements);
  } catch (err) {
    // Layer 3: the ledger UNIQUE aborted the batch, so nothing was written and
    // the bet was already paid. Anything else is a real failure.
    if (isUniqueViolation(err, 'ledger.bankroll_id')) {
      return { result: 'already-settled', rowsWritten: 0 };
    }
    throw err;
  }

  let rowsWritten = 0;
  for (let i = 0; i < results.length; i += 1) rowsWritten += rowsWrittenAt(results, i);

  const transitioned = changesAt(results, 0) === 1;
  // The payout INSERT is addressed by the index the builder returned, and is
  // only present when money is owed. A bet that owes nothing (a loss) is
  // settled by statement 1 alone.
  //
  // `> 0`, NOT `=== 1`: D1 reports `changes = 2` for this statement (measured),
  // because the `ledger_ai_apply` AFTER INSERT trigger's `bankrolls` update is
  // counted too. Zero still means "the `NOT EXISTS` blocked it", which is the
  // only thing being asked.
  const paidNow = payoutIndex === null ? true : changesAt(results, payoutIndex) > 0;
  return {
    result: transitioned && paidNow ? 'settled' : 'already-settled',
    rowsWritten,
  };
}

/* ------------------------------------------------------------------ *
 * The job
 * ------------------------------------------------------------------ */

/**
 * Thrown by `runSettle` when one or more bets in the chunk failed — AFTER the
 * whole chunk has been processed, so it never costs the healthy bets their
 * settlement. It exists because `withJobRun` decides `job_runs.status` purely on
 * whether the body threw: without it a run that failed to settle every bet it
 * selected is recorded as `ok`, and `GET /api/admin/jobs` — the one place an
 * operator looks when money looks wrong — shows a green run whose failures are
 * buried in a nested `stats.errors` array.
 *
 * The message is a SUMMARY on purpose; `stats` carries the full per-bet detail
 * and is what `withJobRun` records in `job_runs.stats`.
 */
export class SettleRunError extends Error {
  readonly stats: SettleStats;

  constructor(stats: SettleStats) {
    const first = stats.errors[0];
    super(
      `settle: ${String(stats.errors.length)} of ${String(stats.selected)} selected bets failed` +
        (first === undefined ? '' : ` (first ${first.betId}: ${first.error})`),
    );
    this.name = 'SettleRunError';
    this.stats = stats;
  }
}

/**
 * Entry point for the `settle` job. Chunked at `SETTLE_CHUNK` bets per run.
 *
 * Call shape per run: 4 fixed D1 calls (reset + select + stuck report + leg
 * load; a 5th, the stuck-games read, only while `stuck[]` is non-empty) plus one per selected bet — one batch, or one deferral UPDATE, or (for a
 * bet whose batch threw) a failed batch followed by one deferral UPDATE. At the
 * chunk of 20 that is **24** calls in the ordinary case and at most 44 if every
 * bet in the chunk fails. The §7.1b passes add at most 2 reads + one batch per
 * early loss (the early-loss batches share the SAME chunk budget, so selected
 * plus early-lost never exceeds `chunk`) + 1 read + 1 batch for the follow-up.
 *
 * THROWS `SettleRunError` when `stats.errors` is non-empty — after the chunk is
 * finished, never during it. `runJob` lets it through so the run is recorded as
 * `error` with the stats attached; see the class docblock.
 */
export async function runSettle(env: Env, now: EpochMs, chunk: number): Promise<SettleStats> {
  const resetSweep = await resetDeferredBets(env);
  const bets = await selectSettleableBets(env, chunk, MAX_SETTLE_ATTEMPTS);
  const stuck = await selectStuckBetIds(env, MAX_SETTLE_ATTEMPTS);
  const stuckGames = stuck.length === 0 ? [] : await selectStuckGameIds(env, MAX_SETTLE_ATTEMPTS);

  const legsByBet = groupByBet(
    await loadLegsForBets(
      env,
      bets.map((b) => b.id),
    ),
  );

  let settled = 0;
  let deferred = 0;
  let won = 0;
  let lost = 0;
  let push = 0;
  let voided = 0;
  let paidCents = 0;
  let earlyLost = 0;
  let skippedAlreadySettled = 0;
  // The reset sweep's writes are part of THIS run's budget line (PLAN.md §8.6).
  let rowsWritten = resetSweep.rowsWritten;
  const errors: { betId: string; error: string }[] = [];

  for (const bet of bets) {
    const runId = newId();
    try {
      const outcome = gradeSettleableBet(bet, legsByBet.get(bet.id) ?? []);
      if (outcome.status === 'pending') {
        rowsWritten += await deferBet(env, bet.id, outcome.pendingReason ?? 'not gradeable', now);
        deferred += 1;
        continue;
      }

      const applied = await settleOneBet(env, bet, outcome, runId, now);
      rowsWritten += applied.rowsWritten;
      if (applied.result === 'already-settled') {
        skippedAlreadySettled += 1;
        continue;
      }
      settled += 1;
      paidCents += outcome.payoutCents;
      switch (outcome.status) {
        case 'won':
          won += 1;
          break;
        case 'lost':
          lost += 1;
          break;
        case 'push':
          push += 1;
          break;
        case 'void':
          voided += 1;
          break;
        default:
          break;
      }
    } catch (err) {
      // One bad bet must not abort the chunk: its batch rolled back as a unit,
      // so the bet is still fully `pending` and the next run retries it.
      const text = errorText(err);
      errors.push({ betId: bet.id, error: text });
      console.error('[settle] failed to settle bet', bet.id, err);
      // ...and it must still COST AN ATTEMPT. A throwing batch leaves
      // `settle_attempts` where it was, so twenty such bets stay pinned at the
      // front of `ORDER BY settle_attempts ASC` and re-fail ahead of every
      // healthy bet on every run, forever — exactly the head-of-line starvation
      // the counter exists to prevent, entered through a different door. This
      // is the same single no-money UPDATE the `pending` path writes.
      try {
        rowsWritten += await deferBet(env, bet.id, `settle failed: ${text}`, now);
      } catch (deferErr) {
        // If even the counter UPDATE fails the run is already reported via
        // `errors`; do not let bookkeeping abort the rest of the chunk.
        console.error('[settle] failed to record the settle failure', bet.id, deferErr);
      }
    }
  }

  // §7.1b EARLY LOSS, with whatever is left of the chunk: fully final bets
  // always go first, so this pass can delay nothing §7.1 would have settled.
  const earlyBudget = chunk - bets.length;
  if (earlyBudget > 0) {
    const candidates = await selectEarlyLossCandidates(env, EARLY_LOSS_SCAN_LIMIT);
    const candidateLegs =
      candidates.length === 0
        ? new Map<string, SettleLeg[]>()
        : groupByBet(
            await loadLegsForBets(
              env,
              candidates.map((b) => b.id),
            ),
          );
    let attempted = 0;
    for (const bet of candidates) {
      if (attempted >= earlyBudget) break;
      try {
        const outcome = gradeSettleableBet(bet, candidateLegs.get(bet.id) ?? []);
        // Not lost (yet): it may still win. NO write of any kind — not even
        // `settle_attempts`, which belongs to §7.1's queue.
        if (outcome.status !== 'lost') continue;
        attempted += 1;
        const applied = await settleOneBet(env, bet, outcome, newId(), now);
        rowsWritten += applied.rowsWritten;
        if (applied.result === 'already-settled') {
          skippedAlreadySettled += 1;
          continue;
        }
        settled += 1;
        lost += 1;
        earlyLost += 1;
      } catch (err) {
        // The batch rolled back as a unit, so the bet is still fully pending
        // and a later run (or §7.1, once its games finish) settles it.
        errors.push({ betId: bet.id, error: errorText(err) });
        console.error('[settle] failed to settle an early loss', bet.id, err);
      }
    }
  }

  // §7.1b follow-up: grade the legs earlier early losses left open. No money.
  let legsGraded = 0;
  try {
    const followUp = await followUpSettledLegs(env, now);
    legsGraded = followUp.legsGraded;
    rowsWritten += followUp.rowsWritten;
  } catch (err) {
    errors.push({ betId: '(leg follow-up)', error: errorText(err) });
    console.error('[settle] leg follow-up failed', err);
  }

  const stats: SettleStats = {
    selected: bets.length,
    settled,
    deferred,
    reset: resetSweep.reset,
    stuck,
    stuckGames,
    won,
    lost,
    push,
    void: voided,
    paidCents,
    earlyLost,
    legsGraded,
    skippedAlreadySettled,
    rowsWritten,
    errors,
  };

  // Every bet the chunk could settle has been settled by now; only the run's
  // RECORDED STATUS is still in play.
  if (errors.length > 0) throw new SettleRunError(stats);
  return stats;
}

/**
 * §11.6's manual reset. Returns which of the three cases happened so the route
 * can map them to 204 / 404 / 409 without a second read of its own.
 */
export async function retrySettlement(
  env: Env,
  betId: string,
): Promise<'reset' | 'not-found' | 'not-pending'> {
  const res = await env.DB.prepare(RETRY_SETTLEMENT_SQL).bind(betId).run();
  if (changesAt([res], 0) > 0) return 'reset';
  // The guard is inside the write; this read only decides WHICH error to report.
  const row = await env.DB.prepare(`SELECT status FROM bets WHERE id = ?1`)
    .bind(betId)
    .first<{ status: string }>();
  if (row === null) return 'not-found';
  // A pending bet that matched 0 rows was already at zero: nothing to do.
  return row.status === 'pending' ? 'reset' : 'not-pending';
}

function groupByBet(legs: readonly SettleLeg[]): Map<string, SettleLeg[]> {
  const byBet = new Map<string, SettleLeg[]>();
  for (const leg of legs) {
    const list = byBet.get(leg.betId);
    if (list === undefined) byBet.set(leg.betId, [leg]);
    else list.push(leg);
  }
  return byBet;
}

/** A short, safe rendering of a thrown value. Never carries a stack. */
function errorText(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`.slice(0, 500);
  return typeof err === 'string' ? err.slice(0, 500) : typeof err;
}
