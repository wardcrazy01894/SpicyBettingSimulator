-- SpicyBettingSimulator — 0016: `bet_legs.retired_at`, and the follow-up's
-- partial index narrowed to the legs that can still be graded (PLAN.md §8.6b).
-- D1 (SQLite). A new file, never an edit to an applied one (CLAUDE.md rule 9,
-- PLAN.md §16.1).
--
-- 0015 drove the leg follow-up (`SELECT_LEGS_TO_FOLLOW_UP_SQL`, settle.ts) from
-- `idx_bet_legs_ungraded`, the legs with `result IS NULL`. Two kinds of leg
-- keep `result = NULL` for good, so each cost that query two or three rows
-- read on EVERY settle run (480 a day), for ever:
--
--   - the legs of a CANCELLED bet — it had no action and is never graded.
--     On 2026-12-31 that was 88 of the 98 ungraded legs in production;
--   - the ungraded legs of a SETTLED bet whose game is `canceled` and kicked
--     off before the follow-up's 14-day window.
--
-- `retired_at` (epoch ms, NULL = still live) marks them, and the index now
-- holds only legs with no result AND no `retired_at`. Nothing else reads the
-- column: `result` is never written for a retired leg, no row is deleted, and
-- no API response, grade, schedule or retention rule changes.
--
-- NO BACKFILL HERE, on purpose. The daily maintenance job's `retireDeadLegs`
-- (maintenance.ts, `RETIRE_DEAD_LEGS_SQL`) stamps every dead leg it finds, so
-- its first run after this migration is the backfill (about 90 rows, once) and
-- there is one definition of "dead", in one place. Until that run the index
-- simply holds what it held under 0015.
--
-- No rebuild: ADD COLUMN is a schema-only change (no row is rewritten), and
-- the index is dropped and created again over the same ~100 rows.
--
-- DEPLOY ORDER is the usual one (migration first, then the worker). Between
-- the two, the OLD worker's follow-up does not name `retired_at`, so it cannot
-- use the narrowed index and scans `bet_legs` for a run or two: slower, same
-- rows, harmless.
--
-- A LATER REBUILD OF bet_legs MUST CARRY `retired_at` ACROSS AND RECREATE THIS
-- INDEX WITH THIS PREDICATE: `DROP TABLE bet_legs` takes both along. Losing the
-- column's VALUES only costs reads until the next maintenance run puts them
-- back; losing the index makes the follow-up scan every leg ever placed
-- (`tests/worker/read-budget.spec.ts` and `retired-legs.spec.ts` fail first).
--
-- Like every migration before it, this file is FROZEN once the Deploy workflow
-- has applied it to the remote D1: a later change is 0017, not an edit here.

ALTER TABLE bet_legs ADD COLUMN retired_at INTEGER;

DROP INDEX idx_bet_legs_ungraded;

CREATE INDEX idx_bet_legs_ungraded ON bet_legs(game_id) WHERE result IS NULL AND retired_at IS NULL;
