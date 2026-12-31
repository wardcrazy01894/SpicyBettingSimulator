import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PlaceBetRequest, UserResponse } from '../../src/shared/api-types.js';
import { cancelBet, placeBet } from '../../src/worker/bets.js';
import { buildApp } from '../../src/worker/index.js';
import { retireDeadLegs, runMaintenance } from '../../src/worker/maintenance.js';
import {
  LEG_FOLLOW_UP_LIMIT,
  LEG_FOLLOW_UP_WINDOW_MS,
  RETIRE_DEAD_LEGS_SQL,
  SELECT_LEGS_TO_FOLLOW_UP_SQL,
  runSettle,
} from '../../src/worker/settle.js';
import { seedGameWithLine, updateGame } from './seed.js';

/**
 * Retired legs (PLAN.md §8.6b, migration 0016).
 *
 * The leg follow-up is driven from `idx_bet_legs_ungraded`. Until 0016 that
 * index held every leg with no result, and two kinds of leg keep `result =
 * NULL` for good, so each one cost the follow-up two or three rows read on
 * every settle run, for ever:
 *
 *   - the legs of a CANCELLED bet (it had no action and is never graded);
 *   - the ungraded legs of a SETTLED bet whose game is `canceled` and kicked
 *     off before the follow-up's 14-day window (the follow-up's own WHERE
 *     excludes them, and both ingest paths refuse to touch a canceled game, so
 *     its `kickoff_at` can never come back inside the window).
 *
 * The daily maintenance job stamps `bet_legs.retired_at` on those, and the
 * index holds only legs with no result AND no `retired_at`. `result` is never
 * written, no row is deleted, and nothing a player or an admin can read
 * changes — which is what most of this file asserts.
 */

const ORIGIN = 'https://example.com';
const INVITE = 'test-invite';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const HANDFUL = 5;

/** The follow-up exactly as it was before 0016: the oracle for "same rows". */
const FOLLOW_UP_BEFORE_0016_SQL = `
SELECT l.bet_id, l.leg_index
  FROM bet_legs l
  JOIN games g ON g.id = l.game_id
  JOIN bets b ON b.id = l.bet_id
 WHERE g.status IN ('final','canceled')
   AND g.kickoff_at > ?1
   AND l.result IS NULL
   AND b.status IN ('won','lost','push','void')
 ORDER BY l.bet_id, l.leg_index`;

let NOW = 0;
let testIndex = 0;
let userSeq = 0;

beforeEach(async () => {
  NOW = Date.now();
  testIndex += 1;
  // Each test starts with no ungraded leg in the index: whatever an earlier
  // test left behind is stamped out of it (no money, no status, no result).
  await env.DB.prepare(
    `UPDATE bet_legs SET retired_at = ?1 WHERE result IS NULL AND retired_at IS NULL`,
  )
    .bind(NOW)
    .run();
});

function g(n: number | string): string {
  return `nfl:rl${String(testIndex)}-${String(n)}`;
}

interface Account {
  readonly id: string;
  readonly cookie: string;
}

async function register(): Promise<Account> {
  userSeq += 1;
  const res = await buildApp().request(
    `${ORIGIN}/api/auth/signup`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-SBS-Client': '1' },
      body: JSON.stringify({
        username: `retiree${String(userSeq)}`,
        dk: 'a'.repeat(64),
        inviteCode: INVITE,
      }),
    },
    env,
  );
  expect(res.status, await res.clone().text()).toBe(201);
  const body = await res.json<UserResponse>();
  const raw = res.headers.get('set-cookie') ?? '';
  return { id: body.user.id, cookie: /sbs_session=[^;]*/.exec(raw)?.[0] ?? '' };
}

/** The raw response body of an authenticated GET, as the browser receives it. */
async function getText(path: string, cookie: string): Promise<string> {
  const res = await buildApp().request(`${ORIGIN}${path}`, { headers: { cookie } }, env);
  expect(res.status, path).toBe(200);
  return res.text();
}

function seedScheduled(id: string): Promise<string> {
  return seedGameWithLine(env.DB, { id, kickoffAt: NOW + 2 * HOUR, lastSeenAt: NOW - 60_000 });
}

