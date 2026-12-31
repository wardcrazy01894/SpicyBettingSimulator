# CLAUDE.md — SpicyBettingSimulator

Fake-money sports-betting simulator (NFL + FBS college football, MLB from M12,
and men's college basketball + the NBA from M13c) for Alex and a few friends. Real lines, real odds, real payouts, **no real
money**. MLB is in `LEAGUES` since M12a and its betting is OPEN since M12b
(both 2026-09-24): the board shows today's ET date only, and
`LEAGUE_BETTING_OPEN` in `src/worker/bets.ts` is the per-league kill switch
(PLAN.md §23). **M13 (PLAN.md §24, 2026-11-07): M13a is SHIPPED** —
scheduler hardening (the poison-target guard, `GET /api/health/ingest`, ESPN
status counters, the reaper) and in-app alerts as GitHub issues. **M13b is
SHIPPED**: refresh every 3 minutes (`*/3`, settle `1-59/3`), live slates on
every tick, cadences counted in ticks from the tick's scheduled instant, and a
per-run weight budget so a big slate runs alone. **M13c is SHIPPED**: men's
college basketball (every Division I game) and the NBA are in `LEAGUES` as
`'ncaab'` / `'nba'`, with migration 0013, ingest and settlement. **M13 is
built; basketball betting OPEN since 2026-11-07** (M13d): the college board
opens on a Top 25 filter with the 32 basketball conferences beside it
(`BOARD_FILTERS` in `src/web/lib/board-filter.ts`), the NBA board has no
conference filter, both basketball boards have a Today / Tomorrow / weekday-name
day filter (`src/web/lib/day-filter.ts`, ET dates via `src/shared/time.ts`;
follow-up F4), and `LEAGUE_BETTING_OPEN` is `true` for all five leagues. Rule 8i is
what the code must keep.

**Read `PLAN.md` before changing anything.** It is the architecture of record:
data model, odds math, settlement algorithm, ingestion design, milestones and the
parallel-execution map.

**Status: v1 is feature-complete AND DEPLOYED.** M0–M8 plus M5b (account
balances, cross-league bets, teasers) are done. The app is live at
**https://spicybetting.wardcrazy01894.workers.dev**, first deployed 2026-09-14,
and that is permanent — this is the real instance Alex and his friends bet on,
not a preview. `docs/OPERATIONS.md` is the runbook.

Two consequences hang off being deployed:

- **`migrations/0001_init.sql` is FROZEN** (rule 9). It has been applied to the
  remote D1 and recorded in D1's `d1_migrations` table, so every schema change
  from here is a new numbered `migrations/000N_*.sql`. Editing `0001` now means
  the file and the live database say different things and nothing ever
  reconciles them.
- **Spike S1 is MEASURED; S2 is UNMEASURED, not blocked** (PLAN.md §18). S1,
  2026-11-07: refresh runs took 30–34 ms of CPU and finished `ok` against a
  documented 10 ms, so the real cliff is unknown, which is why M13a guards
  against a kill instead of trying to stay under a line (PLAN.md §24.3). S2 still
  wants one `wrangler tail` read. The only genuinely date-blocked item left is
  S4(c), the January postseason check.

---

## Commands

```bash
npm install                 # first time only

npm run dev                 # fixture ESPN server + wrangler dev (:8787) + vite (:5173)
npm run db:migrate:local    # apply migrations/ to the local D1

npm run typecheck           # tsc -b across all seven referenced TS projects
npm run lint                # eslint
npm run format:check        # prettier
npm test                    # vitest: `unit` + `worker` + `web` projects
npm run test:unit           # pure logic + the docs-drift guard (fast)
npm run test:worker         # Worker + real D1 via @cloudflare/vitest-plugin
npm run coverage            # vitest --coverage; gate is on src/shared/** only
npm run build               # vite build + wrangler dry-run bundle

npm run db:reconcile        # SUM(ledger) === balance_cents for every bankroll
npm run admin:hash          # derive a `dk` for an admin password reset
npm run deploy              # build the SPA then wrangler deploy
```

### Pre-PR gate — run ALL of these, in this order, and get them green

```bash
npm run typecheck && npm run lint && npm run format:check && npm test && npm run build
```

Do not open a PR with any of these red. Green CI is necessary, not sufficient —
every PR also gets an adversarial review before merge. The checklist in
`.github/pull_request_template.md` is that gate written down; fill it in rather
than deleting it.

**The PR template is a CHECKLIST, not a CI gate.** Nothing verifies that its
boxes are ticked, or that a ticked box is true — `.github/workflows/ci.yml` runs
the five gate commands and gitleaks and knows nothing about the template. It is
there so a human (and the adversarial reviewer) can see what the author claims to
have checked. Ticking a box you did not do is therefore invisible to CI and is
the one failure mode the whole checklist has.

---

## Non-negotiable conventions

1. **TDD.** Tests first for all pure logic: odds math, grading, parlay pricing,
   the ESPN parser, validation, the slip reducer. The `it.todo` contracts M0
   seeded are all discharged — the suite is real and green — so the rule now
   reads forward: write the failing test before the implementation, and delete an
   existing test only with a reason in the PR description.
2. **Money is integer cents. Lines are integer tenths of a point. Prices are
   integer American; exact decimal odds are BigInt rationals held only in
   memory.** No float ever appears in a code path that produces a cent.
   `Math.round`/`floor`/`ceil`/`trunc` and `parseFloat` are banned by eslint
   throughout `src/shared` and `src/worker` — the real failure mode is
   `Math.floor(stake * decimalOdds)`, not `Math.round`. See PLAN.md §5.
   - **Never persist a decimal-odds rational.** A 10-leg parlay numerator reaches
     20+ digits; an SQLite `INTEGER` column silently stores that as `REAL`, and
     `bind()` truncates past 2^53. `bets` stores none; the price is always
     recomputed from `bet_legs.american_price` via `priceFromLegs()`.
   - Every money column is `CHECK`-bounded by `MAX_PAYOUT_CENTS` ($1,000,000,
     defined in `constants.ts` because the browser needs it too) so it provably
     cannot overflow into a float.
   - **Never write an arithmetic claim you have not pasted from a REPL.** Two
     review rounds were spent on a float-regression vector that was wrong; the
     canonical one is now `-110/+120/-105` at a **100¢** stake → exact 820, float 819. Divergence is stake-dependent — at 1000¢ the same parlay agrees — so
     spot-checking one stake proves nothing.
3. **Timestamps are epoch milliseconds, UTC, everywhere** — DB, API, code. A
   timezone appears in exactly three places, all of them CALENDAR questions:
   `etDateKey()` (ESPN's `dates=` parameter), `boardWindowEnd()` (the board and
   ingest window END on the Monday that closes the football week, rolling over
   to next week at Sunday 00:00 ET for CFB and Sunday 20:00 ET for the NFL —
   PLAN.md §22; from M12a MLB's window is the rest of the CURRENT ET date,
   `etDayBounds(now).endAt - 1`, PLAN.md §23.5), and display formatting in the
   browser. Both server-side ones live in `src/shared/time.ts` and go through
   `Intl.DateTimeFormat` with an explicit `America/New_York`; nothing anywhere
   hard-codes −4 or −5 hours, and nothing adds `7 * 86_400_000` to cross a week.
4. **`src/shared/` is platform-free.** No `fetch`, no `Request`/`Response`, no
   DOM, no Workers globals. Enforced by tsconfig (`types: []`) and eslint. This
   is what makes it unit-testable and importable from both sides.
5. **Atomicity is a single `db.batch()`.** D1 has no interactive transactions.
   Never read-then-write: express the guard as a `WHERE` clause inside the write.
6. **Money invariants live in the schema**, not in application code: the
   `ledger_ai_apply` trigger is the only writer of `balance_cents`, the
   `ledger_bi_sufficient_funds` `BEFORE INSERT` trigger is the overdraft guard
   (and its sibling `ledger_bi_bankroll_exists` rejects orphan rows with a
   _different_ message, so `db.ts` can map one to `409 INSUFFICIENT_FUNDS` and
   the other to `500 INTERNAL`), and
   `UNIQUE (bankroll_id, kind, ref_id)` is what makes double-payment impossible.
   Don't route around them.
   - **NEVER write `INSERT OR IGNORE` or `INSERT OR REPLACE` into `ledger`.**
     `OR IGNORE` suppresses a `CHECK` violation raised from the AFTER trigger, so
     the row lands with _no balance effect, permanently_, in an append-only table
     — `SUM(ledger) = balance_cents` is then broken forever and unrepairable.
     Use `INSERT … SELECT … WHERE NOT EXISTS (…)`, which states the idempotency
     intent explicitly. The two `ledger_bi_*` triggers use `RAISE(ABORT)`, which
     `OR IGNORE` _cannot_ suppress, as the backstop for when somebody does it
     anyway.
     (`OR IGNORE` on `bankrolls` is allowed in general — it is not the ledger —
     but the balance-opening statements use `INSERT … SELECT … WHERE NOT EXISTS`
     anyway, and the reason is specifically the **uuid**: `bankrolls.id` is a
     fresh uuid, so a duplicate would NOT collide on the primary key. It collides
     on the PARTIAL unique index `idx_bankrolls_main`, `OR IGNORE` swallows that
     silently, and the `deposit_initial` that follows then fires against a
     bankroll id that does not exist — aborting the whole batch on
     `ledger_bi_bankroll_exists`. The explicit `NOT EXISTS (… kind = 'main')`
     states the real intent and makes a second run a complete no-op. PLAN.md §4.4.)
7. **Grading reads the line from the `bet_legs` snapshot, never from
   `game_lines`.** `settle.ts` must not import a `game_lines` accessor.
8. **The server is the only authority on whether a bet may be placed.** The
   client never sends a price, never sends a timestamp, and its `bettable` flag
   is a server-supplied boolean.
   8b. **The cancel/edit lock is a `NOT EXISTS` over `bet_legs JOIN games`, never
   `bets.earliest_kickoff_at`.** That column is a placement-time snapshot that
   ingestion never updates; guarding on it alone lets a user cancel a game that
   ESPN rescheduled earlier and which has already kicked off. PLAN.md §14.2.
   8c. **`bets.season` and `bets.league` come from the legs' `games` rows, never
   from a wall clock or from the request.** Both are labels since M5b — `season`
   is the season of the earliest-kickoff leg and `league` is `'mixed'` when the
   legs span both — so neither constrains what a bet may contain.
   `PlaceBetRequest.league` is advisory and the server never compares it.
   **`season` is INTERNAL ONLY**: it exists for ingestion and the board's `week`
   default, and appears in no public MONEY filter and no UI copy, because the
   product has no concept of a season (PLAN.md §19 Q5). `GET /api/games?season=`
   is the one exception and is a board narrowing, not a money slice; there is no
   `?season=` on `/api/bankroll`, `/api/bets` or `/api/leaderboard`, and
   `LeaderboardResponse` has no `season` field. Do not add any of them back.
   PLAN.md §4.4.
   8d. **Money is ACCOUNT-level: one balance per user, opened in the SIGNUP
   batch, never per league, per season or lazily.** Nothing on a read path
   creates a balance. `bets.bankroll_id` comes from `PlaceBetRequest.bankrollId`
   (default: the caller's `main`), and the guard that it is the caller's own is an
   `EXISTS` inside the placement INSERT — the pre-flight read exists only to
   produce a specific `404 BANKROLL_NOT_FOUND`. `MIXED_LEAGUE_PARLAY` /
   `MIXED_SEASON_PARLAY` are deprecated and never thrown. PLAN.md §4.4.
   8e. **A teaser's `bet_legs.line_tenths` is the TEASED line and
   `original_line_tenths` the book's**, which is what lets `gradeLeg` stay
   completely unaware teasers exist. Its per-leg `american_price` is a +100
   PLACEHOLDER, not a price: the bet is priced once, at the bet level, from
   `TEASER_PAYOUTS[tier][legCount]`. `gradeBet` therefore needs its `pricing`
   argument built from the BET ROW (`bet_type` / `teaser_points_tenths`) — the
   legs cannot tell you. PLAN.md §5.8.
   8f. **A game may hold ONE side pick (spread OR moneyline) and ONE total per
   bet — same-game parlays, PLAN.md §5.2c.** The rule is `legsConflict` /
   `sameGameConflict` in `validate.ts`, run by the slip and the server alike,
   and the schema backs it with `UNIQUE(bet_id, game_id, market, side)` plus the
   `bet_legs_bi_one_side_per_game` (0008) and `bet_legs_bi_middle_teaser_only`
   (0014) triggers. Pricing is the plain parlay
   product: there is no correlation model, and refusing spread+moneyline on one
   game IS the correlation guard. **The one exception is a teaser MIDDLE
   (PLAN.md §5.2d, 2026-11-25)**: a teaser — never a parlay or a straight — may
   hold BOTH sides of one spread or one total on a game (`isMiddlePair`, the
   `teaser` argument of `legsConflict` / `sameGameConflict`). It is two ordinary
   teaser legs, priced off the card and graded leg by leg; the pair is
   negatively correlated, so the card price needs no model. Never pass
   `teaser = true` for a bet that is not one. Because a game can repeat in `bet_legs`, the
   placement guards compare `COUNT(*) … IN (…)` against the DISTINCT game count
   bound after the ids, never against `leg_count`. MLB (M12) needs no change
   here: DraftKings' MLB same-game rule is the same one — run line OR moneyline,
   plus the total (PLAN.md §23.9).
   8g. **MLB (M12, PLAN.md §23; `'mlb'` is a `League` since M12a).** Five rules
   the code must keep. (0) MLB betting is OPEN (since M12b, 2026-09-24).
   Betting per league is gated by `LEAGUE_BETTING_OPEN` (`src/worker/bets.ts`),
   which stays as a one-line kill switch: set a league `false` and the board's
   `bettable` goes false (it ANDs the switch in) and `resolveLegSnapshots`
   refuses that league's legs with the EXISTING `409 GAME_NOT_BETTABLE`.
   (i) a shortened game settles through `src/shared/action.ts`'s `GameAction`
   — computed from the game's league, status and `period` and handed to
   `gradeLeg` beside the score — so `gradeLeg` stays league-unaware and the
   LINE still comes only from `bet_legs` (rule 7). A final under
   `MLB_OFFICIAL_INNINGS` (5) voids EVERY market, totals included (not an
   official game); under `MLB_REGULATION_INNINGS` (9) voids the run line and
   grades a total only if already decided. `GradableGame.action` is REQUIRED,
   so a call site that forgets it does not compile rather than paying; the
   leg's league comes from `bet_legs.league`. The whole table is live; only
   a final whose `period` is NULL is `undecidable` (pending, `stuck[]`).
   (ii) A postponed MLB game is voided by maintenance
   only on EVIDENCE — its own ET-date target fetched OK at least
   `MLB_POSTPONED_CONFIRM_MS` after that day ended and ESPN still saying
   postponed — never on "the day is over" alone, which voids rain-delayed games
   that finished (§23.7). `computeNextRunAt` caps such a target's next run at
   `postponedVoidConfirmAt` so the evidence exists before maintenance, and
   `canceled` is terminal in the ingest upsert (both (A) and (B), every league).
   (iii) No teaser leg may be MLB: `TEASABLE_LEAGUES`, enforced in `applyTease`
   with the existing `400 TEASER_INVALID`, before any statement is built. (iv) The secondary never sweeps MLB:
   `secondary.ts` loops `SECONDARY_LEAGUES`, never `LEAGUES`.
   8h. **Bust refills and badges (PLAN.md §4.5, migration 0011).** A refill
   is its own ledger kind, `deposit_refill`, written ONLY by `writeRefill`
   behind two routes — the admin's `POST /api/admin/users/:id/refill` (any
   amount) and the player's own `POST /api/bankroll/refill` (always
   `REFILL_DEFAULT_CENTS`, memo `SELF_REFILL_MEMO`, since 2026-10-28) — and
   only for a BUSTED account (`balance_cents < MIN_STAKE_CENTS` with no
   pending bet, i.e. equity at zero; `isBusted` in `src/shared/validate.ts`
   is the UI's copy of the rule — both are WHERE clauses inside the INSERT,
   `409 NOT_BUSTED` otherwise, which is also what a double click gets). Never
   book a refill as `admin_adjust`: an adjustment is a correction and counts
   as profit or loss; a refill joins "bought in" and is one bust badge. **The leaderboard
   ranks by `netCents = equity − deposited`**, not equity. A `bust_buyout`
   (`POST /api/bankroll/buyout`, `-BUST_BUYOUT_CENTS`) retires ONE refill by
   `ref_id`, so the UNIQUE makes each badge sellable once; its guard is
   `balance_cents > BUST_BUYOUT_CENTS`, strictly, inside the INSERT. **A
   buyout is the refill REPAID, never a loss**: `deposited` sums
   `deposit_initial + deposit_refill + bust_buyout`, so a buyout lowers
   equity and deposited together and `netCents` does not move (since
   2026-10-20). The history — every refill, and when its badge went — is
   `GET /api/users/:id/busts`, shown on `/players/:userId`.
   8i. **Scheduler hardening and basketball (M13, PLAN.md §24).** (0), (iii)
   and (iv) are IN THE CODE since M13a (2026-11-07), (i) and (ii) since M13b,
   (v) since M13c, kept by M13d, which opened basketball betting. (0) **A CPU kill is not an exception.** Each target's
   `ingest_targets.incomplete_attempts` is stamped immediately before THAT
   target's own fetch, never for the whole claim at once, so a kill blames only
   the target in flight. BOTH reschedule paths reset it. The ONE other sanctioned
   reset is the admin un-park in `bumpTargetForGame` (§9.3). A target with
   `incomplete_attempts > 0` runs alone, so a light target cannot be parked for
   a heavy neighbour's CPU, and one met later in the claim ends the packing. Never move the stamp after the fetch, and never add
   another reset, or a slate that kills its invocation pins the head of the
   queue and freezes every league again (§24.3–§24.4). (i)
   **Every refresh cadence is a whole number of `REFRESH_TICK_MS` ticks from the
   tick's NOMINAL instant** (`scheduledTime`), never `now + N minutes`: the
   alignment trap makes a live slate wait a whole extra tick (§24.7). A NEW
   date is stamped by `planTargets` 1 ms before a discovery tick, ONE per
   discovery tick from `nextDiscoveryTick(tick)` — never `now` while anything
   is live or due — so a rollover burst never starves live slates (F2). The
   write-budget retreat is `REFRESH_LIVE_TICKS`, nothing else (§24.13). (ii)
   **A big slate runs alone**: the per-run weight budget
   (`REFRESH_WEIGHT_BUDGET`), the `REFRESH_TARGETS_PER_RUN` count cap and
   "a blamed target ends the packing" are the only rules for sharing an
   invocation, and a never-succeeded target (`last_ok_at IS NULL`) counts as big. (iii) **Alerts never fail a job, and
   never post without a claim**: each GitHub call is permitted only by
   `meta.changes` on a guarded `alerts` UPDATE (rule 5), and `refresh-stale` is
   evaluated by settle and maintenance too, because a killed refresh cannot
   alert about itself (§24.6b). (iv) **`/api/health` stays DB-free and
   always 200** for the SPA; the monitor's endpoint is `/api/health/ingest`
   (§24.5). (v) **Basketball shares ONE settlement arm** (a final has full action, OT
   included — EXCEPT a final short of regulation, NBA period < 4 or college
   < 2, which is `undecidable` and waits in `stuck[]` for an admin, who voids it
   in-app with "Void game…" — `POST /api/admin/games/:id/void`, one guarded
   UPDATE to `canceled` with `updated_at = now` so `RESET_DEFERRED_SQL`
   re-selects the parked bets; it never touches money, §24.11), has no teasers and no secondary sweeps (`TEASABLE_LEAGUES` /
   `SECONDARY_LEAGUES` stay football-only), and reuses MLB's next-day postponed
   void (§24.11) — `NEXT_DAY_VOID_LEAGUES` in `maintenance.ts` is the SQL's
   restatement of `postponedVoidConfirmAt`, and a spec holds the two equal.
   The per-conference split of `ncaab` is a dormant SWITCH
   (`NCAAB_TARGET_SHAPE = 'full'` in `ingest.ts`), flipped only on a parked
   D-I target or an `exceededCpu` (§24.8). A pulled ("OFF") market is COUNTED
   (`stats.offTheBoard`), never a warning (§24.10). `MAX_ABS_LINE_TENTHS` is
   ±400 points: a basketball total is 140–240.
   8j. **A game's home/away orientation is fixed at first sight (PLAN.md §8.5,
   2026-11-08).** `games.home_team_id` / `away_team_id` (and the abbrs) are
   INSERT-only, and `game_lines`'s home/away columns, every `bet_legs.side` and
   `gradeLeg` are all written and read in the ROW's orientation. ESPN swaps
   `homeAway` on some neutral-site events between discovery and game day, so
   `upsertSlate` reads the stored ids and `orientSlate`
   (`src/shared/orientation.ts`) swaps such a payload — scores, names, logos,
   ranks, conferences AND its line's spread/moneyline sides — onto the stored
   row before any statement is built. Never "fix" this by updating the identity
   columns: that re-grades every leg on the game against the other team. The
   ONE exception is a PLACEHOLDER team (2026-12-28): ESPN lists a bracket game
   (the CFP) as "TBD", team id `-1` / `-2`, and names the real team later. A
   placeholder id names nobody, so it matches any team in `orientationOf` (the
   known team still anchors the orientation) and `TEAM_RESOLVE_SQL` fills in
   that side's id and abbr once — guarded in its `WHERE` by
   `<side>_team_id LIKE '-%'`, so it can never move a real team. A swap
   is counted in `stats.sidesReoriented` (plus one `[ingest]` log line), never
   a parser warning. The secondary matcher applies the same idea the other way
   (PLAN.md §21.7 pass 3, 2026-11-09): a NEUTRAL-SITE game the Odds API lists
   the other way round is matched and its sides are exchanged onto the row's
   (`swapOddsApiSides`, named under `reoriented`); at a real venue the swap is
   still refused (`swapped`).

   8k. **Alternate spreads are SYNTHETIC and stay within 5 points of the book
   (PLAN.md §5.2e, 2026-11-29).** A spread leg may name `altLineTenths`; the
   SERVER prices it with `altSpreadPrice` (`src/shared/alt-lines.ts`) from the
   book's current spread, and the client's copy of that function only draws
   the picker — rule 8 is unchanged, and `expected` on such a leg is the
   alternate line and price. A PICK'EM rung pays exactly the book's current
   moneyline (`isMoneylineRung`; in basketball ±0.5 too, 2026-12-21), which
   also bounds the rungs either side of it; with no usable moneyline the
   ladder is the model's alone. The leg is stored as an ordinary leg with a moved line:
   `line_tenths` the alternate, `original_line_tenths` the book's,
   `american_price` REAL (never the teaser placeholder), so grading and
   settlement need nothing. `original_line_tenths IS NOT NULL` means "teased"
   only on a teaser. Football and basketball only (`ALT_SPREAD_LEAGUES`),
   never a total, never in a teaser (validation refuses it, `applyTease` backs
   it), and rule 8f still decides what it may share a bet with. The two model
   tables are GENERATED by `scripts/alt-spread-model.mjs` — never hand-edit
   them, and never widen `ALT_SPREAD_MAX_SHIFT_TENTHS` without the owner: the
   model is anchored to one real number and is only trusted near it. It must
   stay free: no API call, no D1 write, no cron. Sourcing: `docs/alt-spreads.md`.

