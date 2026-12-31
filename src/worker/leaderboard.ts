/**
 * Leaderboard queries. PLAN.md §11.5.
 *
 * SEMANTICS, stated once so nobody has to guess:
 *   balanceCents      the user's MAIN account balance — settled cash, with
 *                     pending stakes ALREADY deducted. Never a subtotal, and
 *                     never touched by the filter (see below)
 *   pendingStakeCents Σ stake of pending bets STAKED AGAINST THAT SAME MAIN
 *                     BALANCE ("exposure"). Also unfiltered by `?league=`
 *   equityCents       balanceCents + pendingStakeCents
 *   depositedCents    Σ deposit_initial + Σ deposit_refill + Σ bust_buyout on
 *                     the MAIN balance: what the house put in, net of what was
 *                     paid back. admin_adjust is a correction, not a deposit;
 *                     a bust_buyout is the refill repaid (PLAN.md §4.5)
 *   netCents          equityCents − depositedCents — THE RANKED COLUMN since
 *                     2026-10-05. Every account opened at the same amount, so
 *                     without a refill it orders exactly as equity did; with
 *                     one, the refilled player keeps carrying the loss; a
 *                     buyout moves equity and deposited together, so net
 *                     reflects bets alone
 *   bustCount         refills − buyouts: the badges beside the name
 *
 * BOTH HALVES OF EQUITY ARE SCOPED TO THE **MAIN** BALANCE, and they have to be.
 * `bankrolls` models balances as a list so side pots (`kind='custom'`) can exist
 * later; v1 never writes one, but `bets.bankroll_id` already points at whichever
 * balance was charged. An exposure figure summed over EVERY balance would add a
 * stake that was never deducted from `balanceCents`, so `equityCents` would
 * count that money twice and the ranked column would be wrong the day a second
 * pot exists. `record` and `roi` are deliberately NOT scoped that way: they are
 * performance statistics over everything the user bet, not a money column, and
 * no identity depends on them.
 *   record            settled bets only; cancelled bets are excluded entirely
 *   roi               (Σ payout − Σ stake) over bets with status ∈ {won, lost};
 *                     push and void are excluded from BOTH sides; null when the
 *                     denominator is 0
 *   profitCents       that same Σ payout − Σ stake, as integer cents — the
 *                     per-sport money figure, narrowed by `?league=` with the
 *                     record (the money columns above never are)
 *   RANKED BY netCents DESC, then roi DESC, then username ASC
 *
 * THE FILTER IS `?league=all|nfl|ncaaf|mlb|ncaab|nba|mixed` AND NARROWS `record`, `roi` AND
 * `profitCents` ONLY
 * (M5b). Money is account-level now — there is one pot, not one per league per
 * season — so "NFL balance" is not a quantity that exists anywhere in the
 * ledger, and publishing one would mean ranking on a number no reconciliation
 * could check. The tabs answer "who is best at college football", and everyone's
 * money is the same column under all three of them.
 *
 * THERE IS NO SEASON FILTER (decided 2026-09-14, PLAN.md §19 Q5). A season is
 * not a thing the product has: balances never roll over, so "the 2026
 * leaderboard" would be a slice of a number that was never reset. `bets.season`
 * survives as an internal label for ingestion and the board's week default.
 *
 * `league` matches `bets.league` exactly, so a cross-league (`'mixed'`) bet
 * counts under `all` and under neither single league. A mixed bet is not an NFL
 * bet; splitting one across two records would double-count its stake in the ROI
 * denominator. `?league=mixed` is those bets on their own (2026-12-30), which
 * is what makes the filters a PARTITION: Σ profitCents over every league plus
 * `mixed` equals `all`'s.
 *
 * WHO IS ON THE BOARD: enabled, non-deleted accounts only (`users.is_disabled = 0
 * AND users.deleted_at IS NULL`). The board is the scoreboard of people who are
 * PLAYING; a throwaway test account or a disabled one is neither competing nor
 * able to respond to being beaten, and leaving it ranked was the whole bug this
 * filter fixes. It is a JOIN condition on the row-producing query, so the
 * excluded user's bets never reach an accumulator either — their stakes and ROI
 * do not leak into anybody else's numbers. Nothing is deleted and no money moves:
 * re-enabling an account puts it straight back on the board with the same
 * balance. The admin list (`GET /api/admin/users`) still shows everyone.
 */

