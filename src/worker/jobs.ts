/**
 * Cron job dispatch, leasing and run recording. PLAN.md §9.
 *
 * Overlap protection is a conditional upsert on `job_locks`:
 *   ... ON CONFLICT(name) DO UPDATE SET lease_until = :new
 *       WHERE job_locks.lease_until <= :now
 * `meta.changes === 0` means somebody else holds it -> exit immediately.
 *
 * Crash safety: every durable effect a job has is either an idempotent upsert or
 * a single atomic per-bet batch, so "died halfway" is always recoverable by
 * running again. The lease expires on its own; no cleanup is needed.
 *
 * A KILLED run (CPU or wall limit — not an exception, so nothing here sees it)
 * leaves its `job_runs` row in `running`. The next run of the same job REAPS
 * such rows once they are older than `JOB_REAP_AFTER_MS`, turning them into
 * `error` rows the Jobs page and the `job-error` alert can see (PLAN.md §24.4).
 *
 * After the run is final and its lease released, `evaluateAlerts` (alerts.ts,
 * PLAN.md §24.6b) records what is wrong and spends at most two GitHub calls on
 * it. It never throws and never re-statuses the run.
 */

/** The error text a reaped row carries (PLAN.md §24.4). */
export const REAPED_ERROR = 'no finish recorded: killed (CPU or wall limit) or crashed';

import { JOB_LEASE_TTL_MS, JOB_REAP_AFTER_MS } from '../shared/constants.js';
import type { EpochMs } from '../shared/types.js';
import { alertActivity, evaluateAlerts } from './alerts.js';
import type { Env } from './env.js';
import { newId } from './db.js';
import { isDiscoveryTick, refreshTargetsPerRun, runRefresh } from './ingest.js';
import { runMaintenance } from './maintenance.js';
import { runSettle } from './settle.js';
import { readConfig } from './env.js';

export type JobName = 'refresh' | 'settle' | 'maintenance';

export interface JobRun {
  readonly id: string;
  readonly job: JobName;
  readonly trigger: 'cron' | 'admin';
  readonly startedAt: EpochMs;
  readonly finishedAt: EpochMs | null;
  readonly status: 'running' | 'ok' | 'skipped' | 'error';
  readonly stats: Readonly<Record<string, unknown>> | null;
  readonly error: string | null;
}

/**
 * Returns null when the lease is held by another run.
 *
 * NO READ-THEN-WRITE: the guard is the `WHERE job_locks.lease_until <= :now`
 * inside the write, and `meta.changes` is how we learn whether it applied. A
 * `SELECT` followed by an `UPDATE` would have a race exactly as wide as the two
 * cron invocations this exists to separate.
 */
export async function acquireLease(
  env: Env,
  job: JobName,
  runId: string,
  now: EpochMs,
): Promise<boolean> {
  const until = now + JOB_LEASE_TTL_MS[job];
  const res = await env.DB.prepare(
    `INSERT INTO job_locks (name, lease_until, run_id, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE
        SET lease_until = excluded.lease_until,
            run_id      = excluded.run_id,
            updated_at  = excluded.updated_at
      WHERE job_locks.lease_until <= ?`,
  )
    .bind(job, until, runId, now, now)
    .run();
  const changes = (res.meta as { changes?: unknown }).changes;
  return typeof changes === 'number' && changes > 0;
}

/**
 * Sets `lease_until = 0` so the next run can start immediately.
 *
 * Guarded on `run_id` so a run that overran its TTL — and whose lease another
 * run has therefore legitimately taken — cannot release somebody else's lease
 * on its way out.
 */