async function place(userId: string, gameIds: readonly string[]): Promise<string> {
  const req: PlaceBetRequest = {
    league: 'nfl',
    betType: gameIds.length === 1 ? 'straight' : 'parlay',
    stakeCents: 500,
    legs: gameIds.map((gameId) => ({ gameId, market: 'moneyline', side: 'home' })),
  };
  const { bet } = await placeBet(env, userId, req, NOW);
  return bet.id;
}

/** A parlay settled LOST on its first leg, the other games still to play. */
async function earlyLostParlay(userId: string, ids: readonly string[]): Promise<string> {
  const betId = await place(userId, ids);
  await updateGame(env.DB, ids[0]!, { status: 'final', homeScore: 10, awayScore: 24 });
  for (const id of ids.slice(1)) await updateGame(env.DB, id, { status: 'in_progress' });
  const stats = await runSettle(env, NOW + 1, 20);
  expect(stats.earlyLost).toBe(1);
  return betId;
}

interface LegState {
  leg_index: number;
  result: string | null;
  graded_at: number | null;
  retired_at: number | null;
}

async function legs(betId: string): Promise<LegState[]> {
  const res = await env.DB.prepare(
    `SELECT leg_index, result, graded_at, retired_at FROM bet_legs
      WHERE bet_id = ?1 ORDER BY leg_index`,
  )
    .bind(betId)
    .all<LegState>();
  return res.results;
}

async function indexedLegCount(): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM bet_legs WHERE result IS NULL AND retired_at IS NULL`,
  ).first<{ n: number }>();
  return row?.n ?? -1;
}

function rowsRead(res: D1Result): number {
  const n = (res.meta as { rows_read?: unknown }).rows_read;
  if (typeof n !== 'number') throw new Error('D1 reported no rows_read');
  return n;
}

function followUp(now: number): Promise<D1Result> {
  return env.DB.prepare(SELECT_LEGS_TO_FOLLOW_UP_SQL)
    .bind(now - LEG_FOLLOW_UP_WINDOW_MS, LEG_FOLLOW_UP_LIMIT)
    .run();
}

async function followUpKeys(now: number): Promise<string[]> {
  const res = await followUp(now);
  return (res.results as { bet_id: string; leg_index: number }[])
    .map((r) => `${r.bet_id}#${String(r.leg_index)}`)
    .sort();
}

async function oracleKeys(now: number): Promise<string[]> {
  const res = await env.DB.prepare(FOLLOW_UP_BEFORE_0016_SQL)
    .bind(now - LEG_FOLLOW_UP_WINDOW_MS)
    .all<{ bet_id: string; leg_index: number }>();
  return res.results.map((r) => `${r.bet_id}#${String(r.leg_index)}`).sort();
}

describe('migration 0016: bet_legs.retired_at and the narrowed index', () => {
  it('adds a nullable retired_at and excludes retired legs from idx_bet_legs_ungraded', async () => {
    const columns = await env.DB.prepare('PRAGMA table_info(bet_legs)').all<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
    }>();
    const retired = columns.results.find((c) => c.name === 'retired_at');
    expect(retired).toMatchObject({ type: 'INTEGER', notnull: 0, dflt_value: null });

    const index = await env.DB.prepare(
      `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_bet_legs_ungraded'`,
    ).first<{ sql: string }>();
    expect(index?.sql.replace(/\s+/g, ' ')).toContain(
      'bet_legs(game_id) WHERE result IS NULL AND retired_at IS NULL',
    );
  });

  it('a newly placed leg is live: retired_at is NULL', async () => {
    const user = await register();
    const betId = await place(user.id, [await seedScheduled(g(1))]);
    expect(await legs(betId)).toEqual([
      { leg_index: 0, result: null, graded_at: null, retired_at: null },
    ]);
  });
});