import type { BettingRecord, LeaderboardResponse, LeaderboardRow } from '../shared/api-types.js';
import type { BetLeague } from '../shared/types.js';
import type { Env } from './env.js';
import {
  DEPOSIT_SUMS_COLUMNS,
  DEPOSIT_SUMS_KINDS,
  bustCountOf,
  statsFilterClauses,
} from './bankroll.js';
import type { DepositSums } from './bankroll.js';
import { queryAll } from './db.js';

/** One `(user, status)` aggregate over the bets inside the requested scope. */
export interface StatRow {
  user_id: string;
  status: string;
  n: number;
  stake: number;
  payout: number;
}

interface BalanceRow {
  user_id: string;
  username: string;
  display_name: string;
  balance_cents: number;
}

/** A mutable mirror of the readonly wire `BettingRecord`. */
type MutableRecord = { -readonly [K in keyof BettingRecord]: BettingRecord[K] };

export interface Accumulator {
  balanceCents: number;
  pendingStakeCents: number;
  depositedCents: number;
  bustCount: number;
  record: MutableRecord;
  roiNumerator: number;
  roiDenominator: number;
}

export function emptyAccumulator(balanceCents: number): Accumulator {
  return {
    balanceCents,
    pendingStakeCents: 0,
    depositedCents: 0,
    bustCount: 0,
    record: { won: 0, lost: 0, push: 0, void: 0 },
    roiNumerator: 0,
    roiDenominator: 0,
  };
}

/**
 * Exported for its test only: the board keeps its own accumulator (it also
 * folds in the pending exposure rows), so `summariseSettled`'s test does not
 * cover this sum, and a seeded push or void pays back its exact stake, which
 * would hide a bug that counted them.
 */
export function applyStat(acc: Accumulator, row: StatRow): void {
  switch (row.status) {
    case 'pending':
      acc.pendingStakeCents += row.stake;
      return;
    case 'won':
      acc.record.won += row.n;
      break;
    case 'lost':
      acc.record.lost += row.n;
      break;
    case 'push':
      acc.record.push += row.n;
      break;
    case 'void':
      acc.record.void += row.n;
      break;
    default:
      // `cancelled` is excluded from every statistic.
      return;
  }
  if (row.status === 'won' || row.status === 'lost') {
    acc.roiNumerator += row.payout - row.stake;
    acc.roiDenominator += row.stake;
  }
}

/**
 * Ranked rows. Sorting: **NET PROFIT** DESC, then ROI DESC, then username ASC.
 *
 * NET, NOT EQUITY (decided 2026-10-05, PLAN.md §11.5, superseding the
 * 2026-09-14 choice in §19 Q2). Equity was right for the reason it was chosen —
 * `balanceCents` excludes stakes in flight, so ranking on it put someone holding
 * $2,000 with $1,500 riding on tonight's game BELOW someone sitting on $600 —
 * and `netCents` keeps that: it is equity less what the house put in. What
 * equity could not do is survive a refill: a busted player re-funded to $1,000
 * would have ranked level with someone who never lost a cent. Net carries the
 * loss forward; a buyout repays the refill and leaves net alone (2026-10-20).
 *
 * A null ROI ("no settled action") sorts below every real ROI at the same
 * net; with two nulls the username decides, so the order is total and
 * deterministic.
 */
function rank(
  users: readonly BalanceRow[],
  accumulators: ReadonlyMap<string, Accumulator>,
): readonly LeaderboardRow[] {
  const rows = users.map((user) => {
    const acc = accumulators.get(user.user_id) ?? emptyAccumulator(user.balance_cents);
    const roi = acc.roiDenominator === 0 ? null : acc.roiNumerator / acc.roiDenominator;
    const equityCents = acc.balanceCents + acc.pendingStakeCents;
    return {
      userId: user.user_id,
      username: user.username,
      displayName: user.display_name,
      balanceCents: acc.balanceCents,
      pendingStakeCents: acc.pendingStakeCents,
      equityCents,
      depositedCents: acc.depositedCents,
      netCents: equityCents - acc.depositedCents,
      bustCount: acc.bustCount,
      record: acc.record,
      roi,
      profitCents: acc.roiNumerator,
    };
  });
  rows.sort((a, b) => {
    if (a.netCents !== b.netCents) return b.netCents - a.netCents;
    const ra = a.roi ?? Number.NEGATIVE_INFINITY;
    const rb = b.roi ?? Number.NEGATIVE_INFINITY;
    if (ra !== rb) return rb - ra;
    return a.username < b.username ? -1 : a.username > b.username ? 1 : 0;
  });
  return rows.map((row, index) => ({ ...row, rank: index + 1 }));
}