export function releaseLeaseStatement(
  env: Env,
  job: JobName,
  runId: string,
  now: EpochMs,
): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE job_locks SET lease_until = 0, updated_at = ?
      WHERE name = ? AND run_id = ?`,
  ).bind(now, job, runId);
}

export async function releaseLease(
  env: Env,
  job: JobName,
  runId: string,
  now: EpochMs,
): Promise<void> {
  await releaseLeaseStatement(env, job, runId, now).run();
}

/* ------------------------------------------------------------------ *
 * job_runs
 * ------------------------------------------------------------------ */

interface JobRunDbRow {
  readonly id: string;
  readonly job: string;
  readonly trigger: string;
  readonly started_at: number;
  readonly finished_at: number | null;
  readonly status: string;
  readonly stats: string | null;
  readonly error: string | null;
}

function toJobRun(row: JobRunDbRow): JobRun {
  return {
    id: row.id,
    job: row.job as JobName,
    trigger: row.trigger === 'admin' ? 'admin' : 'cron',
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status as JobRun['status'],
    stats: parseStats(row.stats),
    error: row.error,
  };
}

/** `stats` is opaque JSON we wrote ourselves; a corrupt value must not throw. */
function parseStats(raw: string | null): Readonly<Record<string, unknown>> | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** JSON that is guaranteed to fit a TEXT column and never throw on a cycle. */
function encodeStats(stats: Readonly<Record<string, unknown>> | null): string | null {
  if (stats === null) return null;
  try {
    const out: unknown = JSON.stringify(stats);
    return typeof out === 'string' ? out : null;
  } catch {
    return null;
  }
}

/** A short, safe rendering of a thrown value. Never carries a stack. */
function errorText(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`.slice(0, 1000);
  return typeof err === 'string' ? err.slice(0, 1000) : typeof err;
}

/**
 * The `stats` a thrown error carried, if any. Job-agnostic on purpose: this file
 * knows nothing about settlement, only that a body MAY hang a plain stats object
 * off its error. Anything else (including an array) yields null, and
 * `encodeStats` still has the final say on whether it can be serialised.
 */
function carriedStats(err: unknown): Readonly<Record<string, unknown>> | null {
  if (typeof err !== 'object' || err === null) return null;
  const carried: unknown = (err as { stats?: unknown }).stats;
  return typeof carried === 'object' && carried !== null && !Array.isArray(carried)
    ? (carried as Record<string, unknown>)
    : null;
}

/**
 * THE REAPER's one statement (PLAN.md §24.4): `?1` = the error text, `?2` = the
 * job, `?3` = the cutoff. Exported so `tests/worker/read-budget.spec.ts` can pin
 * its plan: it runs at the top of EVERY job run (~960 a day), and on
 * `idx_job_runs_recent (job, started_at)` it walked every row the job had older
 * than the cutoff — its whole history, 600 to 1,080 rows — to find, normally,
 * none. `idx_job_runs_running` (migration 0015) is a partial index holding ONLY
 * `running` rows, so the same statement now reads the zero or one row it is
 * about to change. The `status = 'running'` term must stay a literal: SQLite
 * uses a partial index only when the query's WHERE implies the index's.
 */
export const REAP_KILLED_RUNS_SQL = `
UPDATE job_runs SET status = 'error', error = ?1, finished_at = started_at
 WHERE job = ?2 AND status = 'running' AND started_at < ?3`;

/**
 * `dayRowsWritten`'s statement, `?` = the start of the window. Exported for the
 * same plan test. With no index on `started_at` alone it scanned ALL of
 * `job_runs` (1,200 to 2,160 rows between two nightly prunes);
 * `idx_job_runs_started` (migration 0015) makes it a range read of the runs
 * inside the window (≈ 960).
 */
export const DAY_ROWS_WRITTEN_SQL = `
SELECT COALESCE(SUM(
         CASE WHEN json_valid(stats) THEN json_extract(stats, '$.rowsWritten') END
       ), 0) AS n
  FROM job_runs
 WHERE started_at >= ?`;

/**
 * Acquire the lease, write a `job_runs` row, run `body`, finalize the row.
 * Always resolves — an error inside `body` OR in any of the three `job_runs`
 * writes is recorded/logged, never rethrown, so one bad job (or a D1 hiccup
 * while recording it) cannot take down the scheduled handler.
 *
 * `acquireLease` is the one call left unguarded on purpose: if the lock table
 * itself is unreachable there is nothing to run and nowhere to record it, and
 * the caller — `scheduled()` or the admin route — should see that.
 *
 * Body contract: throwing is how a job says "record me as `error`". A body that
 * did real work before failing may hang a plain `stats` object off the thrown
 * error and it is recorded alongside the message — that is how a settle run with
 * a failed bet reports `error` AND its full per-bet stats.
 */