describe('retireDeadLegs', () => {
  it('retires every leg of a cancelled bet, and the follow-up stops reading them', async () => {
    const user = await register();
    const betIds: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const ids = await Promise.all(
        [0, 1, 2, 3, 4].map((n) => seedScheduled(g(`${String(i)}-${String(n)}`))),
      );
      const betId = await place(user.id, ids);
      await cancelBet(env, user.id, betId, NOW);
      betIds.push(betId);
    }
    // 60 legs that will never be graded, on every settle run from now on.
    expect(await indexedLegCount()).toBe(60);
    const before = await followUp(NOW);
    expect(before.results).toEqual([]);
    expect(rowsRead(before)).toBeGreaterThanOrEqual(60);

    const sweep = await retireDeadLegs(env, NOW + 5);
    expect(sweep.count).toBe(60);
    expect(sweep.rowsWritten).toBeGreaterThanOrEqual(60);

    expect(await indexedLegCount()).toBe(0);
    const after = await followUp(NOW + 6);
    expect(after.results).toEqual([]);
    expect(rowsRead(after)).toBeLessThanOrEqual(HANDFUL);

    // `result` and `graded_at` are untouched; only the marker is written.
    for (const betId of betIds) {
      for (const leg of await legs(betId)) {
        expect(leg).toMatchObject({ result: null, graded_at: null, retired_at: NOW + 5 });
      }
    }
  });

  it('is idempotent: a second run changes nothing and never re-stamps retired_at', async () => {
    const user = await register();
    const betId = await place(user.id, [await seedScheduled(g(1))]);
    await cancelBet(env, user.id, betId, NOW);
    expect((await retireDeadLegs(env, NOW + 1)).count).toBe(1);
    const again = await retireDeadLegs(env, NOW + 2);
    expect(again).toEqual({ count: 0, rowsWritten: 0 });
    expect((await legs(betId))[0]?.retired_at).toBe(NOW + 1);
  });

  it('never retires a leg of an OPEN bet, whatever its game looks like', async () => {
    const user = await register();
    const ids = await Promise.all([1, 2].map((n) => seedScheduled(g(n))));
    const betId = await place(user.id, ids);
    // One game voided long ago, the other still to play: the bet is pending.
    await updateGame(env.DB, ids[0]!, { status: 'canceled', kickoffAt: NOW - 30 * DAY });

    expect((await retireDeadLegs(env, NOW + 1)).count).toBe(0);
    expect((await legs(betId)).map((l) => l.retired_at)).toEqual([null, null]);
  });

  it('retires a settled bet’s leg only once its game is canceled AND outside the 14-day window', async () => {
    const user = await register();
    const ids = await Promise.all([1, 2, 3, 4, 5].map((n) => seedScheduled(g(n))));
    const betId = await earlyLostParlay(user.id, ids);
    expect((await legs(betId)).map((l) => l.result)).toEqual(['loss', null, null, null, null]);

    // leg 1: canceled, kicked off 15 days ago  -> dead (the follow-up's own
    //        window excludes it, and a canceled game's kickoff_at is frozen)
    // leg 2: canceled, kicked off 13 days ago  -> the follow-up still owes it a `void`
    // leg 3: FINAL, kicked off 15 days ago     -> left alone (a final game's
    //        kickoff_at is not frozen, so this one is not provably dead)
    // leg 4: still in progress                 -> the follow-up owes it a grade
    await updateGame(env.DB, ids[1]!, { status: 'canceled', kickoffAt: NOW - 15 * DAY });
    await updateGame(env.DB, ids[2]!, { status: 'canceled', kickoffAt: NOW - 13 * DAY });
    await updateGame(env.DB, ids[3]!, {
      status: 'final',
      homeScore: 31,
      awayScore: 17,
      kickoffAt: NOW - 15 * DAY,
    });

    // What the pre-0016 follow-up would return is fixed BEFORE the sweep…
    const owed = await oracleKeys(NOW + 2);
    expect(owed).toEqual([`${betId}#2`]);

    const sweep = await retireDeadLegs(env, NOW + 2);
    expect(sweep.count).toBe(1);
    expect((await legs(betId)).map((l) => l.retired_at)).toEqual([null, NOW + 2, null, null, null]);

    // …and the narrowed follow-up returns exactly the same legs after it.
    expect(await followUpKeys(NOW + 2)).toEqual(owed);

    // The settle job then grades exactly what it would have graded before.
    const stats = await runSettle(env, NOW + 3, 20);
    expect(stats.legsGraded).toBe(1);
    await updateGame(env.DB, ids[4]!, { status: 'final', homeScore: 31, awayScore: 17 });
    expect((await runSettle(env, NOW + 4, 20)).legsGraded).toBe(1);
    expect((await legs(betId)).map((l) => [l.result, l.graded_at])).toEqual([
      ['loss', NOW + 1],
      [null, null], // retired: canceled outside the window, as before 0016
      ['void', NOW + 3],
      [null, null], // final outside the window: ungraded, as before 0016
      ['win', NOW + 4],
    ]);
  });

  it('the boundary is the follow-up’s: kickoff exactly at the cutoff is retired, 1 ms inside is not', async () => {
    const user = await register();
    const ids = await Promise.all([1, 2, 3].map((n) => seedScheduled(g(n))));
    const betId = await earlyLostParlay(user.id, ids);
    const sweepAt = NOW + 10;
    const cutoff = sweepAt - LEG_FOLLOW_UP_WINDOW_MS;
    await updateGame(env.DB, ids[1]!, { status: 'canceled', kickoffAt: cutoff });
    await updateGame(env.DB, ids[2]!, { status: 'canceled', kickoffAt: cutoff + 1 });

    expect(await oracleKeys(sweepAt)).toEqual([`${betId}#2`]);
    expect((await retireDeadLegs(env, sweepAt)).count).toBe(1);
    expect((await legs(betId)).map((l) => l.retired_at)).toEqual([null, sweepAt, null]);
    expect(await followUpKeys(sweepAt)).toEqual([`${betId}#2`]);
  });

  it('walks the live partial index, never the whole of bet_legs', async () => {
    const res = await env.DB.prepare(`EXPLAIN QUERY PLAN ${RETIRE_DEAD_LEGS_SQL}`)
      .bind(NOW, NOW - LEG_FOLLOW_UP_WINDOW_MS)
      .all<{ detail: string }>();
    const plan = res.results.map((r) => r.detail).join('\n');
    expect(plan).toContain('bet_legs USING INDEX idx_bet_legs_ungraded');
    expect(plan).not.toMatch(/SCAN (bets|games|b|g)\b/);

    // Nothing live in the index: the daily sweep reads a handful of rows
    // however many legs have ever been placed.
    const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM bet_legs').first<{ n: number }>();
    expect(total?.n ?? 0).toBeGreaterThan(60);
    const run = await env.DB.prepare(RETIRE_DEAD_LEGS_SQL)
      .bind(NOW, NOW - LEG_FOLLOW_UP_WINDOW_MS)
      .run();
    expect(rowsRead(run)).toBeLessThanOrEqual(HANDFUL);
  });
});