export interface LeaderboardFilter {
  /**
   * `'all'` means "every bet"; a league, or `'mixed'` for the cross-league
   * bets, narrows `record`/`roi`/`profitCents` only.
   */
  readonly league: BetLeague | 'all';
}

/**
 * The one leaderboard query. `league: 'all'` is what used to be
 * `/api/leaderboard/all-time`, and it is now the DEFAULT view rather than a
 * separate endpoint — with one balance per account there is no "sum across
 * bankrolls" left to do, so the two shapes had collapsed into each other.
 */
export async function leaderboardFor(
  env: Env,
  filter: LeaderboardFilter,
): Promise<LeaderboardResponse> {
  const values: unknown[] = [];
  const extra = statsFilterClauses(
    filter.league === 'all' ? {} : { league: filter.league },
    values,
  );
  const [users, stats, pending, deposits] = await Promise.all([
    queryAll<BalanceRow>(
      env.DB.prepare(
        `SELECT bk.user_id AS user_id, u.username AS username, u.display_name AS display_name,
                bk.balance_cents AS balance_cents
           FROM bankrolls bk JOIN users u ON u.id = bk.user_id
          WHERE bk.kind = 'main' AND u.is_disabled = 0 AND u.deleted_at IS NULL`,
      ),
    ),
    queryAll<StatRow>(
      env.DB.prepare(
        `SELECT b.user_id AS user_id, b.status AS status, COUNT(*) AS n,
                COALESCE(SUM(b.stake_cents), 0) AS stake,
                COALESCE(SUM(b.payout_cents), 0) AS payout
           FROM bets b
          WHERE b.status IN ('won','lost','push','void')${extra}
          GROUP BY b.user_id, b.status`,
      ).bind(...values),
    ),
    // Exposure is deliberately NOT narrowed by `?league=`:
    // `equityCents = balanceCents + pendingStakeCents` has to stay true under
    // every tab, and `balanceCents` is never filtered.
    //
    // It IS narrowed to the MAIN balance, by the same join the balance row uses.
    // `balanceCents` above is `bk.kind = 'main'` only, so a stake charged to a
    // future `kind='custom'` side pot was never deducted from it — adding that
    // stake here would count the money twice and inflate the ranked column.
    queryAll<StatRow>(
      env.DB.prepare(
        `SELECT b.user_id AS user_id, 'pending' AS status, COUNT(*) AS n,
                COALESCE(SUM(b.stake_cents), 0) AS stake, 0 AS payout
           FROM bets b
           JOIN bankrolls bk ON bk.id = b.bankroll_id AND bk.kind = 'main'
          WHERE b.status = 'pending'
          GROUP BY b.user_id`,
      ),
    ),
    // Deposits, scoped to the MAIN balance by the same join, for the same
    // reason as exposure: `netCents = equityCents − depositedCents` has to be
    // about one pot. Unfiltered by `?league=` — money, not a statistic.
    queryAll<DepositSums & { user_id: string }>(
      env.DB.prepare(
        `SELECT bk.user_id AS user_id, ${DEPOSIT_SUMS_COLUMNS}
           FROM ledger le JOIN bankrolls bk ON bk.id = le.bankroll_id AND bk.kind = 'main'
          WHERE ${DEPOSIT_SUMS_KINDS}
          GROUP BY bk.user_id`,
      ),
    ),
  ]);
  return {
    league: filter.league,
    rows: rank(users, accumulate(users, [...stats, ...pending], deposits)),
  };
}

function accumulate(
  users: readonly BalanceRow[],
  stats: readonly StatRow[],
  deposits: readonly (DepositSums & { user_id: string })[],
): ReadonlyMap<string, Accumulator> {
  const accumulators = new Map<string, Accumulator>();
  for (const user of users) accumulators.set(user.user_id, emptyAccumulator(user.balance_cents));
  for (const stat of stats) {
    const acc = accumulators.get(stat.user_id);
    // A bet whose user has no main balance is impossible (it is created at
    // signup and `bets.bankroll_id` is a FK), but skipping is the safe read.
    if (acc !== undefined) applyStat(acc, stat);
  }
  for (const row of deposits) {
    const acc = accumulators.get(row.user_id);
    if (acc === undefined) continue;
    acc.depositedCents = row.deposited;
    acc.bustCount = bustCountOf(row);
  }
  return accumulators;
}
