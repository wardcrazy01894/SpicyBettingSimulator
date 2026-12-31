import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { planTargetInsertSql, planTargets } from '../../src/worker/ingest.js';
import {
  DAY_ROWS_WRITTEN_SQL,
  REAP_KILLED_RUNS_SQL,
  dayRowsWritten,
} from '../../src/worker/jobs.js';
import { LEG_FOLLOW_UP_LIMIT, SELECT_LEGS_TO_FOLLOW_UP_SQL } from '../../src/worker/settle.js';
import { seedGame } from './seed.js';

/**
 * The D1 READ budget (PLAN.md §8.6b, migration 0015).
 *
 * D1 bills every row a statement SCANS, and the free allowance (5,000,000 a
 * day) is shared by every database on the account. Four scheduled statements
 * used to scan a table to find almost nothing, 480–960 times a day. Each test
 * here pins the query PLAN (`EXPLAIN QUERY PLAN` against the real migrations)
 * and the measured `meta.rows_read`, so a later edit that puts the scan back
 * fails here and not on the Cloudflare bill.
 *
 * `rows_read` carries a small constant overhead per statement in workerd, so
 * the assertions are "a handful", set far below the size of the seeded table.
 */

const MIN = 60_000;
const NOW = Date.parse('2026-12-30T12:00:00Z');
const HANDFUL = 5;

async function planOf(sql: string, ...binds: unknown[]): Promise<string> {
  const res = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...binds)
    .all<{ detail: string }>();
  return res.results.map((r) => r.detail).join('\n');
}

function rowsRead(res: D1Result): number {
  const n = (res.meta as { rows_read?: unknown }).rows_read;
  if (typeof n !== 'number') throw new Error('D1 reported no rows_read');
  return n;
}

/** `count` finished runs per job, one every 3 minutes going back from NOW. */
async function seedRuns(count: number): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < count; i += 1) {
    for (const job of ['refresh', 'settle']) {
      const startedAt = NOW - i * 3 * MIN;
      statements.push(
        env.DB.prepare(
          `INSERT INTO job_runs (id, job, trigger, started_at, finished_at, status, stats)
           VALUES (?1, ?2, 'cron', ?3, ?3, 'ok', '{"rowsWritten":2}')`,
        ).bind(`${job}-${String(i)}`, job, startedAt),
      );
    }
  }
  for (let i = 0; i < statements.length; i += 50) {
    await env.DB.batch(statements.slice(i, i + 50));
  }
}

