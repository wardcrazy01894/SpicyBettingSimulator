-- SpicyBettingSimulator — 0015: three indexes for the D1 READ budget
-- (PLAN.md §8.6b). D1 (SQLite). A new file, never an edit to an applied one
-- (CLAUDE.md rule 9, PLAN.md §16.1).
--
-- D1 bills every row a statement SCANS, and the free allowance (5,000,000 rows
-- read a day) is shared by every database on the account. Measured with
-- `wrangler d1 insights spicybetting --timePeriod 7d` on 2026-12-31, three
-- scheduled statements were 10.7 million of the roughly 13 million rows this
-- database read in the week, each of them scanning a table to find almost
-- nothing:
--
--   5.76M  the reaper (`REAP_KILLED_RUNS_SQL`, jobs.ts), 838 rows a run
--   3.48M  the leg follow-up (`SELECT_LEGS_TO_FOLLOW_UP_SQL`, settle.ts), 1,016
--   1.49M  `dayRowsWritten` (`DAY_ROWS_WRITTEN_SQL`, jobs.ts), 1,833
--
-- No rebuild, no data change, no behaviour change: three CREATE INDEX. Each
-- costs index writes, counted against D1's 100,000-rows-written-a-day cap —
-- see PLAN.md §8.6b for the measured arithmetic (about 2,000 a day in all).
--
-- Like every migration before it, this file is FROZEN once the Deploy workflow
-- has applied it to the remote D1: a later change is 0016, not an edit here.

-- The reaper asks for ONE job's `running` rows older than a cutoff. On
-- `idx_job_runs_recent (job, started_at)` that is a walk over every row the job
-- has older than the cutoff, i.e. its whole history. A partial index that holds
-- only `running` rows (zero or one per job at any moment) makes it a probe.
CREATE INDEX idx_job_runs_running ON job_runs(job, started_at) WHERE status = 'running';

-- `dayRowsWritten` sums a rolling 24 hours across EVERY job, so the per-job
-- index above cannot serve it and it scanned the whole table. This makes it a
-- range read of the window; the admin Jobs page's newest-first list
-- (`recentRuns`) rides the same index instead of sorting the table.
CREATE INDEX idx_job_runs_started ON job_runs(started_at);

-- The leg follow-up wants the UNGRADED legs of settled bets whose game has
-- finished. Driven from `games` it visited every game that finished in the
-- last 14 days (about a thousand in basketball season) on every settle run.
-- This index holds only the legs with no result yet — open bets' legs, the legs
-- an early loss left open, and a cancelled bet's legs — which is what the query
-- is now driven from.
--
-- A LATER REBUILD OF bet_legs MUST RECREATE THIS INDEX: `DROP TABLE bet_legs`
-- takes it along, and the follow-up would then scan every leg ever placed.
-- (`tests/worker/read-budget.spec.ts` fails if it is missing.)
CREATE INDEX idx_bet_legs_ungraded ON bet_legs(game_id) WHERE result IS NULL;