describe('nothing a player reads changes', () => {
  it('a cancelled bet and an early-lost bet serialise byte for byte the same before and after', async () => {
    const user = await register();
    const cancelIds = await Promise.all([1, 2].map((n) => seedScheduled(g(`c${String(n)}`))));
    const cancelled = await place(user.id, cancelIds);
    await cancelBet(env, user.id, cancelled, NOW);

    const lostIds = await Promise.all([1, 2, 3].map((n) => seedScheduled(g(`l${String(n)}`))));
    const lost = await earlyLostParlay(user.id, lostIds);
    await updateGame(env.DB, lostIds[1]!, { status: 'canceled', kickoffAt: NOW - 15 * DAY });

    const paths = [
      `/api/bets/${cancelled}`,
      `/api/bets/${lost}`,
      '/api/bets',
      '/api/bets?status=settled',
      '/api/bets?status=open',
      `/api/users/${user.id}/bets`,
      '/api/bankroll',
      '/api/ledger',
      '/api/leaderboard',
      '/api/leaderboard/all-time',
    ];
    const before: string[] = [];
    for (const path of paths) before.push(await getText(path, user.cookie));

    const sweep = await retireDeadLegs(env, NOW + 2);
    expect(sweep.count).toBe(3); // two cancelled legs + the aged-out canceled one

    for (const [i, path] of paths.entries()) {
      const after = await getText(path, user.cookie);
      expect(after, path).toBe(before[i]);
      expect(after).not.toMatch(/retired/i);
    }
  });
});

describe('the maintenance job', () => {
  it('runs the sweep, counts its writes, and keeps the shape of its stats', async () => {
    const user = await register();
    const betId = await place(user.id, [await seedScheduled(g(1))]);
    await cancelBet(env, user.id, betId, NOW);

    const stats = await runMaintenance(env, NOW + 1);
    expect((await legs(betId))[0]?.retired_at).toBe(NOW + 1);
    expect(stats.rowsWritten).toBeGreaterThanOrEqual(1);
    // `job_runs.stats` is what GET /api/admin/jobs shows: no new key.
    expect(Object.keys(stats).sort()).toEqual([
      'autoVoidedGames',
      'jobRunsPruned',
      'mlbRescheduled',
      'rowsWritten',
      'sessionsPruned',
      'stuckGames',
      'throttleRowsPruned',
    ]);
  });
});