describe('migration 0015: the read-budget indexes', () => {
  it('adds the three indexes, two of them partial', async () => {
    const rows = await env.DB.prepare(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index'
        AND name IN ('idx_job_runs_running', 'idx_job_runs_started', 'idx_bet_legs_ungraded')
        ORDER BY name`,
    ).all<{ name: string; sql: string }>();
    expect(rows.results.map((r) => r.name)).toEqual([
      'idx_bet_legs_ungraded',
      'idx_job_runs_running',
      'idx_job_runs_started',
    ]);
    const sql = new Map(rows.results.map((r) => [r.name, r.sql.replace(/\s+/g, ' ')]));
    // Narrowed by 0016: retired (dead) legs are not in it — retired-legs.spec.ts.
    expect(sql.get('idx_bet_legs_ungraded')).toContain(
      'bet_legs(game_id) WHERE result IS NULL AND retired_at IS NULL',
    );
    expect(sql.get('idx_job_runs_running')).toContain(
      "job_runs(job, started_at) WHERE status = 'running'",
    );
    expect(sql.get('idx_job_runs_started')).toContain('job_runs(started_at)');
  });
});

describe('job_runs', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM job_runs').run();
  });

  it('the reaper reads the running rows of its job, not the job’s whole history', async () => {
    await seedRuns(600);
    await env.DB.prepare(
      `INSERT INTO job_runs (id, job, trigger, started_at, status)
       VALUES ('killed', 'refresh', 'cron', ?1, 'running'),
              ('live', 'refresh', 'cron', ?2, 'running'),
              ('other', 'settle', 'cron', ?1, 'running')`,
    )
      .bind(NOW - 60 * MIN, NOW - MIN)
      .run();
    const cutoff = NOW - 15 * MIN;

    expect(await planOf(REAP_KILLED_RUNS_SQL, 'reaped', 'refresh', cutoff)).toBe(
      'SEARCH job_runs USING INDEX idx_job_runs_running (job=? AND started_at<?)',
    );
    const res = await env.DB.prepare(REAP_KILLED_RUNS_SQL).bind('reaped', 'refresh', cutoff).run();
    expect((res.meta as { changes?: number }).changes).toBe(1);
    expect(rowsRead(res)).toBeLessThanOrEqual(HANDFUL);

    const left = await env.DB.prepare(
      `SELECT id, status, error, finished_at = started_at AS stamped
         FROM job_runs WHERE id IN ('killed', 'live', 'other') ORDER BY id`,
    ).all();
    expect(left.results).toEqual([
      { id: 'killed', status: 'error', error: 'reaped', stamped: 1 },
      { id: 'live', status: 'running', error: null, stamped: null },
      { id: 'other', status: 'running', error: null, stamped: null },
    ]);
  });

  it('dayRowsWritten reads the last 24 hours of runs, not the whole table', async () => {
    await seedRuns(1200); // 60 hours per job; 24 h of it is 481 runs per job
    const windowStart = NOW - 24 * 60 * MIN;

    expect(await planOf(DAY_ROWS_WRITTEN_SQL, windowStart)).toBe(
      'SEARCH job_runs USING INDEX idx_job_runs_started (started_at>?)',
    );
    const res = await env.DB.prepare(DAY_ROWS_WRITTEN_SQL).bind(windowStart).run();
    expect(rowsRead(res)).toBeGreaterThanOrEqual(962);
    expect(rowsRead(res)).toBeLessThanOrEqual(962 + HANDFUL);
    expect(await dayRowsWritten(env, NOW)).toBe(962 * 2);
  });

  it('the health read keeps its (job, started_at) index', async () => {
    // idx_job_runs_started also orders by started_at; it must not win this one,
    // or `MAX(started_at)` for ONE job would walk every job's rows.
    expect(
      await planOf(`SELECT MAX(started_at) FROM job_runs WHERE job = 'refresh' AND status = 'ok'`),
    ).toBe('SEARCH job_runs USING INDEX idx_job_runs_recent (job=?)');
  });
});

describe('the leg follow-up', () => {
  it('is driven from the ungraded legs, not from every recently finished game', async () => {
    expect(await planOf(SELECT_LEGS_TO_FOLLOW_UP_SQL, 0, LEG_FOLLOW_UP_LIMIT)).toBe(
      [
        'SCAN l USING INDEX idx_bet_legs_ungraded',
        'SEARCH g USING INDEX sqlite_autoindex_games_1 (id=?)',
        'SEARCH b USING INDEX sqlite_autoindex_bets_1 (id=?)',
        'USE TEMP B-TREE FOR ORDER BY',
      ].join('\n'),
    );
  });

  it('reads a handful of rows however many games finished in the window', async () => {
    for (let i = 0; i < 150; i += 1) {
      await seedGame(env.DB, {
        id: `nfl:rb-${String(i)}`,
        kickoffAt: NOW - (i + 1) * 60 * MIN,
        status: 'final',
        homeScore: 20,
        awayScore: 10,
      });
    }
    const res = await env.DB.prepare(SELECT_LEGS_TO_FOLLOW_UP_SQL)
      .bind(NOW - 14 * 24 * 60 * MIN, LEG_FOLLOW_UP_LIMIT)
      .run();
    expect(res.results).toEqual([]);
    expect(rowsRead(res)).toBeLessThanOrEqual(HANDFUL);
  });
});

describe('planTargets', () => {
  it('a target that already exists costs one key probe, not a scan of the target table', async () => {
    await env.DB.prepare('DELETE FROM ingest_targets').run();
    await planTargets(env, NOW);
    // Steady state: every target has been fetched at least once, so the stagger
    // subquery has no "new, never fetched" row to stop at and walks them all.
    await env.DB.prepare('UPDATE ingest_targets SET last_ok_at = ?1, next_run_at = ?2')
      .bind(NOW, NOW + 3 * MIN)
      .run();
    const targets = await env.DB.prepare(
      'SELECT id, league, key, window_start_at, window_end_at FROM ingest_targets ORDER BY id',
    ).all<{
      id: string;
      league: string;
      key: string;
      window_start_at: number;
      window_end_at: number;
    }>();
    expect(targets.results.length).toBeGreaterThanOrEqual(10);
    const t = targets.results[0]!;

    const res = await env.DB.prepare(planTargetInsertSql(true))
      .bind(t.id, t.league, t.key, t.window_start_at, t.window_end_at, NOW, null, NOW, 15 * MIN)
      .run();
    expect((res.meta as { changes?: number }).changes).toBe(0);
    expect(rowsRead(res)).toBeLessThanOrEqual(HANDFUL);
  });

  it('a NEW target is still stamped one discovery period behind the last new one', async () => {
    await env.DB.prepare('DELETE FROM ingest_targets').run();
    const sql = planTargetInsertSql(true);
    const first = NOW + 10 * MIN;
    const period = 15 * MIN;
    const day = 24 * 60 * MIN;
    await env.DB.batch(
      ['a', 'b', 'a'].map((id) =>
        env.DB.prepare(sql).bind(`t-${id}`, 'nfl', id, NOW, NOW + day, NOW, null, first, period),
      ),
    );
    const rows = await env.DB.prepare(
      'SELECT id, next_run_at FROM ingest_targets ORDER BY id',
    ).all();
    expect(rows.results).toEqual([
      { id: 't-a', next_run_at: first },
      { id: 't-b', next_run_at: first + period },
    ]);

    // Not staggered: stamped `now`, and an existing id is still left alone.
    const plain = planTargetInsertSql(false);
    await env.DB.batch(
      ['c', 'a'].map((id) =>
        env.DB.prepare(plain).bind(`t-${id}`, 'nfl', id, NOW, NOW + day, NOW + 1, null),
      ),
    );
    const after = await env.DB.prepare(
      'SELECT id, next_run_at FROM ingest_targets ORDER BY id',
    ).all();
    expect(after.results).toEqual([
      { id: 't-a', next_run_at: first },
      { id: 't-b', next_run_at: first + period },
      { id: 't-c', next_run_at: NOW + 1 },
    ]);
  });
});