9. `migrations/0001_init.sql` is **FROZEN**. It was applied to the remote D1 on
   2026-09-14 and D1 recorded it in `d1_migrations`; re-running migrations will
   never replay it. **Every schema change is a new numbered
   `migrations/000N_*.sql`** — never an edit to `0001`, not even "just a column
   default", because the live database will not pick it up and the file stops
   describing production. Comment-only edits to `0001` are fine (they change no
   DDL). The pre-deploy window in which the M5b contract change was folded into
   `0001` is closed and is history, not precedent. PLAN.md §16.1.
   - `0002_users_deleted_at.sql` is the first of those new files;
     `0003_bug_reports.sql` (the `bug_reports` table) the second,
     `0004_games_conference.sql` adds `games.home/away_conference_id`,
     `0005_bets_teaser_tiers.sql` REBUILDS `bets`/`bet_legs`/`ledger` children-first
     to widen the teaser-tier CHECK (the only way on D1; proof in §16.2),
     and `0006_bug_reports_diagnostics.sql` adds `bug_reports.diagnostics`;
     `0007_secondary_odds.sql` adds the per-market `game_lines.*_book` columns,
     `games.secondary_tried_at` and the single-row `secondary_budget` table for
     the secondary odds provider (PLAN.md §21.3).
     `0008_bet_legs_same_game.sql` REBUILDS `bet_legs` alone (a leaf table)
     to replace `UNIQUE(bet_id, game_id)` with `UNIQUE(bet_id, game_id, market)`
     and add the `bet_legs_bi_one_side_per_game` trigger — same-game parlays,
     rule 8f and PLAN.md §5.2c.
     `0014_bet_legs_teaser_middle.sql` (2026-11-25) REBUILDS `bet_legs` alone
     again, 0008's pattern from 0013's DDL: the UNIQUE becomes
     `(bet_id, game_id, market, side)` and `bet_legs_bi_middle_teaser_only`
     is added — teaser middles, rule 8f and PLAN.md §5.2d. Every spec that
     re-runs an older rebuild composes FORWARD through 0014.
     `0015_read_budget_indexes.sql` (2026-12-31) is three `CREATE INDEX` for
     the D1 READ budget (PLAN.md §8.6b): `idx_job_runs_running`,
     `idx_job_runs_started`, `idx_bet_legs_ungraded`. No rebuild. **Any later
     rebuild of `bet_legs` must recreate `idx_bet_legs_ungraded`** (a dropped
     table takes its indexes along), so those specs also re-run that one
     statement of 0015. New SQL on a cron gets an `EXPLAIN QUERY PLAN` first:
     D1 bills rows SCANNED, and the 5M/day allowance is account-wide.
     `0016_bet_legs_retired_at.sql` (2026-12-31) adds `bet_legs.retired_at`
     (plain `ADD COLUMN`, no rebuild, no backfill) and recreates
     `idx_bet_legs_ungraded` as `WHERE result IS NULL AND retired_at IS NULL`.
     The daily maintenance job's `retireDeadLegs` stamps the legs that will
     never be graded (a cancelled bet's; a settled bet's on a game `canceled`
     before the follow-up's 14-day window) so the leg follow-up stops reading
     them every settle run. `retired_at` is a READ-BUDGET MARKER ONLY: never
     put it in a response, a grade or a statistic, and never write `result`
     for a retired leg. **A later rebuild of `bet_legs` must carry
     `retired_at` across and recreate the index with THAT predicate**, so the
     rebuild specs now compose forward through all of 0016.
     `0009_mlb_league.sql` (M12a, written from PLAN.md §23.3 verbatim, in the
     same PR as the code that writes `'mlb'` rows) is a children-first rebuild
     of `games`, `game_lines`, `bets`, `bet_legs`, `ledger` and
     `ingest_targets` to widen four league CHECKs, ledger triggers recreated
     AFTER the copy. The M12 plan PR shipped no migration, for the reason
     below.
     `0010_parlay_25_legs.sql` rebuilds `bets`/`bet_legs`/`ledger` the same
     children-first way to widen `bets.leg_count` to 1–25 (`MAX_PARLAY_LEGS`,
     DraftKings' limit) and add `CHECK (bet_type <> 'teaser' OR leg_count <= 10)`
     — a teaser stops at `MAX_TEASER_LEGS`, the card's width. PLAN.md §16.2.
     `0011_ledger_refill_buyout.sql` rebuilds `ledger` ALONE (a leaf, 0008's
     pattern) to admit kinds `deposit_refill` and `bust_buyout` — bust
     refills and badge buyouts, rule 8h and PLAN.md §4.5.
     `0012_ingest_guard.sql` (M13a, 2026-11-07, §24.4 verbatim) is four plain
     `ADD COLUMN`s on `ingest_targets` (`attempt_started_at`,
     `incomplete_attempts`, `last_ok_at`, `conference_id`) plus the `alerts`
     table, no rebuild (§24.4/§24.6b). Because 0009 rebuilds `ingest_targets`
     from its own text, `migration-0009.spec.ts` re-adds 0012's columns after
     re-running 0009 (composing forward).
     `0013_basketball_leagues.sql` (M13c, 2026-11-07, §24.9) is 0009's
     six-table children-first rebuild admitting `'ncaab'` and `'nba'`, each
     table recreated from its LAST definer (0009 for `games` / `game_lines`,
     0010 for `bets` / `bet_legs`, 0011 for `ledger`, 0009 plus 0012's four
     columns for `ingest_targets`) — `tests/unit/migration-0013-ddl.spec.ts`
     diffs each against it. Its apply is GATED: the estimate
     `7·games + 3·lines + 6·bets + 7·legs + 7·ledger + 4·targets` (per-row
     costs measured by `migration-0013.spec.ts`) must be under 60,000 rows,
     applied on a Tuesday or Wednesday; above it, stop and ask the owner
     (docs/OPERATIONS.md). Every spec that re-runs an older rebuild composes
     FORWARD through 0013, putting 0012's columns back before it.
     `0007_secondary_odds.sql` shipped with M9b and is frozen like the rest;
     PLAN.md §21.3 carries the same text as its specification. The plan PR that
     added §21 and §22 deliberately shipped NO migration: the Deploy
     workflow applies whatever is under `migrations/` on merge, so a file landing
     ahead of the code that reads it is a production schema change nobody tested.
     PLAN.md §15, §16.2 and §21.3.
   - A new migration is a deploy step. The Deploy workflow
     (`.github/workflows/deploy.yml`) applies pending migrations automatically on
     every merge to `main`, before it deploys. For a MANUAL deploy the order is
     yours to get right: **`npm run db:migrate:remote` FIRST, then
     `npm run deploy`** — code that names a column the remote database does not
     have 500s every request that touches it. Add the new file to the table in
     docs/OPERATIONS.md either way.
   - `readD1Migrations('./migrations')` in `vitest.workers.config.ts` hands the
     worker pool EVERY file in order, so tests already run against the composed
     schema; a `schema.spec.ts` assertion for the new column is the cheap proof
     that it composes on top of 0001.
   - **Deleting a user is a SOFT delete and there is no other kind.**
     `bankrolls.user_id` / `ledger.bankroll_id` are `ON DELETE RESTRICT` and
     `ledger_bd_block` refuses `DELETE FROM ledger`, so a hard delete cannot be
     written without destroying money history. `users.deleted_at` + a rename is the
     delete. The tombstone username is `deleted_<hex>`, and `validateUsername`
     rejects that prefix at signup so nobody can squat one. PLAN.md §10.5.
10. Never commit `.dev.vars`. The only secrets are `INVITE_CODE`, `IP_HASH_SALT`,
    `GITHUB_TOKEN` (a fine-grained PAT with Issues: read+write on this ONE
    repo, for the in-app bug report form AND, since M13a, the in-app alerts
    (PLAN.md §24.6b) — optional; both features are off without it, and the
    alerts @mention the `ALERT_MENTION_LOGIN` var, which is not a secret) and `ODDS_API_KEY` (The Odds API free tier, for the SECONDARY odds
    provider, PLAN.md §21; also optional, and without it the board is
    primary-only and `job_runs.stats.secondary.enabled` is `false`). Never call
    the API outside `src/worker/secondary.ts`'s sweep, and never bypass its
    credit claim: the free tier is 500 credits a month and the claim is the
    only thing between a bug and an empty month.
    There is no ESPN key.
    `ODDS_API_KEY` is spent money in a literal sense: 500 credits a calendar
    month, 3 per league sweep, guarded by `ODDS_API_CREDIT_RESERVE`. Never add a
    code path that calls the API outside `sweepSecondary`, and never bypass the
    credit claim — the guard is a `WHERE` clause inside an `UPDATE`, and
    `meta.changes` is the only permission to make the request. PLAN.md §21.5.
    MLB is never swept (`SECONDARY_LEAGUES`, rule 8g, PLAN.md §23.10): a daily
    sport cannot be funded from 500 credits.
11. **Docs are part of the change.** Any PR that changes behaviour updates
    `PLAN.md` / `CLAUDE.md` / `README.md` / `docs/OPERATIONS.md` **in the same
    PR** — not in a follow-up,
    because a follow-up is a promise and this file is supposed to be the thing
    you can trust without reading the code. `npm test` runs
    `tests/unit/docs.spec.ts`, which FAILS when the docs disagree with the code
    on the mechanical facts below:
    - every `ERROR_CODES` entry appears in PLAN §11, and every code named in §11
      exists in the enum;
    - `MAX_PAYOUT_CENTS`, `MIN_STAKE_CENTS`, `INITIAL_BANKROLL_CENTS`,
      `MAX_SETTLE_ATTEMPTS`, `LINE_STALE_MS`, `BET_CUTOFF_BUFFER_MS` and
      `SESSION_TTL_MS` match PLAN §3.1's constants-of-record table;
    - PLAN §5.8's teaser card equals `TEASER_PAYOUTS` **cell for cell**;
    - `VOID_AFTER_MS`, `MAX_PARLAY_LEGS`, `MIN_TEASER_LEGS`,
      `MAX_TEASER_LEGS` and `TEASER_POINTS_TENTHS` match that table too, as do the `wrangler.jsonc`
      vars `REFRESH_TARGETS_PER_RUN` and `SETTLE_CHUNK` against PLAN §9.1;
    - every cron expression in `wrangler.jsonc` appears in PLAN §9.1 **and** in
      `docs/OPERATIONS.md`;
    - `wrangler.jsonc`'s `compatibility_date` is the date PLAN §15 says is
      current, and is not newer than the workerd `@cloudflare/vitest-plugin`
      bundles per `package-lock.json`;
    - every route literal in `src/worker/routes/*.ts` — every file in that
      directory, listed at test time, never a hard-coded list — at its mounted
      prefix, appears in PLAN §11;
    - every table AND every `CREATE TRIGGER` in `migrations/0001_init.sql` is
      named in PLAN §3 / §4;
    - the live URL is byte-identical in README, `docs/OPERATIONS.md`, CLAUDE.md and PLAN §15;
    - CLAUDE.md rule 9, the PR template, PLAN §16.1 and the `0001_init.sql`
      header all say `0001` is FROZEN and that changes are new numbered
      migrations;
    - the pre-PR gate command above is exactly what `package.json` runs;
    - the stale phrases `per-league bankroll`, `season rollover`,
      `ensureBankroll prelude`, `MIXED_LEAGUE_PARLAY is thrown`,
      `editable until` and `edit 0001 in place` appear nowhere in
      PLAN/CLAUDE/README/OPERATIONS except inside an explicit history or
      "superseded" note.
      The guard is deliberately mechanical. It cannot tell you the prose is
      _wrong_, only that a number, a code, a route or a table no longer exists —
      which is the drift that actually happens. Judgement is still the reviewer's
      job; see `.github/pull_request_template.md`.
12. **Install scripts are allowlisted, and the allowlist is STRICT.**
    `package.json`'s `allowScripts` names the dependencies that may run a
    `preinstall` / `install` / `postinstall` script — today `esbuild`,
    `workerd` and `fsevents`, the three native-binary fetchers, by NAME so a
    Dependabot bump does not strand a pinned entry. `.npmrc` sets
    `strict-allow-scripts=true`, so an `npm ci` that meets a script-bearing
    package outside that list FAILS with `ESTRICTALLOWSCRIPTS` rather than
    printing the advisory warning npm 11 otherwise prints and nobody reads.
    That is the point: a new package that wants to run code at install time
    is the classic supply-chain vector, and it should cost a human a look.
    When CI (or your own install) fails that way, READ the package's install
    script, then `npm approve-scripts --no-allow-scripts-pin <pkg>` in the
    same PR. Never `--dangerously-allow-all-scripts`, and never delete
    `.npmrc` to get green.

---

## Platform constraints you will trip over

| Constraint                          | Value                                                                                            | Why you care                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Worker CPU per invocation (free)    | **10 ms** documented; **30–34 ms MEASURED** on refresh runs that finished `ok` (S1, 2026-11-07)  | Enforcement has leeway of UNKNOWN size, so do not design to a number: a kill must be survivable (M13a's guard, PLAN.md §24.4) and visible (`/api/health/ingest`, alerts). Still why there is no server-side heavy PBKDF2 (the split KDF, PLAN.md §10).                                                                                     |
| `crypto.subtle` PBKDF2 iterations   | Cloudflare documents a 100,000 cap; local workerd 1.20260911 did NOT enforce it (measured in M3) | Design does not depend on it: the 10 ms CPU budget is why the heavy KDF runs in the browser. Server KDF is 1,000. Worker tests still use precomputed `dk` vectors.                                                                                                                                                                         |
| D1 statements per invocation        | 50 (docs) / 1000 (2026 changelog)                                                                | `MAX_BATCH_STATEMENTS = 40` is the size of ONE `batch()`, not a per-invocation total. Chunk settlement at 20 bets. **Ingest is the deliberate exception**: ~172 statements (2 per game + 1 per line) across ~5 batches. See Spike S2.                                                                                                      |
| D1 bound params per statement       | 100                                                                                              | A 25-leg parlay inserts legs as 25 separate statements, not one.                                                                                                                                                                                                                                                                           |
| D1 rows written per day (free)      | 100,000, **hard-enforced since 2026-09-01**                                                      | Past the cap D1 **errors**, which blocks bet placement and settlement. **Measured** ≈ 5.1k/day on a CFB Saturday before M13b and ≈ 8k for the CFB soak at the 3-minute tick (PLAN §24.13), with the §8.5 levers (L1 + the A/B split + L2 + L3); 33k for the `games` stream alone without the A/B split. Treat write budget as correctness. |
| D1 `INTEGER` column                 | i64; larger values silently become `REAL`                                                        | Never store a parlay rational.                                                                                                                                                                                                                                                                                                             |
| External subrequests per invocation | 50                                                                                               | We make ≤ 5 ESPN calls per cron run (`REFRESH_TARGETS_PER_RUN`).                                                                                                                                                                                                                                                                           |
| Cron triggers                       | min interval 1 min; docs say 5/account or 3/Worker                                               | We use exactly 3. Don't add a fourth without re-checking.                                                                                                                                                                                                                                                                                  |

D1 `batch()` is atomic: sequential execution, full rollback if any statement
errors. That is the ONLY transaction you get.

---

## Layout

```
src/shared/   pure domain: types, odds, grading, espn parser, validation, time,
              lines (the per-market merge), odds-api (the secondary's parser),
              action (which markets of a final game have action — MLB's
              shortened-game rule, PLAN.md §23.6), orientation (mapping an
              ESPN payload whose home/away is swapped onto the stored row,
              rule 8j), alt-lines (the synthetic alternate-spread ladder and
              its generated model tables, rule 8k)
src/worker/   Hono API + cron jobs + D1 access; secondary.ts owns the Odds API
              sweep and its credit budget, and never edits ingest.ts's SQL;
              alerts.ts owns the GitHub-issue alerts (PLAN.md §24.6b) and
              reaches GitHub only through bugs.ts's client
src/worker/routes/  one file per API area; index.ts holds the route table.
              users.ts is GET /api/users/:id/bets — another player's bets,
              read-only (players.ts forces cancellable:false), visible under
              the leaderboard's own predicate (PLAN.md §11.8)
src/web/      React SPA: pages/, components/, state/ (contexts + pure reducers),
              hooks/ (useResource, usePages, useFocusTrap, useNow), lib/ (pure,
              DOM-free helpers), api/ (client, kdf, error copy)
public/       static files vite copies into dist/client as-is: the third bust
              badge's photo (bust-3.png, PLAN.md §4.5), the site icon
              (favicon.svg is the source; the PNG/ICO copies are generated by
              `npm run icons`), site.webmanifest, and the link-preview
              card og-image.png (`npm run og-image`, README §Share image;
              tests/unit/social-card.spec.ts pins it and its tags)
migrations/   D1 schema. 0001 is FROZEN (applied to the remote D1 2026-09-14);
              every change is a new numbered 000N_*.sql (rule 9) — 0002 adds
              users.deleted_at, 0003 adds bug_reports, 0004 adds
              games.home/away_conference_id, 0005 rebuilds bets for 3–14-pt teasers,
              0006 adds bug_reports.diagnostics, 0007 adds the secondary
              provider's per-market book columns, games.secondary_tried_at and
              the secondary_budget row (PLAN.md §21.3), 0008 rebuilds bet_legs
              for same-game parlays (PLAN.md §5.2c), 0009 rebuilds six tables
              to admit league 'mlb' (PLAN.md §23.3), 0010 rebuilds bets for
              25-leg parlays (teasers stay at 10; PLAN.md §16.2), 0011 rebuilds
              ledger alone for the deposit_refill / bust_buyout kinds (PLAN.md §4.5),
              0012 adds the poison-guard columns to ingest_targets and the
              alerts table (PLAN.md §24.4/§24.6b), 0013 rebuilds six tables
              to admit leagues 'ncaab' and 'nba' (PLAN.md §24.9), 0014
              rebuilds bet_legs for teaser middles (PLAN.md §5.2d)
tests/unit/   node-env tests for src/shared + docs.spec.ts (the docs-drift guard);
              fixtures.ts reads docs/samples via fs
tests/worker/ @cloudflare/vitest-plugin tests with a real D1; fixtures.ts SYNTHESISES
              small slates (workerd has no fs, and the tsconfig project boundary
              does not span tests/unit)
tests/web/    node-env tests for src/web's PURE logic — slip reducer, payout
              preview, grouping, paging, edit re-pricing. No jsdom: the modules
              under test are deliberately DOM-free
docs/samples/ captured payloads, read only by the unit project and deliberately
              committed (PLAN.md §19 Q8) so parsers are tested against the real
              thing: two ESPN week scoreboards (NFL 16 events, CFB 86), two Odds
              API slates (NFL 32, NCAAF 75), and two ESPN captures MERGED over
              the same ET dates as those slates (PLAN.md §21.7's match counts),
              plus two MLB days read by M12a's parser tests (PLAN.md §23.2):
              espn-mlb-scoreboard-2026-09-24.json (12 events, 9 with DraftKings
              odds, 3 live) and -2026-09-22.json (16: finals incl. Final/12, a
              postponement, a makeup under a new id), and three basketball
              captures read by M13c's (PLAN.md §24.10):
              espn-ncaab-scoreboard-2026-11-07.json (61 D-I events, 48 priced,
              one "OFF" moneyline, every conferenceId) and
              espn-nba-scoreboard-2026-11-07.json / -2026-11-08.json (7 events,
              6 priced, each — the second is "lines a day ahead")
docs/         teaser-odds.md — the sourcing behind TEASER_PAYOUTS;
              alt-spreads.md — the model and sources behind ALT_SPREAD_MODEL
scripts/      fixture server, admin password tool, ledger reconcile, branch
              protection, icon rasteriser, the link-preview card renderer
              (og-image.mjs + og-image/index.html), teaser card generator, the
              alternate-spread model generator (alt-spread-model.mjs), and the
              one-shot ESPN range capture behind the same-date samples
.npmrc        strict-allow-scripts=true — rule 12; the allowlist itself is package.json
              allowScripts (esbuild, workerd, fsevents, by name)
.github/      ci.yml (gate + gitleaks), deploy.yml, dependabot.yml (weekly grouped
              bumps; every one still gets CI + adversarial review), PR template
```

**Local dev gotcha**: `wrangler.jsonc` defaults `ESPN_BASE_URL` to real ESPN.
`.dev.vars` (copied from `.dev.vars.example`) overrides it to the local fixture
server. Without that file, `npm run dev` talks to production ESPN.

## Merge-conflict etiquette (multi-agent work)

- `src/shared/{types,api-types,errors,constants}.ts` are frozen after M2d;
  changes go through one PR owned by that track. **M5b was that PR** — the
  account-balance / cross-league / teaser contract change. What it added, and why
  no error code was removed or repurposed, is PLAN.md §16.1.
- `src/worker/index.ts` route table: add exactly one `app.route(...)` line.
- `src/worker/env.ts`: additive only.
- `src/worker/middleware.ts`, `db.ts` and `routes/admin.ts` are each touched by
  more than one milestone. M1 (or M4, for admin) lands every export stubbed;
  later milestones fill **only their own functions** and make no structural
  edits. See PLAN.md §16 for the per-file ownership table.
- `package.json` dependencies: raise it, don't add unilaterally.

## Operating the deployed app

Live: **https://spicybetting.wardcrazy01894.workers.dev**. The full runbook —
deploy, secrets, the schema-change policy, the ESPN User-Agent probe, the weekly
checks — is `docs/OPERATIONS.md`; this is the short version.

```bash
wrangler d1 migrations apply spicybetting --remote
wrangler secret put INVITE_CODE
wrangler secret put IP_HASH_SALT
wrangler secret put GITHUB_TOKEN   # turns on in-app bug reports (PLAN.md §11.7)
wrangler secret put ODDS_API_KEY   # turns on the secondary odds provider (PLAN.md §21)
wrangler tail                      # live logs
npm run db:reconcile -- --remote   # assert SUM(ledger) === balance for every bankroll
```

Jobs can be kicked manually as an admin: `POST /api/admin/jobs/{refresh|settle|maintenance}`,
and one game's slate with `POST /api/admin/games/:id/refresh` (the Refresh button admins see on
each game card).
A game an admin decides was abandoned is canceled with `POST /api/admin/games/:id/void` (the
"Void game…" button beside Refresh on a SHORT basketball final's card — the `undecidable` case,
never offered for MLB, whose NULL-period final wants its period corrected instead — and beside
each game under a SETTLE run's `stuckGames` on the Jobs tab; the route also accepts a scheduled,
live, postponed or ordinary final game, which the buttons do not invite); the next settle run
voids its legs. A void cannot be undone — `canceled` is terminal in ingest.
`GET /api/admin/jobs` shows the last 50 runs with stats, parser warnings and
auto-void decisions — check it first when something looks wrong. A refresh run's
`coverage[]` / `lineGaps` count, per target, the upcoming games whose DraftKings
line is missing a market or absent (PLAN.md §8.3); a market the book has pulled
shows as `off the board`, not as a parser failure, and a full pull NULLs the
stored row so the game stops being bettable on that refresh.
`GET /api/admin/invite` (the "Invite a friend" box on the Users tab of `/admin`)
hands the admin the join link `/login?invite=<code>`, which opens signup with the
invite code prefilled; the server validates it like a typed one (PLAN.md §10.5).
`GET /api/admin/bugs` (and the Bug reports section of `/admin`) lists what users
filed through "Report a bug", including reports GitHub refused, each with the
browser's diagnostics log. `wrangler tail` shows one `[api]` line per failed or
slow request and one `[client-error]` line per browser crash — the "Logs"
section of `docs/OPERATIONS.md` is the key to the prefixes.
Since M13a, `GET /api/health/ingest` answers 503 with its `reasons[]` when
refresh is stale, a target is PARKED, or every fetched target errors (the
external uptime monitor polls it), and failures arrive as `[alert]` GitHub
issues labelled `ops-alert` that @mention `ALERT_MENTION_LOGIN` (PLAN.md §24.5,
§24.6b; OPERATIONS "Parked target" and "Alerts").

## Git identity

Commits and `gh` calls made by Claude run as `wardcrazy01894` via environment
variables (see the global CLAUDE.md). Don't set `git config user.*` in this repo.
Push remote should be `git@github-wardcrazy:wardcrazy01894/SpicyBettingSimulator.git`.