export async function withJobRun(
  env: Env,
  job: JobName,
  trigger: 'cron' | 'admin',
  now: EpochMs,
  body: () => Promise<Readonly<Record<string, unknown>>>,
): Promise<JobRun> {
  const runId = newId();

  const acquired = await acquireLease(env, job, runId, now);
  if (!acquired) {
    // Somebody else holds the lease: record the fact and get out of the way.
    // This is the normal outcome of an overlapping cron, not an error.
    const skipped: JobRun = {
      id: runId,
      job,
      trigger,
      startedAt: now,
      finishedAt: now,
      status: 'skipped',
      stats: null,
      error: null,
    };
    try {
      await insertRun(env, skipped);
    } catch (err) {
      console.error('[jobs] failed to record skipped run', job, runId, err);
    }
    return skipped;
  }

  // THE REAPER (PLAN.md §24.4): this job's `running` rows that STARTED more
  // than JOB_REAP_AFTER_MS ago cannot belong to a live invocation (15 min is
  // Cloudflare's wall-clock ceiling for a cron), so they were killed. It is
  // deliberately NOT the lease TTL: a slow live run can outlast its lease, and
  // reaping it would fire a false "killed" alert. Writes zero rows normally.
  let reaped = 0;
  try {
    const res = await env.DB.prepare(REAP_KILLED_RUNS_SQL)
      .bind(REAPED_ERROR, job, now - JOB_REAP_AFTER_MS)
      .run();
    const changes = (res.meta as { changes?: unknown }).changes;
    reaped = typeof changes === 'number' ? changes : 0;
  } catch (err) {
    console.error('[jobs] failed to reap killed runs', job, err);
  }

  // `insertRun` goes inside a try for the same reason the finalize batch below
  // does: this function's contract is "always resolves", and an uncaught D1
  // error here would reject into `scheduled()` and take the whole cron
  // invocation down BEFORE the job body ever ran. If the row cannot be written
  // we record nothing, log, and press on — the lease is held either way, and the
  // finalize batch below will fail its UPDATE harmlessly (0 rows matched).
  try {
    await insertRun(env, {
      id: runId,
      job,
      trigger,
      startedAt: now,
      finishedAt: null,
      status: 'running',
      stats: null,
      error: null,
    });
  } catch (err) {
    console.error('[jobs] failed to record run start', job, runId, err);
  }

  let stats: Readonly<Record<string, unknown>> | null;
  let error: string | null = null;
  try {
    stats = await body();
  } catch (err) {
    error = errorText(err);
    // A body that finished its work and THEN failed can attach what it did to
    // the thrown error (settle.ts's `SettleRunError` does exactly that).
    // Recording the failure must not also throw away the run's stats — they are
    // the detail behind the one-line `error`, and `dayRowsWritten` sums
    // `stats.rowsWritten` over failed runs too.
    stats = carriedStats(err);
  }

  const finished: JobRun = {
    id: runId,
    job,
    trigger,
    startedAt: now,
    finishedAt: Date.now(),
    status: error === null ? 'ok' : 'error',
    stats,
    error,
  };

  try {
    // ONE batch, two tables (PLAN.md §9.2): a job can never be recorded as
    // finished while it still holds its lease, or vice versa.
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE job_runs SET finished_at = ?, status = ?, stats = ?, error = ? WHERE id = ?`,
      ).bind(finished.finishedAt, finished.status, encodeStats(stats), error, runId),
      releaseLeaseStatement(env, job, runId, finished.finishedAt ?? now),
    ]);
  } catch (err) {
    // Recording failed. The lease will expire on its own (TTL < cron period),
    // and the `running` row is the evidence. Never rethrow into `scheduled()`.
    console.error('[jobs] failed to finalize run', job, runId, err);
  }

  // ALERTS, strictly after the finalize-and-release batch: a GitHub call never
  // holds the lease, and nothing below can change `finished.status`
  // (PLAN.md §24.6b). `evaluateAlerts` never throws; the guard here covers the
  // two reads that feed it.
  // `d1-rows-near-cap` reads the rolling 24 h sum (the ≈ 960 job_runs rows in
  // the window, PLAN.md §8.6b), so since M13b it is read on DISCOVERY-FIRST refresh ticks (every
  // 15 minutes, 96 a day — the old refresh rate) and by maintenance, not on
  // all 480 refresh ticks (PLAN.md §24.6b).
  let dayRows: number | null = null;
  if (job === 'refresh' ? isDiscoveryTick(now) : job === 'maintenance') {
    try {
      dayRows = await dayRowsWritten(env, now);
    } catch (err) {
      console.error('[jobs] failed to read dayRowsWritten for alerts', err);
    }
  }
  const alerts = await evaluateAlerts(env, now, finished, { reaped, dayRowsWritten: dayRows });
  if (!alertActivity(alerts)) return finished;

  // Something was recorded or sent: fold it into THIS run's stats, one guarded
  // UPDATE of the already-final row (never its status). A healthy run records
  // nothing and so writes nothing here.
  try {
    await env.DB.prepare(
      `UPDATE job_runs SET stats = json_set(COALESCE(stats, '{}'), '$.alerts', json(?1))
        WHERE id = ?2 AND (stats IS NULL OR json_valid(stats))`,
    )
      .bind(JSON.stringify(alerts), runId)
      .run();
  } catch (err) {
    console.error('[jobs] failed to record alert stats', job, runId, err);
  }
  return { ...finished, stats: { ...(finished.stats ?? {}), alerts } };
}

async function insertRun(env: Env, run: JobRun): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO job_runs (id, job, trigger, started_at, finished_at, status, stats, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      run.id,
      run.job,
      run.trigger,
      run.startedAt,
      run.finishedAt,
      run.status,
      encodeStats(run.stats),
      run.error,
    )
    .run();
}

/** Maps a cron expression from `ScheduledEvent.cron` to a job name. */
export function jobForCron(cron: string): JobName | null {
  switch (cron.trim()) {
    case '*/3 * * * *':
      return 'refresh';
    case '1-59/3 * * * *':
      return 'settle';
    case '30 8 * * *':
      return 'maintenance';
    default:
      return null;
  }
}

/** Runs a named job. Shared by the cron handler and POST /api/admin/jobs/:job. */
export interface RunJobOptions {
  /**
   * The admin's per-game Refresh (PLAN.md §21.2): the one game whose
   * secondary-sweep retry backoff is waived. Only the `refresh` job reads it.
   */
  readonly forceSecondaryGameId?: string;
  /**
   * The cron controller's `scheduledTime`: the tick's NOMINAL instant, which
   * every refresh cadence is counted from (PLAN.md §24.7). Absent on an admin
   * trigger, whose base is the floor fallback.
   */
  readonly scheduledTime?: EpochMs;
}

export function runJob(
  env: Env,
  job: JobName,
  trigger: 'cron' | 'admin',
  now: EpochMs,
  options: RunJobOptions = {},
): Promise<JobRun> {
  return withJobRun(env, job, trigger, now, async () => {
    switch (job) {
      case 'refresh': {
        const stats = await runRefresh(env, now, refreshTargetsPerRun(env, trigger), {
          forceSecondaryGameId: options.forceSecondaryGameId ?? null,
          scheduledTime: options.scheduledTime ?? null,
          trigger,
        });
        return { ...stats };
      }
      case 'settle': {
        // `runSettle` throws `SettleRunError` — carrying its stats — when any
        // bet in the chunk failed, AFTER the chunk is finished. Letting it
        // through is deliberate: `withJobRun` then records the run as `error`
        // with the stats intact, so a run that failed to settle bets it selected
        // is not shown as green in GET /api/admin/jobs.
        const stats = await runSettle(env, now, readConfig(env).settleChunk);
        return { ...stats };
      }
      case 'maintenance': {
        const stats = await runMaintenance(env, now);
        return { ...stats };
      }
    }
  });
}

/** The rolling window `dayRowsWritten` covers. PLAN.md §8.6 / §15 M8. */
const ROWS_WRITTEN_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Sum of `job_runs.stats.rowsWritten` over the last 24 hours, across every job.
 *
 * This is the number to check against D1's hard-enforced 100,000-rows-per-day
 * free-tier cap (PLAN.md §8.6): past the cap D1 ERRORS, which blocks bet
 * placement and settlement, not just the board. It is a rolling 24 h rather than
 * a UTC day because the operator wants "are we running hot right now", and a
 * UTC-day total is misleading at 00:05.
 *
 * THE `json_valid` GUARD IS LOAD-BEARING, not defensive dressing: SQLite's
 * `json_extract` RAISES on malformed JSON rather than returning NULL (verified —
 * `D1_ERROR: malformed JSON`), so a single corrupt `stats` blob would take down
 * the whole admin jobs page, which is the one place you look when something is
 * already wrong. `json_valid(NULL)` is NULL, so a missing `stats` is skipped by
 * the same clause, and `SUM` ignores the NULLs either way.
 */
export async function dayRowsWritten(env: Env, now: EpochMs): Promise<number> {
  const row = await env.DB.prepare(DAY_ROWS_WRITTEN_SQL)
    .bind(now - ROWS_WRITTEN_WINDOW_MS)
    .first<{ n: number }>();
  return typeof row?.n === 'number' ? row.n : 0;
}

/**
 * Rolling-24h sum of refresh runs' `stats.espnStatus` (PLAN.md §24.6): one
 * count per target fetched, in the fixed vocabulary, so the Jobs page can show
 * a 403/429 regime as a number. Reads ONLY the `espnStatus` sub-object of each
 * refresh run in the window (≤ 480 tiny JSON strings), never the whole blob,
 * and sums in code. The `json_valid` guard is load-bearing for the reason
 * `dayRowsWritten` gives: `json_extract` raises on malformed JSON.
 */
async function dayEspnStatus(env: Env, now: EpochMs): Promise<Record<string, number>> {
  const res = await env.DB.prepare(
    `SELECT CASE WHEN json_valid(stats) THEN json_extract(stats, '$.espnStatus') END AS s
       FROM job_runs
      WHERE job = 'refresh' AND started_at >= ?`,
  )
    .bind(now - ROWS_WRITTEN_WINDOW_MS)
    .all<{ s: string | null }>();
  const total: Record<string, number> = {};
  for (const row of res.results) {
    if (typeof row.s !== 'string') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.s);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value))
        total[key] = (total[key] ?? 0) + value;
    }
  }
  return total;
}

/**
 * The last `limit` runs, newest first, each with a rolling-24h `dayRowsWritten`
 * (and, since M13a, `dayEspnStatus`) folded INTO its `stats`.
 *
 * Why inside `stats` rather than beside it: `api-types.ts` is frozen after M2d
 * (CLAUDE.md "Merge-conflict etiquette"), `JobRunsResponse` has no room for an
 * extra field, and `JobRunView.stats` is already `Record<string, unknown>`. So
 * the daily total rides along there and the admin page reads it off any run.
 */
export async function recentRuns(
  env: Env,
  limit: number,
  now: EpochMs = Date.now(),
): Promise<readonly JobRun[]> {
  const res = await env.DB.prepare(
    `SELECT id, job, trigger, started_at, finished_at, status, stats, error
       FROM job_runs
      ORDER BY started_at DESC, rowid DESC
      LIMIT ?`,
  )
    .bind(limit)
    .all<JobRunDbRow>();

  const total = await dayRowsWritten(env, now);
  const espn = await dayEspnStatus(env, now);
  return res.results.map((row) => {
    const run = toJobRun(row);
    return {
      ...run,
      stats: { ...(run.stats ?? {}), dayRowsWritten: total, dayEspnStatus: espn },
    };
  });
}
