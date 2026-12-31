# SpicyBettingSimulator — Implementation Plan

Fake-money sports-betting simulator for a small group of friends. Real lines, real
odds, real payouts, **zero real money**. NFL + FBS college football. Every user gets
a fresh fake $1,000 per `(league, season)`.

- **Repo**: `wardcrazy01894/SpicyBettingSimulator`
- **Stack**: one Cloudflare Worker (Hono API + Cron Triggers + static assets) + D1 (SQLite) + React/TS/Vite SPA
- **Cost target**: $0/month — Workers Free + D1 Free
- **Data**: ESPN keyless "site" scoreboard API (DraftKings lines), behind a provider adapter
- **Status of this document**: architecture + milestones. Stubs exist; no business logic is implemented.

---

## 0. Table of contents

1. [Platform constraints that shape everything](#1-platform-constraints-that-shape-everything)
2. [Architecture overview](#2-architecture-overview)
3. [Data model](#3-data-model)
4. [Money, ledger and invariants](#4-money-ledger-and-invariants)
5. [Odds math spec](#5-odds-math-spec)
6. [Bet lifecycle state machine](#6-bet-lifecycle-state-machine)
7. [Grading + settlement algorithm](#7-grading--settlement-algorithm)
8. [ESPN ingestion design](#8-espn-ingestion-design)
9. [Cron, leases and crash recovery](#9-cron-leases-and-crash-recovery)
10. [Auth design](#10-auth-design)
11. [API surface](#11-api-surface)
12. [Frontend design](#12-frontend-design)
13. [Testing strategy](#13-testing-strategy)
14. [Adversarial review: known failure modes and how we handle them](#14-adversarial-review-known-failure-modes-and-how-we-handle-them)
15. [Milestones](#15-milestones)
16. [Parallel-execution map](#16-parallel-execution-map)
17. [Risks and mitigations](#17-risks-and-mitigations)
18. [Spikes](#18-spikes)
19. [Decisions (answered 2026-09-14)](#19-decisions-answered-2026-09-14)
20. [Out of scope for v1](#20-out-of-scope-for-v1)
21. [Secondary odds provider (The Odds API)](#21-secondary-odds-provider-the-odds-api)
22. [Board window ends on Monday](#22-board-window-ends-on-monday)
23. [MLB — a third league (M12)](#23-mlb--a-third-league-m12)
24. [Basketball — college and NBA — after hardening the scheduler (M13)](#24-basketball--college-and-nba--after-hardening-the-scheduler-m13)

---

## 1. Platform constraints that shape everything

Verified against Cloudflare docs on 2026-09-12. These are not trivia — three of them
drive real architectural decisions.

| Limit                                        | Free plan value                                                                                                           | Consequence for us                                                                                                                                                                                                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker CPU time / invocation                 | **10 ms** (HTTP _and_ Cron)                                                                                               | **The single hardest constraint.** No server-side 100k-iteration PBKDF2. No parsing a full CFB week payload in one invocation. See §10 and §8.                                                                                                                                                 |
| Wall-clock duration                          | unlimited for HTTP while client connected; 15 min for cron                                                                | I/O waits are free; only CPU counts.                                                                                                                                                                                                                                                           |
| External subrequests / invocation            | 50                                                                                                                        | We make ≤ 2 ESPN calls per cron run. Non-issue.                                                                                                                                                                                                                                                |
| Subrequests to CF services (D1) / invocation | 1000 (raised 2026-02-11); the D1 docs page still says **50**                                                              | **We budget ≤ 40 D1 statements per invocation** and treat the 50 figure as binding until Spike S2 measures it. `batch()` is the tool.                                                                                                                                                          |
| D1 rows read                                 | 5,000,000 / day                                                                                                           | Shared by every database on the account; scans count. Budget: §8.6b.                                                                                                                                                                                                                           |
| D1 rows written                              | 100,000 / day                                                                                                             | **Hard-enforced since 2026-09-01**: past the cap D1 returns errors, which blocks bet placement and settlement — not just the board. Budget + the three levers that keep us under it: §8.6.                                                                                                     |
| D1 storage                                   | 500 MB                                                                                                                    | ~1 season of both leagues ≈ a few MB.                                                                                                                                                                                                                                                          |
| D1 bound params / statement                  | 100                                                                                                                       | 25-leg parlay insert must stay under this — it does (41).                                                                                                                                                                                                                                      |
| D1 statement length                          | 100 KB                                                                                                                    | Fine.                                                                                                                                                                                                                                                                                          |
| D1 row size                                  | 2 MB                                                                                                                      | Fine.                                                                                                                                                                                                                                                                                          |
| Worker requests                              | 100,000 / day                                                                                                             | Static asset requests **do not** invoke the Worker when `run_worker_first` is an allow-list (see §2.3), so page loads are free.                                                                                                                                                                |
| Cron triggers                                | included; minimum interval 1 min. Docs are inconsistent on the cap (5 per account vs 3 per Worker)                        | We use exactly **3**, which satisfies the stricter reading. Do not add a fourth without re-checking.                                                                                                                                                                                           |
| `crypto.subtle` PBKDF2 iterations            | Cloudflare documents a 100,000 cap; **local workerd 1.20260911 did not enforce it** (M3 measured 210k succeeding in-pool) | The design does not rely on the cap either way: §10.1's 10 ms CPU budget is the reason the heavy KDF runs in the browser. Our server KDF is 1,000 iterations. Worker-project tests still use precomputed `dk` vectors (a 210k derivation in-pool is slow, and production may enforce the cap). |

**D1 has no interactive transactions.** `db.batch([...])` is the only atomicity
primitive: statements execute sequentially, and if any statement errors the whole
sequence is rolled back. Everything that must be atomic is expressed as exactly one
`batch()`, using conditional `WHERE` guards and DB-level `CHECK`/`UNIQUE`
constraints instead of read-modify-write.

---

## 2. Architecture overview

### 2.1 One Worker, three entry points

```
                     ┌──────────────────────────────────────────┐
 browser ──────────► │ Cloudflare Worker (single script)        │
                     │                                          │
   GET /  /bets  ... │  assets binding (SPA, index.html fallback)│  ← never runs JS
   /api/*            │  fetch()  → Hono router                  │
   cron              │  scheduled() → jobs: refresh/settle/maint │
                     └────────────┬────────────┬────────────────┘
                                  │            │
                                  ▼            ▼
                            ┌──────────┐   ┌──────────────────┐
                            │ D1 (DB)  │   │ ESPN site API    │
                            └──────────┘   │ (ScoreProvider / │
                                           │  OddsProvider)   │
                                           └──────────────────┘
```

### 2.2 Layering (strict, enforced by tsconfig project references)

| Layer       | Directory     | May import                    | Platform globals                                                                |
| ----------- | ------------- | ----------------------------- | ------------------------------------------------------------------------------- |
| Pure domain | `src/shared/` | nothing but itself            | **none** (no `fetch`, no `Request`, no DOM). Compiles under `lib: ES2023` only. |
| Worker      | `src/worker/` | `src/shared`, Workers runtime | Workers                                                                         |
| Web         | `src/web/`    | `src/shared`, DOM             | DOM                                                                             |

`src/shared` holds everything that a reviewer will want unit tests for: odds math,
grading, parlay pricing, validation, the ESPN payload → domain mapper, and the
API request/response type contracts. It is platform-free by construction, which is
also what makes `tsc -b` project references clean.

### 2.3 Static assets vs `/api/*`

`wrangler.jsonc`:

```jsonc
"assets": {
  "directory": "./dist/client",
  "binding": "ASSETS",
  "not_found_handling": "single-page-application",
  "run_worker_first": ["/api/*"]
}
```

- `run_worker_first` as an **array** means: only those paths reach the Worker.
  `/api/whatever` is guaranteed to hit Hono (so an unknown API path returns our JSON
  404, not `index.html`).
- Everything else is served by the assets router; unmatched paths fall back to
  `index.html`, which is what an SPA deep-link like `/leaderboard` needs.
- Because non-`/api` requests never invoke the Worker, page loads cost **zero**
  Worker requests. That is why the 100k/day request budget is a non-issue.

### 2.4 Provider adapter

`src/worker/providers.ts` defines `ScoreProvider` and `OddsProvider`. `EspnProvider`
implements both from one scoreboard response (ESPN returns scores and odds in the
same payload), and is the PRIMARY feed for both scores and lines. The interface
exists so that `ingest.ts` never mentions ESPN directly.

**A SECOND provider now exists** (§21): `TheOddsApiProvider`, in
`src/worker/odds-api.ts`, fills markets the primary is missing. It deliberately
does NOT implement `OddsProvider`, and the reason is worth stating so nobody
"fixes" it: `OddsProvider.fetchLines(league, target: SlateTarget)` is keyed by an
ET calendar DATE and returns `GameLines[]` keyed by OUR game id. The Odds API is
keyed by league and a time RANGE — one call covers a whole league — and its
events carry the API's own ids, so turning a response into `GameLines` requires
reading the `games` table, which an HTTP adapter must not do. It therefore
declares its own smaller `SecondaryOddsProvider` interface (one league, one call,
parsed events plus credit headers) and the match-to-`games` step is a separate
pure function, `matchOddsApiEvents` in `src/shared/odds-api.ts`. `providers.ts`
keeps meaning "providers of a SLATE".

Key adapter contract: `fetchSlate(league, target) → ProviderSlate` where
`ProviderSlate = { games: ProviderGame[]; lines: ProviderLine[]; fetchedAt: number }`.
Parsing lives in `src/shared/espn.ts` (pure, takes a already-parsed JSON value);
HTTP lives in `src/worker/espn.ts`. This split is what makes the parser unit-testable
against `docs/samples/*.json` with no network and no Workers runtime.

---

## 3. Data model

Full DDL is in `migrations/0001_init.sql` — that file is the source of truth; this
section explains the _why_.

### 3.1 Conventions

- **All timestamps are `INTEGER` epoch milliseconds, UTC.** No ISO strings, no
  `DATETIME`. Comparisons are integer comparisons; there is no parsing and no
  timezone ambiguity anywhere in the backend.
- **All money is `INTEGER` cents.** No floats ever touch a money column.
- **All point lines are `INTEGER` tenths of a point** (`line_tenths`): `-3.5 → -35`,
  `o50.5 → 505`. Football lines are always multiples of 0.5, so tenths is exact and
  grading is pure integer arithmetic. See §5.4.
- **All American prices are `INTEGER`** (`-110`, `+164` → `164`), and the American
  integer is the _only_ price representation that is ever persisted. Exact
  decimal odds exist only in memory, as a BigInt rational derived from that
  integer. **No rational is ever written to a column** — see §3.2 (`bets`) and §5.2
  for why that is a correctness requirement, not a style choice.
- IDs are opaque `TEXT`. User/session/bet/leg/ledger ids are UUIDv4
  (`crypto.randomUUID()`). Game ids are `"<league>:<providerEventId>"` e.g.
  `"nfl:401872656"` — provider-scoped so an id collision between leagues or a future
  provider is impossible.
  **CONSTANTS OF RECORD.** These live in `src/shared/constants.ts`, which is the
  source of truth; the values are restated here because the rest of this document
  reasons about them, and `tests/unit/docs.spec.ts` fails if the two ever disagree.
  Change the constant and this table in the same PR.

| Constant                              | Value           | Meaning                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INITIAL_BANKROLL_CENTS`              | `100_000`       | $1,000, deposited once per ACCOUNT in the signup batch (§4.4)                                                                                                                                                                                                                                                                          |
| `MIN_STAKE_CENTS`                     | `100`           | $1.00; also `CHECK(stake_cents >= 100)` on `bets`                                                                                                                                                                                                                                                                                      |
| `REFILL_DEFAULT_CENTS`                | `100_000`       | what the admin's Refill button proposes for a BUSTED account (any positive amount up to `MAX_PAYOUT_CENTS` may be typed) and the ONLY amount the player's own "Run out of money?" button pays (§4.5)                                                                                                                                   |
| `BUST_BUYOUT_CENTS`                   | `100_000`       | the price of removing ONE bust badge, paid from the player's own balance, which must be STRICTLY above it (§4.5)                                                                                                                                                                                                                       |
| `MAX_PAYOUT_CENTS`                    | `100_000_000`   | $1,000,000 payout cap; also the float-proof on money columns (§5.2b)                                                                                                                                                                                                                                                                   |
| `BET_CUTOFF_BUFFER_MS`                | `60_000`        | betting closes 1 min before the stored kickoff (§14.1)                                                                                                                                                                                                                                                                                 |
| `LINE_STALE_MS`                       | `10_800_000`    | FLOOR of the staleness window: 3 h since `game_lines.seen_at` → not bettable; the window is `max(this, 3 × the game's refresh cadence)`, so 18 h for a game more than 48 h out (§8.5)                                                                                                                                                  |
| `SESSION_TTL_MS`                      | `2_592_000_000` | 30 d cookie/session lifetime (§10.5)                                                                                                                                                                                                                                                                                                   |
| `MAX_SETTLE_ATTEMPTS`                 | `480`           | 24 h at the 3-min settle cadence (`1-59/3`, since M13b; it was 96 at the 15-min one) before a bet is parked (§7.1)                                                                                                                                                                                                                     |
| `VOID_AFTER_MS`                       | `604_800_000`   | 7 d past ORIGINAL kickoff → a postponed/vanished game auto-voids (§7.5)                                                                                                                                                                                                                                                                |
| `MAX_PARLAY_LEGS`                     | `25`            | DraftKings' parlay limit; also `CHECK(leg_count BETWEEN 1 AND 25)` on `bets` (10 until migration 0010, §16.2)                                                                                                                                                                                                                          |
| `MIN_TEASER_LEGS`                     | `2`             | a teaser is a parlay shape — one leg is never a teaser (§5.8)                                                                                                                                                                                                                                                                          |
| `MAX_TEASER_LEGS`                     | `10`            | the teaser card's width (§5.8), below `MAX_PARLAY_LEGS`; also `CHECK (bet_type <> 'teaser' OR leg_count <= 10)` on `bets` (0010)                                                                                                                                                                                                       |
| `NFL_WEEK_ROLLOVER_ET_HOUR`           | `20`            | Sunday 20:00 ET: the NFL board rolls over to next week's Monday (§22)                                                                                                                                                                                                                                                                  |
| `NCAAF_WEEK_ROLLOVER_ET_HOUR`         | `0`             | Sunday 00:00 ET: the CFB board rolls over to next week's Monday (§22)                                                                                                                                                                                                                                                                  |
| `MONEYLINE_NOT_OFFERED_SPREAD_TENTHS` | `300`           | 30.0 pt: past this a missing moneyline is normal, not a gap — the UI hint and the sweep rule (§21.2)                                                                                                                                                                                                                                   |
| `SECONDARY_RETRY_MS`                  | `14_400_000`    | 4 h before the secondary re-attempts a game it could not fill (§21.5)                                                                                                                                                                                                                                                                  |
| `SECONDARY_RESWEEP_MARGIN_MS`         | `2_700_000`     | re-confirm a secondary fill this long before its staleness window closes (§21.5)                                                                                                                                                                                                                                                       |
| `SECONDARY_MIN_SWEEP_INTERVAL_MS`     | `7_200_000`     | floor between two sweeps of the SAME league; the blast-radius limiter (§21.5)                                                                                                                                                                                                                                                          |
| `SECONDARY_MATCH_WINDOW_MS`           | `5_400_000`     | kickoff tolerance of the mascot fallback matcher (§21.7)                                                                                                                                                                                                                                                                               |
| `ODDS_API_MONTHLY_CREDITS`            | `500`           | the free tier's monthly allowance; also the literal 0007 seeds (§21.3)                                                                                                                                                                                                                                                                 |
| `ODDS_API_COST_PER_SWEEP`             | `3`             | credits one league sweep costs: markets (3) × regions (1), MEASURED (§21.5)                                                                                                                                                                                                                                                            |
| `ODDS_API_CREDIT_RESERVE`             | `25`            | sweeping stops below this — a cushion for debit drift, not for the probe, which is FREE (§21.5)                                                                                                                                                                                                                                        |
| `ODDS_API_BUDGET_PROBE_MS`            | `86_400_000`    | while the reserve blocks, one FREE `GET /v4/sports` a day to notice the monthly reset (§21.5)                                                                                                                                                                                                                                          |
| `ODDS_API_COOLDOWN_MS`                | `3_600_000`     | first cooldown after a 429 or a transport failure (§21.9)                                                                                                                                                                                                                                                                              |
| `ODDS_API_COOLDOWN_MAX_MS`            | `28_800_000`    | ceiling on the doubling of that cooldown across consecutive failures (§21.9)                                                                                                                                                                                                                                                           |
| `ODDS_API_TIMEOUT_MS`                 | `8_000`         | request timeout, same as ESPN's; a slow provider must not eat the CPU budget (§21.6)                                                                                                                                                                                                                                                   |
| `MLB_OFFICIAL_INNINGS`                | `5`             | a FINAL MLB game shorter than this was never official: EVERY market void, totals included (§23.6) — read from M12b                                                                                                                                                                                                                     |
| `MLB_REGULATION_INNINGS`              | `9`             | a FINAL MLB game this long (extras included) grades every market; shorter, only the moneyline and a decided total have action (§23.6) — read from M12b                                                                                                                                                                                 |
| `MLB_POSTPONED_CONFIRM_MS`            | `10_800_000`    | 3 h after its ET day ends, a fetch still saying "postponed" is the evidence that voids an MLB game (§23.7) — read from M12b                                                                                                                                                                                                            |
| `INGEST_MAX_INCOMPLETE_ATTEMPTS`      | `3`             | consecutive refresh attempts that never reached a reschedule (a CPU kill) before a target is PARKED (§24.4) — read from M13a                                                                                                                                                                                                           |
| `INGEST_PARKED_RETRY_MS`              | `21_600_000`    | 6 h: a parked target gets ONE probation attempt after this long; killed again, it re-parks at once (§24.4) — read from M13a                                                                                                                                                                                                            |
| `HEALTH_STALE_TICKS`                  | `5`             | refresh periods without a refresh run recorded `ok` before `GET /api/health/ingest` answers 503: 15 min at the 3-min tick (§24.5) — read from M13a                                                                                                                                                                                     |
| `REFRESH_TICK_MS`                     | `180_000`       | the refresh tick since M13b (`*/3`, 480 runs a day); every cadence is a multiple of it, measured from the tick's NOMINAL instant (§24.7). `docs.spec.ts` pins wrangler's refresh cron to it                                                                                                                                            |
| `REFRESH_LIVE_TICKS`                  | `1`             | a slate with a game live (or within 3 h) is due at the NEXT tick, every league; the write budget's retreat lever (§24.7, §24.13) — read since M13b                                                                                                                                                                                     |
| `REFRESH_SOON_TICKS`                  | `20`            | 60 min: a slate with a kickoff within 48 h (§24.7) — read since M13b                                                                                                                                                                                                                                                                   |
| `REFRESH_DISCOVERY_TICKS`             | `120`           | 6 h: line discovery (§24.7) — read since M13b                                                                                                                                                                                                                                                                                          |
| `REFRESH_BACKOFF_BASE_TICKS`          | `5`             | 15 min: failure backoff base from the SECOND consecutive failure (doubling, capped at 6 h; the first retries next tick, F5) and the poison guard's provisional reschedule (§24.4) — read since M13a/M13b                                                                                                                               |
| `REFRESH_DISCOVERY_EVERY_NTH_TICK`    | `5`             | every fifth tick (:00 :15 :30 :45, 96 a day) claims a non-live target first: discovery's reservation in time (§24.7) — read since M13b                                                                                                                                                                                                 |
| `REFRESH_WEIGHT_BUDGET`               | `40`            | the most games one refresh run may carry IN TOTAL, the first target's weight included. The first target always runs, even if it alone exceeds this, and then nothing joins it. So any two of the NFL, MLB and NBA slates pair up (all three, 47 games, do not), and a CFB or D-I basketball slate runs alone (§24.7) — read since M13b |
| `NCAAB_BOARD_ET_DAYS`                 | `3`             | college basketball's board and ingest window: today and the next two ET dates, so games are seen while ESPN still sends their conference (§24.2) — read from M13c                                                                                                                                                                      |
| `NBA_BOARD_ET_DAYS`                   | `2`             | the NBA's board and ingest window: today and tomorrow, because NBA lines are posted a day ahead (§24.2) — read from M13c                                                                                                                                                                                                               |
| `JOB_REAP_AFTER_MS`                   | `900_000`       | 15 min, Cloudflare's cron wall-clock ceiling: a `running` `job_runs` row older than this is reaped to `error` as killed. Deliberately NOT the lease TTL, which a slow live run may outlast (§24.4) — read from M13a                                                                                                                    |
| `ALERT_COMMENT_INTERVAL_MS`           | `3_600_000`     | 1 h: the FIRST interval between comments on an open alert issue; it doubles per comment (§24.6b) — read from M13a                                                                                                                                                                                                                      |
| `ALERT_COMMENT_MAX_INTERVAL_MS`       | `86_400_000`    | 24 h: the ceiling of that doubling, so at most one comment email a day per alert (§24.6b) — read from M13a                                                                                                                                                                                                                             |
| `ALERT_RESOLVE_AFTER_MS`              | `21_600_000`    | 6 h without the condition firing → closing comment, issue closed (§24.6b) — read from M13a                                                                                                                                                                                                                                             |
| `ALERT_REOPEN_WINDOW_MS`              | `86_400_000`    | 24 h: a recurrence after resolve within this REOPENS the same issue; later, a new one (§24.6b) — read from M13a                                                                                                                                                                                                                        |
| `ALERT_D1_ROWS_NEAR_CAP`              | `60_000`        | rolling-24h `dayRowsWritten` that fires `d1-rows-near-cap`, the write-budget retreat trigger (§24.13) — read from M13a                                                                                                                                                                                                                 |
| `ALERT_MAX_GITHUB_CALLS_PER_RUN`      | `2`             | GitHub subrequests one job run may spend on alerts (§24.6b) — read from M13a                                                                                                                                                                                                                                                           |
| `ALERT_GITHUB_TIMEOUT_MS`             | `10_000`        | per alert call; a failure is logged and never fails the job (§24.6b) — read from M13a                                                                                                                                                                                                                                                  |

`TEASER_POINTS_TENTHS = [30, 40, 50, 60, 65, 70, 80, 90, 100, 110, 120, 130, 140]`
— the 3-to-14-point tiers (plus 6.5), in TENTHS, matching every other line
quantity in the system (§5.8). The schema bound is wider than the offer on
purpose: since migration `0005_bets_teaser_tiers.sql`, `bets` carries
`CHECK (typeof(teaser_points_tenths) = 'integer' AND teaser_points_tenths BETWEEN 30 AND 140 AND teaser_points_tenths % 5 = 0)`,
so a future half-point tier is a constants change and not another table
rebuild (§16.2). The constant is the offer; the CHECK is the envelope.

Two league LISTS are constants of record too, both EXCLUSIONS of MLB (§23),
both in `constants.ts` since the M12 plan PR and read from M12a/M12b:
`TEASABLE_LEAGUES = ['nfl', 'ncaaf']` — a teaser leg must come from one of these
(§23.8) — and `SECONDARY_LEAGUES = ['nfl', 'ncaaf']` — the only leagues The Odds
API ever sweeps (§23.10). `tests/unit/docs.spec.ts` asserts both literals, because
an exclusion that silently gains a member is the failure that costs something.
Neither list gains `'ncaab'` or `'nba'` in M13 (§24.12): basketball is neither
teasable nor swept. `CBB_CONFERENCES`, the board filter's basketball conference ids, is
asserted against §24.2's table the same way.

- `bankrolls.id` is an ordinary uuid. It **used** to be the deterministic
  `"<userId>:<league>:<season>"`, which is what made lazy per-season creation a
  plain `INSERT OR IGNORE`; M5b creates the one balance in the signup batch
  instead, so there is nothing left to derive and nothing left to create lazily.

### 3.2 Tables

**`users`** — one row per friend.
`id, username` (lowercased, `UNIQUE`), `display_name` (original case), `kdf_version`,
`client_iterations`, `server_salt BLOB(16)`, `server_iterations`, `password_hash BLOB(32)`,
`is_admin`, `is_disabled`, `created_at`, `updated_at`,
`deleted_at INTEGER NULL` (**migration `0002_users_deleted_at.sql`**).
Storing the KDF parameters per row is what makes a future parameter bump migratable
without a forced reset (§10.4).

`deleted_at` is the SOFT DELETE stamp and the first post-0001 schema change: `NULL`
means a live account, a value is the epoch-ms instant it was deleted. It exists
because a HARD delete is impossible by design — `bankrolls.user_id` and
`ledger.bankroll_id` are `ON DELETE RESTRICT` and `ledger_bd_block` refuses
`DELETE FROM ledger`, so there is no statement order that removes a user without
destroying the money history `POST /api/admin/reconcile` exists to check (§4.1).
A deleted row is disabled, renamed, evicted and off the leaderboard; its bets and
ledger rows stay exactly where they are. §10.5 and §11.6.

**`sessions`** — `id` is the **SHA-256 hex of the session token**, never the token
itself, so a D1 dump does not hand an attacker live sessions. Plus `user_id`,
`created_at`, `expires_at`, `last_seen_at`. Index on `expires_at` for pruning.

**`auth_throttle`** — `key TEXT PRIMARY KEY` (`u:<username>` or `ip:<sha256-prefix>`),
`window_start`, `fail_count`, `locked_until`. One upsert per failed login. §10.5.

**`games`** — the canonical game row.
Notable columns:

- `league ∈ {nfl, ncaaf, mlb, ncaab, nba}` — a `CHECK`; `'mlb'` since migration
  `0009_mlb_league.sql` (M12a, §23.3), `'ncaab'` and `'nba'` since
  `0013_basketball_leagues.sql` (M13c, §24.9). A game's league is part of its id
  and never changes.
- `home_conference_id` / `away_conference_id` (migration `0004_games_conference.sql`)
  — ESPN `team.conferenceId` as a TEXT id (`"8"` = SEC; the FBS list is
  `CFB_CONFERENCES` in constants.ts), NULL for the NFL. Denormalized like rank
  and logo so the CFB board can filter by conference (§12.1) from the slate it
  already has. Written by the live update (B), so realignment self-corrects.
- `kickoff_at` — **mutable**; ESPN can reschedule.
- `original_kickoff_at` — written once on insert, never updated. Used by the
  "postponed too long → void" rule (§7.5) so a game that gets pushed a month out
  doesn't hold bets hostage forever.
- `status` — our own enum `scheduled | in_progress | final | postponed | canceled | unknown`,
  mapped defensively from ESPN (§8.3). `unknown` is bettable=false and gradeable=false.
- `home_*` / `away_*` denormalized team id/abbr/name/logo/score. Denormalized on
  purpose: there is no `teams` table in v1 because we never query by team, and a
  join per game card would cost rows-read for no benefit.
- `first_seen_at`, `last_seen_at` — `last_seen_at` powers "ESPN dropped this game"
  detection (§7.5).
- `week`, `season`, `season_type` from ESPN — `week` is the authoritative grouping
  key for the NFL Thu–Mon week, so we never have to compute week boundaries ourselves.
  `week` is NULL for every MLB game: ESPN's MLB events carry no week (§23.2).

Indexes: `(league, kickoff_at)` for the board, `(status, kickoff_at)` for the
settlement/maintenance sweeps.

**`game_lines`** — current line snapshot, `PRIMARY KEY (game_id, provider)`.
One row per game per book with all six prices as columns
(`spread_home_tenths/price`, `spread_away_tenths/price`, `total_tenths`,
`total_over_price`, `total_under_price`, `ml_home_price`, `ml_away_price`) plus
**two** timestamps:

- `captured_at` — the moment any price last **changed**. This is what a bet leg
  snapshots as `line_captured_at`, so the provenance stamp means something.
- `seen_at` — the moment we last **confirmed** the book still offers this line.
  Bettability staleness is measured against this.

They are separate because of the compare-and-skip upsert (§8.5): if `captured_at`
doubled as the confirmation stamp, skipping the write for an unchanged line would
make that line look stale and silently pull it off the board.

_Why one wide row instead of a row per market/side_: rows-written is a metered,
capped resource (100k/day). One row per game per refresh instead of six cuts our
biggest write stream by 6×. Nulls mean "this market is not offered", which happens in
CFB (big favourites often have no moneyline).

_Why a separate table instead of columns on `games`_: refreshing scores must not
rewrite the line columns and vice versa, and a second provider is a second row rather
than a schema migration.

**`bankrolls`** — **ACCOUNT BALANCES** (M5b). `id` (uuid), `user_id`, `name`,
`kind ∈ {main, custom}`, `balance_cents INTEGER NOT NULL DEFAULT 0
CHECK(balance_cents >= 0)`, timestamps, `UNIQUE(user_id, name)` plus a PARTIAL
unique index `ON bankrolls(user_id) WHERE kind = 'main'`.
The `CHECK` is the real overdraft protection — see §4.

A balance is **one pot of fake money that belongs to an account**. It is not
scoped to a league or a season, it never rolls over, and it is created in the
SIGNUP batch — not lazily. It is modelled as a LIST (a table keyed by user, not
a column on `users`) because side pots are wanted later; `bets.bankroll_id` and
`ledger.bankroll_id` already key off a balance id, so a second one is a row
rather than a migration. `kind='custom'` is reserved for those and nothing in v1
writes one. The partial unique index is what makes "exactly one main balance per
user" a schema fact rather than a convention — a plain `UNIQUE(user_id, kind)`
would also forbid two custom pots.

**`ledger`** — append-only, the source of truth for money.
`id, bankroll_id, kind, ref_id, bet_id, amount_cents (signed), created_at, memo`
with `UNIQUE(bankroll_id, kind, ref_id)`.
`kind ∈ {deposit_initial, bet_stake, bet_payout, bet_refund, admin_adjust,
deposit_refill, bust_buyout}` — the last two since migration 0011 (§4.5).
`ref_id` is the **idempotency key**: the bet id for bet-related kinds, the literal
`'init'` for the opening deposit, a fresh SERVER-generated uuid for admin
adjustments and refills (each call is a distinct event — "+5000 twice" means it
twice, and a refill retried after a lost response is a second refill, which the
busted guard stops for any amount of $1 or more — on the player's own
`POST /api/bankroll/refill` as much as on the admin's), and for a `bust_buyout` the id
of the `deposit_refill` row it retires (so a refill can be bought off at most
once, by the UNIQUE).
Five triggers (§4.2): TWO `BEFORE INSERT` value guards that `INSERT OR IGNORE`
cannot suppress (`ledger_bi_bankroll_exists`, `ledger_bi_sufficient_funds`), an
`AFTER INSERT` (`ledger_ai_apply`) that applies the amount to
`bankrolls.balance_cents`, and `BEFORE UPDATE` / `BEFORE DELETE` blocks
(`ledger_bu_block`, `ledger_bd_block`). Two more triggers sit on `bankrolls`
itself and make "the `AFTER INSERT` is the only writer" enforceable rather than
merely intended — §4.2 again.

**`bets`** — `id, user_id, bankroll_id, league, season, bet_type,
teaser_points_tenths, leg_count, stake_cents, american_price,
potential_payout_cents, status, payout_cents, placed_at, earliest_kickoff_at,
settled_at, cancelled_at, settle_run_id, settle_attempts, settle_error,
replaces_bet_id, replaced_by_bet_id, created_at, updated_at`.

- `league ∈ {nfl, ncaaf, mlb, ncaab, nba, mixed}` and `season` are **informational labels** since
  M5b (`'mlb'` since 0009, M12a; `'ncaab'` / `'nba'` since 0013, M13c). `mixed` means the legs span more than one league; `season` is the season of the
  EARLIEST-KICKOFF leg. Neither selects a balance any more (`bankroll_id` does),
  so neither constrains what a bet may contain — they drive the stats filters and
  the UI, and nothing else.
- `bet_type ∈ {straight, parlay, teaser}`; `teaser_points_tenths` is the teaser
  tier in TENTHS of a point — one of `TEASER_POINTS_TENTHS` (30 … 140), with
  the schema allowing any integer multiple of 5 in that range since 0005 — and
  `CHECK ((bet_type = 'teaser') = (teaser_points_tenths IS NOT NULL))` makes the
  type and the tier the same fact. The leg-count CHECKs are written against
  `'straight'` (`bet_type <> 'straight' OR leg_count = 1` and its mirror) rather
  than against `'parlay'`, so adding `teaser` to the enum did not silently make a
  1-leg teaser legal.

- **There is NO stored decimal-odds rational, deliberately.** A 10-leg parlay
  numerator can reach 20+ digits (10 legs at −101 gives `201^10 ≈ 1.08e23`), and
  GCD reduction does not save coprime prices. An SQLite `INTEGER` column
  _silently coerces_ such a value to `REAL` — verified:
  `INSERT price_num = 166798809782010000000000` → `typeof(price_num) = 'real'`,
  i.e. a float in a money column, violating the project's first rule. `bind()`
  is worse still: it takes a JS `number`, so the real ceiling is `2^53`
  (9.0e15), not `i64` — `41^10 = 1.34e16` fits an i64 and _still_ loses
  precision on bind. The price of a bet is therefore **always recomputed from
  `bet_legs.american_price`** via `priceFromLegs()`. One source of truth, and
  `americanToPrice()` is a total, lossless function of a small bounded integer.
- `american_price` is display only, `CHECK (abs(...) <= 100000000)`.
- `potential_payout_cents` and `payout_cents` are
  `CHECK (... BETWEEN 0 AND 100000000)`. `MAX_PAYOUT_CENTS = 100_000_000`
  ($1,000,000) is a genuine product rule — every sportsbook caps payouts — that
  doubles as the _proof_ these columns can never exceed `2^53` and never become
  `REAL`. A bet whose payout would exceed it is rejected at placement with
  `409 PAYOUT_LIMIT_EXCEEDED`, and the comparison happens in BigInt **before**
  any `Number` conversion, so an astronomically priced parlay never produces a
  lossy `number` even transiently.
- `season` is derived from the legs' own `games` rows, never from a wall clock
  (§4.4).
- `settle_attempts` / `settle_error` are the head-of-line-blocking guard (§7.1).
- `earliest_kickoff_at` is denormalized **for indexing, sorting and display
  only**. It is a placement-time snapshot that ingestion never updates, so it is
  emphatically _not_ the authority for the cancel/edit lock — see §6 and §14.2.
- `replaces_bet_id` / `replaced_by_bet_id` give edit lineage, so "My Bets" can show
  "edited from …" and an auditor can follow the chain.
- Partial index
  `idx_bets_pending ON bets(settle_attempts, earliest_kickoff_at) WHERE status='pending'`
  keeps the settlement sweep cheap as history grows _and_ supports the
  `settle_attempts ASC` ordering that defeats head-of-line blocking.

**`bet_legs`** — **the immutable line snapshot**. One row per leg:
`id, bet_id, leg_index, game_id, league, market, side, line_tenths,
original_line_tenths, american_price, provider, line_captured_at, snapshot_at,
kickoff_at_snapshot, home_abbr, away_abbr, result, graded_at`.

- `league ∈ {nfl, ncaaf, mlb, ncaab, nba}` (`'mlb'` since 0009, M12a; basketball since 0013, M13c) — the leg's game's
  league, snapshotted at placement; never `'mixed'`.
- `original_line_tenths` is the BOOK's line before a tease, for display and
  audit; `NULL` on a straight or parlay leg, which is never moved. `line_tenths`
  remains **the line the leg is graded on** in every case — for a teaser leg
  that is the TEASED number — which is exactly what lets `gradeLeg` stay
  completely unaware that teasers exist (§5.8).

- `american_price` is a small bounded integer
  (`CHECK abs(...) BETWEEN 100 AND 100000`) and **is** the price snapshot. The
  exact rational is derived from it on demand; storing both would be two sources
  of truth that can drift.
- `line_tenths` is stored **from the bettor's side's perspective** (`home -3.5 → -35`,
  `away +3.5 → +35`, `over 50.5 → 505`, `under 50.5 → 505`; `NULL` for moneyline).
  Grading therefore never has to know which side "owns" the sign.
- `provider`, `line_captured_at`, `snapshot_at` are the provenance trio: which
  book, when that book's price last _changed_ (`game_lines.captured_at`, not a
  "we polled it" stamp), and when the user locked it in.
- `home_abbr`/`away_abbr` are denormalized so a settled bet renders identically
  forever even if a team is renamed or the game row is pruned.
- `UNIQUE(bet_id, game_id, market, side)` (migration 0014) is the DB half of
  the same-game rule: never the same pick twice. Two BEFORE INSERT triggers say
  what no UNIQUE can: `bet_legs_bi_one_side_per_game` (0008) refuses a spread
  beside a moneyline on one game, and `bet_legs_bi_middle_teaser_only` (0014)
  refuses the OTHER side of a market the bet already holds on that game unless
  the bet is a teaser and the market has a line to move. Together they say what
  §5.2c and §5.2d say: a game contributes at most one side pick and one total,
  except that a teaser may take both sides of either — a middle.
  (It used to be `UNIQUE(bet_id, game_id)`, one leg per game, until M11, and
  `UNIQUE(bet_id, game_id, market)` from 0008 until 0014.)
  `UNIQUE(bet_id, leg_index)` keeps ordering stable.
- `result`/`graded_at` are **NULL until the whole bet settles** (see §7.3).

**`job_locks`** — `name PRIMARY KEY, lease_until, run_id, updated_at`. §9.2.

**`job_runs`** — `id, job, trigger ('cron'|'admin'), started_at, finished_at,
status, stats (JSON TEXT), error`. Bounded by the maintenance job.

**`bug_reports`** (migration `0003_bug_reports.sql`) — `id, user_id → users
(RESTRICT), title, description, page, user_agent, app_version, created_at,
issue_number, issue_url, error`. One row per `POST /api/bugs`, written BEFORE
the GitHub issue is filed so a GitHub outage loses nothing; `issue_number` /
`issue_url` are set on success, `error` on failure. The `(user_id, created_at)`
index is the rate-limit guard. §11.7.

**`secondary_budget`** (migration `0007_secondary_odds.sql`, shipped in M9b from §21.3) — `id (CHECK id = 1),
remaining_credits, checked_at, last_attempt_at, nfl_last_sweep_at,
ncaaf_last_sweep_at, cooldown_until, consecutive_failures, last_status,
last_error, updated_at`. **Exactly one row.** It holds The Odds API's credit
balance and the rate limiters that make exhausting a 500-credit month impossible.
It is NOT a money table and carries no trigger: the guard is a conditional
`UPDATE` whose `WHERE` is every limit at once, and `meta.changes = 1` is the
permission to make the request. §21.3 / §21.5.

**`ingest_targets`** — the ingestion work queue. §8.4.
`id PRIMARY KEY` (`"<league>:<kind>:<key>"`), `league ∈ {nfl, ncaaf, mlb, ncaab, nba}`
(`'mlb'` since 0009, M12a; `'ncaab'` / `'nba'` since 0013, M13c), `kind ('week'|'date')`,
`key`, `window_start_at`, `window_end_at`, `priority`, `next_run_at`,
`last_run_at`, `last_status`, `last_error`, `consecutive_failures`, `games_seen`.

**v1 uses `kind='date'` for EVERY league**, key `YYYYMMDD` in US Eastern — MLB's
target id is `mlb:date:YYYYMMDD`, one per ET day (§23.5). A
week-keyed target is unsafe: `<season>-<week>` cannot distinguish regular-season
week 1 from Wild Card week 1, so `nfl:week:2026-1` collides and the NFL
postseason — and CFB bowls, which Q5 puts explicitly in scope — would either be
unreachable or would overwrite regular-season rows. A date target also needs no
knowledge of the league calendar at all: the planner just walks the date range,
so postseason works with zero special-casing. `'week'` stays a legal `CHECK`
value so a later optimisation needs no migration; nothing constructs one in v1.

### 3.3 What we deliberately did _not_ model

- No `teams` table (denormalized into `games`; no query needs it).
- No `line_history` table (bet snapshots are the historical record that matters, and
  a history row per game per refresh would be our largest write stream). Listed as
  future work.
- No `weeks` table (ESPN's `week.number` is authoritative).
- No `leagues`/`seasons` tables (a `CHECK` constraint and a config constant).

---

## 4. Money, ledger and invariants

### 4.1 Invariants (each enforced by the database, not by application code)

| Invariant                                                          | Enforcement                                                                                                                                                    |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Balance is never negative                                          | `BEFORE INSERT ON ledger` trigger `RAISE(ABORT)` (unsuppressable, §4.2) **plus** `CHECK(balance_cents >= 0)` on `bankrolls`                                    |
| No ledger row against a non-existent balance                       | a SECOND `BEFORE INSERT` trigger, `ledger_bi_bankroll_exists`, testing `NOT EXISTS` — never a `COALESCE(…, -1)` sentinel (§4.2)                                |
| Balance always equals the sum of its ledger rows                   | `AFTER INSERT ON ledger` trigger `ledger_ai_apply` is the _only_ writer of `balance_cents`                                                                     |
| …and nothing else may write `balance_cents`                        | `bankrolls_bu_balance_guard` (`BEFORE UPDATE OF balance_cents`) aborts any UPDATE that leaves it ≠ `SUM(ledger)` (§4.2)                                        |
| A balance always opens at 0                                        | `bankrolls_bi_balance_guard` (`BEFORE INSERT`) aborts a row inserted with a non-zero `balance_cents` (§4.2)                                                    |
| Ledger is append-only                                              | `BEFORE UPDATE`/`BEFORE DELETE` triggers `RAISE(ABORT)`                                                                                                        |
| A bet is paid at most once                                         | `UNIQUE(bankroll_id, kind, ref_id)` on `ledger`                                                                                                                |
| A bet is refunded at most once                                     | same unique key, `kind='bet_refund'`                                                                                                                           |
| Exactly one opening deposit per balance                            | same unique key, `kind='deposit_initial'`, `ref_id='init'`                                                                                                     |
| Exactly one `main` balance per user                                | partial `UNIQUE INDEX ON bankrolls(user_id) WHERE kind = 'main'`                                                                                               |
| A bet is staked against a balance its owner owns                   | `AND EXISTS (SELECT 1 FROM bankrolls WHERE id = :bankrollId AND user_id = :userId)` inside the placement INSERT (§14.2)                                        |
| Stake ≥ $1.00                                                      | `CHECK(stake_cents >= 100)` on `bets`                                                                                                                          |
| A teaser has a tier and nothing else does                          | `CHECK ((bet_type = 'teaser') = (teaser_points_tenths IS NOT NULL))` + `CHECK (teaser_points_tenths IN (60,65,70))`                                            |
| Payout ≤ `MAX_PAYOUT_CENTS` (so no money column can become `REAL`) | `CHECK(potential_payout_cents BETWEEN 0 AND 100000000)` and the same on `payout_cents`                                                                         |
| A leg price is a small bounded integer                             | `CHECK(abs(american_price) BETWEEN 100 AND 100000)` on `bet_legs`                                                                                              |
| 1–25 legs; a teaser 2–10                                           | `CHECK(leg_count BETWEEN 1 AND 25)` + `CHECK (bet_type <> 'teaser' OR leg_count <= 10)` (0010) + validation                                                    |
| One side pick and one total per game per bet (§5.2c)               | `UNIQUE(bet_id, game_id, market, side)` + the `bet_legs_bi_one_side_per_game` (0008) and `bet_legs_bi_middle_teaser_only` (0014, §5.2d) triggers on `bet_legs` |

The point of pushing these into DDL: a settlement bug becomes a failed `batch()`
(loud, rolled back, retried next run) instead of silent money creation.

### 4.2 The ledger triggers

```sql
-- (1a) EXISTENCE GUARD. An orphan ledger row is an internal bug.
CREATE TRIGGER ledger_bi_bankroll_exists BEFORE INSERT ON ledger
WHEN NOT EXISTS (SELECT 1 FROM bankrolls WHERE id = NEW.bankroll_id)
BEGIN
  SELECT RAISE(ABORT, 'ledger: unknown bankroll_id');
END;

-- (1b) FUNDS GUARD. An overdraft is a legitimate user state.
CREATE TRIGGER ledger_bi_sufficient_funds BEFORE INSERT ON ledger
WHEN EXISTS (SELECT 1 FROM bankrolls WHERE id = NEW.bankroll_id)
 AND (SELECT balance_cents FROM bankrolls WHERE id = NEW.bankroll_id) + NEW.amount_cents < 0
BEGIN
  SELECT RAISE(ABORT, 'ledger: insufficient funds');
END;

-- (2) THE ONLY WRITER OF balance_cents.
CREATE TRIGGER ledger_ai_apply AFTER INSERT ON ledger BEGIN
  UPDATE bankrolls
     SET balance_cents = balance_cents + NEW.amount_cents,
         updated_at    = NEW.created_at
   WHERE id = NEW.bankroll_id;
END;

-- (3)(4) APPEND-ONLY.
CREATE TRIGGER ledger_bu_block BEFORE UPDATE ON ledger BEGIN
  SELECT RAISE(ABORT, 'ledger is append-only');
END;
CREATE TRIGGER ledger_bd_block BEFORE DELETE ON ledger BEGIN
  SELECT RAISE(ABORT, 'ledger is append-only');
END;

-- (5)(6) THE OTHER HALF of "trigger (2) is the ONLY writer of balance_cents":
-- two guards on `bankrolls` that make that sentence enforced rather than merely
-- asserted. Without them "only writer" is a convention, and any stray
-- `UPDATE bankrolls SET balance_cents = …` — an admin fix, a migration, a
-- well-meant repair script — silently breaks SUM(ledger) = balance_cents in a
-- table that cannot be repaired.
CREATE TRIGGER bankrolls_bu_balance_guard BEFORE UPDATE OF balance_cents ON bankrolls
WHEN NEW.balance_cents <> (SELECT COALESCE(SUM(amount_cents), 0) FROM ledger
                            WHERE bankroll_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'bankrolls: balance_cents may only be written by the ledger trigger');
END;

CREATE TRIGGER bankrolls_bi_balance_guard BEFORE INSERT ON bankrolls
WHEN NEW.balance_cents <> 0
BEGIN
  SELECT RAISE(ABORT, 'bankrolls: balance_cents may only be written by the ledger trigger');
END;
```

**Why the two `bankrolls_*_balance_guard` triggers are not redundant.** Trigger
(2) is the only thing that is _supposed_ to write `balance_cents`; (5) is what
makes that true of every other statement in the system. It passes exactly when
the post-update value equals `SUM(ledger)` for that bankroll — which is what
(2)'s own `balance_cents + NEW.amount_cents` computes, since the ledger row has
already landed by the time the `AFTER INSERT` fires — and aborts otherwise. So
(2) sails through and a hand-written balance UPDATE aborts, with no way to tell
the trigger "I meant it".

(6) is the INSERT half, and it is deliberately `<> 0` rather than
`<> SUM(ledger)`: a `BEFORE INSERT` fires _before_ `OR IGNORE` resolves a
uniqueness conflict, so an idempotent insert aimed at an already-funded row would
abort the whole batch under a SUM comparison. For a genuinely new id no ledger
rows can exist (trigger (1a) guarantees it), so `<> 0` is equivalent for every
real insert. A balance therefore always opens empty and is funded by a
`deposit_initial` ledger row — never by an opening `balance_cents` literal.

**Two triggers with distinct messages, not one with a compound `WHEN`.** They
describe different faults that must reach the user differently:

| Fault                       | Message                       | Maps to                                        |
| --------------------------- | ----------------------------- | ---------------------------------------------- |
| bankroll row does not exist | `ledger: unknown bankroll_id` | **`500 INTERNAL`** — always a bug              |
| balance would go negative   | `ledger: insufficient funds`  | `409 INSUFFICIENT_FUNDS` — a normal user state |

A single shared message would make `db.ts::isOverdraftError` classify an
orphan-bankroll bug as "insufficient funds" and hide it from us forever. `db.ts`
therefore exposes `isOverdraftError` **and** `isOrphanBankrollError`. The two
`WHEN` clauses are mutually exclusive, so SQLite's unspecified ordering between
multiple `BEFORE INSERT` triggers does not matter.

The existence test is a `NOT EXISTS`, not a `COALESCE(..., -1)` arithmetic
sentinel: a _positive_ amount against an unknown bankroll (`-1 + 100000 >= 0`)
would sail past a sentinel, land an orphan ledger row, and leave the `AFTER`
trigger's `UPDATE` matching zero rows — the precise failure these triggers exist
to prevent. The `FOREIGN KEY` would normally catch it, but `INSERT OR IGNORE`
suppresses FK violations too.

**Why trigger (1) exists, and why it is not redundant with the `CHECK`.**
Relying on the `CHECK` alone has a real hole: an overdraft raised from _inside an
AFTER trigger_ is a constraint violation on `bankrolls`, and `INSERT OR IGNORE`
on `ledger` **suppresses it**. Verified in sqlite3 against the old schema:

```
INSERT OR IGNORE INTO ledger VALUES ('oi1','b1','bet_stake','ghost',NULL,-9999999,…);
  balance before 103644 | balance after 103644 | ledger rows +1
```

— the ledger row lands with **no balance effect, permanently**, in a table that
is append-only and therefore unrepairable. `SUM(ledger) = balance_cents` is
silently broken forever. `RAISE(ABORT)` from a `BEFORE INSERT` trigger is _not_
suppressed by `OR IGNORE`; verified against the new schema:

```
INSERT OR IGNORE … overdraft                          -> Error: ledger: insufficient funds
INSERT OR IGNORE … bankroll 'NOPE', amount -100       -> Error: ledger: unknown bankroll_id
INSERT OR IGNORE … bankroll 'NOPE', amount +100       -> Error: ledger: unknown bankroll_id
INSERT OR IGNORE … duplicate (bankroll, kind, ref_id) -> silently skipped, balance unmoved  ✓
```

That last line is the point of the split: **UNIQUE-based duplicate suppression
stays skippable (we want that for idempotency); value safety becomes
unskippable.**

Consequences worth spelling out:

- A stake insert of `-2500` against a bankroll holding `2000` aborts the
  statement, which **rolls back the entire `batch()`** — so the bet, its legs and
  the stake row all disappear. Insufficient funds is impossible to get wrong,
  even under concurrent placement from two tabs.
- A payout insert that collides on `UNIQUE(bankroll_id, kind, ref_id)` aborts the
  batch, so a double-settlement attempt can never move money. The settlement job
  catches that specific error and records "already settled" (§7.4).
- **House rule, also in CLAUDE.md**: never write `INSERT OR IGNORE` or
  `INSERT OR REPLACE` into `ledger`. Use
  `INSERT … SELECT … WHERE NOT EXISTS (…)`, which expresses the idempotency
  intent explicitly instead of relying on conflict resolution. Trigger (1) is the
  backstop for when somebody does it anyway; `tests/worker/bets.spec.ts` asserts
  all three behaviours above.

### 4.3 Money flows

| Event                 | Ledger rows written                                                                                                                                                                |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Signup**            | `deposit_initial` `+100000`, `ref_id='init'` — once per account, for its life                                                                                                      |
| Bet placed            | `bet_stake` `-stake`, `ref_id=betId`                                                                                                                                               |
| Bet won               | `bet_payout` `+payout` (= stake + profit), `ref_id=betId`                                                                                                                          |
| Bet pushed / voided   | `bet_payout` `+stake`, `ref_id=betId`                                                                                                                                              |
| Bet lost              | **none** — the stake row already debited it                                                                                                                                        |
| Bet cancelled by user | `bet_refund` `+stake`, `ref_id=betId`                                                                                                                                              |
| Admin adjustment      | `admin_adjust` `±n`, `ref_id=<uuid>` — a CORRECTION; counts as profit/loss                                                                                                         |
| Bust refill           | `deposit_refill` `+n`, `ref_id=<uuid>` — one bust badge; joins "bought in"; by the admin (any `n`) or the player themself (`REFILL_DEFAULT_CENTS`, memo `SELF_REFILL_MEMO`) (§4.5) |
| Bust badge buyout     | `bust_buyout` `-BUST_BUYOUT_CENTS`, `ref_id=<id of the refill retired>` — the refill REPAID, SUBTRACTED from "bought in" so net does not move (§4.5)                               |

A loss writing no row is deliberate: it keeps the ledger a pure cash-movement log,
and `SUM(amount_cents) = balance_cents` stays trivially checkable
(`scripts/reconcile.mjs`, M7).

### 4.4 Account balances (M5b — replaces lazy season rollover)

**A user has exactly one balance, it is opened at signup, and it lasts forever.**
No rollover, no per-league pot, no lazy creation on a read path. The two
statements live in the SIGNUP batch, next to the `users` INSERT:

```sql
-- Guarded, NOT `OR IGNORE`. The id is a fresh uuid, so a duplicate would not
-- collide on the primary key -- it would collide on the partial unique index
-- `idx_bankrolls_main`, `OR IGNORE` would swallow THAT, and the ledger insert
-- below would then fire against a bankroll id that does not exist, aborting the
-- whole batch on `ledger_bi_bankroll_exists`. The NOT EXISTS states the intent.
INSERT INTO bankrolls (id, user_id, name, kind, balance_cents, created_at, updated_at)
SELECT ?1, ?2, 'Main', 'main', 0, ?3, ?3
 WHERE NOT EXISTS (SELECT 1 FROM bankrolls WHERE user_id = ?2 AND kind = 'main');

-- The ledger may never use `OR IGNORE` at all: it can swallow a value-guard
-- failure (§4.2). Express idempotency explicitly.
INSERT INTO ledger (id, bankroll_id, kind, ref_id, bet_id, amount_cents, created_at, memo)
SELECT ?4, ?1, 'deposit_initial', 'init', NULL, 100000, ?3, 'opening balance'
 WHERE EXISTS (SELECT 1 FROM bankrolls WHERE id = ?1)
   AND NOT EXISTS (
     SELECT 1 FROM ledger
      WHERE bankroll_id = ?1 AND kind = 'deposit_initial' AND ref_id = 'init');
```

The balance opens at `0` and the trigger raises it to `100000` — application code
never writes a balance. Both statements are idempotent, so the same pair is also
`ensureMainBalance()`, a **repair primitive for an account that somehow has no
balance**. It is tested (`tests/worker/schema.spec.ts` runs it against an
already-funded row and asserts a complete no-op) but **there is no endpoint for
it**: signup opens the balance in its own batch, no account can reach production
without one, and an admin route nobody can demonstrate a use for is a surface
rather than a safety net. Nothing on any request path calls it. If a
`POST /api/admin/users/:id/repair-balance` is ever added, it goes in §11.6.

**What this deleted, and why it is a simplification rather than a loss.** `GET
/api/bankroll`, `GET /api/games` and `POST /api/bets` each used to run the lazy
prelude, because a new season needed a new bankroll. Consequences that are now
simply gone:

- a GET that durably wrote two rows (including, for a while, on a request that
  answered 404 — see §14.2);
- `MIXED_LEAGUE_PARLAY` / `MIXED_SEASON_PARLAY`, which existed ONLY to keep every
  leg pointing at the one bankroll a bet implied. Legs may now span leagues and
  seasons freely. The codes stay in the vocabulary for wire stability and are
  documented as deprecated; nothing throws them;
- a leaderboard that had to sum across bankrolls to answer "all-time".

**Which balance is charged** is now an explicit request field, `bankrollId`,
defaulting to the caller's `main`. A balance that is not the caller's is
`404 BANKROLL_NOT_FOUND` — never 403, for the same no-existence-oracle reason
`GET /api/bets/:id` is a 404. The pre-flight read exists only to produce that
specific error; the REAL guard is an `EXISTS` over `bankrolls` inside the
placement INSERT (§14.2), because a read followed by an unguarded write is the
read-then-write the house rules forbid.

**Season and league provenance.** `bets.season` and `bets.league` are still read
from the legs' own `games` rows and never guessed from a wall clock — but they
are now LABELS rather than a partition of the money. `league` is the legs' one
league, or `'mixed'` when they span both. `season` is the season of the
EARLIEST-KICKOFF leg, which is the one a human would name. A January-2027 bowl
bet is still labelled season 2026.

`currentSeason` — used only to _default_ the board and the stats filters — is the
season of the **next game to kick off** (`MIN(kickoff_at) >= now − BOARD_LOOKBACK_MS`),
falling back to the most recent game when nothing is upcoming. It is deliberately
not `MAX(games.season)`: once 2027 preseason lands in August 2027, `MAX` would
label a January-2027 bowl as 2027.

**Admin adjustment.** `POST /api/admin/users/:id/adjust {amountCents, memo}`
writes one `admin_adjust` ledger row against the target's main balance, either
sign, with a fresh uuid `ref_id` — so an admin who types "+5000" twice means it
twice. There is no overdraft branch in the application code: a debit larger than
the balance is refused by `ledger_bi_sufficient_funds`, which rolls the batch
back, and that abort is mapped to `409 INSUFFICIENT_FUNDS`.

### 4.5 Bust refills, bust badges and buyouts (2026-10-05, migration 0011)

The first player to lose the whole $1,000 filed a GitHub issue about it. The
answer is a REFILL that leaves the loss visible rather than a reset that hides
it, and the design is three rules on top of the ledger:

1. **A refill is its own ledger kind, `deposit_refill`, written by exactly
   two routes through ONE statement (`writeRefill`, `src/worker/bankroll.ts`):
   the admin's `POST /api/admin/users/:id/refill {amountCents?, memo?}` and,
   since 2026-10-28, the player's own `POST /api/bankroll/refill`** (one row,
   `+n`, fresh uuid `ref_id`; for the admin `n` defaults to
   `REFILL_DEFAULT_CENTS` = $1,000 and is otherwise any positive integer
   within `MAX_PAYOUT_CENTS`; for the player it is ALWAYS the default, the
   request has no body, and the memo is the fixed `SELF_REFILL_MEMO`,
   "requested by the player" — on the board and in the ledger the two are
   the same row, the memo being the only tell). It is NOT an
   `admin_adjust`, because the two mean different things on the board: a
   refill is money the house put in and **joins "bought in"**; an adjustment
   is a correction and **counts as profit or loss**. Both routes refuse an
   account that is not BUSTED with `409 NOT_BUSTED` — busted means
   `balance_cents < MIN_STAKE_CENTS` (it cannot cover a $1 stake; exactly
   zero is the common case, 40¢ is just as stuck) AND no `pending` bet that
   may yet pay: equity at zero, not balance — a $0 balance under a live
   parlay is not busted until it settles. `isBusted` in
   `src/shared/validate.ts` is that rule for the UI. Both halves are `WHERE`
   clauses inside the INSERT, beside the deleted-account guard `/adjust` has
   (rule 5): a settlement landing between a read and the write cannot turn a
   bonus into a badge, and two clicks in flight at once write ONE row — the
   second INSERT re-reads a balance the first one's trigger already raised,
   so it is the `409`, never a second badge. `/adjust` remains the route for
   a plain top-up, badge-free. The admin reaches the route from two places
   in the SPA, both the same `AdminRefillForm`: the Users tab of `/admin`
   (an account dropdown showing each balance and badge count, then the
   amount box) and the player's own page `/players/:userId`, which is where
   an admin coming from the leaderboard actually lands; the form is hidden
   there unless the viewer is an admin looking at somebody else. The player
   reaches theirs through `RefillPrompt`, "Run out of money?": a banner
   under the nav on EVERY page and the same block on their `/account`
   balance card, shown only while `isBusted`, one button, no confirm step —
   the copy names the cost (a 💀, the loss staying on the board) and the
   button disables on the first click. The second bust report (#76,
   2026-10-25: "no 💀 button to get the devil's money") is why it exists.
2. **The leaderboard ranks by NET PROFIT**, `netCents = equityCents −
depositedCents`, where `depositedCents = Σ deposit_initial + Σ
deposit_refill + Σ bust_buyout` on the MAIN balance — what the house has
   put in, net of what the player has paid back (a buyout row is negative;
   rule 3). Because a refill may be any amount and a buyout is always the
   fixed price, "bought in" is a NET figure, not a tally of deposits: a $1
   refill bought off for $1,000 leaves it $999 below the opening bankroll.
   That is correct — the player handed the house $999 more than it gave —
   and net is still exactly the bets' result. Every account opens at the same
   amount, so without a refill the order is exactly what ranking by equity
   gave (§19 Q2's reasoning survives intact: a stake in flight still neither
   helps nor hurts); with one, the refilled player keeps carrying the money
   lost before it instead of ranking level with someone who never lost a
   cent. `BankrollView` and `LeaderboardRow` both carry `depositedCents`,
   `netCents` and `bustCount` (§11.5), and `AdminUserView` carries
   `balanceCents` and `bustCount` so the Users tab shows who is busted.

3. **Each refill is one bust badge beside the name (💀 for the first, 🍤 for the
   second, a photo — `public/bust-3.png` — for the third; past three the count
   chip keeps the 💀; `bustBadgeGlyph`, since 2026-11-08), and a player can
   BUY one off for `BUST_BUYOUT_CENTS` ($1,000)**: `POST /api/bankroll/buyout`
   writes one `bust_buyout` row, `-BUST_BUYOUT_CENTS`, whose `ref_id` is the
   id of the OLDEST `deposit_refill` not yet retired — so `UNIQUE (bankroll_id,
kind, ref_id)` makes "sold once" a schema fact and `bustCount = refills −
buyouts` is never negative. The guard — a badge exists and `balance_cents`
   is STRICTLY above the price, open stakes ignored because they are not cash
   — is a `WHERE` inside the INSERT; `409 NO_BUST_BADGE` when it declines.
   **The buyout is the refill PAID BACK, not money lost (decided 2026-10-20,
   superseding "the money is spent").** It lowers "bought in"
   (`depositedCents`) by the same amount it lowers the balance, so `netCents`
   does not move: before and after the buyout, net is what the player's bets
   have made or lost. The first real buyout is why: a player lost $1,000, was
   refilled $1,000, bet up to $1,400 (net −$600) and paid $1,000 for the
   badge — and under the old rule the board said −$1,600 for bets that had
   netted −$600, and would have said −$600 for a player who had actually won
   $400 back (to $2,400 then $1,400). The cost of the badge is the cash and
   the smaller bankroll to bet with, not a worse rank. "Strictly above" is
   the whole rule: a
   balance of $1,000.50 may buy a badge and be left with 50¢, which is
   busted again and refillable (with a fresh badge). That is the player's
   call — the confirm shows the balance after — not something the server
   second-guesses. The account page shows the button only
   when both conditions hold and makes the player confirm the exact deduction
   inline before posting (§12).
4. **The history behind the badges is public**: `GET /api/users/:id/busts`
   (§11.8) lists every `deposit_refill` on the player's main balance, oldest
   first, each with when it was written, its amount, and — joined on the
   buyout's `ref_id` — when (and for how much) its badge was bought off, or
   `null` while it is still on the name. `bustCount` is the number of entries
   still `null`. `/players/:userId` shows the count as "1 bust, 1 bought
   off" beside the badges and the dated list under the stats, so a bought-off
   bust stays visible as history rather than vanishing with its badge.

`migrations/0011_ledger_refill_buyout.sql` is the leaf rebuild of `ledger`
(0008's pattern) that widens the kind CHECK — §16.2.

---

## 5. Odds math spec

Implemented in `src/shared/odds.ts`. **All of it is exact integer/BigInt arithmetic.
No `number` division is used in any code path that produces a cent.**

### 5.1 Representation

American price `A` (integer, `|A| >= 100`) → decimal odds as an exact rational
`{ num, den }` (BigInt):

```
A >= +100:  num = A + 100,   den = 100
A <= -100:  num = |A| + 100, den = |A|
```

Check: `-110 → {210, 110}` = 1.909090…; `+164 → {264, 100}` = 2.64;
`+100 → {200, 100}` = 2.0.

ESPN sometimes emits `"EVEN"` / `"PK"` / `"pk"`; the parser normalizes these to
`+100` and `0.0` respectively. Anything else unparseable → the market is dropped for
that game (never guessed).

### 5.2 Parlay pricing

```
parlayPrice(legs) = { num: Π legs[i].num, den: Π legs[i].den }
```

BigInt, so no precision loss. Worst case (25 legs, `MAX_PARLAY_LEGS`) at −101 is
`201^25`, a 58-digit numerator — still trivial for BigInt.

**This is exactly why the product is never persisted.** Two hard limits sit below
a 24-digit integer:

| Limit                   | Value                        | What happens                                                                                                                                    |
| ----------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| SQLite `INTEGER` column | i64, ≈ 9.2e18                | Silently stores it as `REAL` instead. Verified: `INSERT price_num=166798809782010000000000` → `typeof = 'real'`. A **float in a money column**. |
| D1 `bind()`             | JS `number`, `2^53` ≈ 9.0e15 | Loses precision _before_ SQLite ever sees it. `41^10 = 1.34e16` fits an i64 and still binds wrong.                                              |

GCD reduction is not a fix: `(21/11)^10` reduces to 1.67e13 (fine), but ten legs
at −101 give `201^10 ≈ 1.08e23` with nothing to cancel.

So: `bets` stores no rational at all, and the price of a settled or pending bet is
**recomputed from `bet_legs.american_price`** with `priceFromLegs()` every time it
is needed. `bet_legs.american_price` is `CHECK (abs(...) BETWEEN 100 AND 100000)`,
and `americanToPrice()` is total and lossless on that domain, so recomputation is
bit-identical to the value used at placement. One source of truth, no drift,
nothing that can degrade to `REAL`.

### 5.2b Payout cap

`MAX_PAYOUT_CENTS = 100_000_000` ($1,000,000). Every real sportsbook caps
payouts; here it also _proves_ that `potential_payout_cents` and `payout_cents`
fit in both an SQLite `INTEGER` and a JS `number` with ~7 orders of magnitude to
spare, so those money columns can never become `REAL` either.

A bet whose payout would exceed the cap is rejected at placement with
`409 PAYOUT_LIMIT_EXCEEDED`. The comparison is made **in BigInt, before any
`Number` conversion**, so an absurdly priced parlay never materialises as a lossy
`number` even transiently. `CHECK (... BETWEEN 0 AND 100000000)` on both columns
is the DB-level backstop.

### 5.2c Same-game legs (M11)

A bet may hold up to **two legs on one game**: one **side pick** — the spread
_or_ the moneyline — and one **total**. That is the whole rule, and it is the
same rule for a parlay and a teaser (`legSlot` / `legsConflict` /
`sameGameConflict` in `src/shared/validate.ts`; the slip and the server run the
same functions). A game may therefore appear twice in `bet_legs` for one bet,
and a 10-leg parlay can be five games at two legs each (a 25-leg one, thirteen
games at most).

**Pricing is unchanged.** A same-game parlay is `parlayPrice(legs)` over its
legs exactly like any other parlay, and a same-game teaser reads the card at
its leg count (§5.8). The bet card and the slip say "Same game parlay" when two
legs share a game; nothing in the money path knows or cares. REPL-verified at a
1000¢ stake: a spread at −110 and a total at −110 on one game pay **3644¢ at
+264**, the §5.4 two-leg number; with the total pushed the bet is re-priced to
its one surviving leg, **1909¢ at −110**, by the ordinary §7.3 push rule.

**Why the spread and the moneyline are one slot.** They are the same question
asked twice — "does this team win, by enough?" — so a favourite covering
implies the favourite winning, and a parlay product prices the pair as if
they were independent. A −3.5 at −110 next to that side's −198 moneyline
multiplies to **+187 (2873¢ on 1000¢)**, against a fair price that is at best
the spread leg's own. There is no correlation model in this product and there
will not be one (§20); refusing the pair is the correlation guard, and it is
enough because a total asks a different question of the same score. A spread
and a total are still mildly correlated for a big favourite in a high-total
game — that is the industry condition under which books have always sold the
pair at straight parlay odds, and it is accepted here as it is there.

**Both sides of one market** are the same slot too, so in a PARLAY a home −3.5
with an away +3.5 (a guaranteed push-or-loss) is refused on the later leg's
`market`, with the message naming the market. A TEASER is the one exception —
the middle, §5.2d. **Where it is refused**: `validatePlaceBet`, as
`400 VALIDATION` on `legs[i].market` for the LATER leg (the market is what the
user would change); under that, `UNIQUE(bet_id, game_id, market, side)`, the
`bet_legs_bi_one_side_per_game` trigger (0008, §3.2) and the
`bet_legs_bi_middle_teaser_only` trigger (0014), which the server maps to
`409 DUPLICATE_GAME_IN_PARLAY` — the code keeps its name and its meaning, "one
game, too many legs".

**The placement guard counts DISTINCT games.** `betInsertSql`'s
`COUNT(*) … WHERE id IN (…) = :n` used to compare against `leg_count`; `IN`
collapses a repeated id, so a same-game parlay would never have matched. `:n`
is now the number of distinct game ids, bound after them, in both the INSERT
and `editCancelSql` (§14.2). Settlement, the cancel lock and the edit lock are
all per-leg or `NOT EXISTS` over `bet_legs JOIN games` and needed no change.

### 5.2d Teaser middles ("tease the middle", 2026-11-25)

**A teaser may hold BOTH sides of one market on one game**: home and away of
the spread, or the over and the under of the total. Each leg is teased its own
way (§5.8), so the two lines move APART by twice the tier and both legs win
when the game lands between them. At 6 points a home −3.5 / away +3.5 becomes
home +2.5 / away +9.5, and the bet wins when the home side loses by 2 or fewer
or wins by 9 or fewer. One game can carry both middles at once (four legs), and
a middle can sit beside any other teaser leg.

**It is two ordinary teaser legs and nothing else.** Pricing is the card at the
bet's leg count (a two-leg 6-point middle is the 2-leg cell, −120: 1833¢ back
on 1000¢, §5.8); grading is `gradeLeg` per leg, which does not know the two
share a game; the push rules are §5.8's, so a two-leg middle that lands exactly
on one teased line has one survivor and is refunded as no action.

**Why the card price needs no correlation model.** The two legs are
NEGATIVELY correlated: they cannot both lose, and each one's losing region
lies inside the other's winning region. If the legs lose with probabilities
`q1` and `q2`, the middle wins with probability exactly `1 − q1 − q2`, against
`(1 − q1)(1 − q2) = 1 − q1 − q2 + q1·q2` for two independent legs with the same
chances. So a middle is never a better bet than teasing those two legs on two
different, equally predictable games at the same card price — it opens no
edge the card did not already offer. That is the opposite of the spread +
moneyline pair §5.2c refuses, which is positively correlated and overpays.
This says nothing about whether a given tier is generous in the first place:
that is the card's own pricing (`docs/teaser-odds.md`), unchanged here.

**What is still refused.** A parlay or straight holding both sides of a market
(unteased it cannot win); the identical pick twice; both moneylines (no line
to move, and teasers refuse a moneyline anyway); a spread beside a moneyline.
`isMiddlePair` / `legsConflict(a, b, teaser)` / `sameGameConflict(legs, leg,
teaser)` in `validate.ts` are the one definition, run by the slip and the
server; the schema half is 0014's `UNIQUE(bet_id, game_id, market, side)` and
`bet_legs_bi_middle_teaser_only`, which reads `bets.bet_type` (the bet row is
always inserted before its legs) and refuses a leg whose bet row is absent.

**Provenance.** This is not a DraftKings product. DraftKings' house rules
(Massachusetts filing, October 2026) define a teaser without mentioning
same-game legs at all, and betting guides say most books refuse both sides of
one game while some accept it; the bet itself is long-standing at books that
do. It is here because the owner asked for it (2026-11-25), like the wider
teaser tiers before it.

**The slip.** In teaser mode a tap on the other side of a held market ADDS the
leg. **The shortcut (2026-11-29, the owner's request):** a slip holding ONE
straight leg takes a tap on the other side of that leg's spread or total as a
middle too — it adds the leg, becomes a teaser and says so in the slip notice,
the way a second game makes a slip a parlay. Only for a league that can be
teased (`isTeasableLeague`; a moneyline is never half of a middle), and only
from `straight`: in a PARLAY the tap still replaces the pick, because a slip
must not change what it pays on its own. Teaser is also selectable with ONE
leg in the slip (Parlay still needs two) and a one-leg teaser is kept across
leg removals and reloads — the way into a middle from a slip that already
holds other picks — with the preview naming the two ways to finish it. Leaving teaser mode keeps
the later pick of each middle and says so in the slip notice.

### 5.2e Alternate spreads (2026-11-29)

**A spread leg may sit on a line other than the book's**, up to
`ALT_SPREAD_MAX_SHIFT_TENTHS` (5 points) either side of it in half-point steps,
at a price this app computes. Football and basketball only
(`ALT_SPREAD_LEAGUES`: `nfl`, `ncaaf`, `nba`, `ncaab`); never an MLB run line,
never a total, never in a teaser. The owner asked for it and set the 5-point
limit (2026-11-29).

**The prices are synthetic.** A book lists every alternate line with its own
price and no free feed carries them (ESPN's scoreboard has the main line only;
The Odds API's alternate market is per event and the 500-credit month cannot
fund it, §21.5). `altSpreadPrice` in `src/shared/alt-lines.ts` derives a rung
from the book's main spread and its two prices:

1. a margin model — a normal curve at the league's sigma, times a per-margin
   multiplier that restores football's key numbers (3 and 7) — gives the odds
   that the pick covers at the alternate line, pushes excluded;
2. those odds are scaled so the ladder passes exactly through the book's own
   fair price at its own line;
3. the main market's overround is applied, so every rung carries the book's
   hold on both sides;
4. the result is rounded against the bettor.

The rung at the book's line is the book's price, untouched. **A pick'em rung
pays exactly the book's moneyline** (2026-12-21, the owner's rule): side at
line 0 is the same bet as side to win, so it carries the book's moneyline
price for that side, not a modelled one. In basketball, where a game cannot
end level, the half point either side of pick'em (−0.5 and +0.5) is that same
bet and pays the same price (`isMoneylineRung`). The moneyline also bounds the
rest of the ladder so it stays in order: a rung that gives the bettor points
never costs less than the moneyline, and one that lays points never costs
more. When the book posts no moneyline, or posts one that contradicts its own
spread price (cheaper to win outright than to cover while laying points), the
ladder is the model's alone. The model is two
integer tables generated by `scripts/alt-spread-model.mjs`; the runtime only
multiplies and adds them, in BigInt past the sums (rule 2). Sources, the fit
and sample ladders are in `docs/alt-spreads.md`. (Basketball's sigmas were
re-measured against the live DraftKings rows on 2026-12-21 and widened — NBA
12 → 13.5, college 10 → 12 — because the ladder moved too much per point.) **It adds no API call, no D1
write and no cron**: the price is a pure function of a line the board already
has.

**On the wire** a leg names its line: `legs[i].altLineTenths`, from the
bettor's side (§11.4). Like `teaserPoints` it is an instruction, not a price —
the server reads the book's CURRENT spread and prices the rung itself, so rule
8 holds. `expected` on such a leg is the alternate line and its price, so a
book that moved (which re-prices every rung) is the ordinary
`409 LINE_CHANGED`, and that is also what catches a stale client whose bundled
tables differ from the server's. A rung that is off the ladder — too far from
the book's current line, a league without one, a book spread that is not on the
half-point grid — is `409 MARKET_UNAVAILABLE`. A request for the book's own
line is an ordinary leg. **No error code is added.** `LINE_CHANGED`'s
`details.legs[i]` gains an optional `book` — the book's current spread from
that leg's side (line, price, other side's price, and that side's moneyline
when one is posted, `moneylinePrice`) — on any spread leg in a
ladder league, because `current` on an alternate leg is the rung's price and
does not say where the book went; the slip re-anchors its picker from it.

**In the database it is an ordinary leg with a moved line.**
`bet_legs.line_tenths` is the alternate line (what `gradeLeg` reads, rule 7),
`original_line_tenths` the book's line it was moved from, `american_price` the
computed price, and `provider` the book the ladder was anchored to. No
migration: `original_line_tenths` has been nullable and unconstrained since
M5b. **`original_line_tenths IS NOT NULL` therefore means "teased" only on a
teaser**; on a straight or parlay it means "alternate", and the leg's price is
real — unlike a teaser leg's +100 placeholder (rule 8e). Settlement needs no
change: the bet's price is still `priceFromLegs` over the legs' stored prices.

**Parlays.** An alternate leg is a spread leg, so §5.2c applies unchanged: it
may sit beside the same game's total or any other game's legs, and never
beside that game's moneyline, a second spread on it, or the other side of its
spread (unteased middles stay refused, §5.2d). A bet therefore cannot pair
Steelers −2.5 with Steelers −3.5, or −2.5 with the other side at +8.5.

**Teasers.** `validatePlaceBet` refuses `altLineTenths` on a teaser leg
(`400 VALIDATION` on `legs[i].altLineTenths`), and `applyTease` refuses a leg
that arrives already moved. A teaser moves the BOOK's line and pays off the
card; an alternate leg's own price would be thrown away.

**The slip.** A spread leg from a league with a ladder carries the book's
three numbers, plus its side's moneyline when one is posted (`SlipLeg.altBook`), and shows a picker of every rung with its
price, computed by the same `altSpreadLadder`. Choosing one rewrites the leg's
line, price and label (`SET_ALT_LINE`). Entering teaser mode — by the toggle or
by the middle shortcut — puts every alternate leg back on the book's line and
says so. "Edit bet" keeps the chosen line and re-reads its price from today's
ladder; a rung the book has since moved out of reach keeps its snapshot and
the server answers for it. My Bets marks the leg "Alt · book −3.5" beside its
price.

**The game card (2026-11-29, the owner's request: "like DraftKings shows
it").** A bettable card whose spread has a ladder carries a collapsed "Alt
spreads" toggle (`AltSpreadPanel.tsx`). Open, it lists every rung in two
columns, away and home, one row per number seen from both sides (away +4.5
beside home −4.5), each a button with its line and price. A tap is
`PICK_ALT_LINE`: it adds that pick at that line, moves a pick already in the
slip, or — on the rung already picked — takes it back off. A new pick REPLACES
whatever holds the game's side slot (the other side of the spread, or the
moneyline) and never takes the middle shortcut, since an alternate line cannot
be teased; in teaser mode every rung is disabled and says why. The card's main
spread cell shows the book line, so it is lit only while the pick is on that
line, and tapping it while the pick sits on another rung moves the pick back to
the book line. The panel and the slip's dropdown write the same leg, so they
cannot disagree.

**When the board moves under the slip.** "On an alternate rung" means a rung of
the ladder the card is SHOWING (`isAltRungOf`: the leg's `altBook` line is the
board's line and its own line is another rung). A pick whose line differs only
because the book moved after it was added is a stale ordinary pick: the main
cell stays lit for it and a tap takes it off, exactly as before this panel
existed, in every league and in teaser mode. A tap on a panel rung sends the
board's own leg, and `PICK_ALT_LINE` REPLACES a held pick anchored to older
book numbers with it, so the rung is priced from the ladder on screen and never
from a stale one. Taking a pick back off is judged on the book LINE alone, the
same test the panel lights a rung by, so a lit rung always deselects even when
only the book's prices have moved. On a locked or stale card the panel is not
shown, so the main cell is lit for any held spread pick, alternate or not.

### 5.3 Payout

```
payoutCents(stakeCents, price) = (BigInt(stakeCents) * price.num) / price.den     // BigInt division truncates
profitCents = payoutCents - stakeCents
```

BigInt `/` truncates toward zero and all operands are non-negative, so this **is**
floor. Result is converted to `number` only at the end, and only after the BigInt
cap check (§5.2b), so it is at most `MAX_PAYOUT_CENTS` = 1e8 — far below
`Number.MAX_SAFE_INTEGER` however many legs the parlay has.

**Why not floats.** Choosing this regression vector is subtle, and the obvious
candidates are traps. There are two common float formulations of decimal odds —
`1 + 100/|A|` and `(|A|+100)/|A|` — and they are _not_ always the same double. A
vector that only breaks one of them is useless: an implementation written the
other way passes it by luck. (`460¢ @ −115` is exactly such a trap: `1 + 100/115`
gives 859, `215/115` gives 860. Do not use it.)

The headline vector is an ordinary football parlay at the **minimum stake**, and
it breaks both:

```
3-leg parlay  -110 / +120 / -105
  exact rational : 9471000/1155000, which reduces to exactly 41/5 = 8.2
  stake 100¢ ($1.00, = MIN_STAKE_CENTS)
    exact : floor(100n * 9471000n / 1155000n) = 820   ✓
    float : Math.floor(100 * 8.2)             = 819   ✗   (both formulations)
```

**Divergence is stake-dependent, and that is the real lesson.** On this same
parlay — every value below computed, none estimated:

| stake ¢ | exact      | float  |          |
| ------- | ---------- | ------ | -------- |
| 100     | **820**    | 819    | diverges |
| 1000    | 8200       | 8200   | agrees   |
| 1500    | **12300**  | 12299  | diverges |
| 25000   | **205000** | 204999 | diverges |
| 50000   | **410000** | 409999 | diverges |
| 100000  | **820000** | 819999 | diverges |

A previous revision of this plan asserted "stake 1000¢ → 820, float 819". That is
wrong three times over (the payout at 1000¢ is 8200, not 820; the two agree at
that stake; and the quoted rational was wrong), and it was simultaneously
enshrined in this document, the `odds.ts` docblock and the TDD contract — where it
would have made a _correct_ implementation fail its own regression test. It is
called out rather than silently deleted because the lesson generalises: **an
arithmetic claim that is not pasted from a REPL does not belong in a spec.**

Other dual-breaking vectors, all computed:
`-110/+164/-112` at 100¢ → exact **954**, float 953;
`185¢ @ −370` → exact **235**, float 234;
`746¢ @ −2984` → exact **771**, float 770.
And a single-formulation trap worth knowing: `5000¢ @ +164` → exact 13200, but
`1 + 164/100` gives 13199 while `264/100` gives 13200.

At typical straight-bet prices the float path often agrees with the exact one.
Say that out loud rather than pretending floats are always wrong: the value of
exact arithmetic here is the _guarantee_, not the empirical hit rate. A book that
is right 99.99% of the time is a book that shorts a friend a cent and cannot
explain why.

`tests/unit/odds.spec.ts` pins every vector above plus a property test sweeping
every `stake ∈ [100, 200000]` against a BigInt oracle for a set of prices, and a
test asserting that the two float formulations disagree with each other — which is
itself the argument.

### 5.4 Worked examples (these are the test vectors)

Every row below was produced by a REPL, not by hand. Profit = payout − stake.

| Case                              | Price rational           | Decimal    | Stake ¢ | Payout ¢                             | Profit ¢ | Display  | Float?                    |
| --------------------------------- | ------------------------ | ---------- | ------- | ------------------------------------ | -------- | -------- | ------------------------- |
| Straight −110                     | 210/110                  | 1.909091   | 2500    | **4772**                             | 2272     | −110     | agrees                    |
| Straight +164                     | 264/100                  | 2.640000   | 5000    | **13200**                            | 8200     | +164     | `1+164/100` gives 13199   |
| 3-leg −110/−110/+150              | 11025000/1210000         | 9.111570   | 1000    | **9111**                             | 8111     | **+811** | agrees                    |
| …leg 3 pushes → 2 legs            | 44100/12100              | 3.644628   | 1000    | **3644**                             | 2644     | **+264** | agrees                    |
| …all legs push                    | 1/1                      | 1.000000   | 1000    | **1000**                             | 0        | —        | agrees                    |
| 10-leg −110                       | (210/110)^10             | 643.081618 | 100000  | **64308161**                         | 64208161 | +64208   | agrees                    |
| **Regression** −110/+120/−105     | 9471000/1155000 (= 41/5) | 8.200000   | **100** | **820**                              | 720      | **+720** | **819 — both diverge**    |
| …same parlay, max stake           | 9471000/1155000          | 8.200000   | 100000  | **820000**                           | 720000   | +720     | **819999 — both diverge** |
| **Regression** −110/+164/−112     | 11753280/1232000         | 9.540000   | 100     | **954**                              | 854      | +854     | **953 — both diverge**    |
| **Regression** long straight      | 470/370                  | 1.270270   | 185     | **235**                              | 50       | −370     | **234 — both diverge**    |
| **Regression** very long straight | 3084/2984                | 1.033512   | 746     | **771**                              | 25       | −2984    | **770 — both diverge**    |
| Over the cap: 10 legs @ +2000     | (2100/100)^10            | 1.67e13    | 100000  | **rejected** `PAYOUT_LIMIT_EXCEEDED` | —        | —        | —                         |

Two sanity checks a reader can apply to this table without a REPL, and which an
earlier revision failed: **profit is never negative on a winning bet**, and a
payout at a positive American price is always more than double the stake.

Note the 10-leg −110 row: 64,308,161¢ from the full $1,000 bankroll sits under
`MAX_PAYOUT_CENTS` (100,000,000¢). Since `MAX_PARLAY_LEGS` became 25 (migration
0010, §16.2) the cap is what actually bounds a long parlay: an 11-leg −110 at the
same stake would return 122,770,127¢ and is refused with `PAYOUT_LIMIT_EXCEEDED`,
and a 25-leg −110 is refused even at the 100¢ minimum (1,048,733,737¢). All three
REPL-verified.

### 5.5 Decimal → American (display only)

```
num >= 2*den :  +round( 100*(num-den) / den )
else         :  -round( 100*den / (num-den) )
```

`round` is half-up on the magnitude, done in BigInt (`(10x + 5) / 10`). This value is
**display only** — it is stored in `bets.american_price` for rendering and is never an
input to a payout computation.

### 5.6 Implied probability and hold (display only)

```
impliedProb(price) = den / num          (a float; UI only)
hold(marketPrices) = Σ impliedProb - 1
```

Example: CIN −198 / TB +164 → 0.66443 + 0.37879 = 1.04322 → **4.32% hold**. Shown on
the game card as a nerd stat; never used in grading.

### 5.7 Grading arithmetic (integer tenths)

```
spread:  margin10 = (sideScore*10 + line_tenths) - (oppScore*10)
         margin10 > 0 → win;  < 0 → loss;  == 0 → push
total:   sum10 = (home + away) * 10
         over:  sum10 > line_tenths → win; < → loss; == → push
         under: mirrored
ml:      sideScore > oppScore → win;  < → loss;  == → push (NFL ties)
```

Because half-point lines are exactly representable in tenths, `== 0` is a real,
reachable, exact comparison. No epsilon anywhere.

### 5.8 Teasers (M5b)

A **teaser** is a parlay whose spread/total legs are all moved the same number of
points in the bettor's favour, priced from a **fixed card** instead of from the
product of its legs. Implemented across `constants.ts` (`TEASER_PAYOUTS`),
`odds.ts` (`teaserPrice`, `teasedLineTenths`) and `grading.ts` (`BetPricing`).

**The card.** `TEASER_PAYOUTS[pointsTenths][legCount]`, integer American, 13
tiers × 9 leg counts. Generated by `node scripts/teaser-card.mjs --markdown`;
`tests/unit/docs.spec.ts` checks it against the constant cell for cell:

| legs | 3 pt   | 4 pt  | 5 pt  | 6 pt  | 6.5 pt | 7 pt  | 8 pt  | 9 pt | 10 pt | 11 pt | 12 pt | 13 pt | 14 pt |
| ---- | ------ | ----- | ----- | ----- | ------ | ----- | ----- | ---- | ----- | ----- | ----- | ----- | ----- |
| 2    | +155   | +130  | +105  | −120  | −130   | −140  | −165  | −185 | −250  | −300  | −375  | −475  | −600  |
| 3    | +325   | +250  | +200  | +150  | +135   | +120  | +105  | −115 | −150  | −185  | −225  | −275  | −350  |
| 4    | +575   | +450  | +350  | +260  | +225   | +200  | +155  | +130 | −105  | −125  | −155  | −200  | −250  |
| 5    | +1000  | +725  | +550  | +400  | +350   | +325  | +225  | +185 | +140  | +110  | −115  | −145  | −185  |
| 6    | +1700  | +1200 | +825  | +600  | +500   | +450  | +300  | +250 | +190  | +145  | +115  | −115  | −145  |
| 7    | +2800  | +1900 | +1300 | +900  | +800   | +700  | +425  | +325 | +250  | +190  | +145  | +110  | −120  |
| 8    | +4500  | +2900 | +1900 | +1400 | +1100  | +900  | +600  | +425 | +325  | +225  | +175  | +135  | +105  |
| 9    | +7500  | +4500 | +2800 | +1900 | +1500  | +1200 | +750  | +550 | +400  | +300  | +225  | +160  | +120  |
| 10   | +12500 | +7000 | +4000 | +2500 | +2000  | +1500 | +1000 | +700 | +500  | +350  | +250  | +195  | +145  |

The 6 / 6.5 / 7 / 8 / 9-point columns are Bovada's published "classic
standard" card verbatim — the only fully populated 2-10-leg grid any book
prints. The other eight tiers are GENERATED from one model fitted to those 45
cells (`docs/teaser-odds.md` §5): a teased leg wins with probability
Φ(points / 14.65) — margin-against-the-spread treated as normal, σ fitted — and
the book keeps a flat 3.25 % hold, so an n-leg price is (1 − hold) / pⁿ, rounded
as a card is printed (to 5 under ±200, to 25 to +1000, to 100 to +3000, to 500
above; a cell that would round to ±100 is printed −105, because even money has
no American form, §5.5). Sanity checks the model was NOT fitted to: DraftKings'
10-point 3-leg "Super" teaser is −120 and its 13-point 4-leg "Monster" is −140,
both with ties LOSING; our card says −150 and −200 with ties REDUCING (below),
which is the side to err on. Script output, not arithmetic done by hand
(CLAUDE.md rule 2): the worst cell is the 10-leg 3-point +12500, which at the
full 100,000¢ bankroll returns 12,600,000¢ — an 8× margin under
`MAX_PAYOUT_CENTS`. Every cell is monotone: more points is a worse price at the
same leg count, more legs a better one at the same tier (both pinned by
`tests/unit/odds.spec.ts`).

Tiers are stored and transported in **TENTHS** (30 … 140), for the same reason
lines are: 6.5 has no integer representation in points, and a client that sends
`6` where `60` is meant would otherwise tease by 0.6 of a point. `teaserPoints:
6` is rejected (`TEASER_INVALID`).

**Line adjustment**, at placement, in integer tenths (REPL-verified):

```
spread:  teased = lineTenths + points     // the line already carries the bettor's
                                          // sign, so ADDING always helps:
                                          //   home -7.5 (-75) @6 -> -1.5 (-15)
                                          //   away +3.5 (+35) @6 -> +9.5 (+95)
total over:  teased = lineTenths - points //   o45.5 (455) @6 -> o39.5 (395)
total under: teased = lineTenths + points //   u45.5 (455) @6 -> u51.5 (515)
moneyline:   REJECTED — there is no line to move
```

`teasedLineTenths` checks the `(market, side)` pair **before** it branches on the
market, so an incoherent leg — `('spread','over')`, `('total','home')` — throws
`VALIDATION` rather than being answered by whichever branch it happened to reach.
The schema forbids those legs outright
(`CHECK ((market = 'total') = (side IN ('over','under')))`), so reaching the
function with one is a caller bug, and returning a plausible number for a leg
that cannot exist is the worst available response. Pinned by a test.

The teased value goes into `bet_legs.line_tenths` and the book's into
`bet_legs.original_line_tenths`. That is the single most important design choice
here: **grading reads one column and has no idea teasers exist.** A 6.5-point
tier off a half-point line lands on a whole number, which is a real push risk —
exactly and deliberately representable.

**Pricing.** `bets.american_price = TEASER_PAYOUTS[tier][legCount]` and
`potential_payout_cents = payoutCents(stake, americanToPrice(that))`. Each LEG
stores `american_price = 100` — a placeholder the schema's
`CHECK (abs(american_price) BETWEEN 100 AND 100000)` requires, not a price.
Nothing reads it; `priceFromLegs` is meaningless for a teaser.

**Push rules** (confirmed across Bovada, covers.com, Wizard of Odds and
FanDuel-derived sources):

- **any loss → the whole teaser loses**, however many legs pushed. A loss is
  never cured by a push elsewhere.
- **a push or void reduces** the bet to the card's row for the SURVIVING leg
  count, same tier. A 4-leg 6-point teaser with one push pays as a 3-leg one.
- **fewer than two survivors → NO ACTION**: status `push` (or `void` when every
  leg voided), payout = stake, `american_price = 100`. There is no such thing as
  a one-team teaser, and a 2-leg teaser with one push is universally refunded
  rather than re-graded as a priced single.
- a postponed or cancelled game grades exactly like a push.

**Worked examples, all REPL-verified at a 1000¢ stake, 6-point tier:**

| Outcome         | Effective price                            | Payout ¢ |
| --------------- | ------------------------------------------ | -------- |
| 3 legs, all win | **+150**                                   | **2500** |
| …one leg pushes | **−120** (2-leg row)                       | **1833** |
| …two legs push  | 1/1 (no action)                            | **1000** |
| any leg loses   | +260 if placed as 4 legs (placement price) | **0**    |

Contrast: those same three −110 legs as a PARLAY pay 6957¢. The card is the
price, not the legs.

**Scope.** 2-10 legs; spread and total only; cross-league allowed (NFL and CFB
share a point schedule, which is the industry condition for mixing); a spread
and a total from the same game may be teased together, under §5.2c's one-per-
slot rule, exactly as in a parlay, and a teaser alone may also take both sides
of either market — a middle, §5.2d. The payout cap is checked on the same
shared path but is unreachable in practice — the worst cell at the full
bankroll, 10 legs at 6 points (+2500) on 100,000¢, returns **2,600,000¢** against
a 100,000,000¢ cap (verified).

**Big tiers keep push protection.** The 10-to-14-point tiers overlap the range
of DK-style "Super"/"Monster" specialty teasers, whose defining rule is that
ties LOSE. Ours do not: every tier on this card grades by the push rules above
(a push reduces, never loses). That is a deliberate single rule set — one
`gradeBet` for every tier — and the card's prices at those tiers are set worse
than DK's precisely to pay for the protection (see the card note). Nothing here
implements a ties-lose product, and `docs/teaser-odds.md` §4 is still the
warning against conflating the two.

---

## 6. Bet lifecycle state machine

```
                       ┌──────────────────────────────────────┐
                       │             pending                  │
        POST /api/bets │  (stake debited, legs snapshotted)   │
   ────────────────────►                                      │
                       └───┬────────┬────────┬────────┬───────┘
                           │        │        │        │
     user cancel/edit,     │        │        │        │  all legs graded
     only while            │        │        │        │  by settlement job
     now < earliest_kickoff│        │        │        │
                           ▼        ▼        ▼        ▼
                     ┌─────────┐ ┌─────┐ ┌──────┐ ┌──────┐
                     │cancelled│ │ won │ │ lost │ │ push │   (+ void)
                     └─────────┘ └─────┘ └──────┘ └──────┘
                        refund   payout   nothing  refund
```

- **Terminal states**: `won`, `lost`, `push`, `void`, `cancelled`. No transitions out.
- `push` = every decided leg pushed (straight: the one leg pushed).
- `void` = the bet resolved with no live legs because game(s) were cancelled — paid
  out identically to `push` (stake returned). Kept as a distinct status so the UI and
  the record line can say "voided" and so `void` bets are excluded from W-L-P and ROI.
- `cancelled` = user-initiated, before lock. Excluded from every stat.
- **Edit** is not a transition: it is `cancel(old) + place(new)` inside a single
  `batch()`, linked by `replaces_bet_id`/`replaced_by_bet_id`. The new bet re-validates
  against **current** lines and current kickoff times (§11.4).

**Lock rule**: a pending bet may be cancelled or edited iff **every leg's current
`games` row** satisfies `status = 'scheduled' AND kickoff_at > now + BET_CUTOFF_BUFFER_MS`.

Read that carefully, because it is easy to implement wrong and the SQL in §14.2
is written to match: **`bets.earliest_kickoff_at` is not part of the guard.** It
is a placement-time snapshot that ingestion never updates. If ESPN moves a game
two hours earlier and it kicks off, `earliest_kickoff_at` is still comfortably in
the future — so a guard written against that column alone lets a user watch the
first quarter go badly and then cancel for a full refund. The guard must be a
`NOT EXISTS` over `bet_legs JOIN games`. `earliest_kickoff_at` survives only as an
index/sort key and as the `lockAt` the UI displays.

`BET_CUTOFF_BUFFER_MS = 60_000` (1 minute). Rationale in §14.1.

---

## 7. Grading + settlement algorithm

Job name: `settle`. Cron `5-59/15 * * * *` (:05, :20, :35, :50). Also
`POST /api/admin/jobs/settle`.

### 7.1 Select settleable bets (1 query)

```sql
SELECT b.id, b.bankroll_id, b.stake_cents, b.bet_type
  FROM bets b
 WHERE b.status = 'pending'
   AND b.settle_attempts < :maxAttempts        -- head-of-line guard
   AND NOT EXISTS (
     SELECT 1 FROM bet_legs l JOIN games g ON g.id = l.game_id
      WHERE l.bet_id = b.id
        AND g.status NOT IN ('final','canceled')
   )
 ORDER BY b.settle_attempts ASC, b.earliest_kickoff_at ASC
 LIMIT :chunk;                       -- chunk = 20
```

**Head-of-line blocking.** A bet can match this query and _still_ grade
`pending`: every game is final, but a score never parsed, or a status is
`unknown`. With a plain `ORDER BY earliest_kickoff_at LIMIT 20`, twenty such bets
at the head of the queue would be re-selected every 15 minutes forever and
**nothing behind them would ever settle**. So:

- `bets.settle_attempts` (INTEGER, default 0) and `bets.settle_error` (TEXT) are
  in `0001` — added before the freeze precisely because retrofitting them later
  would mean a migration on a live money table.
- A selected-but-ungradeable bet increments `settle_attempts` and records
  `settle_error`. **That single UPDATE is the only thing a `pending` outcome ever
  writes**; it touches no money, no bet status and no leg results.
- `ORDER BY settle_attempts ASC` pushes repeat offenders behind fresh work.
- At `MAX_SETTLE_ATTEMPTS = 480` a bet leaves the selection set and is reported in
  `job_runs.stats.stuck[]` for a human. It stays `pending` — money is never
  silently forfeited.

**Why 480, and how the counter resets.** 480 attempts at the 3-minute settle
cadence (since M13b, §24.7) is **24 hours** (computed: 480 × 3 / 60 = 24.00 h);
it was 96 at the old 15-minute cadence, the same 24 h. An earlier value of 5
gave up after **1.25 h**, which is comfortably inside the window in which a
briefly malformed ESPN score is plausible — and, worse, nothing reset it, so a
transient feed glitch could park a bet permanently with no documented way out.
Both halves are now fixed:

1. **Automatic reset, every run.** The first statement of every settle run is:

   ```sql
   UPDATE bets SET settle_attempts = 0, settle_error = NULL
    WHERE status = 'pending' AND settle_attempts > 0
      AND EXISTS (SELECT 1 FROM bet_legs l JOIN games g ON g.id = l.game_id
                   WHERE l.bet_id = bets.id
                     AND g.updated_at > bets.settle_attempted_at);
   ```

   `bets.settle_attempted_at` exists in `0001` for exactly this. The moment ESPN
   republishes a sane score — which bumps `games.updated_at` via the ingest
   upsert — the bet gets a fresh 24-hour budget on the very next run. One
   statement per run, and it normally matches zero rows. This relies on
   `games.updated_at` advancing **only on a real data change** (§8.5 L1 `CASE`),
   never on the 6-hour L3 "still here" touch; otherwise the 96 cap is unreachable
   and `stuck[]` never fires.

2. **Manual reset.** `POST /api/admin/bets/:id/retry-settlement` (§11.6) zeroes
   the counter, for the case where the game row itself needed fixing.
3. **Admin void (F1).** `POST /api/admin/games/:id/void` (§11.6) sets the game
   `canceled` with `updated_at = now` in one guarded UPDATE, so the reset sweep
   above re-selects every parked bet on it and the same run voids the leg —
   the remedy when the game, not the bet, is the problem (§24.11).

A _partially_ final parlay never enters this path at all: it fails the
`NOT EXISTS`, is never selected, and never touches `settle_attempts`. It is the
early-loss pass's business instead (§7.1b): if one of its finished legs already
LOST, it settles `lost` right then; otherwise it stays pending with zero writes.
A parlay can never be partially PAID — only a loss ends a bet early, and a loss
pays nothing.

`postponed` deliberately does _not_ appear in the `IN` list: a postponed game keeps
its bet pending until either it is played (→ `final`) or the maintenance job converts
it to `canceled` (§7.5).

### 7.1b Early loss and the leg follow-up (added 2026-09-26)

**A parlay or teaser is dead the moment one leg loses, so it settles `lost` then**
— not when its last game ends. The stake already left at placement (the
`bet_stake` ledger row), so a loss moves no money; settling early is what makes
the bet read `lost`, count on the leaderboard, and leave the open-bets list.

1. **Early-loss pass.** After §7.1's chunk, with whatever is left of it
   (`chunk − selected`), the job reads up to `EARLY_LOSS_SCAN_LIMIT` (50)
   pending bets that have at least one leg on a `final` game AND at least one
   on a game that is not yet `final`/`canceled` — the exact complement of §7.1's
   set — newest-finished leg first. Each is graded with the ordinary
   `gradeBet`; one that grades `lost` settles through the ordinary §7.4 batch
   (`status='lost'`, `payout_cents=0`, the placement price kept, a
   `bet_legs.result` for every DECIDED leg, no ledger row). Anything else is
   skipped with **no write at all** — not even `settle_attempts`, which belongs
   to §7.1's queue — so a partially final parlay whose finished legs won costs
   reads only. Fully final bets always take the chunk first, so this pass can
   never delay a payout. A candidate past the scan cap loses nothing: it still
   settles through §7.1 once its last game finishes.
2. **Leg follow-up.** The legs an early loss left open keep `result = NULL`.
   Every run then reads up to `LEG_FOLLOW_UP_LIMIT` (40) ungraded legs of
   SETTLED bets (`won`/`lost`/`push`/`void`, never `cancelled`) whose game is now `final`/`canceled` (kickoff within the
   last 14 days; the read is driven from the ungraded legs via
   `idx_bet_legs_ungraded`, not from the finished games, and since 0016 that
   index leaves out the legs maintenance has retired as never-gradable — §8.6b), grades each with `gradeLeg`, and
   writes `result`/`graded_at` only — guarded on `result IS NULL` and on the bet
   not being pending. No bet row, no ledger, no money. A leg still grading
   `pending` (an unusable score) is retried next run.
3. **Display.** A leg with `result = NULL` on an open OR settled (not
   cancelled) bet carries the live `projected` grade, so an early-lost parlay
   shows its remaining games playing out.

A garbage score cannot fake a loss: `gradeLeg` grades a final with an unusable
score `pending`, so only a clean final ends a bet early.

### 7.2 Load legs (1 query)

```sql
SELECT l.*, g.status, g.home_score, g.away_score
  FROM bet_legs l JOIN games g ON g.id = l.game_id
 WHERE l.bet_id IN (…)          -- ≤ 20 ids, ≤ 100 bound params OK
 ORDER BY l.bet_id, l.leg_index;
```

**The line comes from `l.*` (the snapshot). Only `status`/`home_score`/`away_score`
come from `games`.** The exact price is
`priceFromLegs(legs.map(l => l.american_price))`; there is no stored rational to
read (§5.2). There is no code path anywhere in `settle.ts` that reads
`game_lines`. This is enforced by a lint-visible module boundary: `settle.ts` does not
import the `game_lines` accessor at all, and `tests/worker/settle.spec.ts` includes a
test that mutates `game_lines` after placement and asserts the payout is unchanged.

### 7.3 Grade (pure function, `src/shared/grading.ts`)

```
gradeLeg(leg, game) -> 'win' | 'loss' | 'push' | 'void' | 'pending'
  // game: GradableGame = GameResult + a REQUIRED `action` (M12b, §23.6)
  game.status === 'canceled'                    -> 'void'
  game.status !== 'final'                       -> 'pending'
  game.action.kind === 'undecidable'            -> 'pending'   (MLB final with NULL period)
  game.action.markets[leg.market] === 'no-action' -> 'void'    (no score needed)
  scores not finite integers                    -> 'pending'   (log + skip; never guess)
  'no-action-unless-decided' && !totalDecided   -> 'void'      (totals only)
  otherwise                                     -> §5.7

gradeBet(bet, legs, games, pricing) -> BetOutcome
  // `pricing` comes from the BET ROW, never from the legs:
  //   bet_type = 'teaser' -> { kind: 'teaser', pointsTenths: teaser_points_tenths }
  //   otherwise           -> { kind: 'parlay' }   (the default)
  if any leg 'loss'                             -> { status: 'lost',  payout: 0 }   // even with legs pending (§7.1b); legs = the decided ones
  if any leg 'pending'                          -> { status: 'pending' }          // no writes
  live = legs where result === 'win'
  minSurvivors = pricing.kind === 'teaser' ? 2 : 1
  if live.length < minSurvivors:
      allVoid = every leg is 'void'
      -> { status: allVoid ? 'void' : 'push', payout: stake }
  price = pricing.kind === 'teaser'
            ? americanToPrice(TEASER_PAYOUTS[pointsTenths][live.length])
            : Π live[i].price
  payout = floorDiv(stake * price.num, price.den)
  -> { status: 'won', payout }
```

**The `action` (M12b).** `settle.ts` builds each game as
`{ status, homeScore, awayScore, action: gameAction(bet_legs.league, { status, period }) }`
— §7.2's query reads `g.period` beside the score, and the league is the leg
snapshot's. `gameAction` (`src/shared/action.ts`) is `FULL_ACTION` for football,
so every football grade is exactly what it was; for MLB it is §23.6's decision
table (a Final/7 has a graded moneyline, a void run line and a total graded only
if already decided). `gradeLeg` never reads `league`. `action` is REQUIRED on
`GradableGame`, so a call site that forgot it is a compile error rather than a
fail-open grade; the open-bet projection (`projectLeg`) builds the same object.

Note the ordering: **a losing leg beats everything**, evaluated before push removal
and before the pending check — a parlay with 1 loss and 4 pushes still loses, and
so does one with 1 loss and 4 games still going (§7.1b). Until 2026-09-26 the
pending check came first and a dead parlay waited for its last game. And a straight bet is just the
1-leg case of the same function; there is no separate straight code path.

**Push semantics, confirmed 2026-09-14 (§19 Q4), in one sentence:** a pushed
STRAIGHT bet is refunded as if it never happened and is excluded from record and
ROI entirely; a parlay or teaser DROPS the pushed leg and is re-priced from the
survivors (the card's lower row, for a teaser); and an all-push bet — like one
that reduces below a teaser's two-leg minimum — is refunded at even money.

**`pricing` is an ARGUMENT, not an inference (M5b).** The legs of a teaser and of
a parlay are deliberately indistinguishable — the teased line is already in
`bet_legs.line_tenths`, which is what keeps `gradeLeg` teaser-unaware — so the
only place the difference lives is the bet row. Omitting the argument defaults to
`{kind:'parlay'}` and would pay a 3-leg teaser at 2.0³ instead of the card's
+150. §7.1's selection query must therefore read `bet_type` and
`teaser_points_tenths` alongside `stake_cents`. Everything downstream is
unchanged: every card value round-trips exactly through `priceToAmerican`, and a
teaser reduced below two survivors comes back as `push` with `payout = stake`,
which is a shape settlement already handles. Full rules in §5.8.

### 7.4 Persist — one `batch()` per bet, idempotent by construction

```sql
-- 1. conditional transition, stamped with this run's id.
--    NOTE `american_price = :effectiveAmerican` — see "Re-pricing" below.
UPDATE bets
   SET status         = :outcomeStatus,
       payout_cents   = :payout,
       american_price = :effectiveAmerican,
       settled_at     = :now,
       settle_run_id  = :runId,
       updated_at     = :now
 WHERE id = :betId AND status = 'pending';

-- 2. per-leg results, only if *this run* won the transition
UPDATE bet_legs SET result = :r, graded_at = :now
 WHERE bet_id = :betId AND leg_index = :i
   AND EXISTS (SELECT 1 FROM bets WHERE id = :betId AND settle_run_id = :runId);
   -- (repeated per leg, ≤ 10)

-- 3. money, only if this run won the transition and only when payout > 0
INSERT INTO ledger (id, bankroll_id, kind, ref_id, bet_id, amount_cents, created_at, memo)
SELECT :ledgerId, b.bankroll_id, 'bet_payout', b.id, b.id, :payout, :now, :memo
  FROM bets b
 WHERE b.id = :betId AND b.settle_run_id = :runId AND b.status = :outcomeStatus;
```

Three independent layers of idempotency, on purpose:

1. `WHERE status='pending'` — a second concurrent run's UPDATE matches 0 rows.
2. `settle_run_id = :runId` guard on steps 2 and 3 — a run that _lost_ the race
   writes nothing, because the row now carries the winner's run id.
3. `UNIQUE(bankroll_id, 'bet_payout', bet_id)` on `ledger` — if 1 and 2 were both
   somehow defeated, the insert aborts the batch and no money moves.

**Re-pricing, and why `american_price` must be written back.** Deleting the
stored rational (§5.2) made `bets.american_price` the only persisted price, and it
is written once at placement from _all_ legs. A parlay with a pushed leg is paid
at the price of the surviving legs only — so without this write-back, the
canonical worked example in §5.4 would pay **3644¢** while `BetView.americanPrice`
still read **+811** and `decimalOdds` still read **9.112**, forever. The user
would see a price they were never paid.

So: `:effectiveAmerican = priceToAmerican(priceFromLegs(legs.filter(r => r === 'win')))`,
computed in-process from the surviving legs' `american_price` integers, and
persisted in statement 1. Persisted history beats recompute-on-read here — the
ledger already makes the payout auditable, and the displayed price should be the
one that was paid, not one re-derived by whatever the read path happens to
implement. `BetView.decimalOdds` is derived from `americanPrice` for display.

Corollaries, both stated so nothing downstream looks like a latent bug:

- **`:payout` is guaranteed ≤ `MAX_PAYOUT_CENTS`.** Every legal American price has
  decimal odds strictly > 1 — the minimum over the whole legal domain
  `[-100000, -100] ∪ [100, 100000]` is **1.001**, at `A = -100000` (computed) — so
  dropping pushed or voided legs _strictly shrinks_ the product. Hence
  `payout_cents ≤ potential_payout_cents ≤ MAX_PAYOUT_CENTS` always holds, and the
  `CHECK` on `payout_cents` can never abort a settlement batch. Worked:
  3-leg 9111¢ ≥ 2-leg-after-push 3644¢ ≥ all-push 1000¢ = stake.
- For a `push` / `void` outcome the effective price is `1/1` and
  `american_price` is written as `100` (even money) with `payout = stake`.
- A `lost` bet keeps its placement price: there are no surviving legs to re-price
  from, and the price it was _offered_ is the honest thing to display.

Statement count per bet: `1 + legCount + (payout>0 ? 1 : 0)` ≤ 27 for a settled
bet (25-leg parlay: 1 + 25 + 1). A **deferred** bet (§7.1) writes exactly **1**
statement — the `settle_attempts` / `settle_attempted_at` / `settle_error` UPDATE —
and no batch. A run therefore issues four fixed calls — reset sweep, select, stuck
report, load legs — plus at most one per selected bet, i.e. `4 + ≤20 batches`:
**24 D1 calls** at the chunk of 20 if a batch counts as one, or **244 statements**
worst case if it counts per-statement (4 + 20 × 12). That is why Spike **S2** must
confirm the accounting before we raise `chunk` above 20; `runSettle`'s docblock in
`src/worker/settle.ts` carries the same two numbers. With ≤ 10 users the realistic
volume is a few bets per run.

**If the Worker dies mid-run**: each bet's transition + leg results + payout are one
atomic batch, so every bet is either fully settled or fully pending. Bets not yet
reached are simply picked up by the next run 15 minutes later. There is no
"half-settled" state to repair. The lease (§9.2) expires on its own.

**What "already settled" means, and why it is not just layer 1.** A run reports a
bet as `skippedAlreadySettled` when it turns out not to be the run that paid, by
any of the three routes above: it lost the conditional UPDATE, the payout
`INSERT`'s `NOT EXISTS` found the ledger row already there, or the ledger UNIQUE
fired and aborted the batch. None is an error and none moved money. Layer 2 is
**not** redundant with layer 1: a bet pushed back to `pending` by hand — an
operator repairing a game, or `retry-settlement` after a manual fix — wins the
conditional UPDATE on the next run even though its `bet_payout` row already
exists, so statement 1's `changes = 1` alone would have the run claim a second
payment in `stats.settled`/`stats.paidCents` that the ledger correctly refused.
When money is owed, the PAYOUT statement's `changes` is what decides whether this
run paid. That statement is addressed by the INDEX the batch builder returns,
never by `results.length - 1`, so appending a statement later cannot silently
make every paying settlement read as already-settled. (`changes > 0`, not
`=== 1`: D1 reports **2** for the payout insert — measured — because
`ledger_ai_apply`'s `bankrolls` UPDATE is counted too.)

**A bet whose BATCH THROWS is deferred as well as reported.** It goes into
`stats.errors[]`, and it also takes the same single no-money
`settle_attempts` UPDATE a `pending` outcome takes. Leaving the counter alone
would pin twenty such bets at the head of `ORDER BY settle_attempts ASC`, where
they would re-fail ahead of every healthy bet on every run forever — the exact
head-of-line starvation §7.1's counter exists to prevent, entered through a
different door. If even that UPDATE fails, it is logged and the chunk continues;
the run is already reported through `errors`.

**The run's recorded status.** `runSettle` throws `SettleRunError` when
`stats.errors` is non-empty — **after** the whole chunk is processed, so a bad
bet never costs the healthy ones their settlement. `withJobRun` decides
`job_runs.status` purely on whether the body threw, so without this a run that
failed to settle every bet it selected would be recorded `ok` and
`GET /api/admin/jobs` — the one place an operator looks when money looks wrong —
would show green. The error carries its `stats` (see §9.2's `carriedStats`), so
the full per-bet detail is recorded alongside the one-line message.

**`SettleStats`, as written to `job_runs.stats`:**

| Field                      | Meaning                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `selected`                 | bets §7.1's query returned this run                                                                                                                                                                                       |
| `settled`                  | bets THIS run transitioned and paid                                                                                                                                                                                       |
| `deferred`                 | selected but graded `pending`; `settle_attempts` incremented                                                                                                                                                              |
| `reset`                    | deferred bets handed a fresh budget by the opening sweep (`meta.changes`)                                                                                                                                                 |
| `stuck[]`                  | ids parked at `MAX_SETTLE_ATTEMPTS`, capped at 50 — an alarm, not a work queue                                                                                                                                            |
| `stuckGames[]`             | the games behind `stuck[]` that `gameAction` calls `undecidable` (a short basketball final, a NULL-period MLB final); read only when `stuck[]` is non-empty. The Jobs page puts "Void game…" beside each (F1)             |
| `won`/`lost`/`push`/`void` | outcome counts among `settled`                                                                                                                                                                                            |
| `paidCents`                | Σ payout among `settled`                                                                                                                                                                                                  |
| `earlyLost`                | bets the §7.1b early-loss pass settled `lost` before all their games finished (already counted in `settled` and `lost`)                                                                                                   |
| `legsGraded`               | legs of already-settled bets graded by the §7.1b follow-up (no money)                                                                                                                                                     |
| `skippedAlreadySettled`    | see above                                                                                                                                                                                                                 |
| `rowsWritten`              | D1 `meta.rows_written` summed over **every** statement the run issued, the opening reset sweep included — the unit the hard-enforced 100k/day cap counts, and the field `jobs.ts::dayRowsWritten` sums across jobs (§8.6) |
| `errors[]`                 | `{betId, error}` per failed bet                                                                                                                                                                                           |

`reset` and the sweep's `rowsWritten` are tracked separately on purpose: the
sweep writes `settle_attempts`, which `idx_bets_pending` indexes, so the number
the cap counts exceeds the bets touched — and omitting it would under-report the
settle job's share of the budget.

### 7.5 Maintenance sweeps (job `maintenance`, daily `30 8 * * *`)

These convert "stuck" games into settleable ones so that money is never frozen
forever:

| Situation                                           | Detection                                                                                                                                                                                                                                   | Action                                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Game postponed and never replayed                   | `status='postponed' AND now > original_kickoff_at + VOID_AFTER_MS (7d)`                                                                                                                                                                     | set `status='canceled'`, `status_detail='auto-void: postponed >7d'` → legs void next settle run                         |
| MLB game postponed on its date (M12b, §23.7)        | `league='mlb' AND status='postponed' AND EXISTS` an `ingest_targets` row whose window holds the game's CURRENT `kickoff_at` with `last_status='ok' AND last_run_at >= window_end_at + MLB_POSTPONED_CONFIRM_MS` (03:00 ET the next morning) | set `status='canceled'`, `status_detail='auto-void: MLB postponed, not played on its date'` → legs void next settle run |
| MLB game moved to another ET date under the same id | `league='mlb' AND kickoff_at <> original_kickoff_at`, ET dates compared with `etDateKey` in code                                                                                                                                            | leave; report in `job_runs.stats.mlbRescheduled[]` (§23.7)                                                              |
| ESPN dropped the game from the feed                 | `status IN ('scheduled','in_progress','unknown') AND now > original_kickoff_at + VOID_AFTER_MS AND last_seen_at < now - 2d`                                                                                                                 | same                                                                                                                    |
| Game stuck `in_progress`                            | `status='in_progress' AND now > kickoff_at + 12h AND last_seen_at < now - 6h`                                                                                                                                                               | leave; alert via `job_runs.stats.stuck[]` (do **not** auto-void a game that might just be a feed glitch)                |
| Expired sessions                                    | `expires_at < now`                                                                                                                                                                                                                          | delete                                                                                                                  |
| Auth throttle rows                                  | `window_start < now - 1d`                                                                                                                                                                                                                   | delete                                                                                                                  |
| `job_runs` history                                  | keep newest 600 per job (`JOB_RUNS_KEPT_PER_JOB`; 200 before M13b, which runs refresh and settle 480 times a day each, §24.7)                                                                                                               | delete                                                                                                                  |

Every auto-void writes a `job_runs.stats` entry naming the game id, so it is visible
in `GET /api/admin/jobs`.

**Last step, since migration 0016: retire dead legs** (`retireDeadLegs`,
§8.6b). One UPDATE stamps `bet_legs.retired_at` on the ungraded legs that can
never be graded, which takes them out of the leg follow-up's index. It writes
no `result`, no bet, no money and deletes nothing; its rows are in the run's
`rowsWritten` and it adds no key to `job_runs.stats`.

---

## 8. ESPN ingestion design

### 8.1 Endpoints we call

| League | URL                                                                                                             | Notes                                                                 |
| ------ | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| NFL    | `{BASE}/apis/site/v2/sports/football/nfl/scoreboard?dates={YYYYMMDD}&limit=100`                                 | Per ET date.                                                          |
| NCAAF  | `{BASE}/apis/site/v2/sports/football/college-football/scoreboard?groups=80&limit=300&dates={YYYYMMDD}`          | FBS only (`groups=80` also covers bowls). Per ET date.                |
| MLB    | `{BASE}/apis/site/v2/sports/baseball/mlb/scoreboard?dates={YYYYMMDD}&limit=100`                                 | Per ET date; today only (§23.4/§23.5). From M12a.                     |
| NCAAB  | `{BASE}/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard?groups=50&limit=500&dates={YYYYMMDD}` | All of D-I (`groups=50`). Per ET date; today + 2 (§24.10). From M13c. |
| NBA    | `{BASE}/apis/site/v2/sports/basketball/nba/scoreboard?dates={YYYYMMDD}&limit=100`                               | Per ET date; today + 1 (§24.10). From M13c.                           |

`{BASE}` is the `ESPN_BASE_URL` var (default `https://site.api.espn.com`), pointed
at the local fixture server in dev via `.dev.vars` (§15 M1).

**No URL sends `seasontype`** (the five are `ESPN_SCOREBOARD` in `src/worker/espn.ts`, a `Record<League, …>`). Doing so would filter out postseason games
that fall on a date inside the regular-season calendar, and vice versa.

**Why both leagues are fetched by ET DATE, not by week.** Two reasons, and
_neither of them is CPU_:

1. **Correctness — postseason.** A week-keyed target id is `<season>-<week>`,
   which cannot distinguish regular-season week 1 from Wild Card week 1. Bowl and
   playoff games are explicitly in scope (§19 Q5), so a week key either collides
   or forces the planner to learn the league calendar and switch `seasontype`
   itself. A date key sidesteps the whole problem: the planner walks dates and
   never needs to know what a "week" is.
2. **Write budget — refresh granularity.** An NFL Sunday (13 games) and an NFL
   Thursday (1 game) do not want the same cadence. A week target forces Sunday's
   15-minute live cadence onto all five days, and D1 row-writes are our scarcest
   metered resource (§8.6). Per-date targets let a quiet Tuesday sit at +6h.

Measured ET buckets for the committed samples, which is what these targets look
like in practice:

```
NFL    { 20260909: 1, 20260910: 1, 20260913: 13, 20260914: 1 }
NCAAF  { 20260910: 1, 20260911: 5, 20260912: 80 }
```

Cost: roughly 4 NFL requests per week instead of 1, against a budget of 50
external subrequests _per invocation_ and ≤ 2 calls per run. Irrelevant.

**Correction — CPU was never the reason.** An earlier draft of this plan claimed
that splitting CFB by date "caps a single parse at ~60 events, ~1 MB" and thereby
rescued the 10 ms CPU budget. That was wrong on both counts and is corrected here
rather than quietly deleted:

- The CFB Saturday is **93% of the week** (80 of 86 events), so date-splitting
  saves ~7% of the parse, not half of it.
- `JSON.parse` of the full 1.3 MB file measures **~2.0 ms** (20-iteration mean,
  local V8). Even allowing several times that on Cloudflare's hardware, parsing
  is not the thing that will blow a 10 ms budget.

The real CPU unknown is what comes _after_ the parse: mapping ~86 events to rows
and building ~172 bound statements. **Spike S1 is re-scoped to measure map + bind

- `batch()`, not parse**, and the mitigation ladder is re-ordered accordingly
  (§17 R1).

### 8.2 Unit of work

An `ingest_targets` row is one request, and in v1 there is exactly one shape:

- `nfl:date:20260913` → all NFL games on ET date 2026-09-13
- `ncaaf:date:20260912` → all FBS games on ET date 2026-09-12
- `mlb:date:20260929` → all MLB games on ET date 2026-09-29 (M12a; §23.5)
- `ncaab:date:20261107` → every Division I men's basketball game on ET date
  2026-11-07 (M13c; §24.10). Still one request: ONE full `groups=50` fetch per
  date. Per-conference shards are a reserve (§24.8): M13c ships the
  `ncaab:conf:<id>:date:<day>` shape DORMANT behind `NCAAB_TARGET_SHAPE =
'full'`, so `ingest_targets.conference_id` is NULL for every target the
  planner emits.
- `nba:date:20261108` → every NBA game on ET date 2026-11-08 (M13c; §24.10).

**VERIFIED against the live ESPN API on 2026-09-13** (Spike S4 parts (a) and (b)
— see §18). `dates=YYYYMMDD` with **no `seasontype` parameter** buckets by US
Eastern calendar day:

| Request                         | Result                                                       |
| ------------------------------- | ------------------------------------------------------------ |
| `nfl/scoreboard?dates=20260913` | **13 games**, including SNF `DAL@NYG` at `2026-09-14T00:20Z` |
| `nfl/scoreboard?dates=20260914` | **exactly 1 game**, MNF `DEN@KC` at `2026-09-15T00:15Z`      |
| `nfl/scoreboard?dates=20260915` | **0 games**                                                  |

A Sunday-night kickoff lands in Sunday's key and a Monday-night kickoff in
Monday's key — exactly what `etDateKey()` produces, and exactly what §8.2 assumes.
Omitting `seasontype` filters nothing out. This also matches re-bucketing the
committed samples offline through `America/New_York`, which reproduces the
groupings above precisely.

The key is computed with `Intl.DateTimeFormat` and an explicit `America/New_York`
timezone, **once per planner run**, not per game; `src/shared/time.ts` owns
`etDateKey(epochMs)`.

**How many dates the planner emits is §22's question, not this one.** The unit of
work is unchanged — one ET date, one request — but the RANGE of dates ends on the
Monday that closes the football week rather than ten days out. §22 owns that
rule, its two rollover instants and its operator-visible consequences; everything
else in this section reads the same either way.

**Still an assumption, not a measurement:** that `dates=` reaches _postseason_
games (NFL Wild Card in January, CFB bowls under `groups=80`). That cannot be
probed until January. If it turns out postseason needs `seasontype=3`, the remedy
is additive — the planner emits a second target per date carrying `seasontype=3`
— and does not change the key scheme. Tracked as S4(c) and flagged in the M8
runbook.

### 8.3 Parsing (pure, `src/shared/espn.ts`)

Everything is defensive. The parser takes `unknown`, walks with narrowing helpers,
and returns `{ games, lines, warnings }` — **it never throws on a malformed event, it
skips it and appends a warning**. Warnings land in `job_runs.stats.warnings` (capped
at 20) so schema drift shows up in the admin view instead of as a 500.

Status mapping — driven by `status.type.state` + `completed`, not by string equality
on `name`, so `STATUS_FINAL_OT`-style variants and unknown future names degrade
safely:

```
state === 'post' && completed === true            -> 'final'
name  ∈ {STATUS_POSTPONED}                        -> 'postponed'
name  ∈ {STATUS_CANCELED, STATUS_FORFEIT}         -> 'canceled'
state === 'in'                                    -> 'in_progress'   (incl. STATUS_HALFTIME)
state === 'pre'                                   -> 'scheduled'
anything else                                     -> 'unknown'
```

`unknown` games are never bettable and never gradeable. That is the safe default.

Odds extraction, per the verified payload shape
(`competitions[0].odds[]`, provider `DraftKings` id `100`):

```
spread home : pointSpread.home.close.line  + .odds   (fallback .open)
spread away : pointSpread.away.close.line  + .odds
total       : total.over.close.line "o50.5" → 505    + total.over/under.close.odds
moneyline   : moneyline.home/away.close.odds
```

Rules:

- Pick the odds entry with `provider.id === '100'`; if absent, take the entry with the
  lowest `provider.priority`. **The primary's row is keyed on the ID, never on the
  display name**: id `100` is always written as `LINE_PROVIDER_PRIMARY` (`'DraftKings'`),
  because ESPN served the same book as `DraftKings` and `Draft Kings` within one day
  (2026-09-17) and `game_lines` is keyed on this string — a drifting name forked every
  game's line into two rows and made the merge rank the fresh one as an unknown
  provider, below the secondary. Any other book keeps its own name. `providerRank`
  (§21.4) compares NORMALISED strings for the same reason, so rows already written
  under the variant still rank as the primary.
- `close` preferred, `open` as fallback, otherwise that market is `NULL`.
- `"o50.5"` / `"u50.5"` / `"+3.5"` / `"-3.5"` / `"EVEN"` / `"PK"` are all handled by
  `parseLineToTenths` / `parseAmericanPrice` with explicit unit tests.
- Cross-check: if `pointSpread.home.close.line` is missing but the top-level
  `spread` number is present, use `spread` (home perspective). `details` (`"CIN -3.5"`)
  is **never** parsed — it is a display string and abbreviation-dependent.
- Sanity bounds: `|line_tenths| <= 4000` (±400 pts; ±100 until M13c, which dropped
  every basketball total, 140–240 points, as "unusable line"), `100 <= |american| <= 100000`.
  Out-of-range → drop the market + warning.
- **`"OFF"` means the book has pulled the market.** DraftKings serves the literal string
  `OFF` in every field of a suspended market (line and price, `close` and `open`; captured
  live for CFB 401856811 on 2026-09-16, spread up, total and moneyline OFF). The market is
  dropped with the note `<market>: off the board` — distinct from `unusable`, which is
  reserved for a malformed value — and the top-level `spread` number is NOT consulted as a
  fallback for an OFF spread, because a bet must never snapshot a line the book withdrew.
  One `pulled()` helper runs before any market parser reads a leaf, so no parser can get
  the order wrong, and a one-sided OFF node is still a pull.
- **A withdrawal is a WRITE.** When every market is pulled, `parseLines` still returns a
  row with all three markets null, so the upsert NULLs the columns and bumps `seen_at`.
  Without that, "no market → no row → no write" would leave the previously stored line on
  the board, and bettable, until its staleness window (3–18 h) ran out. An odds entry whose
  markets are merely ABSENT still yields no row: there is nothing to withdraw, and writing
  empty rows for never-priced games would spend the write budget for nothing.
- Every warning carries `label`, the event's `shortName` (`"HOU @ TTU"`), so the admin view
  can name the game; it is null only for a structural warning raised before the teams parsed.
  Ingest renders warnings as `<eventId> (<label>): <provider>: <notes>`.

**Board coverage measurement.** ESPN carries exactly one book, so a missing market has no
in-feed fallback. Rather than build a second `OddsProvider` (§2.4) on a hunch, every
refresh run records in `job_runs.stats`:

- `upcomingGames` — games that are `scheduled` AND whose kickoff is still ahead of the run's
  clock (a game ESPN still calls "pre" a minute after kickoff is not a gap);
- `lineGaps` — those with no line row or any market null (absent at the book, or OFF), with
  `noLine` / `noSpread` / `noTotal` / `noMoneyline` saying which. Discount `noMoneyline`: a
  heavy favourite has no moneyline at any book (§14.9);
- `lineGapDetails` — `"HOU @ TTU: no total, no moneyline"`, capped once per run at
  `ESPN_MAX_WARNINGS_RECORDED`; the counts are never capped;
- `coverage[]` — the same counts PER TARGET (`{ targetId, upcomingGames, lineGaps }`). The
  run totals conflate the live date's board with the discovery slot's future date, where
  the book has often posted nothing yet; only the per-target rows are comparable run to run.

`lineGapsOf(slate, now)` in `ingest.ts` is the pure function, counting each game once
however many times a payload lists it. It measures the PARSED slate, like `warnings`: a
target with no slate (fetch or parse failed) reports zeros, and a slate whose upsert threw
is still measured, next to its `error`. The decision rule: if a few Saturdays of the live
date's `lineGaps` are a handful of obscure CFB games, a second provider is not worth its
request budget; if they are material, the per-market counters say which markets to buy.

**Scores, teams and venue** — the part that is easy to get subtly wrong:

```
score          competitors[].score is a STRING in all 204 competitors across both
               samples, and BEFORE KICKOFF IT IS "0", NOT ABSENT.
               => parseScore(raw): null unless typeof raw is 'string'|'number'
                  AND Number.isInteger(Number(raw)) AND the trimmed text is
                  non-empty. NEVER `Number(x) || null` — that maps a real 0–0
                  scoreline to null and would make a 0–0 final ungradeable.
               A pre-game "0" is stored as 0; that is harmless because grading
               keys off status === 'final', never off the score being non-zero.
home/away      competitors[].homeAway. Exactly one of each is required; any other
               shape (0, 1 or 3 competitors) skips the event with a warning.
team fields    team.{id, abbreviation, displayName, logo}. id, abbreviation and
               displayName are REQUIRED (skip + warn if missing); logo is
               nullable. Stored denormalized on `games`.
rank           competitors[].curatedRank.current. Kept only when 1..25; 99 and
               anything else becomes NULL. NFL competitors have no curatedRank.
conference     team.conferenceId, kept as a string id (asIdString). NULL when
               absent, which is every NFL competitor. Stored on `games` as
               home/away_conference_id (migration 0004).
neutral site   competitions[0].neutralSite. Absent => false.
season/week    event.season.{year,type} and event.week.number, taken from the
               EVENT, not from the payload root, because a date query can return
               events from two different weeks (and, in January, two different
               season types).
kickoff        event.date, ISO with no seconds ("2026-09-13T17:00Z").
               parseIsoToEpochMs returns null on anything unparseable, which
               skips the event rather than storing NaN.
```

### 8.4 Scheduling (`refresh` job, cron `*/3 * * * *`)

Each run:

1. **Plan** (cheap, no network): ensure an `ingest_targets` row exists for every
   `(league, ET date)` covering `now … boardWindowEnd(league, now)` — the window
   that ends on the Monday closing the football week (§22): 2 ET dates on a
   Sunday morning for the NFL, 7 on a Tuesday, 8 on a Monday, at most 9 on a
   Sunday after the rollover, so **≤ 18 football rows**, plus MLB's ONE row for
   today (§23.5) — **≤ 19** — created once and then reused. The two football
   leagues differ by a week for part of every Sunday, and MLB's window is a
   single day, which is why the planner walks the dates PER LEAGUE.
   Delete targets whose window ended more than 2 days ago and that have no
   non-final games. Beyond that weekday rule the planner still needs no league
   calendar, which is what keeps bowls and the NFL postseason free (§8.2).
2. **Pick** the due targets (`next_run_at <= now`) under a per-run **WEIGHT
   BUDGET** (since M13b, §24.7). One read takes up to `REFRESH_TARGETS_PER_RUN`
   (5, a COUNT cap) candidates in claim order, `priority ASC, next_run_at ASC,
id ASC`. The first always runs; the next joins while the summed weight stays
   `<= REFRESH_WEIGHT_BUDGET` (40) and the run STOPS at the first that does not
   fit. A target weighs its `games_seen` from its last successful fetch (at
   least 1), or 41, "big", if it has never succeeded (`last_ok_at IS NULL`). So
   a CFB Saturday runs alone, an NFL date and an MLB day share, and empty future
   dates pack five to a run.

   **Discovery is reserved in TIME.** Every fifth tick (`:00 :15 :30 :45`,
   `REFRESH_DISCOVERY_EVERY_NTH_TICK`) is _discovery-first_: its first pick is the
   most-overdue target with **no in-progress game**, then the general order
   follows. Without it, a Saturday with a live CFB and a live NFL target would
   take every tick and the other ~20 targets would **starve indefinitely** —
   `priority ASC, next_run_at ASC` does not prevent that, because live targets
   are perpetually the most due. If nothing non-live is due the tick falls
   through to the plain order, so no tick is wasted. Admin runs are always
   general (§9.3).

   Budget check, computed (under §22's window): at most 9 ET dates × 2 leagues =
   **18 targets**, 16 on a Monday and 14 from Tuesday on. Worst case 2
   are live, leaving **16** discovery targets that each want a +6 h refresh =
   4/day = **64 refreshes/day**, against **96** discovery-first ticks — fits with
   32 to spare. A weekday-anchored window spans at most 9 dates however long its
   days are, so DST needs no footnote. Two big live targets take turns on the
   general ticks, each refreshed about every second tick (~7.5 min); three, about
   every third (~11 min). Settlement tolerates that (§24.7's bounds).

   **Since M12a, MLB adds one target per ET day** (`mlb:date:YYYYMMDD`, a
   day-only window — §23.5), so at most **19** in-window targets (17 on a
   Monday, 15 on a Tuesday) plus two or three past MLB dates on the +24 h tier
   until retired — so for an hour or two after midnight there are TWO live MLB
   targets (yesterday's late game and today's). 00:00 ET is also MLB's daily
   rollover, so a CFB Sunday-rollover burst is eight new targets, not seven;
   never fetched, each runs alone, one per DISCOVERY tick since F2 (§24.7). Discovery demand at the widest
   point is ≈ 70 of the 96 discovery-first ticks. An MLB day (≤ 16 games) shares
   a run with an NFL date.

   **M13 (§24).** M13a (SHIPPED 2026-11-07) stamps a target before its fetch
   and PARKS one that keeps being killed (§24.4), so a CPU kill can no longer
   pin the head of the queue; a blamed target (one whose `incomplete_attempts`
   is above zero) runs alone if it is first and ends the packing otherwise.
   M13b (SHIPPED) is the tick, the weight budget and the discovery tick above.
   M13c (SHIPPED) adds college basketball's three ET dates and the NBA's two, so
   in-window targets reach **24** (9 + 9 + 1 + 3 + 2).

   The discovery read and the general read that follows it exclude each
   other's id, so a run never fetches the same URL twice.

3. For each: fetch → parse → upsert games (§8.5) → upsert `game_lines` → reschedule.

Reschedule interval, derived from what the target actually contains. Since
M13b each row is a whole number of 3-minute ticks counted from the tick's
NOMINAL instant (`controller.scheduledTime`; an admin run uses the tick at or
before `now`), never from `now`: a run starts seconds after its tick, and
`now + N ticks` would miss the Nth tick (the alignment trap, §24.7):

| Target contains                            | Next refresh                                 |
| ------------------------------------------ | -------------------------------------------- |
| a game `in_progress`, or kickoff within 3h | +1 tick (3 min, the next tick), every league |
| a game kicking off within 48h              | +20 ticks (60 min)                           |
| otherwise (line discovery for next week)   | +120 ticks (6 h)                             |
| all games `final`/`canceled`               | +480 ticks (24 h), and drop after 2 days     |

Failures (`failureBackoffTicks` in `src/shared/time.ts`, since F5): the **first**
failure retries on the **next tick** (+1 tick, 3 min); from the second
consecutive failure on, `min(5 ticks (15 min) × 2^(n−2), 120 ticks (6 h))` —
15 min, 30, 60, 120, 240, then the 6 h ceiling from the 7th consecutive failure
— every failure reported in `job_runs.stats.failures[]`. The first step is one
tick because ESPN's edge 403s the Worker intermittently (§14.8): one bad answer
must not freeze a live slate for 15 min (and since 2026-11-08 a 403 is first
retried once inside the same fetch, so the schedule sees only the ones that
survived the retry). The one exception is a target that has
NEVER fetched (`last_ok_at IS NULL`): it weighs big and runs alone, so each of
its steps is snapped onto the discovery grid instead of a general tick
(§24.7 (c)). A sustained outage costs at most **4
fetches in any hour** per target (at ticks 0, 1, 6, 16; then 36, 76, …), against
3 before F5 and nowhere near the 20 a one-tick retry would cost. **A
failed fetch or a parse error writes nothing to `games`/`game_lines`** — parse first,
into memory, then write. ESPN being down means stale data, never corrupt data.
(That 6 h ceiling is only the backoff's cap, and a failure still writes its
reschedule. M13a's PARKED state is a different thing: it is for an invocation
KILLED before any reschedule could be written, the case this backoff never
sees. §24.4.)

### 8.5 Upserts — and the three write-budget levers

D1 free allows **100,000 rows written per UTC day, hard-enforced since
2026-09-01**: past the cap, D1 returns errors. That does not merely stale the
board — it blocks `INSERT INTO bets` and the settlement batch. Write budget is
therefore a **correctness** concern here, and the three levers below are v1
requirements, not future optimisations.

**L1 — compare-and-skip.** Every write's `WHERE` runs only when something
actually changed. When it does not fire, SQLite writes zero rows **and zero index
entries**.

**L1b — the A/B split (added in the M4 round-2 review).** L1 on its own is not
enough, and the reason is worth stating precisely, because the first
implementation shipped without it.

_Measured on miniflare D1_ — `meta.rows_written`, which counts the table row plus
every index entry the statement rewrote, i.e. the unit the 100k/day cap counts:

| Statement                                                                                  | rows_written |
| ------------------------------------------------------------------------------------------ | ------------ |
| `UPDATE games SET last_seen_at = ?`                                                        | **1**        |
| `UPDATE games SET last_seen_at = ?, status = status, kickoff_at = kickoff_at, week = week` | **4**        |
| `INSERT INTO games (...)` (a brand-new row)                                                | **6**        |

SQLite rewrites an index entry whenever the index's column appears in an
`UPDATE`'s `SET` list, **regardless of whether the value changed**. `games` has
three explicit indexes covering exactly three mutable columns —
`idx_games_board(league, kickoff_at)`, `idx_games_status(status, kickoff_at)`,
`idx_games_week(league, season, season_type, week)` — so a single statement
carrying the whole `SET` list costs 4 rows for **any** applied update, a
clock-only change and an L3 touch included. (An `INSERT` is 6 because it also
writes the `PRIMARY KEY` and `UNIQUE (provider, league, provider_event_id)`
autoindexes; an `UPDATE` touches neither.)

And for a **live** game `display_clock` changes on every single refresh, so
clause (b) always fires and L1 saves nothing at all. Measured: 86 CFB games live
across 96 refreshes with the clock moving each time = **33,196 rows/day** from
`games` alone, which is §8.6's "without the levers" figure, reached _with_ L1.

So each game is written as **two statements**:

```sql
-- (A) FULL upsert. New rows take the INSERT path. The DO UPDATE fires ONLY when
-- an INDEXED column really changed, so only genuine status/kickoff/week
-- transitions pay the 4-row price.
INSERT INTO games (...) VALUES (...)
ON CONFLICT(id) DO UPDATE SET
  kickoff_at    = excluded.kickoff_at,
  status        = excluded.status,
  status_detail = excluded.status_detail,
  period        = excluded.period,
  display_clock = excluded.display_clock,
  home_score    = COALESCE(excluded.home_score, games.home_score),
  away_score    = COALESCE(excluded.away_score, games.away_score),
  week          = COALESCE(excluded.week, games.week),
  last_seen_at  = excluded.last_seen_at,
  -- (A) fires only on a real transition, which IS a data change.
  updated_at    = excluded.updated_at
WHERE
  -- (a) never regress a final game; but do allow score corrections
  (games.status <> 'final' OR excluded.status = 'final')
  -- (a') canceled is terminal (M12b, §23.7): nothing un-cancels a game
  AND games.status <> 'canceled'
  -- (b) an INDEXED column must actually differ
  AND (games.status, games.kickoff_at, COALESCE(games.week, -1))
      IS NOT
      (excluded.status, excluded.kickoff_at, COALESCE(COALESCE(excluded.week, games.week), -1));

-- (B) LIVE update. NO INDEXED COLUMN MAY APPEAR IN THIS SET LIST. 1 row written
-- for a clock, score, rank or conference change, and 1 for an L3 "seen" touch.
UPDATE games SET
  period = ?, display_clock = ?,
  home_score = COALESCE(?, home_score), away_score = COALESCE(?, away_score),
  status_detail = ?,
  home_rank = ?, away_rank = ?,
  home_conference_id = COALESCE(?, home_conference_id),   -- absent != left the conference
  away_conference_id = COALESCE(?, away_conference_id),
  home_logo = ?, away_logo = ?,
  name = ?, short_name = ?, home_name = ?, away_name = ?,
  last_seen_at = ?,
  -- updated_at means "data changed", NOT "seen again": it advances only when the
  -- compare tuple differs. An L3 touch moves last_seen_at alone. This is what
  -- keeps §7.1's resetDeferredBets predicate honest — a touch must not hand a
  -- permanently-ungradeable bet a fresh 24 h budget every 6 h.
  updated_at = CASE WHEN <compare tuple> IS NOT <new values> THEN ? ELSE updated_at END
WHERE id = ?
  AND (status <> 'final' OR ? = 'final')          -- the same never-regress guard
  AND status <> 'canceled'                        -- and canceled is terminal (M12b)
  AND (<compare tuple> IS NOT <new values>
       OR last_seen_at < ? - 21600000);           -- L3, GAME_SEEN_TOUCH_MS 6h
```

(A) runs first, so when it applies it already carries the new values and (B) finds
nothing to do. The statement count per game doubles — an 86-game target is ~172
statements across ~5 chunked batches in one invocation, the one deliberate
exception to `db.ts`'s 40-per-invocation note — and the rows written collapse.

_Measured cost per kind of change_ (`tests/worker/ingest.spec.ts` asserts every
row of this table, against both the production accounting and an independent
`env.DB.batch` probe):

| Change                       | rows_written                       |
| ---------------------------- | ---------------------------------- |
| nothing changed              | **0**                              |
| clock only                   | **1**                              |
| score only                   | **1**                              |
| rank only                    | **1**                              |
| L3 "still here" touch        | **1** (`updated_at` does NOT move) |
| status transition            | **4**                              |
| status transition + rank     | **4 + 1**                          |
| kickoff reschedule           | **4**                              |
| first insert                 | **6**                              |
| final glitching to scheduled | **0** (both statements refuse)     |
| canceled game re-reported    | **0** (both statements refuse)     |

**Deliberate omission from (B)'s compare tuple: `status_detail`.** It is in the
`SET` list but not in the tuple, so a change to _only_ the human-readable detail
string (e.g. `"Final"` → `"Final/OT"`) is skipped until something else changes or
the 6-hour touch fires. That is intentional — `status_detail` is cosmetic, it is
not read by grading or bettability, and including it would cost writes for no
behavioural gain. Noted here so it reads as a decision rather than an oversight.
`display_clock` _is_ in the tuple, because a stopped clock is a useful signal that
a game has stalled — and after the A/B split it genuinely does cost 1 row, so the
"drop `display_clock`" knob in §8.6 is now a last resort rather than a live
concern.

**Why ranks, logos and names are in (B).** They used to be in the `INSERT` column
list only, so a CFB game first seen on Monday wore Monday's rank all week — on a
board where the rank is the most visible thing about a matchup. None of them is
indexed, so refreshing them rides along in (B) for the 1 row it was already going
to cost.

**Orientation is fixed at first sight (2026-11-08).** `home_team_id` /
`home_abbr` / `away_team_id` / `away_abbr` are identity and INSERT-only, and
everything downstream of a row is written in ITS orientation: `game_lines`'s
`*_home_*` / `*_away_*` columns, every `bet_legs.side`, the leg's
`home_abbr` / `away_abbr` snapshot, and `gradeLeg` reading `home_score` against
`side`. ESPN, though, re-publishes some **neutral-site** events with `homeAway`
exchanged between discovery and game day — the Lake Tahoe Classic's Houston–Cal
and USC–Wichita State both arrived "HOU @ CAL" on 11-07 and came back "CAL @
HOU" on 11-08. With the identity columns frozen and (B) writing the new home's
name, logo and **score** onto the old home's row, the card read "CAL Houston
Cougars 86 / HOU California Golden Bears 68" and a Houston moneyline leg
(`side = 'away'`) graded as a **loss** on an 86–68 Houston win. The fix is not
to update the identity columns — that would re-grade every leg on the game
against the other team — but to map the payload onto the stored row: before any
statement is built, `upsertSlate` reads `home_team_id` / `away_team_id` for the
slate's known games (≤ 90 ids per statement, under D1's 100-parameter bind
limit) and `orientSlate` (`src/shared/orientation.ts`) SWAPS a game whose two
ids arrive the other way round — scores, names, logos, ranks, conference ids —
and its line with it (spread and moneyline sides; a total has none). A
different pair of ids is a different game and is written as parsed, exactly as
before. The read-then-write is safe because what it reads is INSERT-only. ESPN's
`name` / `short_name` text is kept as sent: nothing grades or labels from it,
and at a neutral site "CAL VS HOU" is neither orientation. The count is
`stats.sidesReoriented` on the Jobs page (normally 0) and one `[ingest]` log
line per run that swapped anything. Repairing the two live rows and the one bet
is in docs/OPERATIONS.md under "Swapped home/away".

**A placeholder team is not an identity (2026-12-28).** ESPN lists a bracket game
before its teams are known: the College Football Playoff quarterfinals arrived
"TBD @ UTAH" with team id `-2` (`-1` for a home placeholder), and ESPN named the
real team later under the same event id. With the identity columns INSERT-only,
(B) wrote the new name and logo but the card kept the abbreviation "TBD" and the
row kept id `-2` — which would also have hidden a later `homeAway` swap, because
the stored pair never matched the payload's. A placeholder id (any id starting
with `-`; every real ESPN team id is a positive integer) names nobody, so:
`orientationOf` lets a stored placeholder side match any team — the KNOWN team
anchors the orientation, so "MIA @ UTAH" re-published as "UTAH @ MIA" is still
swapped onto the row — and `orientSlate` reports each stored placeholder side
the payload now names a real team for. `upsertSlate` fills those in with (C),
`TEAM_RESOLVE_SQL`: one `UPDATE games SET <side>_team_id, <side>_abbr` whose
`WHERE` requires the stored id to be a placeholder (`LIKE '-%'`) and the other
side to be a different team, so it can never move a real team; and, first in the
same batch, one `UPDATE bet_legs` that gives a leg placed while the side read
"TBD" the real abbreviation in its display snapshot (its side, line and price are
untouched, so grading is unaffected). Both are issued only for a resolved side —
normally none — write no indexed column, and are logged as one
`[ingest] … placeholder team(s) resolved` line. Once filled in, the side is an
identity like any other.

**L2 — no line writes for non-scheduled games.** Measured on the committed
samples: **0 of 84** in-progress/final events carried odds, **16 of 16** scheduled
NFL events did. Writing `game_lines` for a live game is therefore pure waste. The
mapper drops those rows before they reach the batch (`lineRowsWorthWriting()`), so
a CFB Saturday afternoon — the single worst hour of our year — writes **no line
rows at all**.

**L3 — touch intervals.** "Still here" is not news. `games.last_seen_at` is bumped
only when older than `GAME_SEEN_TOUCH_MS` (6 h) and `game_lines.seen_at` only when
older than `LINE_SEEN_TOUCH_MS` (45 min). Worst case that is 4 and 32 writes per
game per day instead of 96, and staleness is still detected within 45 minutes
against a 3-hour `LINE_STALE_MS` floor.

**The staleness window scales with the refresh tier.** A line is stale once
`now - seen_at` exceeds `lineStaleAfterMs(kickoff, seen_at)` =
`max(LINE_STALE_MS, LINE_STALE_MULTIPLIER (3) × expectedRefreshMs(kickoff, seen_at))`
(both in `src/shared/time.ts`, next to the refresh tiers they read): 3 h for a
line confirmed inside 48 h of kickoff (cadence hourly or faster, so 3 h
unconfirmed means ingestion is broken), **18 h** for one confirmed further out
(cadence 6 h). A flat 3 h window declared every far-off game's line stale for
half of each early-week day — three of every six hours — and hid the whole
Saturday slate on a Monday. The window exists to catch a broken ingest, not to
police line movement; with fake money, a stale-by-an-hour price is nobody's
loss. The tier is judged at `seen_at`, NOT at `now`, so the window is fixed
the moment a line is confirmed and is monotone in wall-clock time: a line that
is fresh cannot flip to stale merely because the game crossed the 48 h boundary
since. That is also what lets `toLinesView` (board) and `resolveLegSnapshots`
(placement, `bets.ts`) — which evaluate at different instants — agree: for a
given row they compute the same window, so the board never offers a price the
server then refuses as `MARKET_UNAVAILABLE`.

Other upsert rules:

- `original_kickoff_at` is only in the `INSERT` column list, never in `DO UPDATE`.
- `neutral_site` is likewise INSERT-only, and that is a **decision**: ESPN sets it
  when the event is created, grading reads the `bet_legs` snapshot rather than
  this column, and putting it in the compare tuple would add a column that never
  moves. If ESPN is ever observed to correct it, it goes into (B) — where it
  costs 1 row — never into (A).
- `COALESCE` on scores means a feed that momentarily omits a score cannot null it
  out. (See §8.3 on why a pre-game `"0"` must not be treated as absent.)
- Clause (a) means an ESPN glitch reporting a completed game as `STATUS_SCHEDULED`
  cannot un-finalize it, and therefore cannot re-open betting on a played game.
  A final game is otherwise fully skipped, which is fine: `last_seen_at` is only
  consulted for non-final games.
- **`canceled` is terminal** (M12b, §23.7): (A) gains `AND games.status <>
'canceled'` and (B) `AND status <> 'canceled'`, so once maintenance has
  auto-voided a game no refresh can flip it back — not to `postponed` (an MLB
  rainout stays `STATUS_POSTPONED` on its own date, and its date target lives
  two more days), not to `final`. League-neutral. It can only remove writes
  (the "canceled game re-reported: 0" row above), and its auto-void
  `status_detail` survives. The one football consequence: a game §7.5 voided as
  "not seen > 2 d" that ESPN re-lists 9+ days late stays canceled.
- Games are **never deleted** while any `bet_legs` row references them (there is
  no `DELETE` path in v1; pruning is future work and must respect the FK).

`game_lines` — same shape, with the `captured_at` / `seen_at` split:

```sql
INSERT INTO game_lines (game_id, provider, ..., captured_at, seen_at)
VALUES (...)
ON CONFLICT(game_id, provider) DO UPDATE SET
  spread_home_tenths = excluded.spread_home_tenths, ...,
  -- captured_at advances ONLY when a price actually changed
  captured_at = CASE WHEN (game_lines.spread_home_tenths, ..., game_lines.ml_away_price)
                       IS NOT (excluded.spread_home_tenths, ..., excluded.ml_away_price)
                     THEN excluded.captured_at ELSE game_lines.captured_at END,
  seen_at = excluded.seen_at
WHERE (game_lines.spread_home_tenths, ..., game_lines.ml_away_price)
        IS NOT (excluded.spread_home_tenths, ..., excluded.ml_away_price)
   OR game_lines.seen_at < excluded.seen_at - 2700000;   -- LINE_SEEN_TOUCH_MS 45m
```

**When odds vanish at kickoff** (0 of 84 started games carried odds): we do **not**
delete or null the row. The last known line stays; `seen_at` simply stops
advancing. Bettability is decided by `games.status` + `kickoff_at`, not by line
presence, so a vanished line changes nothing about an in-flight game. For a
_still-scheduled_ game whose line the book pulled, `seen_at` goes stale and the
board hides that market once `now - seen_at > lineStaleAfterMs(kickoff, seen_at)`
(3 h if confirmed inside 48 h of kickoff, 18 h if further out — see L3 above) — rendering an explicit
"line unavailable" state rather than a silently missing button.

### 8.6 Request and write budget

**Requests.** Since M13b (§24.7) it is about one slate per 3-minute tick, ~480
ESPN calls a day, more when small slates share a run under the weight budget
(**≤ 5 external subrequests per invocation**, plus ≤ 2 alert calls, §24.6b,
against a limit of 50, and well under the "< 20 calls/run" goal). Before M13b
it was `2 targets/run × 96 runs/day = 192` at worst. §24.13 re-derives the
rows-written budget for a live-every-tick cadence plus a 155-game college
basketball Saturday and the NBA: **≈ 40–45k rows on the worst day, ≈ 45% of
the hard cap**, against ≈ 5,100 before M13b, with `REFRESH_LIVE_TICKS` as the
one-line retreat. The tables below are the pre-M13b measurement at 96 refreshes
a day; the CFB slate re-measured at 480 ticks is 7,922 rows (§24.13).

**Rows written.** This is the one that can actually break the app, so it is
budgeted from the worst real day rather than an average, and an earlier draft's
~3× under-estimate is corrected here.

_What the earlier draft got wrong:_ it assumed "~12 refreshes/day" when §8.4
mandates **+15 min (96 runs/day)** for any target containing a live game, and it
counted "2 indexes on games" when there are **three** — `idx_games_board`,
`idx_games_status`, `idx_games_week` — all of which cover columns in the
`DO UPDATE SET` list, so an unconditional upsert costs **4 rows per game**, not 2.

_Worst day, WITHOUT the levers (i.e. what we would have shipped):_

| Stream                           | Arithmetic                               | Rows                                   |
| -------------------------------- | ---------------------------------------- | -------------------------------------- |
| CFB Saturday `games`             | 86 games × 96 runs × 4 (row + 3 indexes) | **33,024**                             |
| NFL Sunday `games`               | 13 games × 96 × 4                        | 4,992                                  |
| `game_lines` (both)              | ~99 × 96 × 1                             | 9,504                                  |
| `ingest_targets`, sessions, bets | —                                        | ~1,000                                 |
| **Total**                        |                                          | **≈ 48,500 / day — 49% of a hard cap** |

Half the daily budget on one Saturday, with a whole Sunday still to come, is not a
safety margin. Hence L1/L2/L3 in §8.5.

_Worst day, WITH the levers — MEASURED, not modelled._ The CFB `games` line is
the one that used to be a guess; it is now the output of
`tests/worker/ingest.spec.ts`, which drives 96 refreshes of 86 CFB games in four
kickoff waves (scheduled → in_progress for 3.5 h → final), moving the clock on
**every** refresh, and sums `meta.rows_written`:

| Stream                              | Arithmetic                                                        | Rows                          |
| ----------------------------------- | ----------------------------------------------------------------- | ----------------------------- |
| CFB Saturday `games` + `game_lines` | **measured**: 86 games × 96 refreshes, A/B split                  | **2,979**                     |
| NFL Sunday `games` + `game_lines`   | 13/86 of the above                                                | ~450                          |
| Other 8 date targets (quiet days)   | mostly 0 rows; L3 touches at 1 row each                           | ~500                          |
| `ingest_targets` reschedules        | 96 runs × 2 targets × 2 (row + `idx_ingest_targets_due`)          | 384                           |
| bets / legs / ledger (10 users)     | —                                                                 | < 500                         |
| sessions / throttle / job_runs      | pre-M13b; ≈ 5,800/day from M13b, NOT in `dayRowsWritten` (§24.13) | < 300                         |
| **Total**                           |                                                                   | **≈ 5,100 / day — 5% of cap** |

**MLB (since M12a) adds ≈ 900 rows/day, measured** — two figures, which are
not a contradiction: the pre-measurement **ESTIMATE** was ≈ 1,050 rows/day
(15 games × ≈ 55 rows plus the target's reschedules, §23.11's arithmetic), and
the **MEASUREMENT** is ≈ 900 (the table below: 684 measured for games + lines,
plus ≤ 192 for the target's reschedules). MLB is cheaper per refresh than
football because an MLB `display_clock` is always `"0:00"`, so the (B) live
update fires only on a run or an inning. The `< 1,000`-row regression bound is
§23.11's; the 684 is **measured** by `tests/worker/mlb.spec.ts` (15 games × 96
refreshes, ~12 live each, score and inning moving on every live refresh). The
CFB-Saturday figures below are unchanged.

| Stream (MLB, one day)               | Arithmetic                                     | Rows      |
| ----------------------------------- | ---------------------------------------------- | --------- |
| 15 MLB games `games` + `game_lines` | **measured**: 15 games × 96 refreshes          | **684**   |
| the `mlb:date` target's reschedules | ≤ 96 runs × 2 (row + `idx_ingest_targets_due`) | ≤ 192     |
| **MLB total (measured)**            | vs the ≈ 1,050 ESTIMATE above                  | **≈ 900** |

**Since M13a every target-refresh also writes the poison guard's stamp**
before its fetch (§24.4): `next_run_at` is indexed, so it costs 2 rows (row +
`idx_ingest_targets_due`) like the reschedule — measured in
`tests/worker/ingest.spec.ts`, where one target's ingest went from 10 to 12
rows and a quiet two-target run from 4 to 8. Every "reschedules" line in this
section therefore doubles (≤ 384 for an MLB day at 96 refreshes); §24.13
carries the same "stamp 2 + reschedule 2" at the 3-minute tick.

For reference, the same fixture run through the **single-statement** upsert this
replaces writes **6,978** rows; and the theoretical worst case of all 86 games
live for all 96 refreshes is **8,686** with the A/B split against **33,196**
without it. A typical weekday is a few hundred.

The dominant remaining term is one row per live game per refresh — irreducible,
because those are the real score and clock changes we need in order to grade bets.

**`display_clock` is no longer the knob to watch.** An earlier draft of this
section claimed "`display_clock` and `period` are not in any index, so a change
costs 1 row not 4". **That was wrong**, and it is the mistake the A/B split
exists to fix: the columns are indeed not indexed, but naming `status`,
`kickoff_at` and `week` in the same `UPDATE`'s `SET` list rewrites all three
indexes anyway, so a clock-only change cost **4** rows, not 1 (measured). With
(A) and (B) separated the claim is finally true — a clock change costs exactly 1
row — which demotes "drop `display_clock` from the comparison tuple" from a
likely next step to a last resort worth about 1,200 rows a Saturday.

**Observability, not faith.** Every `refresh` run records `rowsWritten` (summed
from D1's `meta.rows_written`, covering games, lines and the target reschedule)
and `rowsSkipped` in `job_runs.stats`. `GET /api/admin/jobs` folds a rolling-24h
`dayRowsWritten` total into every run's `stats` — inside `stats` rather than
beside it, because `api-types.ts` is frozen and `JobRunView.stats` is already
`Record<string, unknown>`. `tests/worker/ingest.spec.ts` carries the regression
assertion that 480 three-minute ticks of the 86-game CFB Saturday write
**< 13,300** rows (measured 7,922 at M13b, §24.13; it was < 5,000 at 96 refreshes),
cross-checked against an independent `env.DB.batch` probe, so a change that
silently defeats a lever fails CI rather than failing on a Saturday in November.

### 8.6b Read budget

D1 bills every row a statement **scans** — a row an index walks past counts,
whether or not it is returned — against 5,000,000 rows read a day on the free
plan, and that allowance is **shared by every database on the account**. Past
it, queries fail until 00:00 UTC. So a scheduled statement that scans a table
to find nothing is not free just because it returns nothing.

**Measured 2026-12-31** (`npx wrangler d1 insights spicybetting --timePeriod 7d
--sort-type sum --sort-by reads`): about 13 million rows read in 7 days, ≈ 1.9
million a day, almost none of it user traffic. Four statements were 11.9
million of it, and the fix for each changes what is read, never what is
returned or written:

| Statement                                         | Runs / week | Rows read per run, before                                          | After                                  | How                                                                        |
| ------------------------------------------------- | ----------- | ------------------------------------------------------------------ | -------------------------------------- | -------------------------------------------------------------------------- |
| the reaper (§24.4, `REAP_KILLED_RUNS_SQL`)        | 6,866       | 838: every row the job has older than the cutoff, i.e. its history | the job's `running` rows: 0 or 1       | `idx_job_runs_running`, partial on `status = 'running'`                    |
| the leg follow-up (§7.1b)                         | 3,427       | 1,016: every game that finished in the last 14 days                | the ungraded legs, × 3 at most         | `idx_bet_legs_ungraded`, partial on `result IS NULL`; driven from the legs |
| `dayRowsWritten` (§8.6, `DAY_ROWS_WRITTEN_SQL`)   | 814         | 1,833: all of `job_runs`                                           | ≈ 960: the runs inside the 24 h window | `idx_job_runs_started`                                                     |
| `planTargets`' INSERT (§8.2, staggered form only) | 43,142      | 26: the stagger subquery walked every target, for ids that exist   | 1 key probe for an id that exists      | `SELECT … WHERE NOT EXISTS` in place of `VALUES`; no index                 |

That is ≈ 10.8 million of the week's rows, ≈ 1.5 million a day, leaving this
database at roughly 0.35 million a day. The three indexes are migration 0015;
`tests/worker/read-budget.spec.ts` pins each plan with `EXPLAIN QUERY PLAN`
against the real migrations and asserts the measured `meta.rows_read`.

**What the indexes cost in writes** (the 100,000-a-day cap of §8.6; measured
with `meta.rows_written` on the local D1): a job run's `running` INSERT is 5
rows where it was 3, its finalize UPDATE is still 1, and a `skipped` run's
INSERT is 4 where it was 3. At ≈ 960 runs a day that is ≈ 1,920 more rows
written a day, plus one per bet leg placed. Like the other `job_runs` writes
these are not in `dayRowsWritten` (§24.13).

**Retired legs (migration 0016, 2026-12-31).** `idx_bet_legs_ungraded` held
every leg with `result IS NULL`, and two kinds of leg keep that for good, so
each cost the follow-up two or three rows on every one of its ≈ 490 runs a
day, for ever — a term that only grows:

1. the legs of a **cancelled** bet (no action, never graded). On 2026-12-31
   that was 88 of the 98 ungraded legs in production; the other 10 belonged to
   open bets, and none to case 2;
2. the ungraded legs of a **settled** bet whose game is `canceled` and kicked
   off before the follow-up's 14-day window.

`bet_legs.retired_at` (epoch ms, NULL = live) marks them and the index is now
`WHERE result IS NULL AND retired_at IS NULL`; the follow-up names
`l.retired_at IS NULL` so the planner may still use it. The daily maintenance
job stamps the column with one UPDATE driven from that same index
(`RETIRE_DEAD_LEGS_SQL` in settle.ts, `retireDeadLegs` in maintenance.ts,
§7.5). **It is a marker for this index and nothing else**: `result` and
`graded_at` are never written for a retired leg, no row is deleted, and no
response, grade, statistic or schedule reads the column
(`tests/worker/retired-legs.spec.ts` compares the bet, bankroll, ledger and
leaderboard responses byte for byte across a sweep).

Why retiring removes no row the follow-up would have returned:

- `cancelled` is terminal — no statement moves a bet out of it — and the
  follow-up takes settled bets only;
- `canceled` freezes a game row: both ingest paths refuse to update a canceled
  game (§8.5), so its `kickoff_at` stays behind a cutoff that only moves
  forward.

That second argument does not hold for a `final` game (a final may still be
re-dated by the upsert), so an ungraded leg of a settled bet on a `final` game
outside the window is **not** retired and stays in the index. It needs a final
whose score stayed unusable for 14 days; voiding that game (§24.11) makes it
case 2.

A sweep and not a statement in the cancel batch, on purpose: the money path is
untouched, a missed leg costs reads for a day and never correctness, and the
first run after 0016 is the backfill — so the migration changes no row.

Measured on the local D1 at production's shape (98 ungraded legs, 88 of them
cancelled): the follow-up reads **215 rows a run before the sweep and 22
after**, ≈ 105,000 → ≈ 11,000 a day at 490 runs, and from then on it no longer
grows with cancellations. The sweep itself read 382 rows and wrote 88 (one per
leg; leaving a partial index is not billed as a second row) on its first run
and reads 31 a day when there is nothing to retire. Ongoing writes: one row
per leg of a cancelled bet, once.

**Left alone, on purpose.** The secondary sweep's candidate scan (§21.5; 164
rows a run, ≈ 164,000 a day) is bounded by the board window, and the three
small reads of the ~30-row `ingest_targets` table (`readIngestHealth`, the
parked-target read, the retire DELETE; ≈ 27–55 rows a run, ≈ 80,000 a day
together) would each need an index on a column the refresh rewrites on every
target it fetches — more written rows than the read saving is worth. `job_runs`
is pruned nightly to 600 a job (§7.5), so `dayRowsWritten` cannot go below the
runs in its window without a stored aggregate.

**The rule for new SQL on a schedule:** run `EXPLAIN QUERY PLAN` on it. A
`SCAN`, or a `SEARCH` whose range covers most of a table that grows, on a job
that runs every tick, is 480 times its row count every day.

## 9. Cron, leases and crash recovery

### 9.1 Triggers

```jsonc
"triggers": { "crons": [
  "*/3 * * * *",       // refresh   every 3 minutes (REFRESH_TICK_MS), since M13b
  "1-59/3 * * * *",    // settle    one minute after each refresh tick
  "30 8 * * *"         // maintenance, 08:30 UTC
]}
```

`scheduled(event)` dispatches on `event.cron`. Three small jobs rather than one big
one, because the 10 ms CPU limit is per invocation and staggering them means the
settle job never competes with a 1 MB `JSON.parse`. Settle runs a minute after
each refresh tick so it grades against freshly written scores: a final is graded
within ~4–6 minutes of ESPN calling it. ~960 cron invocations a day against
Workers Free's 100,000 requests.

**How much work each run does** is two `wrangler.jsonc` vars, not constants —
they are the knobs Spikes S1 and S2 exist to justify, and `env.ts` bounds-checks
both at startup:

| Var                       | Value | What it caps                                                                                                                                    |
| ------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `REFRESH_TARGETS_PER_RUN` | `5`   | a COUNT cap on ET-date targets per `refresh` run, under the per-run weight budget (`REFRESH_WEIGHT_BUDGET`, §8.4, §24.7). An admin run takes 1. |
| `SETTLE_CHUNK`            | `20`  | bets settled per `settle` run (§7.1). Spike S2 blocks raising it.                                                                               |

`docs/OPERATIONS.md` lists the same three cron expressions from the operator's
side, and `tests/unit/docs.spec.ts` asserts all of it against `wrangler.jsonc`.

**Since M13b** (§24.7, shipped): before it the crons were `*/15 * * * *` and
`5-59/15 * * * *` and `REFRESH_TARGETS_PER_RUN` was `2` slots. The var now means
a COUNT cap under the weight budget, so a big slate runs alone and small ones
share; Spike S1 no longer gates it (§18: measured). Maintenance is unchanged:
still exactly 3 crons. `controller.scheduledTime` reaches the refresh job
through `runJob` as the tick's nominal instant every cadence counts from.

### 9.2 Lease

```sql
INSERT INTO job_locks (name, lease_until, run_id, updated_at)
VALUES (:job, :now + :ttl, :runId, :now)
ON CONFLICT(name) DO UPDATE
   SET lease_until = excluded.lease_until, run_id = excluded.run_id, updated_at = excluded.updated_at
 WHERE job_locks.lease_until <= :now;
```

`meta.changes === 0` → someone else holds the lease → **exit immediately**, record a
`job_runs` row with `status='skipped'`. TTL: `refresh` 2.5 min, `settle` 2.5 min,
`maintenance` 10 min — all shorter than their cron period (3 min, 3 min, a day), so a
crashed run's lease always expires before the next scheduled run. (Refresh and settle
were 5 min under the 15-minute crons before M13b, §24.7; `docs.spec.ts` asserts both
stay under `REFRESH_TICK_MS`.)

**A run killed for CPU is a crash that leaves no trace in its own job.** Its
lease expires on the TTL, so the next tick runs normally. Before M13a its
`job_runs` row stayed `running` forever and its target kept the oldest
`next_run_at` and was re-claimed first on every later run: the poison target of
§24.3. Since M13a (shipped 2026-11-07) the target is stamped immediately before
its own fetch and parked after three incomplete attempts (§24.4). `withJobRun`
REAPS the job's `running` rows that started more than `JOB_REAP_AFTER_MS`
(15 min, Cloudflare's wall-clock ceiling for a cron) ago to `error` — "no
finish recorded: killed (CPU or wall limit) or crashed", `finished_at =
started_at` — deliberately NOT at the lease TTL, because a slow live run can
outlast its lease. `GET /api/health/ingest` makes the condition visible to an
outside monitor (§24.5), and the reaped row raises a `job-error` alert (§24.6b).

Release on the way out sets `lease_until = 0`. That is a _separate statement_ from
the one finalizing `job_runs` — they are different tables — but both go in the
**same `batch()`**, so a job can never be recorded as finished while still holding
its lease, or vice versa. On crash neither runs and the lease expires naturally.

**Crash-safety claim**: the only durable effects a job has are (a) idempotent upserts
of games/lines, (b) `ingest_targets.next_run_at` bumps, (c) per-bet atomic settlement
batches. None of these is a multi-step non-atomic mutation, so "died halfway" is
always recoverable by simply running again. See §7.4 for the settlement case
specifically.

**The body contract: throwing is how a job says "record me as `error`".**
`withJobRun` always resolves — an error in the body, or in any of the three
`job_runs` writes, is recorded or logged and never rethrown, so one bad job (or a
D1 hiccup while recording it) cannot take the `scheduled()` handler down.
`acquireLease` is the single call left unguarded, deliberately: if the lock table
itself is unreachable there is nothing to run and nowhere to record it, and the
caller should see that.

A body that did real work and **then** failed may hang a plain `stats` object off
the thrown error; `carriedStats(err)` picks it up and it is recorded in
`job_runs.stats` alongside the message. That is how a settle run with one failed
bet is reported as `error` **and** keeps its full per-bet detail (§7.4's
`SettleRunError`) — and it is why `dayRowsWritten` can sum `stats.rowsWritten`
over failed runs too, rather than under-counting the write budget exactly when
something is going wrong. `carriedStats` is job-agnostic on purpose: `jobs.ts`
knows nothing about settlement, only that an error MAY carry a plain object.
Anything else — an array, a primitive, a cycle — yields `null`, and the JSON
encoder still has the final say on whether it can be serialised.

### 9.3 Manual trigger

`POST /api/admin/jobs/:job` (`refresh | settle | maintenance`) runs the identical
function with `trigger='admin'`, takes the same lease, and returns the `job_runs` row
including stats. This is how we test in production without waiting for a tick, and
it is the documented recovery action if a job wedges.

**What ships: INLINE, returning `200` with the run.** The admin trigger runs in
an HTTP invocation with the same 10 ms budget, so `refreshTargetsPerRun()` drops
an admin `refresh` to ONE target, and it is never discovery-first (§24.7). Its
cadences count from the tick at or before `now` (the floor fallback), as a cron
run's count from `scheduledTime`. `ctx.waitUntil` was considered and rejected: it
grants extra wall time, not extra CPU, so if S1 comes back bad the remedy is
R1's fallback ladder, not `waitUntil`. There is no `202` path in the code.

**Per-game refresh.** `POST /api/admin/games/:id/refresh` is "refresh this
game" for an operator staring at a stale card. The unit of an ESPN request is a
DATE slate (§8.2), so it does not fetch one event: `bumpTargetForGame` sets the
game's own target to `next_run_at = 0` (re-creating it if `planTargets` retired
it, so an old STUCK game can be re-pulled), then the identical admin `refresh`
runs — ONE target, and that target is now the most due thing in the queue.
`priority` is untouched, because the post-run reschedule writes `next_run_at`
only and a lowered priority would pin the target at the head of every later run.
A slate `planTargets` would retire — ended more than two days ago with every
game final or canceled — is refused with `400 VALIDATION` before anything is
touched, because the run starts with `planTargets`, which would delete the
bumped row and then quietly refresh something else. Same lease, same
`409 JOB_LOCKED`, same `job_runs` row; `404 GAME_NOT_FOUND` for an unknown id.
The button lives on the board's game card and is rendered only for admins.
ACCEPTED RACE: the bump and the run are two round trips, so a cron tick that
takes the lease in between claims the bumped slate itself and the admin's own
run refreshes the next most due one — the game is refreshed either way, but
that run's `job_runs` row describes a different slate. One tick every 3 minutes
since M13b (it was one per 15), so less rare, and still not worth moving the
bump inside the lease.

**A job whose BODY threw still returns `200`, with `run.status === 'error'` and
the message in `run.error`.** That is deliberate. The HTTP status answers "did
the trigger work", and it did: the lease was taken, the run was recorded, and the
failure is now visible in `GET /api/admin/jobs` exactly as a failed CRON run
would be. Mapping it to a 500 would throw away the run id and the stats — which,
for `settle`, are the whole point (§7.4). The only non-`200` here is
`409 JOB_LOCKED`, meaning the lease is held by the cron or by another admin.

---

## 10. Auth design

Username + password, no email, no reset flow, invite-gated signup.

### 10.1 The 10 ms problem, stated plainly

Server-side PBKDF2-SHA256 at 100,000 iterations costs roughly 25–100 ms of CPU. The
Workers **Free** plan hard limit is **10 ms per invocation**, for HTTP requests and
cron alike. So the brief's "≥100k iterations, server-side" is **not achievable on the
free tier**. Three options were considered:

| Option                                                                   | Verdict                                                                                                                                                  |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server-side PBKDF2 at ~8k iterations (fits 10 ms)                        | Rejected — weak stretching _and_ consumes ~80% of the request's CPU budget, leaving nothing for routing/DB/JSON. One slow request away from 1102 errors. |
| Workers Paid ($5/mo, 30 s CPU)                                           | Rejected by the $0 constraint. Listed as open question Q1.                                                                                               |
| **Split KDF: heavy stretching in the browser, cheap hash on the server** | **Chosen.**                                                                                                                                              |

### 10.2 Split KDF (chosen)

```
client  (src/web/api/kdf.ts, browser WebCrypto)
  clientSalt = SHA-256("SBS-v1|" + username.toLowerCase())        // deterministic
  dk         = PBKDF2-SHA256(password, clientSalt, 210_000, 32B)  // ~200-400 ms in-browser
  POST { username, dk: hex(dk) }        over TLS

server  (src/worker/crypto.ts)
  hash = PBKDF2-SHA256(dk, users.server_salt, 1_000, 32B)         // ~0.3 ms CPU
  timingSafeEqual(hash, users.password_hash)
```

Properties, stated for the reviewer:

- **Total work factor against an offline attacker who steals the D1 file is still
  210,000 PBKDF2 iterations per password guess**, because the stolen `password_hash`
  can only be matched by candidate passwords run through the client KDF first. We did
  not weaken the KDF, we moved it.
- **A stolen DB does not yield a usable credential**: `dk` is not stored, only
  `PBKDF2(dk, server_salt, 1000)`. So an attacker cannot replay the DB contents
  against the login endpoint.
- **The salt is deterministic from the username, so there is no "fetch my salt"
  endpoint and therefore no user-enumeration oracle.** Login for a non-existent
  user runs a dummy PBKDF2 against a fixed decoy salt and returns the identical
  `401 INVALID_CREDENTIALS` in comparable time.
- **The cost of that, stated plainly: a deterministic salt is publicly derivable,
  so it permits PRE-BREACH precomputation.** `SHA-256("SBS-v1|alex")` can be
  computed by anyone, today, without ever touching our database — so an attacker
  can build a 210k-iteration rainbow table for likely usernames _in advance_ and
  have it ready the moment a dump leaks. A per-user random salt would force that
  work to start only after the breach. This is **not** parity with a random salt,
  and an earlier draft of this section wrongly implied it was.
  We accept it because: the attacker still pays 210k iterations per candidate
  password per username (it removes the _waiting_, not the _work_); there are
  fewer than a dozen usernames, all chosen by people who will be told to use a
  password manager; and the alternative — a `POST /api/auth/salt` endpoint — buys
  that back by handing out a user-enumeration oracle, which for a private
  friends-only app is the worse trade. Revisit if this ever has real users:
  the fix is a random salt plus a constant-time decoy salt
  (`HMAC(serverSecret, username)`) for unknown users, which preserves both
  properties at the cost of one extra round trip.
- **Transport**: `dk` is password-equivalent in transit. That is exactly the same
  exposure as sending the password itself, which is what every password form does, and
  it is protected by TLS (Workers is HTTPS-only). No regression.
- **Cost**: the browser pays ~300 ms on login/signup. Acceptable with a spinner;
  it is a login, not a hot path.
- **PBKDF2 iteration cap (documented 100,000; not enforced by local workerd
  1.20260911 — M3 measured 210k succeeding).** Irrelevant to the design: the
  split KDF exists because of the 10 ms CPU budget, not the cap. Worker-project
  tests still never derive a `dk` in-pool; they use vectors precomputed by
  `scripts/admin-hash.mjs` and exported from `tests/worker/setup.ts`.
- **Server salt still matters**: it prevents a precomputed `dk → hash` table across
  users and makes each row's 1,000 iterations independent.

Known trade-off (say it out loud): the server can no longer enforce a password policy
it cannot see, and a malicious client could send an arbitrary 32-byte `dk` instead of
deriving one. That is fine — `dk` _is_ the credential from the server's perspective,
and a client that wants to use a weak one is only hurting its own account. Minimum
password length is enforced client-side and documented as advisory.

### 10.3 Parameters

`src/shared/constants.ts`:

```
KDF_VERSION = 1
CLIENT_KDF = { algorithm: 'PBKDF2', hash: 'SHA-256', iterations: 210_000, keyLengthBytes: 32, saltPrefix: 'SBS-v1|' }
SERVER_KDF_ITERATIONS = 1_000
```

`GET /api/auth/kdf` returns the current client parameters (public, contains no
user-specific data — deliberately not an enumeration oracle).

### 10.4 Upgrading KDF parameters later

`users.kdf_version`, `client_iterations`, `server_iterations` are per-row. To bump to
v2: the client computes **both** `dk_v1` and `dk_v2` and posts both; the server
verifies against the user's stored version and, on success, rewrites the row with the
v2 hash inside the login batch. After a deprecation window the v1 branch is deleted.
Documented here so nobody has to invent it under pressure.

### 10.5 Sessions, cookies, CSRF, rate limiting

- Token: 32 random bytes, base64url. Cookie `sbs_session`, flags
  `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000` (30 d).
  `Secure` works on `http://localhost` (browsers treat localhost as a secure context);
  `COOKIE_SECURE=false` in `.dev.vars` exists as an escape hatch.
- Stored as `sessions.id = sha256hex(token)`. Lookup hashes the presented token.
- **Rolling expiry with a write budget guard**: `expires_at` is only extended (and
  `last_seen_at` written) if more than 24 h has elapsed since `last_seen_at`. Avoids a
  D1 write per request.
- Logout deletes the row. `POST /api/auth/logout-all` (admin/self) deletes all rows
  for the user.
- **CSRF posture**: `SameSite=Lax` already blocks cross-site cookie-bearing `POST`.
  On top of that every state-changing request must carry `X-SBS-Client: 1` (a header
  a cross-origin form cannot set without a preflight we will not grant) and, when an
  `Origin` header is present, it must equal the request's own origin. Violations →
  `403 CSRF_BLOCKED`. `GET`s are side-effect free.
- **Login rate limiting** (`auth_throttle`, D1): per `u:<username>` and per
  `ip:<sha256(cf-connecting-ip + IP_HASH_SALT)[0:16]>`, 15-minute windows. 10 failures
  → `locked_until = now + 15 min` → `429 RATE_LIMITED` with `Retry-After`. Successful
  login clears the username key. IP is hashed so the DB holds no raw IPs.
- Signup requires `inviteCode === env.INVITE_CODE` when that secret is set (compared
  with a constant-time comparison). If `INVITE_CODE` is unset, signup is open —
  `GET /api/health` reports `inviteRequired: false` so a misconfiguration is visible.
- **Join link.** `GET /api/admin/invite` (§11.6) hands an admin the code back, and the
  admin page's Users tab turns it into `/login?invite=<code>` with Copy/Share buttons.
  `AuthPage` reads `?invite=` once, on mount, opens the "Create account" tab and
  prefills the invite field (with signup open the link is a valueless `/login?invite`,
  which still selects the tab); the server still validates the code on `POST
/api/auth/signup` exactly as if it were typed. The link is the same shared secret
  every player was told, in a URL, so it is as sensitive as the code: rotating
  `INVITE_CODE` (docs/OPERATIONS.md) is what revokes every link ever sent.
- **First user to sign up becomes admin**, implemented as a conditional insert inside
  the signup batch (`is_admin = CASE WHEN (SELECT COUNT(*) FROM users) = 0 THEN 1 ELSE 0 END`
  evaluated in the same statement), so two simultaneous first signups cannot both win.
- No user enumeration anywhere: signup with a taken username returns the same
  `409 USERNAME_TAKEN` (this one is unavoidable and acceptable for a 10-person
  invite-only app — documented, not hidden); login/unknown-user is indistinguishable.
- **Disabling an account EVICTS its live sessions**, in the same `batch()` as the
  flag. Disabling is a containment tool ("this account is compromised"), and a
  flag that leaves a 30-day cookie working is not containment. Re-enabling
  therefore requires a fresh login. `resolveSession` additionally joins on
  `is_disabled = 0`, belt to braces. The eviction `DELETE` is guarded on the flag
  actually having been written, so a refused disable evicts nothing.
- **You cannot disable the LAST enabled admin**, and you cannot disable
  yourself. `is_admin` is only ever written by the first-signup `CASE` — there is
  no promotion path — so locking out the last admin would be unrecoverable
  without `wrangler d1 execute`. The guard is a `WHERE` conjunct inside the same
  UPDATE, not a read-then-write, and a refusal is reported as a distinct
  `400 VALIDATION` on `disabled` rather than a silent no-op:

  ```sql
  … OR (SELECT COUNT(*) FROM users WHERE is_admin = 1 AND is_disabled = 0) > 1
  ```

**Deleted accounts** (`users.deleted_at IS NOT NULL`, migration 0002). `DELETE
/api/admin/users/:id` (§11.6) soft-deletes: in ONE batch it sets `is_disabled = 1`
and `deleted_at = now`, renames `username` to `deleted_<first 12 hex of the id>`,
sets `display_name = 'Deleted user'`, and deletes every `sessions` row for the user.
What that buys, in order:

- **Cannot log in.** `login`'s lookup is `WHERE username = ?1 AND deleted_at IS NULL`,
  so a deleted account falls into the unknown-user branch: dummy PBKDF2 against the
  decoy salt and the identical `401 INVALID_CREDENTIALS`. It is _not_
  `ACCOUNT_DISABLED` — that would confirm both the (renamed) username and the
  password, which is exactly the oracle the rest of this section exists to avoid.
- **Sessions are dead** twice over: the rows are gone, and `resolveSession`'s JOIN
  carries `u.deleted_at IS NULL` as well as `u.is_disabled = 0`.
- **Off the leaderboard** (§11.5), which is the reason the feature exists: a
  throwaway test account was still being ranked after being disabled.
- **The old username is free.** The rename is what releases it, so somebody else can
  register it; the deleted row keeps `deleted_<hex>` (20 chars, inside the
  `length(username) BETWEEN 3 AND 24` CHECK) forever.
- **Still in `GET /api/admin/users`**, with `isDeleted: true` and `deletedAt`. That is
  the one surface that shows them, so an operator can see the row and understand the
  renamed username.
- **`POST /users/:id/disabled`, `/users/:id/password` and `/users/:id/adjust` all
  return 404** for a deleted account. A re-enable would be a half-resurrection with no
  visible effect except a confusing chip; an adjustment would move money into or out
  of a balance nobody can reach again, which is either money that can never be spent
  or a silent rewrite of the history `db:reconcile` vouches for. `/adjust`'s guard is
  a `WHERE EXISTS (… deleted_at IS NULL)` inside the ledger INSERT — a money path
  gets no read-then-write (rule 5), and `INSERT … SELECT … WHERE` rather than
  `INSERT OR IGNORE`, which rule 6 bans from `ledger` outright.

**THE TOMBSTONE NAME IS RESERVED, AND THE RENAME CAN STILL COLLIDE.**
`deleted_<12 hex>` satisfies every rule in `validateUsername`, and
`GET /api/leaderboard` hands every authenticated user everybody else's uuid — so it
was, until this was fixed, a username anybody could register. A squatter who did so
made the targeted account permanently undeletable: the rename lost to
`UNIQUE(users.username)` and the route answered `500 INTERNAL` forever, on
attacker-chosen input. Two changes, because one is not enough:

1. **`validateUsername` rejects the `deleted_` prefix** (`RESERVED_USERNAME_PREFIX`),
   with `400 VALIDATION` and "that prefix is reserved". It is in `src/shared`, so the
   browser refuses it before spending a second on the KDF, and it applies on LOGIN as
   well as signup — a purely syntactic refusal, identical for a tombstone that exists
   and one that never will, so it is no enumeration oracle. This closes the reachable
   half.
2. **`deleteUser` retries once at 16 hex** (`deleted_` + 16 = 24 characters, exactly
   the CHECK's ceiling) when the 12-hex name collides anyway — another DELETED row
   sharing the first 12 hex digits of a uuid. Astronomically unlikely and not
   attacker-controlled, but it is still a collision, and a second value for the same
   id cannot lose to the row that just beat it. If even that collides the answer is
   `409 USERNAME_TAKEN` naming the tombstone, never a bare `INTERNAL`: an operator who
   is told which name is in the way can rename it and retry.

**Nothing else is deleted and no money moves** — not one ledger row, not one
`balance_cents` write. Settled bets, cancelled bets and the whole ledger stay, because
the ledger is append-only by DDL and `SUM(ledger) = balance_cents` has to keep
reconciling for that bankroll after the delete exactly as it did before.

Guards, all expressed as `WHERE` clauses inside the UPDATE (CLAUDE.md rule 5), with a
single follow-up read used only to _diagnose_ a zero-change write:

| Guard                                                  | Result                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| target is the caller                                   | `400 VALIDATION`                                                                                                                                                                                                                                                                                                                |
| target is an admin and only one _enabled_ admin exists | `400 VALIDATION`, "Cannot delete an admin while only one enabled admin remains." — the same subquery `setDisabled` uses. Conservative on purpose: a disabled admin is the recovery path if the enabled one is lost, which is also why the message does not say "the last _enabled_ admin": the account refused is often not one |
| target has any `status = 'pending'` bet                | `409 ACCOUNT_HAS_PENDING_BETS`                                                                                                                                                                                                                                                                                                  |
| no such id                                             | `404 NOT_FOUND`                                                                                                                                                                                                                                                                                                                 |
| already deleted                                        | `204` — idempotent no-op, not an error                                                                                                                                                                                                                                                                                          |
| both tombstone names taken                             | `409 USERNAME_TAKEN` — never `500 INTERNAL`; see the reservation note above                                                                                                                                                                                                                                                     |

The pending-bet refusal is about open money: the stake has already left the balance
and settlement would credit a payout to an account nobody can reach. Cancel or settle
first. There is no promotion path for `is_admin` (it is only ever written by the
first-signup CASE), so deleting the last admin is as unrecoverable as disabling them.

### 10.6 Admin password reset

`scripts/admin-hash.mjs <username> <password>` runs the _identical_ client KDF in Node
and prints a `wrangler d1 execute` statement. Because the derivation is deterministic
and versioned in `src/shared/constants.ts`, the script imports those constants rather
than duplicating them — a test (`tests/unit/kdf-parity.spec.ts`) asserts the Node and
browser derivations agree on a fixed vector.

---

## 11. API surface

All responses are JSON. All errors are
`{ "error": { "code": "<STABLE_CODE>", "message": "<human>", "details"?: {...} } }`
with codes enumerated in `src/shared/errors.ts`. All state-changing routes require the
`X-SBS-Client: 1` header. **`Content-Type: application/json` is REQUIRED on any
request with a body** — a wrong or missing media type is `400 VALIDATION` on
field `content-type`, before the body is even parsed. That is defence in depth on
top of the custom header (a cross-site `text/plain` form can set neither) and it
stops a proxy from ever mis-parsing us. A body that is absent or unparseable is
`400 MALFORMED_JSON`, never a 500.

**THE WHOLE VOCABULARY.** Every code in `ERROR_CODES`, where it comes from, and
its canonical status. The list is the wire contract: a code is never repurposed
and never removed, only added.

| Code                       | Status | Raised by                                                                                                                                                                                                                                                                                                             |
| -------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VALIDATION`               | 400    | any malformed field, and a wrong `Content-Type`                                                                                                                                                                                                                                                                       |
| `MALFORMED_JSON`           | 400    | a body that is absent or not valid JSON                                                                                                                                                                                                                                                                               |
| `TEASER_INVALID`           | 400    | a teaser with no tier, or a tier on a non-teaser (§5.8)                                                                                                                                                                                                                                                               |
| `UNAUTHENTICATED`          | 401    | no session on a private route                                                                                                                                                                                                                                                                                         |
| `INVALID_CREDENTIALS`      | 401    | login; identical for an unknown user (§10.2)                                                                                                                                                                                                                                                                          |
| `BAD_INVITE_CODE`          | 401    | signup when `INVITE_CODE` is set and wrong                                                                                                                                                                                                                                                                            |
| `ACCOUNT_DISABLED`         | 403    | login by a disabled account; also placement/edit when the account is disabled or soft-deleted BETWEEN authentication and the batch (§14.2's account-state guard)                                                                                                                                                      |
| `CSRF_BLOCKED`             | 403    | missing `X-SBS-Client`, or a cross-origin `Origin` (§10.5) — on every state-changing method, `DELETE` included                                                                                                                                                                                                        |
| `NOT_FOUND`                | 404    | any unclaimed `/api/*` path, an unknown `:job`, and an admin user route naming an unknown OR soft-deleted account (§10.5)                                                                                                                                                                                             |
| `GAME_NOT_FOUND`           | 404    | a leg or board lookup naming a game that does not exist                                                                                                                                                                                                                                                               |
| `BET_NOT_FOUND`            | 404    | a bet that is not yours OR does not exist — never 403 (§11.4)                                                                                                                                                                                                                                                         |
| `BANKROLL_NOT_FOUND`       | 404    | a balance that is not yours OR does not exist (§4.4)                                                                                                                                                                                                                                                                  |
| `USERNAME_TAKEN`           | 409    | signup; also a soft delete whose 12- AND 16-hex tombstone names are both taken (§10.5) — a coded, actionable refusal instead of an `INTERNAL`                                                                                                                                                                         |
| `ACCOUNT_HAS_PENDING_BETS` | 409    | `DELETE /api/admin/users/:id` while the target holds an open bet (§10.5). A NEW code, not a reused one: `BET_NOT_PENDING` is about one bet's status and says the opposite thing, and `VALIDATION` is a 400                                                                                                            |
| `NOT_BUSTED`               | 409    | `POST /api/admin/users/:id/refill` or `POST /api/bankroll/refill` on an account that can still cover `MIN_STAKE_CENTS` or holds a pending bet (§4.5). A refill is a bust badge, so it is refused rather than silently becoming a bonus — `/adjust` is the plain top-up                                                |
| `NO_BUST_BADGE`            | 409    | `POST /api/bankroll/buyout` with no badge to remove, or a balance not strictly above `BUST_BUYOUT_CENTS` (§4.5)                                                                                                                                                                                                       |
| `GAME_NOT_BETTABLE`        | 409    | `status <> 'scheduled'`                                                                                                                                                                                                                                                                                               |
| `BETTING_CLOSED`           | 409    | past `lockAt`                                                                                                                                                                                                                                                                                                         |
| `MARKET_UNAVAILABLE`       | 409    | no line for that market, or `seenAt` stale                                                                                                                                                                                                                                                                            |
| `LINE_CHANGED`             | 409    | `expected` disagrees and `acceptLineChange` is not set                                                                                                                                                                                                                                                                |
| `INSUFFICIENT_FUNDS`       | 409    | the `ledger_bi_sufficient_funds` trigger, mapped (§4.2) — never a pre-read                                                                                                                                                                                                                                            |
| `MIXED_LEAGUE_PARLAY`      | 409    | **DEPRECATED (M5b), never thrown** — legs may span leagues                                                                                                                                                                                                                                                            |
| `MIXED_SEASON_PARLAY`      | 409    | **DEPRECATED (M5b), never thrown** — legs may span seasons                                                                                                                                                                                                                                                            |
| `DUPLICATE_GAME_IN_PARLAY` | 409    | The DB backstops under §5.2c / §5.2d — `UNIQUE(bet_id, game_id, market, side)`, the one-side-pick trigger (0008) or the middle-only-in-a-teaser trigger (0014) — after validation let a bet through. Validation itself refuses the same thing as `400 VALIDATION` on `legs[i].market`, so this is a should-not-happen |
| `PAYOUT_LIMIT_EXCEEDED`    | 409    | potential payout over `MAX_PAYOUT_CENTS` (§5.2b)                                                                                                                                                                                                                                                                      |
| `BET_LOCKED`               | 409    | cancel/edit after a leg's game locked (§14.2)                                                                                                                                                                                                                                                                         |
| `BET_NOT_PENDING`          | 409    | cancel/edit/retry on a bet that is not `pending`                                                                                                                                                                                                                                                                      |
| `JOB_LOCKED`               | 409    | an admin trigger while the lease is held (§9.3)                                                                                                                                                                                                                                                                       |
| `RATE_LIMITED`             | 429    | login/signup throttle, with `Retry-After` (§10.5)                                                                                                                                                                                                                                                                     |
| `UPSTREAM_UNAVAILABLE`     | 503    | **RESERVED — never thrown today.** An ESPN failure is a job-level event: it backs the target off and is recorded in `job_runs`, so no user request is waiting on it. The code is kept for the day a request path reads upstream directly.                                                                             |
| `INTERNAL`                 | 500    | anything unrecognised, deliberately generic — the original message may carry SQL or a stack                                                                                                                                                                                                                           |

### 11.1 Public

| Method | Path                 | Response                                                                                                                                                                                                                                                                                                                                                                          |
| ------ | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/health`        | `200 {ok, version, now, inviteRequired, bugReportsEnabled}` — no DB access; `bugReportsEnabled` is whether `GITHUB_TOKEN` is set (§11.7)                                                                                                                                                                                                                                          |
| GET    | `/api/config`        | `200 {leagues, currentSeason:{nfl,ncaaf}, minStakeCents, maxParlayLegs, cutoffBufferMs, initialBankrollCents, maxPayoutCents, teaserPoints, teaserPayouts}` — these field names match `ConfigResponse` in `src/shared/api-types.ts` exactly; `maxPayoutCents` exists because the bet slip calls `exceedsPayoutCap()` for pre-flight (§5.2b) and must not disagree with the server |
| GET    | `/api/auth/kdf`      | `200 {version, algorithm, hash, iterations, keyLengthBytes, saltPrefix}`                                                                                                                                                                                                                                                                                                          |
| GET    | `/api/health/ingest` | **Live since M13a** (§24.5). `200` or `503 {ok, now, lastRefreshOkAt, parkedTargets, reasons[]}`, one read statement, for an external uptime monitor. `/api/health` above is unchanged                                                                                                                                                                                            |

### 11.2 Auth

| Method | Path                     | Body                                        | Success                                                                                             | Errors                                                                                  |
| ------ | ------------------------ | ------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| POST   | `/api/auth/signup`       | `{username, displayName?, dk, inviteCode?}` | `201 {user}` + cookie                                                                               | `400 VALIDATION`, `401 BAD_INVITE_CODE`, `409 USERNAME_TAKEN`, `429 RATE_LIMITED`       |
| POST   | `/api/auth/login`        | `{username, dk}`                            | `200 {user}` + cookie                                                                               | `400 VALIDATION`, `401 INVALID_CREDENTIALS`, `403 ACCOUNT_DISABLED`, `429 RATE_LIMITED` |
| POST   | `/api/auth/logout`       | —                                           | `204`                                                                                               | —                                                                                       |
| POST   | `/api/auth/logout-all`   | —                                           | `204` — revokes every session for the caller (§10.5)                                                | `401 UNAUTHENTICATED`                                                                   |
| POST   | `/api/auth/display-name` | `{displayName}`                             | `200 {user}` — renames the caller; leaderboard and admin list read the new name on their next fetch | `400 VALIDATION` (blank, >40 code points, invisible chars), `401 UNAUTHENTICATED`       |
| GET    | `/api/auth/me`           | —                                           | `200 {user}`                                                                                        | `401 UNAUTHENTICATED`                                                                   |

`user = {id, username, displayName, isAdmin, createdAt}`.
`username`: 3–24 chars, `^[a-z0-9_]+$` after lowercasing. `dk`: exactly 64 lowercase
hex chars.

### 11.3 Games

| Method | Path             | Query                                                         | Response                                        |
| ------ | ---------------- | ------------------------------------------------------------- | ----------------------------------------------- |
| GET    | `/api/games`     | `league` (req), `season?`, `week?`, `from?`, `to?`, `status?` | `200 {league, season, week, games: GameCard[]}` |
| GET    | `/api/games/:id` | —                                                             | `200 {game: GameCard}` / `404 GAME_NOT_FOUND`   |

`?season=` here is **not** a public season filter in the §19-Q5 sense — it is a
board narrowing over `games.season`, which survives internally for ingestion and
the week default. No money endpoint takes one.

```ts
GameCard = {
  id, league, season,
  seasonType: number,             // ESPN: 1 pre, 2 regular, 3 post — labels "Week 1" vs "Wild Card"
  week: number | null,
  kickoffAt, status, statusDetail,
  period: number | null,
  displayClock: string | null,
  neutralSite: boolean,
  home: { teamId, abbr, name, logo, rank, conferenceId, score }, away: {...},
  lockAt: number,                 // kickoffAt - cutoffBufferMs
  bettable: boolean,              // status==='scheduled' && now < lockAt && lines fresh
  lines: null | {
    provider: string,
    capturedAt: number,           // when the BOOK's price last CHANGED
    seenAt: number,               // when we last CONFIRMED the line exists
    stale: boolean,               // now - seenAt > lineStaleAfterMs(kickoff, seenAt)
    spread: null | { homeTenths, homePrice, awayTenths, awayPrice },
    total:  null | { tenths, overPrice, underPrice },
    moneyline: null | { homePrice, awayPrice }
  }
}
```

`rank` is `curatedRank.current` kept only for 1..25 (`null` otherwise, and always
`null` for the NFL); it is in the card because on a CFB board the rank is the
most visible thing about a matchup. `conferenceId` is ESPN's `team.conferenceId`
(`null` for the NFL); the CFB board's Top 25 / conference filter (§12.1) — and
since M13d college basketball's, with its own ids (§24.14) — is
computed CLIENT-SIDE from these two fields over the slate — there is no
`?conference=` or `?ranked=` query, because it is a board narrowing, not a money
slice, and the whole week is already in hand. `period`/`displayClock` render a live game's
"Q3 07:12".

**Reading the board WRITES NOTHING.** It used to run §4.4's lazy bankroll
prelude, because a new season needed a new bankroll. A balance is account-level
and opened at signup, so a GET is a GET again.

Default window when `from`/`to` are absent: `now - BOARD_LOOKBACK_MS` (12 h) …
`boardWindowEnd(league, now)` — the end of the Monday that closes the football
week, per league (§22) — capped at `BOARD_MAX_GAMES` (300) GAMES. A games cap,
not a rows cap: once a game can have more than one `game_lines` row (§21.3) the
`LIMIT` moves into a subquery over `games`, or the board silently halves
(§21.10). Requires auth (this is a private app; the whole API is behind a session except
§11.1).

### 11.4 Bets

**`POST /api/bets`**

```ts
{
  league: 'nfl'|'ncaaf'|'mixed',            // ADVISORY since M5b — see below
  betType: 'straight'|'parlay'|'teaser',
  stakeCents: number,                       // integer, >= 100
  acceptLineChange?: boolean,               // default false
  teaserPoints?: 60|65|70,                  // TENTHS; required iff betType='teaser'
  bankrollId?: string,                      // default: the caller's main balance
  legs: Array<{
    gameId: string,
    market: 'moneyline'|'spread'|'total',
    side: 'home'|'away'|'over'|'under',
    altLineTenths?: number,                 // an alternate spread, §5.2e
    expected?: { americanPrice: number, lineTenths: number | null }
  }>
}
```

**`league` is advisory (M5b).** The server derives the bet's league from the
legs' own `games` rows — `'mixed'` when they span both — and never compares the
two, because a balance is no longer scoped to a league and a disagreement has no
money consequence to protect against. It is still validated as a legal value.

**`bankrollId`** names the balance to charge; absent means the caller's `main`.
One that is not the caller's is `404 BANKROLL_NOT_FOUND`, identical to one that
does not exist.

**Teasers** (§5.8): `teaserPoints` is required iff `betType === 'teaser'` and
rejected otherwise; legs must be spread or total (a moneyline is
`400 VALIDATION` on `legs[i].market`); 2-10 legs. `expected` still refers to the
**book** line — the tease is applied by the server afterwards — so `LINE_CHANGED`
means exactly what it always did.

**Same-game legs** (§5.2c): `legs` may name one game twice — once as a side pick
(spread or moneyline) and once as a total — in a parlay or a teaser. A teaser
may also name BOTH sides of one spread or one total (a middle, §5.2d), so one
game can appear up to four times in a teaser's `legs`. Nothing else on the
request changes; the bet is priced as any other multi.

**Alternate spreads** (§5.2e): `legs[i].altLineTenths` asks for a spread at a
line other than the book's — tenths, from the bettor's side, a half-point step.
Spread legs only and never on a teaser (`400 VALIDATION` on
`legs[i].altLineTenths`). The server prices the rung from the book's current
spread; `expected` on that leg is the ALTERNATE line and price. A rung more
than 5 points from the book's current line, or in a league with no ladder, is
`409 MARKET_UNAVAILABLE`.

The client **never** sends the price it will be charged. The server reads the current
`game_lines` row and snapshots it. `expected` is an optional optimistic-concurrency
check: if it is supplied and differs from the server's current line, the request fails
`409 LINE_CHANGED` with `details.legs[i].current`, unless `acceptLineChange` is true.
This is how a real book behaves and it closes the "the screen said −110 but I got
−130" complaint.

Success `201 { bet: BetView }`. Error codes:
`400 VALIDATION` (stake, leg count, market/side mismatch, a second side pick or
a second total on one game — §5.2c, straight with ≠1 leg, multi with <2 legs, a teaser tier that is missing / off the card /
on a non-teaser, a moneyline leg in a teaser), `404 GAME_NOT_FOUND`,
`404 BANKROLL_NOT_FOUND`, `409 GAME_NOT_BETTABLE` (status ≠ scheduled),
`409 BETTING_CLOSED` (past `lockAt`), `409 MARKET_UNAVAILABLE` (no line for that
market, or `seenAt` stale), `409 LINE_CHANGED`, `409 INSUFFICIENT_FUNDS`,
`409 PAYOUT_LIMIT_EXCEEDED` (potential payout above `MAX_PAYOUT_CENTS`).

**`MIXED_LEAGUE_PARLAY` and `MIXED_SEASON_PARLAY` are never thrown (M5b).** They
existed only to keep every leg pointing at the one bankroll a bet implied; legs
may now span leagues and seasons freely. The codes stay in `ERROR_CODES` for wire
stability — a code is never repurposed — and are marked deprecated there.

Server-side placement is **one `batch()`** (§14.2).

| Method | Path            | Notes                                                                                                                                                                                                                                               |
| ------ | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/bets`     | `?status=open\|settled\|all&league=&limit=&cursor=` (no `season` — §11.5). Returns `BetView[]` with legs; for open bets each leg carries a live `projected: 'win'\|'loss'\|'push'\|'pending'` computed from the current game row (never persisted). |
| GET    | `/api/bets/:id` | `404 BET_NOT_FOUND` if not yours (not `403` — no existence oracle)                                                                                                                                                                                  |
| DELETE | `/api/bets/:id` | Cancel + full refund. `409 BET_LOCKED`, `409 BET_NOT_PENDING`                                                                                                                                                                                       |
| PUT    | `/api/bets/:id` | Edit = atomic cancel + place. Body identical to `POST`. Returns `200 {bet, replacedBetId}`. All `POST` errors plus `409 BET_LOCKED`. **Must keep the bet's BALANCE** — see below.                                                                   |

**`status=open` / `status=settled` PARTITION a user's bets, so `settled`
INCLUDES `cancelled`.** `open` is exactly `status = 'pending'` and `settled` is
its complement. A cancelled bet is not "settled" in the betting sense, but the
two filters are the history UI's two tabs and a bet that appeared in neither
would simply vanish from the app. Cancelled bets remain excluded from every
_statistic_ (§11.5's record and ROI count only `won`/`lost`/`push`/`void`), so
nothing downstream is skewed; a caller wanting true settlements only filters on
`bet.status` itself.

**`PUT` may not change the bet's BALANCE.** An edit is one atomic cancel + place,
so allowing it would refund one balance and stake a _different_ one in the same
batch — moving money between balances under the banner of "editing a bet", and
linking two rows through `replaces_bet_id` / `replaced_by_bet_id` that never
shared a ledger. A caller who names a different `bankrollId` is refused with
`400 VALIDATION` on that field rather than silently overridden.

That rule used to be spelled `(league, season)`, because a balance was implied by
them. **It no longer is, so an edit may freely change the replacement's league
and season** — the refund and the new stake land on the same pot whatever the
legs are. The check is safe outside the batch because `bets.bankroll_id` and
`bets.user_id` are immutable once written (every mutable condition still lives in
the `WHERE` of the UPDATE — §14.2).

`BetView = { id, bankrollId, league ('nfl'|'ncaaf'|'mixed'), season, betType
('straight'|'parlay'|'teaser'), teaserPoints (tenths | null), stakeCents,
americanPrice, decimalOdds (string, for display), potentialPayoutCents,
toWinCents, status, payoutCents, placedAt, earliestKickoffAt, lockAt, settledAt,
cancelledAt, cancellable, replacesBetId, replacedByBetId, legs: BetLegView[] }`.

`BetLegView` gains `league` (the LEG's own — always a real one, since
`BetView.league` may be `'mixed'`) and `originalLineTenths` (the book's line
before a tease; `null` on a straight or parlay leg). `BetLegView.americanPrice`
on a teaser leg is the +100 placeholder, not a price — the bet is priced once,
from the card.

**`americanPrice` is the EFFECTIVE price, not always the placement price.** While
`status === 'pending'` it is what the bet was placed at. Once the bet settles,
§7.4's UPDATE writes back the price of the surviving (won) legs, so a parlay with
a pushed leg reports the price it was actually paid at rather than the one it was
placed at. `decimalOdds` is derived from `americanPrice` for display and is never
parsed back into arithmetic. `potentialPayoutCents` is frozen at placement (it is
what the slip promised); `payoutCents` is what was actually paid.

### 11.5 Balances, ledger, leaderboard

| Method | Path                                                              | Response                                                                                                                                                                                          |
| ------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/bankroll?league=`                                           | `200 {balances: BankrollView[]}` — every balance the caller owns, `main` first. Creates nothing.                                                                                                  |
| GET    | `/api/ledger?bankrollId=&limit=&cursor=`                          | `200 {entries: LedgerEntry[], nextCursor}`. `bankrollId` defaults to the main balance.                                                                                                            |
| GET    | `/api/leaderboard?league=all\|nfl\|ncaaf\|mlb\|ncaab\|nba\|mixed` | `200 {league, rows: LeaderboardRow[]}`. `league` optional (any league, or `mixed`); `all` / absent is the default. **Enabled, non-deleted accounts only** — see below.                            |
| GET    | `/api/leaderboard/all-time`                                       | `200 {league:'all', rows}` — an ALIAS of the unfiltered board, kept for the shipped client.                                                                                                       |
| POST   | `/api/bankroll/buyout`                                            | `204`. Pays `BUST_BUYOUT_CENTS` from the main balance to remove ONE bust badge; `409 NO_BUST_BADGE` when nothing to buy (§4.5). No body.                                                          |
| POST   | `/api/bankroll/refill`                                            | `204`. Re-funds the caller's OWN busted main balance with `REFILL_DEFAULT_CENTS`: one `deposit_refill` row = one bust badge, memo `SELF_REFILL_MEMO`; `409 NOT_BUSTED` otherwise (§4.5). No body. |

`BankrollView = { id, name, kind ('main'|'custom'), balanceCents,
pendingStakeCents, equityCents, depositedCents, netCents, bustCount,
record:{w,l,p,v}, roi, profitCents, settledCount }` — the three in the middle
since §4.5; `profitCents` since 2026-10-11 (stats by sport). `LeaderboardRow`
carries the same `record`, `roi` and `profitCents`, plus `rank`.

A LIST even though v1 always returns exactly one, because the schema models
balances as a list for future side pots and a single-object response would have
to be replaced rather than extended the day a second one exists.

**Who is ON the leaderboard: `users.is_disabled = 0 AND users.deleted_at IS NULL`.**
The board is the scoreboard of people who are playing; a disabled throwaway test
account is neither competing nor able to answer for its ranking, and leaving it there
is the bug this rule fixes. The predicate lives on the row-producing
`bankrolls JOIN users` query, so an excluded user's bets never reach an accumulator
either — none of their stake or ROI leaks into anybody else's numbers. It is a
VISIBILITY filter: nothing is deleted, no money moves, and re-enabling an account puts
it straight back on the board with the same balance and the same record.
`GET /api/admin/users` still lists everyone (§11.6).

**Semantics (explicit, because this is the classic ambiguity):**

```
balanceCents       = settled cash on hand. Pending stakes are ALREADY DEDUCTED.
pendingStakeCents  = Σ stake of bets with status='pending'   ("exposure")
equityCents        = balanceCents + pendingStakeCents        (value if all open bets were voided)
record             = counts over SETTLED bets only: w=won, l=lost, p=push, v=void
                     cancelled bets are excluded entirely
roi                = (Σ payout - Σ stake) / Σ stake over bets with status ∈ {won, lost}
                     push and void are excluded from BOTH numerator and denominator
                     (standard sportsbook convention; a push is a no-action bet)
                     undefined (null) when the denominator is 0
profitCents        = that same Σ payout - Σ stake, as integer cents: the ROI numerator
                     before the division. A SUM of stored cent columns, never a product,
                     so no float is involved. NOT netCents — net is equity less what the
                     house put in (net of buyouts, which repay it), so it also carries
                     open stakes and admin adjustments; profit is only what settled
                     bets won or lost
```

**`?league=` NARROWS `record`, `roi`, `profitCents` AND `settledCount` — NOTHING ELSE.**
`balanceCents`, `pendingStakeCents` and `equityCents` are always the whole
account, on both endpoints. Money is account-level now, so "my NFL balance" is
not a quantity that exists anywhere in the ledger; publishing one would mean
ranking on a number no reconciliation could check, and filtering the exposure but
not the balance would break `equity = balance + pending`. The tabs answer "who is
best at college football", which is a question about W-L, settled profit and ROI.
`profitCents` is the per-sport MONEY answer ("how much have I won on MLB"): it
is a statistic over bets, not a balance, which is why it can be narrowed when
the balance cannot.

**Stats by sport in the UI (2026-10-11).** The same All / NFL / NCAAF / MLB /
… / Mixed switch (`<ScopeTabs>`, `lib/scope.ts`) sits on My Bets, on a player's page and
on the leaderboard. On My Bets and a player's page it drives BOTH the list
(`GET /api/bets?league=` / `GET /api/users/:id/bets?league=`) and the stats
strip (`GET /api/bankroll?league=` / the leaderboard row under the same
`?league=`), so the record, profit and ROI shown are over the same sport's
bets as the list beneath them (the stats are settled bets; the list is whichever
tab is open). The account page's balance card stays the whole account
and points at My Bets for the per-sport view.

`league` matches `bets.league` EXACTLY, so a cross-league (`'mixed'`) bet counts
under `all` and under neither single league. A mixed bet is not an NFL bet, and
splitting one across both records would double-count its stake in the ROI
denominator. The same rule governs `GET /api/bets?league=`.

**The Mixed tab (2026-12-30).** `?league=mixed` is accepted by the leaderboard
as it already was by `/api/bankroll` and the bet lists, and the switch ends in
a Mixed tab (offered when the server runs more than one league). Every bet has
exactly one `bets.league`, so the tabs PARTITION the bets: the per-tab record
and `profitCents` over every league plus Mixed add up to All's. Before this a
player's sport tabs summed to less (or more) than All with no way to see why.

**THERE IS NO `?season=` ANYWHERE IN THE PUBLIC API** (decided 2026-09-14, §19
Q5). The product has no concept of a season: balances never roll over, so "the
2026 leaderboard" would be a slice of a number that was never reset.
`LeaderboardResponse` has no `season` field either — one that could only ever be
`null` is worse than none. `bets.season` and `games.season` survive INTERNALLY,
for ingestion (§8.2) and the board's `week` default (`currentSeason`), and are
simply not exposed as a filter. An unknown query parameter is ignored, as
everywhere else, so a stale client that still sends `?season=` gets a board
rather than a 400.

**Ranking is by `netCents` descending** — `equityCents − depositedCents`, equity
less what the house put in — tie-broken by `roi` then `username`. Decided
2026-10-05 (§4.5), superseding equity, which had superseded realized balance on
2026-09-14 (§19 Q2). Net keeps everything equity was chosen for: with every
account opened at the same amount the two order identically until somebody is
refilled, and then net is the one that still tells the truth. A `bust_buyout`
does NOT move net (since 2026-10-20, §4.5): it is the refill repaid, so it
lowers equity and `depositedCents` together. `bustCount` rides in the row for
the 💀.
The reasoning that made equity beat balance, and that still holds: `balanceCents`
excludes stakes that are still in flight, so ranking on it puts a player holding
$2,000 with $1,500 riding on tonight's game BELOW one sitting on $600, which is
not what "who is winning" means to anyone playing. Equity is what the account is
worth if every open bet were voided, so a bet neither helps nor hurts your
position until it settles. The counter-argument — "equity lets someone lead purely
by having money in flight" — is wrong on inspection: staking money does not
CREATE equity, it moves the same cents from one column to the other. All the
figures are in the row and the table leads with net, because a table whose
first money column is not the sorted one reads as if the sort is broken.

ROI is pooled, never averaged: the numerator and denominator are summed across
every bet in scope before dividing, so a $10 week and a $10,000 week do not count
equally. (That used to be the interesting part of the all-time view, which summed
across per-season bankrolls. With one balance per account there is nothing left
to sum, and `/all-time` is now literally the unfiltered board.)

ROI is profit per dollar WAGERED, not the change in the bankroll: a player at
$192 can show -24% because the same dollars were bet, won back and bet again, so
Σ stake is several times the $1,000 start. That was asked (2026-10-04), so every
ROI label carries the help string in `src/web/lib/labels.ts` as a hover title,
the account and player pages print its short form under the value (a title
attribute is invisible on touch and to most screen readers), and the leaderboard
note says it in a sentence.

### 11.6 Admin (requires `users.is_admin = 1`)

| Method | Path                                   | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------ | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/admin/games/:id/refresh`         | pulls the slate this game is on, now (§9.3) → `200 {run}`; `404 GAME_NOT_FOUND`, `400 VALIDATION` (slate retired: all final > 2 days), `409 JOB_LOCKED`                                                                                                                                                                                                                                                                                                                                                                                                        |
| POST   | `/api/admin/games/:id/void`            | `{reason?}` (≤ 200 chars) → `200 {id, status, statusDetail, affectedBets}`: ONE guarded UPDATE to `canceled` (§24.11) from any of `final`, `postponed`, `scheduled`, `in_progress` (voiding a scheduled game refunds its open bets on the next settle run — the same path as an ESPN cancellation; a void cannot be undone, `canceled` is terminal in ingest). `400 VALIDATION` if already canceled, `404 GAME_NOT_FOUND`. The UI invites it ONLY where it is meant: the card on a short final (`undecidable`), the Jobs tab under a SETTLE run's `stuckGames` |
| POST   | `/api/admin/jobs/:job`                 | `job ∈ {refresh, settle, maintenance}` → `200 {run}` or `409 JOB_LOCKED`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GET    | `/api/admin/jobs`                      | last 50 `job_runs`, each with a rolling-24h `stats.dayRowsWritten` folded IN (see below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| GET    | `/api/admin/users`                     | list — `AdminUserView[]`, **including deleted accounts** (`isDeleted`, `deletedAt`). The only surface that still shows them.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| GET    | `/api/admin/invite`                    | `{inviteRequired, inviteCode}` — the shared signup code read back (null when unset), so the admin page can build the join link `/login?invite=<code>` (§10.5). No DB.                                                                                                                                                                                                                                                                                                                                                                                          |
| POST   | `/api/admin/users/:id/password`        | `{dk}` → resets. `404` for a deleted account.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| POST   | `/api/admin/users/:id/disabled`        | `{disabled: boolean}` → `204`. Disabling EVICTS every live session in the same batch. Refused with `400 VALIDATION` for your own account, or for the last enabled admin (§10.5). `404` for a deleted account.                                                                                                                                                                                                                                                                                                                                                  |
| DELETE | `/api/admin/users/:id`                 | **SOFT delete** → `204` (also `204` when already deleted). Guards: `400` self, or an admin while only one enabled admin remains, `404` unknown, `409 ACCOUNT_HAS_PENDING_BETS`. Full semantics in §10.5.                                                                                                                                                                                                                                                                                                                                                       |
| POST   | `/api/admin/users/:id/adjust`          | `{amountCents, memo?}` → `204`. Either sign; one `admin_adjust` ledger row. An overdraft is `409 INSUFFICIENT_FUNDS` **from the trigger** (§4.4), never an application check. `404` for a deleted account.                                                                                                                                                                                                                                                                                                                                                     |
| POST   | `/api/admin/users/:id/refill`          | `{amountCents?, memo?}` → `204`. Re-funds a BUSTED account: one `deposit_refill` row = one bust badge, amount defaulting to `REFILL_DEFAULT_CENTS`. `409 NOT_BUSTED` otherwise; `404` for a deleted account (§4.5).                                                                                                                                                                                                                                                                                                                                            |
| POST   | `/api/admin/bets/:id/retry-settlement` | zeroes `settle_attempts`/`settle_error` on a parked bet (§7.1). Never changes status or money.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| POST   | `/api/admin/reconcile`                 | recomputes `SUM(ledger) vs balance_cents` per bankroll, returns any drift (read-only; never auto-fixes)                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| GET    | `/api/admin/bugs`                      | last 50 `bug_reports`, newest first — `{reports: BugReportView[]}`, INCLUDING the ones GitHub refused (`issueNumber: null`, `error` set), which is the reason the list exists (§11.7)                                                                                                                                                                                                                                                                                                                                                                          |

Non-admins get `404` on `/api/admin/*` (not `403`), so the surface is invisible.
Anonymous callers get `401`, like every other private route.

**`stats.dayRowsWritten`** is the sum of `job_runs.stats.rowsWritten` over the
last **rolling 24 hours**, across every job — the number to check against D1's
hard-enforced 100,000-rows-per-day cap (§8.6), where past the cap D1 ERRORS and
blocks bet placement and settlement, not just the board. It rides INSIDE `stats`
rather than beside it because `api-types.ts` is frozen after M2d and
`JobRunView.stats` is already `Record<string, unknown>`; the admin page reads it
off any run. Rolling rather than a UTC day, because the operator's question is
"are we running hot right now" and a UTC-day total is misleading at 00:05. Failed
runs are summed too (§9.2's `carriedStats`), so a bad day is not under-reported.
The query's `json_valid` guard is load-bearing: SQLite's `json_extract` RAISES on
malformed JSON rather than returning NULL (verified — `D1_ERROR: malformed
JSON`), so one corrupt `stats` blob would otherwise take down the whole admin
jobs page, which is the one place you look when something is already wrong.

**`POST /api/admin/users/:id/repair-balance` does NOT exist.** `ensureMainBalance`
is implemented and tested as a repair primitive (§4.4) but is deliberately not
routed; if that changes, it belongs in the table above.

`DELETE /api/admin/users/:id` is the ONE destructive admin route, and it is destructive
only to identity, never to money: the whole change is one `db.batch()` that disables,
stamps `deleted_at`, renames the username out of the way, blanks the display name and
drops the session rows. It writes no ledger row and no `balance_cents`, so
`POST /api/admin/reconcile` gives the same answer before and after. `ACCOUNT_HAS_PENDING_BETS`
is a NEW code in `src/shared/errors.ts` (409) rather than a reused one — `BET_NOT_PENDING`
is about one bet's status and says the opposite thing, and `VALIDATION` is a 400.

---

### 11.7 Bug reports

| Method | Path                      | Response                                                                                                                                                           |
| ------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST   | `/api/bugs`               | `{title, description, page?, diagnostics?}` → `201 {id, issueNumber, issueUrl}`; `400 VALIDATION`, `429 RATE_LIMITED`, `503 UPSTREAM_UNAVAILABLE`. Signed-in only. |
| POST   | `/api/bugs/client-errors` | `{diagnostics}` → `204`. The uncaught-error beacon: logged as one `[client-error]` line, never stored. Signed-in only; ≤ `CLIENT_ERROR_BEACON_MAX` (2,000) chars.  |

The in-app "Report a bug" form, reachable from the header button on EVERY
page; the open/close state lives in `AppShell` above the
router (`state/bug-report.tsx`). The person types a title and a description;
the client adds the SPA path they are on (`page`, path + query, never the
origin) and the **diagnostics log**: the browser's own record of the last 60
events — uncaught errors and unhandled rejections (name, message, first stack
frame), `console.error`/`console.warn` calls, every API call as
`METHOD path status [code] ms` (never a body or a query string), and route
changes — plus app version, viewport, language, online state and user agent.
`src/web/lib/diagnostics.ts` is the pure ring buffer and renderer (tested
without a DOM); `src/web/diagnostics.ts` installs the `window` listeners
before React mounts and patches `console.error`/`warn` and
`history.pushState`/`replaceState`; `api/client.ts` records each request. The
form shows the block under "What gets attached" before sending. It is bounded
to `BUG_REPORT_DIAGNOSTICS_MAX` (8,000) chars, cut from the OLD end so the
latest events survive, stored in `bug_reports.diagnostics` (migration 0006) and
filed as a second fenced block, so an issue can be diagnosed without asking
the reporter to open devtools. `page` is optional on the wire and derived rather than typed,
so if the validator refuses it (a 200+ char query string, say) the client files
the report WITHOUT it instead of disabling Send over something the person
cannot fix. The SERVER adds everything else — reporter username, app
version, request time, `User-Agent` — so a report can never claim to be from
someone else or from a version that was not running (rule 8, applied to
provenance instead of prices).

**The beacon.** An uncaught error or unhandled rejection also POSTs the
current diagnostics (≤ 2,000 chars) to `/api/bugs/client-errors`, at most once
per 30 s and only while a session is live, fire-and-forget. The Worker logs it
as one `[client-error] user=<name> …` line and stores nothing, so a browser
crash is visible in `wrangler tail` / Workers Logs even when nobody files a
report (docs/OPERATIONS.md "Logs"). There is no server-side rate limit: the
client throttle is bypassable with `curl`, and a signed-in account looping the
beacon spends Worker invocations against the free plan's daily budget exactly
as looping `GET /api/games` would — the same exposure every authenticated route
has, answered the same way (disable the account). API paths in the log have
uuids collapsed to `:id`; the log is cleared when the session ends, so a shared
browser cannot carry one person's activity into another's public issue.

**Row first, issue second.** `createBugReport` (`src/worker/bugs.ts`) INSERTs
into `bug_reports` and only then POSTs to GitHub's Issues API
(`GITHUB_API_BASE_URL/repos/GITHUB_REPO/issues`, bearer `GITHUB_TOKEN`, 8 s
timeout). If GitHub fails for any reason the row is kept with `error` set and the
caller gets `503 UPSTREAM_UNAVAILABLE` with `details.reportId`; the report is
then visible on `GET /api/admin/bugs` for an admin to file by hand. Nothing
retries automatically — the volume is a few reports a season and a retry loop
against a revoked token would only spend subrequests. (The flip side: if the
8 s timeout fires on a request GitHub actually completed, a client retry files
a duplicate and spends a second rate-limit slot. Accepted at this volume.)

**Rate limit: `BUG_REPORTS_PER_WINDOW` (5) per `BUG_REPORT_WINDOW_MS` (1 h) per
user**, enforced INSIDE the INSERT
(`WHERE (SELECT COUNT(*) FROM bug_reports WHERE user_id = ? AND created_at > ? - window) < 5`),
so there is no read-then-write and two concurrent requests cannot both slip
under the bar (rule 5). `meta.changes === 0` is the `429`. Failed filings count
too — they are rows — which is deliberate: a broken token should not turn into an
unbounded write stream.

**What GitHub sees** is built by the pure `formatBugIssue` in
`src/shared/bugs.ts` (unit-tested): title `[user report] <title>`, labels
`bug` + `user-report`, and a body with the description in a fenced `text` block
and a context table (reporter, page, version, time as ISO-8601 UTC, user agent).
Every request-supplied string in the BODY — description, page, and the
`User-Agent` header, which is attacker-controlled — lands inside the fence or
inside an inline-code table cell, so a `#123` or an `@mention` is rendered as
text, not as GitHub markup. The fence is neutralised (` ``` ` → `` ` ` ` ``) so
a description cannot close it. Cells are made escape-FREE rather than escaped:
backtick → `'`, backslash → `∖` (U+2216), pipe → `¦` (U+00A6), newline → space,
so a cell holds nothing any table or code-span parser treats as syntax and there
is no renderer variant to reason about — a lossy but visible transform, in the
issue body only (the `bug_reports` row keeps the raw value).
`validateBugReport` also refuses backticks in `page`. The TITLE is the one
string filed raw: GitHub renders issue titles as plain text everywhere, so it
needs no escaping. `User-Agent` is trimmed, NULL when blank, and cut at
`BUG_REPORT_USER_AGENT_MAX` (300) code points before it is stored or filed.

**Configuration** (`src/worker/env.ts`): vars `GITHUB_REPO` (`owner/name`,
validated as two GitHub-legal slugs so it can be interpolated into a URL path)
and `GITHUB_API_BASE_URL` (`https://api.github.com`; a stub host in tests), and
the secret `GITHUB_TOKEN` — a fine-grained PAT with **Issues: read and write on
that one repository and nothing else**. With the token unset the feature is OFF:
`/api/health` reports `bugReportsEnabled: false`, the account page hides the
button, and `POST /api/bugs` is `503`. The same OFF state applies when the token
IS set but either var is missing or malformed — `readConfig` runs on every
request, so that case logs and degrades rather than 500ing the whole app (which
is what would otherwise happen if the secret were put before the deploy that
ships the vars). No new error code: the four outcomes map onto codes that
already mean exactly those things.

Limits are in `constants.ts`: title 3–120 chars, description 10–4,000, page ≤
200 and path-shaped (must start with a single `/`, no whitespace).
`validateBugReport` runs in both the browser (to enable the Send button) and the
Worker (as the gate).

### 11.8 Players — another user's bets

| Method                            | Path                   | Response                                                                                                                                                                                                                                                                          |
| --------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET                               | `/api/users/:id/bets`  | `200 {player: PlayerView, bets: BetView[], nextCursor}`. `?status=open\|settled\|all&league=&limit=&cursor=` — **`GET /api/bets`'s query string, unchanged.**                                                                                                                     |
| GET                               | `/api/users/:id/busts` | `200 {player: PlayerView, busts: BustView[]}` — every bust ever, oldest first: `{refillId, refilledAt, amountCents, boughtOutAt, priceCents}`, the last two `null` while the badge is still on; `priceCents` is the positive price paid, not the signed ledger row (§4.5 rule 4). |
| Same visibility rule as the bets. |

The product is a few friends finding out who knows football, and "what did
Tyler take this week, and how did it go" is half of that conversation (added
2026-09-21, M10). Any signed-in user may read any PLAYING account's bets — open
ones with their live per-leg `projected` grade, settled ones with the
`payoutCents` settlement actually paid — through the SAME query that feeds
My Bets (`listBets`), over a different owner. The route lives in
`src/worker/routes/users.ts`; the owner check and the read-only mapping in
`src/worker/players.ts`.

`PlayerView = { id, username, displayName }` — deliberately NOT `UserSummary`:
another player's admin flag and signup date are nobody's business on a bets
page. The stats (rank, equity, balance, exposure, record, profit, ROI) are NOT
repeated here; the page reads them from the leaderboard row under the SAME
sport switch as the list (`?league=`, §11.5), so there is one source for every
number and it is the one the board ranks on.

**WHO IS VISIBLE is the leaderboard's predicate**, `users.is_disabled = 0 AND
users.deleted_at IS NULL`. An account off the board is `404 NOT_FOUND`,
indistinguishable from an id that never existed — the same answer the admin
routes give a soft-deleted account, and for the same reason: a disabled account
is not playing and cannot answer for its bets. Nothing is deleted; re-enabling
puts the history straight back.

**EVERY `BetView` in the response is `cancellable: false`, whoever asks —
including when you look at yourself.** The page is read-only by contract. The
viewer could not act on the bet anyway (`DELETE`/`PUT /api/bets/:id` are scoped
to the owner and answer `404 BET_NOT_FOUND` to anybody else), but a `true` would
tell the client to draw Edit and Cancel buttons it cannot honour, and one flag
whose meaning depends on who is asking is exactly the kind of thing that gets
misread. My Bets is where you act on your own bets.

The query string is read by ONE function, `readBetListFilter` in
`routes/bets.ts`, shared with `GET /api/bets`, so the two lists can never
disagree about what `status=settled` (the complement of `open`, cancelled
included — §11.4) or `league=mixed` means. `BetView.bankrollId` is on the wire
unchanged: it names the owner's balance, and every endpoint that accepts a
`bankrollId` resolves it against the CALLER (`resolveBankrollId`, and the
`EXISTS` inside placement's INSERT), so knowing somebody else's id buys nothing.
No `?season=`, as everywhere (§19 Q5). No new error code: `NOT_FOUND`,
`VALIDATION` and `UNAUTHENTICATED` already mean exactly the three failures.

`tests/worker/players.spec.ts` pins all of it: the read-only flag against the
owner's own `true`, the open/settled partition, the exact-league match, the
cursor, the 404 for disabled / deleted / unknown alike, and the 400s.

## 12. Frontend design

React 19 + TypeScript + Vite, `react-router-dom` for routing, **no UI framework** —
one `styles.css` with CSS custom properties plus a handful of co-located
`*.module.css` files. Mobile-first: single column, 44px minimum tap targets, sticky
bet slip bar at the bottom on small screens, and the header and nav tabs sticky
TOGETHER at the top (one `.app-top` block — with the header alone sticky the tabs
scrolled up behind it, issue #95, 2026-11-08).

### 12.1 Component tree

This is the tree as SHIPPED. A few named boxes in the original sketch turned out
not to want their own file — `<DayGroup>`, `<WeekendGroup>`, `<BankrollSummary>`
are a `map` over a pure grouping helper in `lib/grouping.ts`, and the three
tab strips (`<BetFilterTabs>`, `<ScopeTabs>`, `<SlipModeToggle>`) collapsed into
ONE generic `<Segmented<T>>` — `<ScopeTabs>` came back on 2026-10-11 as a thin
wrapper over it (like `<LeagueTabs>`), because the All / NFL / NCAAF / MLB row
(All, every league, then Mixed since 2026-12-30; it wraps on a phone)
is now on three pages and must be the same row on each. The slip's teaser tier picker is the one exception:
a native `<select>`, because thirteen tiers do not fit a segmented row, with
each option showing the card price for the slip's current leg count.

```
main.tsx
└── <App>                                   BrowserRouter + providers
    ├── <SessionProvider>                   { user, status, login, signup, logout }
    │   └── <ConfigProvider>                /api/config, cached for the session
    │       └── <BetSlipProvider>           ONE cross-league slip, localStorage `sbs.slip.v3`
    │           ├── <AppShell>              header + <BankrollBadge> + <NavTabs> + <RefillBanner> + <Outlet>
    │           │   │                       + <SiteFooter> + <BetSlipBar> + <BetSlip>; redirects anon to /login.
    │           │   │                       <SiteFooter> is the one-line studio credit under every page
    │           │   │                       (<AuthPage> ends with it too, being outside the shell).
    │           │   │                       <RefillBanner> is <RefillPrompt variant=banner>, "Run out of
    │           │   │                       money?" on every page while isBusted — POST /api/bankroll/refill
    │           │   ├── route "/"           <GamesPage>
    │           │   │   ├── <LeagueTabs>    moves the BOARD only — never the slip
    │           │   │   ├── <WeekPicker>    football only — hidden for MLB (BOARD_HAS_WEEKS, §23.12)
    │           │   │   ├── <BoardFilterSelect spec>   the college boards (BOARD_FILTERS, §24.14):
    │           │   │   │                          All / Top 25 / conference / Other; CFB defaults to All,
    │           │   │   │                          college basketball to Top 25; none for NFL, MLB, NBA
    │           │   │   │                          → filterGames(league) in lib/board-filter.ts, client-side;
    │           │   │   │                            a game matches when EITHER team does; the pick is held
    │           │   │   │                            with its league, so a league change lands on its default
    │           │   │   └── groupBoardGames(league)   football: groupGamesByLocalDate() (viewer's LOCAL tz);
    │           │   │       │                          MLB and basketball: the ET calendar date (§23.12, §24.14)
    │           │   │       └── <GameCard game now>
    │           │   │           ├── <TeamRow team score rank>
    │           │   │           └── <MarketButton market side line price selected>   ×6
    │           │   ├── route "/bets"       <MyBetsPage>
    │           │   │   ├── (stats card)    <ScopeTabs all|nfl|ncaaf|mlb> + <RecordStats> from /api/bankroll?league=
    │           │   │   │                   record, profit, ROI, settled — over exactly the bets listed below
    │           │   │   ├── <Segmented<Filter> open|settled>
    │           │   │   ├── groupBetsByWeek()
    │           │   │   │   └── <BetCard bet>         cancel + edit live here
    │           │   │   │       └── <BetLegRow leg projected>
    │           │   │   └── <LoadMore paged>          usePages() cursor paging
    │           │   ├── route "/leaderboard" <LeaderboardPage>
    │           │   │   ├── <ScopeTabs all|nfl|ncaaf|mlb>
    │           │   │   └── <LeaderboardTable rows meUserId>   each name links to /players/:userId; W-L-P, Profit, ROI follow the tab
    │           │   ├── route "/players/:userId" <PlayerBetsPage>   another player's bets, read-only (§11.8)
    │           │   │   ├── (stats header, inline)   <ScopeTabs> + the leaderboard row under that scope: rank, equity, balance, exposure, <RecordStats>
    │           │   │   ├── <Segmented<Filter> open|settled>       the scope narrows this list too
    │           │   │   ├── groupBetsByWeek()
    │           │   │   │   └── <BetCard bet readOnly>    never Edit/Cancel; the server says cancellable:false too
    │           │   │   └── <LoadMore paged>
    │           │   ├── route "/account"    <AccountPage>
    │           │   │   ├── <RefillPrompt variant=card>   the same offer on the balance card (§4.5)
    │           │   │   ├── <DisplayNameForm>      POST /api/auth/display-name, session.setDisplayName()
    │           │   │   ├── (balances, inline)
    │           │   │   ├── <LedgerList entries>
    │           │   │   └── <LoadMore paged>
    │           │   ├── route "/admin"      <AdminPage>      (admin only)
    │           │   │   ├── <Tabs> jobs|reconcile|users|bugs   role="tablist"; active tab in ?tab=
    │           │   │   └── <TabPanel> ×4         all mounted, inactive ones `hidden`; each owns its data hook
    │           │   └── route "*"           <NotFoundPage>
    │           └── <BetSlip>               role="dialog" sheet, useFocusTrap()
    │               ├── <Segmented straight|parlay|teaser>
    │               ├── <select> 3 … 14 pt (teaser mode only): each option "6-pt · -120" from config.teaserPayouts for the slip's leg count
    │               ├── leg rows w/ NFL·CFB badge and "-7.5 → -1.5" tease preview
    │               ├── <StakeInput cents quickChips>
    │               └── <SlipSummary preview stakeCents>
    └── route "/login"                      <AuthPage>  (login + signup tabs)
```

`<ErrorBanner>` / `<EmptyState>` and `<Spinner>` are shared by every page.
Pure, DOM-free helpers live in `src/web/lib/` (`grouping`, `datetime`, `labels`,
`lines`, `paging`, `stake-text`, `tabs`, `admin-tabs`, `scope`) and in `src/web/state/` (`slip-reducer`,
`slip-preview`, `edit-bet`) precisely so the `web` test project can exercise them
in a node environment — see §13.

### 12.2 State

Three contexts, each a `useReducer`; no Redux, no react-query.

- **SessionContext** — `{ status: 'loading'|'anon'|'authed', user }`. Bootstraps from
  `GET /api/auth/me`. A global `fetch` wrapper (`src/web/api/client.ts`) attaches
  `X-SBS-Client: 1`, `credentials: 'same-origin'`, parses the error envelope into a
  typed `ApiError`, and on `401` dispatches `SESSION_EXPIRED`, which bounces to
  `/login`.
- **BetSlipContext** — `{ mode, legs: SlipLeg[], stakeCents, teaserPointsTenths }`,
  plus `boardLeague`. **ONE CROSS-LEAGUE SLIP (M5b).** It used to be a
  `Record<League, Slip>` with the league tab selecting which draft you were
  looking at, because a bet belonged to exactly one `(league, season)` bankroll
  and a cross-league parlay was a 409. Neither is true now, and the product owner
  asked for the flow directly: "tease Michigan and the Steelers together". So:

  - there is ONE draft, and a leg carries its own `league`;
  - **the league tabs move the BOARD only** (`SET_BOARD`) — switching tabs to go
    find a college game must never add, remove, hide or reorder a leg, which the
    reducer spec pins by IDENTITY (`moved.slip` is the same object);
  - every existing slip rule is unchanged: no two legs from one game, 2+ legs is
    a multi (parlay unless the user picked teaser), teaser mode refuses
    moneylines, the MAX chip is the whole balance, the payout cap is pre-flighted;
  - each leg shows an NFL / CFB badge, and the collapsed bar shows `NFL + CFB`,
    because the tab you are on no longer tells you where a pick came from;
  - `buildPlaceBetRequest` derives the advisory `league` from the legs
    (`'mixed'` when they span both), which is the same value the server derives
    and stores.

  Persisted to `localStorage` under ONE key, `sbs.slip.v3`. There is no honest
  migration from v2 — there were two drafts and they can disagree about mode,
  stake and picks — so the provider deletes the old
  per-league keys on first hydrate instead of leaving dead JSON behind forever.
  `TOGGLE_LEG` applies §5.2c's slot rule with the same `legsConflict` the
  server uses: a tap on a slot the game already occupies (the other side of its
  spread, or its moneyline over its spread) REPLACES that pick, and a tap on the
  game's other slot ADDS a leg — a same-game parlay. (The exceptions are a
  teaser's middle and the one-leg shortcut into it, §5.2d.) `parseStoredSlip` treats a
  stored slip with two legs in one slot as corrupt. A spread leg may carry
  `altBook` and sit on an alternate rung (`SET_ALT_LINE`, §5.2e); the stored
  shape gained that one optional field, so the key is still v3.
  Validation mirrors `src/shared/validate.ts` (the _same_ pure functions the
  Worker uses) so the UI can grey out an invalid slip before submitting — the
  server still re-validates, the client copy is purely for UX.

- **Data fetching** — `useResource<T>(key, fetcher)` in `src/web/hooks/useResource.ts`,
  over a plain module-level `resource-store.ts`: in-memory cache, `refetch()`,
  stale-while-revalidate and an `invalidate(keyPrefix)` used after a successful
  bet mutation. The cache keeps each entry's loader so `invalidate` can re-run
  it, and that loader is the fetcher rendered WITH that key (`runPinned`),
  never a closure over the hook's latest fetcher: one hook instance shows many
  keys (the board's league tabs), and before 2026-12-28 an `invalidate('games')`
  refilled every cached league with the current tab's slate. `hooks/useApi.ts` wraps it into the named calls
  (`useGames`, `useBets`, `usePlayerBets`, `useBalances`, `useLedger`,
  `useLeaderboard`), and `hooks/useNow.ts` supplies the ticking clock and the
  poll interval. `usePlayerBets` keys under the `bets:` prefix on purpose, so
  placing or cancelling your own bet invalidates your own player page too.
  Deliberately not a dependency.

- **Cursor paging** — `hooks/usePages.ts` over `lib/paging.ts`, for the two
  endpoints that return a `nextCursor` (`/api/bets`, `/api/users/:id/bets`,
  `/api/ledger`). Page 1 lives
  in the `useResource` cache and is re-read by polling and by `invalidate()`;
  pages 2..n sit next to it. A poll can therefore hand back a page 1 that
  OVERLAPS what is already loaded — placing a bet shifts every row down by one —
  so pages are **merged by id, first occurrence winning** (the freshest copy)
  rather than concatenated, which would emit duplicate React keys.

- **Editing a bet** re-prices against CURRENT lines, never the old snapshot
  (§11.4). `state/edit-bet.ts` names the games to re-fetch and rebuilds the slip
  legs from the fresh `GameCard`s, and `<BetCard>` does that before opening the
  slip. Seeding from the snapshot instead meant the sheet quoted hours-old odds
  AND resubmitted them as `expected`, so a stake-only edit drew a
  `409 LINE_CHANGED` on a screen still showing the old number. A leg whose market
  is no longer posted keeps its snapshot and is reported in `unrefreshed[]`, for
  the server to refuse on its own terms (`409 MARKET_UNAVAILABLE`). The BALANCE
  is fixed either way: `PUT` may not move a bet between balances.

- **The slip sheet traps focus** (`hooks/useFocusTrap.ts`, §12.4): on open it
  remembers what had focus and moves into the dialog, Tab/Shift+Tab cycle within
  it, Escape closes, and on close focus returns to the element that opened it.
  `onClose` is read through a ref so it is NOT an effect dependency — otherwise a
  new callback identity on every render would re-arm the trap and yank focus back
  to the first control mid-typing. `tests/web/focus-trap-deps.spec.ts` pins that.

### 12.3 Time handling in the UI

Everything from the API is epoch ms UTC. The UI formats with
`Intl.DateTimeFormat(undefined, {...})` — i.e. the viewer's local timezone, so a
friend in Denver sees Denver times.

- **Games board grouping**: primary group = `week` (authoritative from ESPN, which
  correctly spans Thu→Mon for the NFL); within a week, subgroup by the viewer's local
  calendar date.
- **The MLB board (M12c, §23.12)** has no week: the picker is hidden and the
  day group is the only grouping, keyed on the **US Eastern** calendar date via
  the shared `etDateKey` — the board IS an ET day (§23.5), so a 10:15 PM EDT
  first pitch (02:15Z) stays under the day ESPN scheduled it on for every
  viewer. The card's first-pitch time is still local. An in-progress MLB game
  reads ESPN's `statusDetail` ("Top 7th") instead of `Q7 · 0:00`, the spread
  column is headed "Run line", every MLB cell greys out in teaser mode, and an
  empty MLB board says lines post on game day rather than "try another week".
- **My Bets "weekend" grouping**: group by `(league, season, week)` of the bet's
  earliest leg and label it "Week N — Sep 11–15" using local dates. Using ESPN's week
  number rather than a computed Sat/Sun boundary is what makes Thursday and Monday
  games land in the right bucket.
- Countdown to lock is rendered from `lockAt - Date.now()`; the client clock may be
  wrong, so the countdown is cosmetic and the button's disabled state is refreshed
  from the server's `bettable` flag on every board fetch. The server is the only
  authority on whether a bet is accepted.

### 12.4 Accessibility / mobile notes

Market buttons are real `<button>`s with `aria-pressed`; the slip is a
`role="dialog"` sheet with focus trapping; all interactive text is ≥16px to stop iOS
zoom-on-focus; the stake input is `inputMode="decimal"` and converted to cents by
`parseDollarsToCents` in `src/shared/validate.ts` (with its own tests for `"12.345"`,
`"1,000"`, `".5"`, `"12."`).

---

## 13. Testing strategy

TDD is mandatory: for every task below, the test file is written and failing before
the implementation.

**THREE vitest projects** (`vitest.config.ts` → `unit`, `worker`, `web`), and
`npm test` runs all three. The `web` project was not in the original plan: it
exists because the SPA's real logic — the slip reducer, the payout preview, the
grouping and paging helpers, the edit re-pricer — is deliberately DOM-free, and
`environment: 'node'` tests it without adding jsdom as a dependency.

**Project 1 — `unit` (node env, `tests/unit/`)**: everything in `src/shared/`,
plus the docs-drift guard. No Workers runtime, instant feedback.

- `odds.spec.ts` — the §5.4 table verbatim; the `-110/+120/-105` dual-float
  regression (plus a test asserting the two float formulations disagree with each
  other); `MAX_PAYOUT_CENTS` enforcement checked in BigInt before any `Number`
  conversion; `priceFromLegs` round-tripping a 10-leg parlay bit-identically;
  BigInt round-tripping; `EVEN`/`PK` parsing; a property sweep against a BigInt
  oracle.
- `grading.spec.ts` — every market × win/loss/push, exact half-point pushes,
  integer-tenths edge cases, tie→push for ML, void, `pending` when a leg is not final,
  malformed scores → `pending`, loss-beats-push ordering in parlays.
- `espn.spec.ts` — parses both `docs/samples/*.json` end-to-end; asserts exact counts
  (NFL: 16 events, 14 scheduled all with odds, 2 final with none; CFB: 86 events,
  2 scheduled with odds, 84 in-progress/final with none); status mapping for all six
  ESPN states; malformed-event skipping; missing-market nulls; provider selection.
- `validate.spec.ts` — stake bounds, leg counts, duplicate-game rejection,
  market/side compatibility, dollar→cents parsing.
- `time.spec.ts` — `etDateKey` across a DST boundary and across UTC midnight.
- `kdf-parity.spec.ts` — Node WebCrypto derivation matches a hard-coded vector.
- `errors.spec.ts` — every `ErrorCode` has a canonical status; the wire envelope
  omits `details` when absent; `fromThrown` maps the trigger messages.
- `docs.spec.ts` — **the docs-drift guard**. Reads `PLAN.md`, `CLAUDE.md`,
  `README.md`, `wrangler.jsonc`, `package.json` and `migrations/0001_init.sql`
  with `node:fs` and fails when the prose and the code disagree on a mechanical
  fact: an `ERROR_CODES` entry missing from §11 (or a §11 code absent from the
  enum), a constant quoted at a value `constants.ts` does not hold, a
  `TEASER_PAYOUTS` cell §5.8's card renders differently, a cron expression in
  `wrangler.jsonc` that §9.1 does not list, a `compatibility_date` that §15
  does not quote or that is past the workerd `package-lock.json` bundles with
  the vitest plugin, a route literal in
  `src/worker/routes/*.ts` that §11 never mentions, a table in `0001_init.sql`
  that §3 never names, a pre-PR gate in `CLAUDE.md` that is not what
  `package.json` actually runs, or a banned stale phrase outside a history note.
  See CLAUDE.md rule 11.

**Project 2 — `worker` (`@cloudflare/vitest-plugin`, `tests/worker/`)**: real
Miniflare D1 with `applyD1Migrations`, so the schema, the triggers and the `CHECK`
constraints are exercised for real. This is important: the money invariants live in
DDL, and a mock would not test them.

- `auth.spec.ts` — signup/login/logout/cookie flags, invite gate, first-user-admin,
  throttle lockout, CSRF header requirement, no-enumeration timing parity.
- `bets.spec.ts` — placement happy path; insufficient funds rolls back the _whole_
  batch (assert no orphan `bet_legs`); `BETTING_CLOSED` at `lockAt`; kickoff moved
  earlier blocks a new bet **and blocks cancel/edit even though
  `earliest_kickoff_at` is still in the future**; `LINE_CHANGED`; duplicate game in
  a parlay rejected by the DB; a January bowl is labelled season 2026 even after
  2027 games exist; `PAYOUT_LIMIT_EXCEEDED`; cancel refunds exactly once;
  **double-cancel returns 409, never a 500, and writes no second refund**; the
  three `INSERT OR IGNORE` ledger behaviours from §4.2; edit is atomic (force a
  failure in the place half and assert the old bet is still pending). **M5b adds**:
  a cross-league parlay lands as `league='mixed'`; `bankrollId` defaults to main,
  and someone else's is a 404 that writes nothing; the in-batch ownership guard
  holds when the pre-flight read is bypassed; a teaser stores the teased line, the
  book line and the card price; `expected` on a teaser is still the BOOK line.
- `settle.spec.ts` — straight win/loss/push; parlay with a push leg re-priced;
  parlay with a loss + pushes loses; partially-final parlay whose finished legs
  won stays pending and writes nothing; a partially-final parlay with a LOST leg
  settles `lost` at once and its other legs are graded later with no money moved
  (§7.1b); **running settle twice pays once** (assert ledger row count and
  balance); a `game_lines` row mutated _or deleted_ after placement does not change
  the payout; cancelled game → void → stake returned; **head-of-line blocking** (20
  undecidable bets do not starve a settleable one behind them; `settle_attempts`
  increments and nothing else is written); the payout is recomputed from
  `bet_legs.american_price` with no stored rational anywhere;
  `SUM(ledger) === balance_cents` after every scenario.
- `ingest.spec.ts` — fixture-driven upsert; a final game is not regressed to
  scheduled; scores are not nulled by a partial payload and a pre-game `"0"` is not
  nulled either; a malformed event is skipped without aborting the run; a fetch
  failure leaves the DB untouched; date targets are planned for both leagues with
  no calendar knowledge; **the three write-budget levers each have a direct test,
  plus a CI regression assertion that 96 live refreshes of the 86-game sample
  Saturday write < 5,000 rows** (§8.6).
- `jobs.spec.ts` — lease prevents overlap; expired lease is reclaimed; `job_runs`
  rows are written on success, skip and error.
- `routes.spec.ts` — auth required on every non-public route; admin routes 404 for
  non-admins; unknown `/api/*` returns the JSON 404 envelope; the seven canonical
  leaderboard semantics of §11.5.
- `leaderboard.spec.ts` — `GET /api/bankroll` creates NOTHING and returns the one
  balance signup opened; ledger paging; `?league=` narrows record/ROI and never
  the money; `/all-time` is byte-identical to the unfiltered board; **a
  `kind='custom'` side pot is invisible to the ranking — equity is the MAIN
  balance plus MAIN pending only**; `POST /api/admin/users/:id/adjust` both signs,
  with the overdraft coming from the trigger.
- `maintenance.spec.ts` — the §7.5 sweeps: postponed → auto-void past
  `VOID_AFTER_MS`, a game stuck `in_progress` is reported and NOT voided, expired
  sessions and old throttle rows pruned, `job_runs` trimmed per job.
- `schema.spec.ts` — the §4.2 money invariants against a REAL D1: both
  `ledger_bi_*` triggers and their distinct messages, `OR IGNORE` not suppressing
  `RAISE(ABORT)`, the append-only blocks, the `balance_cents` write guards, the
  partial `idx_bankrolls_main`, and `ensureMainBalance` as a complete no-op
  against an already-funded row.

**Project 3 — `web` (node env, `tests/web/`)**: the SPA's pure logic. No jsdom,
no rendering — every module under test is deliberately DOM-free and React-free,
which is what makes this project possible at all.

- `slip-reducer.spec.ts` — ONE cross-league draft; switching the league tab moves
  the BOARD and leaves the slip identical **by object identity**; storage key
  `sbs.slip.v3` and the abandoned per-league v1/v2 keys named for cleanup; mode
  follows the leg count and a teaser stays a teaser as legs are added.
- `slip-preview.spec.ts` — parlay vs teaser pricing off the server's card, the
  payout-cap pre-flight, the MAX chip.
- `slip-edit-flow.spec.ts`, `edit-bet.spec.ts` — rebuilding a bet's legs from
  CURRENT quotes, and `unrefreshed[]` when a market is gone.
- `paging.spec.ts` — overlapping pages merge by id, first occurrence winning.
- `focus-trap-deps.spec.ts` — `onClose` is not an effect dependency.
- `grouping.spec.ts`, `datetime.spec.ts`, `lines.spec.ts`, `stake-text.spec.ts`,
  `resource-store.spec.ts` — the remaining helpers.

**Fixtures — two files, on purpose.** `tests/fixtures.ts` at the root would not
work: `tsconfig.tests-worker.json` includes only `tests/worker/**`, and workerd has
no `node:fs`, so a single shared loader would fail both the project boundary and
the runtime.

- `tests/unit/fixtures.ts` (node project) reads `docs/samples/*.json` via
  `node:fs` and provides `makeScoreboard(base, overrides)` so a test can say "make
  event 401872925 FINAL 27-24" without hand-writing 15 KB of JSON. This is where
  the "parses the real thing" guarantee lives.
- `tests/worker/fixtures.ts` (workers project) SYNTHESISES small slates in ESPN's
  shape via `buildScoreboard(EventSpec[])` and installs the `https://espn.test/**`
  fetch stub. No `fs`, no 1.5 MB bundle, and slates are mutable mid-test (kick a
  game off, move a line, cancel a game).
- `tests/unit/espn.spec.ts` carries a **conformance test** asserting a builder
  output parses to the same domain object as the equivalent real event, so the two
  fixture worlds cannot drift.

**Coverage gate**: `src/shared/**` must be ≥ 90% lines / 90% functions / 90%
statements / 85% branches (`vitest.config.ts`). No gate on `src/web/**` or
`src/worker/**` in v1.

---

## 14. Adversarial review: known failure modes and how we handle them

### 14.1 Kickoff-lock race

- **Bet placed at T−1s.** The placement `batch()` re-reads `games.kickoff_at` and
  `games.status` **inside the same batch as the insert** (the insert is an
  `INSERT … SELECT … WHERE` guarded on them), so there is no read-then-write window.
  Two concurrent placements cannot disagree about the game state.
- **Workers' `Date.now()` is frozen between I/O operations** (Spectre mitigation), so
  the `now` used for the guard is captured once per request and cannot advance
  mid-handler. That removes one class of skew but means `now` can lag real time by the
  duration of the request's I/O.
- **ESPN reschedules the game after we fetched the line.** `games.kickoff_at` is
  mutable and updated on every refresh; the placement guard always uses the current
  DB value, so a game moved _earlier_ immediately stops accepting new bets. A bet
  already placed under the old kickoff is honoured (we cannot retroactively know),
  which matches how books handle it, and `kickoff_at_snapshot` records what the
  user was told.
- **The same reschedule must also close the CANCEL/EDIT window, and this is the
  easiest version of the bug to ship.** `bets.earliest_kickoff_at` is a
  placement-time snapshot; ingestion never updates it (§8.5 does not touch `bets`
  at all). So a cancel guard written as `earliest_kickoff_at > :nowPlusBuffer` —
  which reads perfectly sensible — lets a user whose game moved two hours earlier
  watch the first quarter go badly and then cancel for a **full refund**. The
  guard in §14.2 is therefore a `NOT EXISTS` over `bet_legs JOIN games` requiring
  every leg's _current_ game row to be `scheduled` and beyond the buffer.
  `earliest_kickoff_at` is index/sort/display only.
  `tests/worker/bets.spec.ts` carries this exact scenario as a named test.
- **Clock skew / approximate kickoffs.** ESPN kickoff times are scheduled times, and
  broadcasts start a few minutes late or early. `BET_CUTOFF_BUFFER_MS = 60_000` closes
  betting one minute before the stored kickoff. It is a config constant, surfaced in
  `GET /api/config` so the UI shows the same `lockAt` the server enforces.
- The **client clock is never trusted** for anything: no timestamp in any request body
  is read by the server.

### 14.2 Bet placement / cancel / edit atomicity — the exact batches

**Placement**, one `batch()` (`n` = leg count). **THERE IS NO BANKROLL PRELUDE
(M5b)** — statements 0a/0b are gone from both halves, because the balance is
opened in the signup batch (§4.4) and named on the request:

```sql
-- 1. the bet, guarded on ALL legs being bettable AND on the balance being the
--    caller's own.
INSERT INTO bets (id, user_id, bankroll_id, league, season, bet_type,
                  teaser_points_tenths, ..., earliest_kickoff_at, status, ...)
SELECT :betId, :userId, :bankrollId, :league, :season, :betType,
       :teaserPointsTenths, ..., :earliestKickoff, 'pending', ...
 WHERE (SELECT COUNT(*) FROM games
         WHERE id IN (:g1,…,:gn)               -- the DISTINCT game ids
           AND status = 'scheduled'
           AND kickoff_at > :nowPlusBuffer) = :n  -- n = distinct games, NOT leg_count (§5.2c)
   AND EXISTS (SELECT 1 FROM bankrolls
                WHERE id = :bankrollId AND user_id = :userId)
   AND EXISTS (SELECT 1 FROM users
                WHERE id = :userId AND is_disabled = 0 AND deleted_at IS NULL);

-- 2..n+1. legs, each guarded on the bet existing. For a teaser, `line_tenths`
--         is the TEASED line and `original_line_tenths` the book's (§5.8).
INSERT INTO bet_legs (...) SELECT ... WHERE EXISTS (SELECT 1 FROM bets WHERE id = :betId);

-- n+2. stake
INSERT INTO ledger (id, bankroll_id, kind, ref_id, bet_id, amount_cents, created_at, memo)
SELECT :ledgerId, b.bankroll_id, 'bet_stake', b.id, b.id, -:stake, :now, :memo
  FROM bets b WHERE b.id = :betId;
```

**The ownership `EXISTS` REPLACES the `AND league = :league AND season = :season`
conjuncts the COUNT subquery used to carry.** Those pinned a bet to the one
bankroll its legs implied; legs imply no bankroll now, so the thing that must be
re-checked inside the batch is that the named balance belongs to the caller.
`resolveBankrollId()` reads it beforehand ONLY to produce a specific
`404 BANKROLL_NOT_FOUND` — a read followed by an unguarded write is exactly the
read-then-write the house rules forbid, so the guard lives in the `WHERE` too.

**THE ACCOUNT-STATE `EXISTS` is the third guard, and it is about the window rather
than the market.** `requireAuth` resolved the session at the top of the request;
by the time the batch runs, several D1 reads have gone by, and
`POST /api/admin/users/:id/disabled` and `DELETE /api/admin/users/:id` both fit in
that gap — both of them things an admin does precisely BECAUSE they want the
account to stop betting. Without the conjunct the bet commits anyway and the stake
lands in a balance nobody can reach again; worse, since a soft delete is refused
while a pending bet exists (§10.5), the bet the delete was racing makes the account
undeletable. It is on the EDIT's cancel half too — see the edit batch below — so a
cancel + refund cannot land alone for an account whose replacement INSERT is
refused.

`:league` and `:season` are computed from the resolved legs in process
(`betLeagueOf` / `betSeasonOf`) and are informational labels, not guards.

Then `results[0].meta.changes === 1`? → `201`. If `0`, nothing else in the batch
matched either (every subsequent statement is guarded on the bet row existing), so
the batch is a clean no-op; we re-query the games to produce a _specific_ error
(`BETTING_CLOSED` vs `GAME_NOT_BETTABLE` vs `GAME_NOT_FOUND`) — **checking the
account first**, because no amount of staring at the games would explain a refusal
that came from the account-state conjunct, and "betting closed" about a wide-open
game is a lie. That read happens AFTER a batch which has already declined to write
anything, so it diagnoses a completed write rather than gating one; the guard
itself never leaves the `WHERE`. A disabled or deleted account gets
`403 ACCOUNT_DISABLED` (deleted reports as disabled: it IS disabled, and the
alternative tells a caller holding a stale cookie more than it should). Insufficient funds
surfaces as the `ledger_bi_sufficient_funds` `RAISE(ABORT)` (§4.2), which throws
and rolls the batch back → `409 INSUFFICIENT_FUNDS`. `PAYOUT_LIMIT_EXCEEDED` is
checked in-process before the batch is built, and again by the `CHECK` on
`potential_payout_cents`.

Bound parameters: worst case 25 legs ≈ 25 (game ids) + ~16 (bet) + 25×15 (legs) —
that **exceeds the 100-parameter-per-statement limit if written as one
statement**, which is exactly why the legs are `n` separate statements inside the
batch (~15 parameters each). Called out because it is a real limit that is easy to
trip.

**Cancel (`DELETE /api/bets/:id`)**, one `batch()`:

```sql
-- 1. the transition. NOTE: the lock guard is a NOT EXISTS over the CURRENT game
--    rows, NOT `bets.earliest_kickoff_at` (which ingestion never updates).
UPDATE bets
   SET status = 'cancelled', cancelled_at = :now, updated_at = :now
 WHERE id = :betId AND user_id = :userId AND status = 'pending'
   AND NOT EXISTS (
     SELECT 1 FROM bet_legs l JOIN games g ON g.id = l.game_id
      WHERE l.bet_id = :betId
        AND (g.status <> 'scheduled' OR g.kickoff_at <= :nowPlusBuffer));

-- 2. the refund, guarded on THIS call having won the transition.
INSERT INTO ledger (id, bankroll_id, kind, ref_id, bet_id, amount_cents, created_at, memo)
SELECT :ledgerId, b.bankroll_id, 'bet_refund', b.id, b.id, b.stake_cents, :now, 'user cancelled'
  FROM bets b
 WHERE b.id = :betId
   AND b.status = 'cancelled'
   AND b.cancelled_at = :now                              -- this call, not a prior one
   AND NOT EXISTS (SELECT 1 FROM ledger
                    WHERE bankroll_id = b.bankroll_id AND kind = 'bet_refund' AND ref_id = b.id);
```

**Why statement 2 is guarded three ways, and why `cancelled_at = :now` matters.**
The obvious version — `... WHERE b.status = 'cancelled'` — is wrong: on a _second_
cancel of an already-cancelled bet, statement 1 matches 0 rows but statement 2's
`SELECT` still matches (the bet _is_ cancelled), so the `INSERT` fires, hits
`UNIQUE(bankroll_id, 'bet_refund', betId)`, and **aborts the whole batch with a
500** — when the correct behaviour is a quiet `409 BET_NOT_PENDING`. `:now` is
captured once per request and is unique to this call, so it acts as a nonce; the
`NOT EXISTS` on the ledger is the belt to its braces. `results[0].meta.changes`
tells the handler whether to return the bet or an error, and a re-query
distinguishes `BET_LOCKED` from `BET_NOT_PENDING` from `BET_NOT_FOUND`.

**Edit (`PUT /api/bets/:id`)**, one `batch()`:

Before anything is built, the handler loads the target bet's `bankroll_id` by
`(id, user_id)`. Not yours or not there → `404 BET_NOT_FOUND`, having written
nothing. That read is also what pins the edit's scope: **an edit must keep the
bet's BALANCE** (see §11.4), so `bankroll_id` is identical on both halves and the
refund and the new stake can never straddle two balances. The replacement's
league and season may differ freely — they no longer select anything.

(Historically this section also warned that the edit batch must carry no bankroll
prelude, because the prelude was unguarded and a 404 `PUT` on somebody else's bet
still committed the CALLER's bankroll rows. There is no prelude in either half
any more, so the hazard is gone rather than avoided.)

```sql
-- 1. cancel half. TWO guards, and the second is NOT optional:
--      (a) the SAME leg->game lock guard as the plain cancel above, over the
--          OLD bet's legs' CURRENT game rows, and
--      (b) the PLACEMENT guard — the identical `COUNT(*) … = :n` that statement
--          3's INSERT carries, over the NEW legs' games, and
--      (c) the ACCOUNT-STATE guard, for the same symmetry reason.
UPDATE bets
   SET status = 'cancelled', cancelled_at = :now,
       replaced_by_bet_id = :newBetId, updated_at = :now
 WHERE id = :oldId AND user_id = :userId AND status = 'pending'
   AND NOT EXISTS (
     SELECT 1 FROM bet_legs l JOIN games g ON g.id = l.game_id
      WHERE l.bet_id = :oldId
        AND (g.status <> 'scheduled' OR g.kickoff_at <= :nowPlusBuffer))
   AND (SELECT COUNT(*) FROM games
         WHERE id IN (:g1,…,:gn)               -- the NEW legs' DISTINCT game ids
           AND status = 'scheduled'
           AND kickoff_at > :nowPlusBuffer) = :n  -- n = distinct games (§5.2c)
   AND EXISTS (SELECT 1 FROM users
                WHERE id = :userId AND is_disabled = 0 AND deleted_at IS NULL);

-- 2. refund, guarded on this call having won it
INSERT INTO ledger (...)
SELECT :refundId, b.bankroll_id, 'bet_refund', b.id, b.id, b.stake_cents, :now, 'replaced by edit'
  FROM bets b
 WHERE b.id = :oldId AND b.status = 'cancelled' AND b.replaced_by_bet_id = :newBetId
   AND NOT EXISTS (SELECT 1 FROM ledger
                    WHERE bankroll_id = b.bankroll_id AND kind = 'bet_refund' AND ref_id = b.id);

-- 3..  the placement sequence above, with replaces_bet_id = :oldId and
--      bankroll_id = the OLD bet's, and its statement 1 ADDITIONALLY guarded on
--      the cancel having applied:
--        AND EXISTS (SELECT 1 FROM bets
--                     WHERE id = :oldId AND status = 'cancelled'
--                       AND replaced_by_bet_id = :newBetId)
```

**Why the guard is symmetric, and why "neither half can land alone" is otherwise
false.** There are two kinds of failure inside a `batch()` and they behave
completely differently:

- A statement that **throws** — a `CHECK`, a `UNIQUE`, or a trigger's
  `RAISE(ABORT)` such as `ledger_bi_sufficient_funds` — rolls the entire batch
  back. Nothing lands. Validation and insufficient funds are this kind.
- A guarded `INSERT … SELECT … WHERE` whose guard **matches zero rows** throws
  nothing at all. It is a successful statement that wrote 0 rows, and every
  statement around it still commits.

Guarding the place half on the cancel (statement 3's `EXISTS`) therefore only
covers the first direction, and only for throwing failures. Take the second
direction: the user's replacement leg is rescheduled, or flips to `in_progress`,
in the window between the handler's pre-flight read and the batch. Statement 1's
lock guard is about the OLD bet's games and still passes, so the cancel applies
and statement 2 refunds — then statement 3's own `COUNT(*) = :n` matches nothing,
so the new bet is never inserted, its legs and stake are guarded off it, and the
batch **commits**. The user's position has silently disappeared and the response
is a 409 that claims nothing happened. That is the single worst outcome this
milestone can produce, and no throwing failure is involved anywhere.

Repeating the placement guard on the cancel closes it: each half is now
conditioned on the other, so the batch is either a complete swap or a clean
no-op, whichever way the world moves. **With the symmetric guard — and only with
it — neither half can land alone.**

Failure verdicts: cancel guard fails → nothing applied → `409 BET_LOCKED`.
Placement guard fails → nothing applied → the specific `BETTING_CLOSED` /
`GAME_NOT_BETTABLE` / `GAME_NOT_FOUND` from a re-query. Throwing failure →
rollback, old bet untouched and still `pending` → e.g. `409 INSUFFICIENT_FUNDS`.
The new bet is priced from **current** `game_lines`, never from the old snapshot.

**These in-batch guards are invisible to an ordinary test.** The handler's
pre-flight read rejects every input the guard would catch, so with the world held
still, deleting `AND status = 'scheduled' AND kickoff_at > :nowPlusBuffer`, or
making either `COUNT(*) = :n` vacuous, changes nothing observable —
three such mutations once survived the whole suite. `tests/worker/bets.spec.ts`
therefore (i) asserts the generated SQL literally contains each conjunct and
(ii) uses `BetHooks.beforeBatch`, a test-only seam that is `undefined` on every
production call site, to mutate the game row in exactly the window a concurrent
ingestion write occupies. `kickoff_at > :nowPlusBuffer` is **strictly** greater —
a kickoff exactly at `lockAt` is closed — and that boundary is pinned by a test
on both sides.

### 14.3 Line snapshot immutability and provenance

`bet_legs` stores `provider`, `market`, `side`, `line_tenths`, `american_price`,
`line_captured_at` (when the book's price last _changed_) and `snapshot_at` (when
the user locked it). Grading reads only these; the exact price is recomputed from
`american_price` (§5.2). `settle.ts` does not import the `game_lines` accessor,
and `tests/worker/settle.spec.ts` proves the payout is unaffected by mutating —
or deleting — the `game_lines` row after placement.

**THE TRIO IS PER MARKET, NOT PER ROW (M9b).** With a second provider a game can
have two `game_lines` rows and the effective line is merged per market (§21.4):
the spread may be DraftKings' and the total FanDuel's, captured at different
instants. So `provider`, `line_captured_at` **and the staleness decision that let
the leg be placed at all** must every one of them come from
`EffectiveLine.<market>` — `MarketSource` carries `provider`, `capturedAt` and
`seenAt` precisely so they travel together. Taking `provider` from the market and
`line_captured_at` from "the line" (as `resolveLegSnapshots` does today, reading
`line.captured_at`) would write an audit record of a quote that never existed:
FanDuel's price stamped with DraftKings' capture time. `MARKET_UNAVAILABLE` is
likewise decided per market — a game whose spread is fresh and whose total's only
row is stale accepts a spread leg and refuses a total leg, and the board shows
exactly that.

### 14.4 Cents rounding and money-column types

Covered in §5.2/§5.3. BigInt rationals end-to-end; `number` appears only at the
boundary where a cent count is serialized.

Two specifics a reviewer should check:

- The regression vector is a 3-leg `-110/+120/-105` parlay, chosen because it
  fails under **both** float formulations of decimal odds. The previously-cited
  `460¢ @ −115` vector is a trap — it only fails `1 + 100/|A|`, so a naive
  implementation written as `(|A|+100)/|A|` would pass it. §5.3 spells this out.
- No money or price column can hold a non-integer. `bets` stores no rational at
  all (§5.2), and `potential_payout_cents`/`payout_cents` are `CHECK`-bounded to
  `MAX_PAYOUT_CENTS`, seven orders of magnitude below `2^53`. eslint bans
  `Math.round`/`floor`/`ceil`/`trunc` and `parseFloat` throughout `src/shared`
  and `src/worker` — `Math.floor(stake * decimalOdds)` is the actual failure
  mode, so banning only `Math.round` (as an earlier draft did) missed it.

### 14.5 Idempotent settlement

Covered in §7.4 — three layers (conditional UPDATE, run-id guard, ledger UNIQUE).
Test: run the settle job twice over the same final games, assert exactly one
`bet_payout` row and an unchanged balance.

### 14.6 Cron overlap and crash mid-run

Covered in §9.2/§9.3. Specifically "dies between grading legs and paying out": those
are in the same `batch()`, which D1 rolls back as a unit, so that state does not
exist. Dying between two _bets_ leaves the second bet pending for the next run.

### 14.7 Rescheduling / postponement / cancellation / disappearing games

Covered in §7.5 and §8.5. Summary: cancel → void immediately; postponed → keep
pending, auto-void after 7 days past `original_kickoff_at`; dropped from the feed
→ `last_seen_at` staleness + 7 days → auto-void; final never regresses; games are
never deleted while legs reference them. A reschedule _earlier_ closes both the
placement window and the cancel/edit window, because both guards read the current
`games` row (§14.1, §14.2) — not the placement-time snapshot.

### 14.8 ESPN outage or schema drift

The parser is total (never throws), skips bad events with a warning, and ingestion
writes only after a successful full parse. A non-200, a timeout (`AbortSignal.timeout(8000)`),
or a JSON error increments `consecutive_failures` and backs off (§8.4). Existing rows are
never modified on failure. Warnings are visible in `GET /api/admin/jobs`.

**Intermittent 403s from the Worker's egress (observed 2026-11-08, F5).** After the
3-minute tick went live, ESPN's edge answered **403** to 2 of 13 Worker fetches —
at 04:12 and 04:24 UTC — while the same URLs, with the same User-Agent, returned
200 from a laptop minutes later: the Worker's shared Cloudflare egress IP is being
scored, intermittently, not our UA rejected. The 04:24 one hit the LIVE CFB
Saturday slate, and the backoff of the time (15 min on the first failure) froze
its live scores for 15 minutes — the staleness the 3-minute tick was bought to
remove. Since F5 the first failure retries on the next tick and the doubling
starts at the second (§8.4). Since 2026-11-08 (the 403s kept coming: 2 of 13 fetches
the first night, 2 more in one run the next afternoon) a 403 is also **retried once, immediately, inside the same fetch**
(`fetchScoreboard`; the retry is a fresh subrequest with the same request, and
nothing else is retried there — a 429 says back off, which the schedule does):
a 403 the retry recovers is a `'200'` in `stats.espnStatus` and counted in
`stats.espnRecovered`, the gauge of what the retry buys; one that survives the
retry is the `'403'` and takes the schedule's path. Whether an immediate retry
leaves from a different egress IP is not something Workers document, so
`espnRecovered` is the measurement, not a promise. And the `espn-status` alert
no longer fires on the first 403 or 429: like every other ESPN outcome it fires
at three consecutive failures on one target (§24.6b) — with §8.4's ticks 0, 1,
6 that is ≥ 18 minutes of a slate failing — because an alert about a transient
that fixed itself is noise, and the owner wants to hear when something is
broken.

### 14.9 CFB specifics

`groups=80` is FBS (and also covers bowls), but an FBS-vs-FCS game still appears
and we ingest it normally — the FCS team is just another team row, and DraftKings
usually prices it.

**`lines: null` is a NORMAL state**, rendered as "line not posted yet" rather than
an error. What the committed sample actually proves (the only numbers in this plan
anyone can re-derive from the repo): of 86 CFB events, **2** carried a DraftKings
block and both were `STATUS_SCHEDULED`; the other 84 had started or finished and
carried none. So the sample demonstrates the _odds-vanish-at-kickoff_ property,
not the _lines-appear-gradually-during-the-week_ property. The latter was observed
in a live probe that is not in the repo and is therefore stated as an expectation,
not a measurement: CFB lines for next weekend appear over the course of the week,
so an empty board on Monday is expected behaviour. (Not covered by the live S4
probe, which measured date bucketing, not line availability; treat it as an
expectation until M8 observes a full week.)

Big favourites often have no moneyline — each market is independently nullable.
Lines move a lot; the snapshot is the whole answer.

### 14.10 Timezones

Everything stored and transmitted as epoch ms UTC. ET is used in exactly one place
(ESPN's `dates=` bucket key, §8.2) via `Intl.DateTimeFormat` with an explicit
`America/New_York` timezone. Display is the viewer's local timezone. NFL week
boundaries come from ESPN's `week.number`, never computed.

### 14.11 Auth

Covered in §10. The headline is §10.1: **100k server-side PBKDF2 iterations do not fit
the 10 ms free-tier CPU limit**, so we moved the stretching to the browser and kept
the total work factor. Cookie flags, session-token hashing at rest, SameSite=Lax +
custom-header CSRF, D1 login throttling, invite gate, and no login-side enumeration
are all specified there.

### 14.12 D1 limits

Verified: 100 bound params per statement (drives the per-leg statement split,
§14.2); 100 KB per statement; 2 MB per row; 50 (docs) / 1000 (2026-02-11
changelog) service subrequests per invocation; rows-read and rows-written quotas
**hard-enforced since 2026-09-01** (§8.6 — this is why write budget is treated as
correctness, not tuning). `INTEGER` columns silently degrade to `REAL` above i64,
which is why no rational is persisted (§5.2). We budget **≤ 40 statements per invocation** and chunk
settlement at 20 bets. Spike **S2** resolves the batch-accounting question before any
chunk size is raised. There is no documented "100 statements per batch" cap — the
documented batch rule is that per-statement limits apply to each statement
individually, and the whole batch must finish inside the 30 s Cloudflare API timeout.

### 14.13 Free-tier request budget

Since M13b (§24.7): ~960 cron invocations, ~480+ ESPN calls (≤ 5 per run) and
288 uptime-monitor checks a day, plus actual API calls from ~10 users; static
assets do not invoke the Worker at all. ~1% of 100k/day. (Before M13b: 288 cron
invocations and ≤ 192 ESPN calls.)

### 14.14 Static assets vs API routes

`run_worker_first: ["/api/*"]` guarantees the API is never swallowed;
`not_found_handling: "single-page-application"` guarantees deep links work. Test:
`routes.spec.ts` asserts `/api/definitely-not-a-route` returns our JSON 404 envelope,
not HTML.

### 14.15 Secrets

Only `INVITE_CODE` and `IP_HASH_SALT` are secrets (`wrangler secret put`). No ESPN
key exists. `.dev.vars` is gitignored; `.dev.vars.example` is committed with dummy
values. gitleaks runs on every PR and on a schedule. `wrangler.jsonc` contains no
secrets — the D1 `database_id` is not a secret but is a deployment identity, so it is
committed with a comment explaining that.

---

## 15. Milestones

Each milestone lists: files owned, tests written **first**, and a definition of done.
"DoD" always implicitly includes: `npm run typecheck && npm run lint && npm run
format:check && npm test && npm run build` all green.

**STATUS — v1 is feature-complete on `main` AND DEPLOYED.**
Live at https://spicybetting.wardcrazy01894.workers.dev, first deployed
2026-09-14, permanently. Runbook: `docs/OPERATIONS.md`.

| Milestone                                     | Status                                                              |
| --------------------------------------------- | ------------------------------------------------------------------- |
| M0 toolchain                                  | **DONE**                                                            |
| M1 local dev loop                             | **DONE**                                                            |
| M2a/b/c/d pure domain                         | **DONE**                                                            |
| M3 auth                                       | **DONE**                                                            |
| M4 ingestion                                  | **DONE**                                                            |
| M5 betting                                    | **DONE**                                                            |
| M5b account balances / cross-league / teasers | **DONE** — the one sanctioned contract change (§16.1)               |
| M6 settlement                                 | **DONE**                                                            |
| M7a–e frontend                                | **DONE**                                                            |
| M8 deploy + operate                           | **DONE** — deployed 2026-09-14; see the two open measurements below |
| M9-0 / M9a–c board window, secondary odds     | **DONE** — 2026-09-16 / 2026-09-17 (§21, §22)                       |
| M10 player bet history                        | **DONE** — 2026-09-21 (§11.8)                                       |
| M11 same-game parlays                         | **DONE** — 2026-09-21 (§5.2c)                                       |
| M12 MLB as a third league                     | **DONE** — 2026-09-24; M12a, M12b, M12c (§23.15)                    |
| M13 scheduler hardening + college basketball  | **DONE** 2026-11-07 — M13a–M13d; basketball betting OPEN (§24.17)   |

Two things follow from the deploy having happened:

- **`migrations/0001_init.sql` is FROZEN.** It was applied to the remote D1 on
  2026-09-14 and D1 recorded it in `d1_migrations`, so it will never be replayed
  and an edit to it can never reach production. Every schema change is a new
  numbered `000N_*.sql`. §16.1 and the file's own header say the same thing; all
  three must move together.
- **Spike S1 is MEASURED (2026-11-07); S2 is still UNMEASURED, not blocked**
  (§18). S1 read 30–34 ms of CPU on refresh runs that finished `ok`, against a
  documented 10 ms. The cliff is not at 10 ms and its location is unknown (two
  passing runs do not prove every 34 ms run passes), which is what M13a's guard
  is for (§24.3). Since M13b `REFRESH_TARGETS_PER_RUN` is a COUNT cap of 5
  under the per-run weight budget (§24.7), and `SETTLE_CHUNK` stays at 20 until
  S2 is read.
  S3 and S4(a)/(b) are resolved. The one item still genuinely blocked on the
  calendar is **S4(c)**, the January postseason reachability check, which is
  also a `docs/OPERATIONS.md` runbook item.

### M0 — Repo skeleton and toolchain — **DONE** _(no parallelism; everything depends on it)_

**Files**: `package.json`, `tsconfig*.json`, `vite.config.ts`, `vitest*.config.ts`,
`eslint.config.js`, `.prettierrc`, `.prettierignore`, `.gitignore`, `wrangler.jsonc`,
`index.html`, `.github/workflows/ci.yml`, `.dev.vars.example`, `README.md`,
`CLAUDE.md`.
**Tasks**: `npm install`; `wrangler d1 create spicybetting` and paste the id into
`wrangler.jsonc`; confirm the five gate commands run (tests may be `it.todo`).
**DoD**: fresh clone → `npm ci && npm run typecheck && npm run lint && npm test`
passes; CI green on a throwaway PR.

**Toolchain pinning — read before "upgrading" anything.** The versions in
`package.json` are not "whatever was newest on npm today"; four of them are
constrained:

| Package                | Pinned    | Why not latest                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vitest`               | `^4.1.11` | `@cloudflare/vitest-plugin@1.4.0` accepts `vitest: "^4.1.0 \|\| ^5.0.0"`, so since the rename (2026-10-12) the Workers plugin no longer blocks vitest 5 — the deprecated `vitest-pool-workers` did. The ceiling stays until vitest 5 is adopted DELIBERATELY in its own PR (a major, with `@vitest/coverage-v8` riding along), not by a grouped bump. Tried 2026-10-12 with plugin 1.4.0 + vitest 5.0.4: every worker spec fails at load (`readAll node_modules/.vitest-cache/<hash>`, a cache vitest 5 no longer writes); workers-sdk#15618 stays open for it. |
| `@vitest/*`            | `^4.1.11` | `@vitest/coverage-v8` declares `peerDependencies: { vitest: "4.1.11" }` — an EXACT version — so it bumps in the same PR as `vitest` and never past it. Ignored alongside `vitest` for that reason.                                                                                                                                                                                                                                                                                                                                                              |
| `typescript`           | `~6.0.3`  | `typescript-eslint@8.70` declares `typescript: ">=4.8.4 <6.1.0"`. 6.0.x is inside that range; TypeScript **7.0.2** (the Go port) is not, so `npm run lint` would fail on it.                                                                                                                                                                                                                                                                                                                                                                                    |
| `@vitejs/plugin-react` | `^5.2.0`  | 5.2.0 is the first v5 that accepts `vite@^8`. v6 accepts vite 8 too but pulls in extra optional peers (`oxc-transform-react`, `@rolldown/plugin-babel`) we do not need.                                                                                                                                                                                                                                                                                                                                                                                         |

`vite@^8`, `react@19`, `eslint@10`, `wrangler@^4.149` are current and unconstrained.

**`package.json` has NO `overrides` block, and `tests/unit/docs.spec.ts`
asserts it** (the `POOL_OVERRIDES` guard, table empty). The Workers test
integration is `@cloudflare/vitest-plugin` — the renamed, maintained
`@cloudflare/vitest-pool-workers`, whose 0.23.0 (2026-10-07) is a deprecation
release that only adds a warning. The plugin declares the SAME `miniflare` and
`wrangler` as the top-level `wrangler`, so there is one copy of each of
miniflare, wrangler, workerd, sharp and undici in the tree and nothing to pin.
If the two ever drift and the plugin's miniflare pins a vulnerable package
exactly again, the lever is a `overrides` entry SCOPED to
`@cloudflare/vitest-plugin → miniflare → <pkg>` (never global, so it can never
silently pin a future requirement elsewhere) plus a `POOL_OVERRIDES` row with
the patched version and advisory; the guard then fails the plugin-bump PR that
makes the override dead weight until it is deleted. History: the old pool's
`miniflare@5.20260815.0-alpha` pinned `sharp` at 0.35.2 (GHSA-rgj7-g3m4-5g8c,
then GHSA-wq5f-xc86-pv6w) and `undici` at 7.29.0 (six 2026-10 advisories), all
dev-only; scoped overrides (PRs #26, #59, #67) carried both until the rename
(2026-10-12) removed the need.

If a dependency bump is proposed, check these four first — and note Alex's
standing rule that dependency-bump PRs also get an adversarial review.
`.github/dependabot.yml` proposes the bumps (weekly, Monday 06:00 ET): minor and
patch bumps arrive as ONE grouped PR, majors one PR each, GitHub Actions as one
PR, and `wrangler` + `@cloudflare/*` as one PR so the two toolchain constraints
are reviewed side by side: `compatibility_date` in `wrangler.jsonc` must not be
NEWER than the workerd bundled with `@cloudflare/vitest-plugin` accepts
(since plugin 1.9.0 the plugin no longer depends on `wrangler` at all, so it and
the top-level `wrangler` resolve the one workerd in `package-lock.json`, whose
version is deliberately not quoted here because it changes most weeks;
the date is 2026-11-27 —
`tests/unit/docs.spec.ts` asserts that this sentence quotes `wrangler.jsonc`'s
date and that the date is not past the plugin's workerd in `package-lock.json`),
and the plugin's peerDependencies bound the `vitest` major. That is a CEILING,
not a target: a date older than the bundled workerd is fine, and a
Cloudflare-group bump that raises the workerd does NOT call for a date move or
a follow-up. (Until 2026-11-30 the rule was "pinned to the newest date the
bundled workerd supports", which meant a date-chase PR and a production runtime
change after nearly every weekly bump — five in seven weeks — for no benefit.)
Move the date deliberately: when a flag behind it is wanted, or about once a
quarter so the window to read stays small. Moving the date is
a PRODUCTION RUNTIME change, not a dependency bump, so it gets its own PR and
its own reading of workerd's `src/workerd/io/compatibility-date.capnp` at the
bundled tag for every `compatEnableDate` AND `impliedByAfterDate` inside the
window. 2026-08-22 → 2026-10-06 (checked 2026-10-12) crossed two enable dates
and one implied flag — `python_workers_314`, implied by `python_workers` after
2026-09-08, which is moot for a TypeScript Worker — the two enable dates being
`spec_compliant_dispatch_exceptions`
(2026-09-15; exceptions thrown by `dispatchEvent` / `AbortSignal` abort
listeners are reported, not propagated — the Worker registers no event
listener and uses `AbortSignal.timeout()` only as a fetch timeout) and
`durable_object_io_tasks_prevent_eviction` (2026-10-01; no Durable Objects
here). 2026-10-06 → 2026-10-12 (checked 2026-10-19, after #71 moved the
plugin to 1.4.4 / workerd 1.20261012.1) crossed NO enable date and NO implied
flag: the newest dates in that capnp are 2026-09-15 and 2026-10-01, both
already behind the old date. 2026-10-12 → 2026-10-23 (checked 2026-10-27,
after #77 and then #79 moved the plugin to 1.4.7 and 1.4.9 / workerd
1.20261019.1 and 1.20261023.1) again crossed NO enable date and NO implied
flag: the capnp at both tags carries the same flag dates, and the only ones
past 2026-10-01 are two `compatEnableDate("2026-11-17")` flags,
`pipe_to_backward_propagation` and `cache_option_preserves_cache_control`,
both outside the window. 2026-10-23 → 2026-11-18 (checked 2026-11-26, after
#106 moved the plugin to 1.8.5 / workerd 1.20261118.1) crossed FOUR enable
dates, all 2026-11-17, and NO implied flag (the nearest, `python_workers`
implying after 2026-11-19, is past the window and moot here anyway). The two
above, plus two flags that workerd dated after the last reading:
`pipe_to_backward_propagation` (pipe promises now reject with the destination's
error — the Worker never calls `pipeTo` / `pipeThrough`),
`cache_option_preserves_cache_control` (the fetch `cache` option no longer
sets `cf.cacheControl` — none of the three outbound fetches, ESPN, the odds
API and GitHub, passes `cache`), `new_module_registry` (module specifiers
resolved as URLs, `import.meta` — the deployed bundle is one ES module with
no `import`, `require` or `import.meta`) and `enable_request_signal`
(`Request.signal` on the incoming request — the Worker reads no request
signal and forwards no incoming `Request` to `fetch`; every subrequest is
built from a URL string with its own `AbortSignal.timeout()`). 2026-11-18 →
2026-11-27 (checked 2026-11-30, after #114 and then #116 moved the plugin to
1.9.2 and 1.10.0 / workerd 1.20261123.1 and 1.20261127.1) crossed ONE enable
date and one implied flag. The enable date is `nodejs_process_version_24`
(2026-11-24; `process.version` reports Node.js 24 instead of 22), which
requires `nodejs_compat` — `wrangler.jsonc` sets no `compatibility_flags`, and
neither the source nor the deployed bundle reads `process.version`. The
implied flag is `python_shared_standard_library`, implied by `python_workers`
after 2026-11-19, moot for a TypeScript Worker. The next enable dates in that
capnp are two flags at 2026-12-01, `wasm_source_url_support` and `temporal`,
both outside the window. The
worker test project loads `wrangler.jsonc`, so a date the bundled workerd
refuses fails `npm test` before it can deploy.
The three ceilings above are `ignore`
entries there — `vitest` and `@vitest/*` (`@vitest/coverage-v8` peers on an
EXACT vitest version, so the two must bump together), `typescript` at
`>=6.1.0` (the real edge of typescript-eslint's range; 6.0.x is not ignored),
and `@vitejs/plugin-react` majors — and `tests/unit/docs.spec.ts` asserts that
this table and that file name the same packages, so lifting a ceiling means
editing both. Dependabot security updates are enabled on the repo as well; note
that `ignore` filters those too.

**`tsconfig` layout.** SEVEN projects wired as a `tsc -b` solution, not one
config: `shared` (lib ES2023, `types: []`), `worker` (Workers types), `web`
(DOM + JSX), `tests-unit`, `tests-worker`, `tests-web`, `node` (config files).
(`tests-web` arrived with the third vitest project — §13.) This is what keeps
`Request`/`Response` from meaning two different things in one program, and it is
why `src/shared` must stay platform-free (§2.2). Referenced projects are
`composite` + `emitDeclarationOnly` into `.tsbuild/`, which is gitignored — no
JavaScript is emitted by the typecheck.

### M1 — Runnable local dev loop with mocked ESPN — **DONE**

**Files**: `migrations/0001_init.sql` (already written — apply it), `src/worker/env.ts`,
`src/worker/index.ts` (health route + assets passthrough), `src/worker/db.ts`,
`scripts/fixture-server.mjs`, `src/web/main.tsx`, `src/web/App.tsx`, `src/web/styles.css`.
**Tests first**: `tests/worker/routes.spec.ts::health`, migration-applies test.
**Tasks**:

- `npm run db:migrate:local` applies `0001_init.sql` to local D1.
- `cp .dev.vars.example .dev.vars`. **This is load-bearing**: `wrangler.jsonc`
  defaults `ESPN_BASE_URL` to the real `https://site.api.espn.com`, so without the
  `.dev.vars` override `npm run dev` would hit production ESPN while the fixture
  server sat idle on :8788. `.dev.vars.example` ships that override as its first
  line, and M1's DoD explicitly checks it.
- `scripts/fixture-server.mjs` serves `docs/samples/*.json` on `:8788` with the
  ESPN URL shape (accepting and ignoring `?dates=`), so
  `ESPN_BASE_URL=http://127.0.0.1:8788` works unchanged.
- `npm run dev` = `concurrently` of fixture-server + `wrangler dev` (:8787) +
  `vite` (:5173 with `/api` proxied to :8787). `predev`/`pretest` create
  `dist/client` so wrangler's assets binding resolves on a fresh clone.
  **DoD**: `npm run dev`, open `http://localhost:5173`, see a React page that
  renders the result of `GET /api/health`; `wrangler dev` logs show the local D1
  bound; **and `wrangler tail`/the fixture-server log shows the ingest hitting
  `127.0.0.1:8788`, not `site.api.espn.com`** — verify by stopping the fixture
  server and confirming the refresh job fails. Also resolve Spike S3 here.
  **This is the milestone that unblocks every parallel track below.**

### M2 — Pure domain core — **DONE**

**M2d runs FIRST and is a prerequisite for the rest** — everything imports its
types, error codes and constants, including `odds.ts` (§16).

- **M2d — contract + validation** _(blocking)_: `src/shared/types.ts`,
  `api-types.ts`, `errors.ts`, `constants.ts`, `validate.ts` +
  `tests/unit/validate.spec.ts`.
  DoD: every `POST /api/bets` validation error in §11.4 has a test; the files are
  **frozen** and announced as read-only to the other tracks.
- **M2a — odds** _(needs M2d)_: `src/shared/odds.ts` + `tests/unit/odds.spec.ts`.
  DoD: every row of the §5.4 table passes; the `-110/+120/-105` dual-float
  regression passes (and a test asserts the two float formulations disagree with
  each other); `MAX_PAYOUT_CENTS` enforcement is tested in BigInt; `priceFromLegs`
  round-trips a 10-leg parlay bit-identically; property sweep passes; 100% branch
  coverage of the module.
- **M2b — grading** _(needs M2d **and M2a's implementation**, not just its types —
  `gradeBet` multiplies prices and floors a payout)_: `src/shared/grading.ts` +
  `tests/unit/grading.spec.ts`.
  DoD: the §7.3 truth table is exhaustively tested including `pending` and `void`.
- **M2c — ESPN parser + time** _(needs M2d)_: `src/shared/espn.ts`,
  `src/shared/time.ts` + `tests/unit/espn.spec.ts`, `tests/unit/time.spec.ts`,
  `tests/unit/fixtures.ts`. Spike S4(a)/(b) are already **resolved** (§18) — land
  the `etDateKey` unit tests that pin the measured NFL bucketing; S4(c),
  postseason reachability, stays open until January and is an M8 runbook item.
  DoD: both sample files parse with the exact counts asserted in §13; every ESPN
  status maps; a pre-game score of the string `"0"` parses to `0` and not `null`;
  a truncated/garbage event is skipped with a warning.

### M3 — Auth — **DONE** _(depends on M1; independent of M2 except constants)_

**Files**: `src/worker/crypto.ts`, `src/worker/session.ts`, `src/worker/auth.ts`,
`src/worker/middleware.ts`, `src/worker/routes/auth.ts`, `src/web/api/kdf.ts`,
`scripts/admin-hash.mjs`, `tests/worker/auth.spec.ts`, `tests/unit/kdf-parity.spec.ts`.
**DoD**: signup → cookie → `GET /api/auth/me` round-trips in the pool-workers test;
first user is admin; invite gate enforced; 10 bad logins → 429; CSRF header required;
`admin-hash.mjs` output actually logs in.

### M4 — Ingestion — **DONE** _(depends on M1 + M2c)_

**Files**: `src/worker/providers.ts`, `src/worker/espn.ts`, `src/worker/ingest.ts`,
`src/worker/jobs.ts`, `tests/worker/ingest.spec.ts`, `tests/worker/jobs.spec.ts`.
**DoD**: `POST /api/admin/jobs/refresh` against the fixture server populates
`games` and `game_lines`; **re-running an unchanged slate writes ZERO rows**
(`meta.changes === 0` — L1); a slate of started games writes zero `game_lines`
rows (L2); `last_seen_at`/`seen_at` only move past their touch intervals (L3); the
write-budget regression assertion in `ingest.spec.ts` passes; a final game is not
regressed; date targets reach a January postseason date; lease prevents overlap;
every §8.4 backoff branch tested. **Run Spike S1 at the end of this milestone.**

### M5 — Betting — **DONE** _(depends on M1 + M2a/b/d + M3)_

**Files**: `src/worker/bankroll.ts`, `src/worker/bets.ts`, `src/worker/routes/bets.ts`,
`src/worker/routes/games.ts`, `src/worker/routes/bankroll.ts`,
`tests/worker/bets.spec.ts`.
**DoD**: every error code in §11.4 has a test; the atomicity tests in §13 pass;
`SUM(ledger) === balance_cents` asserted after each scenario.

### M6 — Settlement — **DONE** _(depends on M4 + M5)_

**Files**: `src/worker/settle.ts`, `src/worker/maintenance.ts`,
`tests/worker/settle.spec.ts`.
**DoD**: the §13 settle scenarios pass, including double-run idempotency,
post-placement `game_lines` mutation/deletion, and the head-of-line-blocking test
(20 undecidable bets must not prevent a settleable bet behind them from settling
on the next run).

### M7 — Frontend — **DONE** _(M7a–M7e parallelizable once M1 + the relevant API exists)_

- **M7a** shell/routing/session: `App.tsx`, `AppShell.tsx`, `AuthPage.tsx`,
  `SessionContext.tsx`, `api/client.ts`, `hooks/useResource.ts` — needs M3.
- **M7b** games board + bet slip: `GamesPage.tsx`, `GameCard.tsx`, `MarketButton.tsx`,
  `BetSlip*.tsx`, `BetSlipContext.tsx` — needs M4 + M5.
- **M7c** my bets: `MyBetsPage.tsx`, `BetCard.tsx`, `BetActions.tsx` — needs M5.
- **M7d** leaderboard + account: `LeaderboardPage.tsx`, `AccountPage.tsx` — needs M5.
- **M7e** admin page: `AdminPage.tsx` — needs M4/M6.
  **DoD**: mobile viewport (390×844) walk-through of place → view → edit → cancel with
  no horizontal scroll; every API error code renders a human message.

### M8 — Deploy + operate — **DONE** _(deployed 2026-09-14)_

**Files**: `README.md` deploy section, `docs/OPERATIONS.md` (the runbook),
`scripts/reconcile.mjs`.
**Tasks** (all done): `wrangler d1 migrations apply --remote` — this is the
moment `0001_init.sql` froze; `wrangler secret put INVITE_CODE`;
`wrangler secret put IP_HASH_SALT`; `wrangler deploy`; `ESPN_BASE_URL` left at
the real host in `wrangler.jsonc` (only `.dev.vars` overrides it).
**DoD**: a real NFL week ingests, a real bet grades correctly, `reconcile` reports
zero drift, and the free-tier dashboard shows usage within budget — specifically,
check `job_runs.stats.rowsWritten` against the §8.6 model after the first full
Saturday, since the D1 write cap is hard-enforced.

**What M8 did NOT close**, stated plainly so it is not mistaken for done:

- Spikes **S1** (ingest CPU) and **S2** (D1 statement accounting) are
  **unmeasured**. They are no longer blocked — the Worker they needed exists —
  and §18 gives the exact commands.
- **S4(c)** (January postseason reachability) cannot be checked until January.
- A manual deploy job in `.github/workflows/ci.yml` was dropped: deploy stays a
  local `npm run deploy` (`docs/OPERATIONS.md`), because a deploy job would need
  a Cloudflare API token in repository secrets for a two-command manual step.

**Runbook items with a date attached** (do not let these be discovered by a
friend who cannot find a game to bet):

- **Before the first bowl / Wild Card weekend**: resolve Spike S4(c) — confirm a
  January date target actually returns postseason games. If not, add the
  `seasontype=3` companion target (§8.2).
- **After the first live Saturday**: compare measured rows-written to the §8.6
  model and, if it is running hot, drop `display_clock` from the compare tuple.
  `GET /api/admin/jobs` reports `stats.dayRowsWritten` (rolling 24 h) for exactly
  this check; §8.6 predicts ≈ 5,100/day.

### M9-plan — This chapter, the constants and the stubs — **DONE** _(2026-09-16, PR #37)_

One PR that adds NO behaviour and NO schema: PLAN §21 + §22, the CLAUDE.md
rules they change, the `src/shared/constants.ts` values, the type-only stubs
(`src/shared/{lines,odds-api}.ts`, `src/worker/{odds-api,secondary}.ts`,
`boardWindowEnd` in `src/shared/time.ts` — every body throws), the two captured
API samples, the `tests/unit/docs.spec.ts` entries that pin the new constants,
and TODO comments pointing at the milestone that fills each stub.
**It ships no migration.** `migrations/0007_secondary_odds.sql` is written by
**M9b**, from §21.3, which carries the file verbatim; a migration that lands
before the code that reads it is a schema change nobody can test and that the
Deploy workflow applies to production on merge.
**DoD**: the five gate commands green; every stub throws with a milestone
reference; `git status` shows no file under `migrations/`.

### M9-0 — The board window ends on Monday — **DONE** _(2026-09-16; shipped FIRST of the code changes)_

The product owner's rule, and the only milestone here that changes what a user
sees without adding a feature: the board and the ingest planner stop at the end
of the Monday that closes the football week instead of ten days out. **§22 is the
specification**; this entry is the shipping order.

**Files it changes** (the plan PR already landed §22 and the two rollover
constants, so M9-0 is the code):

| File                              | Change                                                                                                |
| --------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `src/shared/time.ts`              | implement `boardWindowEnd` (the stub throws today); import `WEEK_ROLLOVER_ET_HOUR`                    |
| `src/shared/constants.ts`         | none — the two ET-hour constants and `INGEST_WINDOW_MS`'s new comment are already in                  |
| `src/worker/ingest.ts`            | `planTargets` walks the days PER LEAGUE against the clamped window; `claimDueTargets`' budget comment |
| `src/worker/routes/games.ts`      | the default `to` becomes `boardWindowEnd(league, now)`; drop the `INGEST_WINDOW_MS` import            |
| `tests/unit/time.spec.ts`         | §22.5's pure cases, including both DST Sundays                                                        |
| `tests/worker/ingest.spec.ts`     | §22.5's planner cases (Tue 14 / Sun 9+2 / Mon 8 each) and the re-based slot soak                      |
| `tests/worker/routes.spec.ts`     | the board's default window, and the §22.5 rollover burst                                              |
| `CLAUDE.md`                       | rule 3 loses its "(planned — M9-0)" marker (done)                                                     |
| `docs/OPERATIONS.md`, `README.md` | §22.6's two operator effects and the rollover-burst answer                                            |

**Depends on**: the plan PR. **Blocks**: M9b (§21's candidate bound is this
window); M9a does not import it.
**DoD**: §22.2's table is a passing test; `npm run db:migrate:local` is untouched
(no schema change); §22.6's operator effects are in `docs/OPERATIONS.md` BEFORE
the deploy, not after.

Why it ships first and alone: it is a behaviour change to a live app with real
bettors, it touches two hot read paths, and it has nothing to do with a second
odds provider. Bundling it into M9a–c would mean a rollback of the provider work
also rolls back the owner's window, or vice versa.

### M9a / M9b / M9c — Secondary odds provider — **DONE** _(M9a, M9b 2026-09-16; M9c 2026-09-17)_

Three PRs, each independently mergeable and green on its own; the file lists,
the tests-first lists and the DoD for each are **§21.11**. In dependency order:

| PR      | What lands                                                                                                           | Depends on            |
| ------- | -------------------------------------------------------------------------------------------------------------------- | --------------------- |
| **M9a** | pure parse + match (`src/shared/odds-api.ts`), the merged ESPN captures                                              | M2d only              |
| **M9b** | **writes `migrations/0007_secondary_odds.sql`** from §21.3, the per-market merge, the board and placement read paths | M9a (types), **M9-0** |
| **M9c** | the sweep, the budget, the three refresh paths, the docs                                                             | M9a + M9b             |

**M9b is the schema PR.** It creates `0007` from §21.3 (which carries the file
verbatim), and `0007` is FROZEN from the moment M9b merges — the Deploy workflow
applies it to the live D1 on that merge, so every later change to those columns
is a new numbered `0008` (CLAUDE.md rule 9). Nothing before M9b puts a file under
`migrations/`.

M9b is also where behaviour could regress, and it does so in exactly ONE visible
way: **a STALE all-NULL primary row stops rendering the "Line is stale" banner
and renders "no line" instead.** ESPN writes such a row when DraftKings pulls
every market ("OFF"); today `toLinesView` computes `stale` from the row's
`seen_at` alone, and after M9b `stale` requires that some row offered a COMPLETE
market (§21.4). `bettable` is unaffected in both cases (no market → not
bettable), and the correction is the point: the banner means "ingestion has gone
quiet", and a game nobody has priced is not a broken ingest. Everything else must
be byte-identical while only primary rows exist, and
the parity test in `tests/worker/bets.spec.ts` (and the list/detail case in `tests/worker/routes.spec.ts`) is the proof. M9c is the only PR that spends
money (credits), and it is off entirely without `ODDS_API_KEY`.

### M10 — Player bet history — **DONE** _(2026-09-21)_

"I want to see which ones Tyler has placed that won and which have lost, and
for how much." One endpoint, one page, no schema change, no new error code.

**Files owned**: `src/worker/players.ts`, `src/worker/routes/users.ts` (one
`app.route('/api/users', …)` line in `index.ts`), `src/web/pages/PlayerBetsPage.tsx`,
the `readOnly` prop on `BetCard`, the name link in `LeaderboardTable`,
`getPlayerBets` / `usePlayerBets`. `api-types.ts` gains `PlayerView` and
`PlayerBetsResponse` (additive — §16.2). `routes/bets.ts` exports
`readBetListFilter` so both lists parse one query vocabulary.

**Tests first**: `tests/worker/players.spec.ts` — the read-only flag against the
owner's own `cancellable: true`, the open/settled partition with a cancelled
bet, the exact-league match with a `mixed` bet, the cursor, the 404 for a
disabled, soft-deleted and unknown id alike (and the 200 again after
re-enabling), the 400s. No new pure logic in `src/shared` or `src/web/lib`: the
page is a composition of `groupBetsByWeek`, `usePages` and `BetCard`, all of
which already have their own specs.

**DoD**: §11.8 is the contract; `docs.spec.ts` sees the new route in §11 and
the new file mounted in `index.ts`; the gate is green.

### M11 — Same-game parlays — **DONE** _(2026-09-21)_

"Can you add same game parlays as well?" A game may now contribute one side
pick (spread OR moneyline) and one total to a parlay or a teaser; §5.2c is the
rule and the reasoning, and the price is the ordinary parlay product — no
correlation model, the slot rule IS the correlation guard.

**Files owned**: `migrations/0008_bet_legs_same_game.sql` (rebuild of
`bet_legs` alone — a leaf, so unlike 0005 nothing else moves — replacing
`UNIQUE(bet_id, game_id)` with `UNIQUE(bet_id, game_id, market)` and adding the
`bet_legs_bi_one_side_per_game` trigger); `validate.ts` (`legSlot`,
`legsConflict`, `sameGameConflict`, and `validatePlaceBet` refusing on
`legs[i].market`); `bets.ts` (the guards count DISTINCT games, `:n` bound after
the ids; the two DB backstops map to `DUPLICATE_GAME_IN_PARLAY`);
`errors.ts` (`DB_MESSAGES.oneSidePickPerGame`); `slip-reducer.ts`
(`TOGGLE_LEG` replaces within a slot, adds across slots; `parseStoredSlip`);
`labels.ts` (`hasSameGameLegs`, `betShapeLabel`); `BetCard` / `BetSlip` copy.
No new error code, no API shape change, no env var.

**Tests first**: `validate.spec.ts` (the slot rule, both orders, non-adjacent
legs, teasers), `slip-reducer.spec.ts` / `slip-edit-flow.spec.ts` (replace
vs add, the full-slip notice on the OTHER slot only, persistence),
`labels.spec.ts`, `bets.spec.ts` (a same-game parlay places at 3644/+264, the
correlated pair is a 400 on `legs[1].market`, the lock race on the ONE game,
both DB backstops, an edit into a same-game parlay), `settle.spec.ts` (both
legs grade off one final; a pushed total re-prices to the spread; a loss
loses), `schema.spec.ts` and `migration-0008.spec.ts` (the rebuild is lossless
and idempotent on a populated database). `docs.spec.ts` bans the old rule's
phrasing.

**Deploy**: 0008 is a rebuild. The Deploy workflow applies it on merge; run
`npm run db:reconcile -- --remote` afterwards as for 0005, even though the
ledger is never named in the file.

### M12 — MLB as a third league — **DONE** _(plan 2026-09-24; M12a, M12b and M12c merged 2026-09-24; betting live before the Wild Card, 2026-09-29)_

"MLB for the postseason, today's games only, no teasers, primary odds only — and
a rule for rain." **§23 is the specification**; §23.15 is the shipping order:

| PR           | What lands                                                                                                                                                                  | Depends on |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| **M12-plan** | §23, five constants of record, `src/shared/action.ts` stubs, three `it.todo` contract files                                                                                 | —          |
| **M12a**     | **DONE 2026-09-24** (PR #50; 0009 applied to the live D1 19:08 UTC, reconcile clean) — `migrations/0009_mlb_league.sql` + `'mlb'` in `LEAGUES` + ingest + a READ-ONLY board | M12-plan   |
| **M12b**     | **DONE 2026-09-24** — the FULL settlement rule (§23.6 table, `totalDecided`), postponed void + planner cap, canceled-terminal, MLB teaser refusal; betting OPEN             | M12a       |
| **M12c**     | week-less board, innings label, client teaser greying — **DONE** 2026-09-24                                                                                                 | M12a       |

**M12a and M12b merged back-to-back on 2026-09-24** (PRs #50 and #51), stacked branches reviewed in
parallel, M12a first: the six-table rebuild of 0009 is verified on the live D1
(reconcile, `wrangler tail`, `coverage[]`) while no MLB stake can exist, and
only then does M12b open betting. M12c follows within days. (A separate M12d for
the shortened-game rows was planned and folded back into M12b on 2026-09-24:
betting opens before the regular season ends, so a rain-shortened game is
reachable, and nothing in the admin tools could close a bet held pending.)

### M13 — Scheduler hardening, then basketball (college + NBA) — **M13a, M13b, M13c, M13d SHIPPED** 2026-11-07; basketball betting OPEN _(plan 2026-11-07)_

"Every Division I and every NBA game, after making a CPU-killed refresh
survivable and loud." **§24 is the specification**; §24.17 is the shipping order:

| PR           | What lands                                                                                                                                                                                                         | Depends on         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| **M13-plan** | §24, nineteen constants + `ALERT_GITHUB_LABEL` + `CBB_CONFERENCES`, docs assertions, two `it.todo` contract files — no migration, no behaviour                                                                     | —                  |
| **M13a**     | **DONE 2026-11-07** (branch `m13a`; 0012 applies on merge) — `0012_ingest_guard.sql`, the poison-target guard, `GET /api/health/ingest` + the uptime monitor, ESPN status counters, in-app alerts as GitHub issues | plan               |
| **M13b**     | **DONE 2026-11-07** (branch `m13b`) — refresh `*/3` + settle `1-59/3`, leases 2.5 min, tick-relative cadences with live slates every tick, the per-run weight budget, the discovery tick                           | M13a **merged**    |
| **M13c**     | **DONE 2026-11-07** (branch `m13c`; 0013 applies on merge, GATED §24.9) — `0013_basketball_leagues.sql`, `'ncaab'` and `'nba'` in `LEAGUES`, ingest + settlement — boards visible, **betting CLOSED**              | M13a + M13b merged |
| **M13d**     | **DONE 2026-11-07** (branch `m13d`) — per-league board filter (`top25` default for college), basketball empty copy — **betting OPEN** for both                                                                     | M13c verified      |

The order is the design. With the poison target unguarded, a 155-game slate
that is killed for CPU would freeze every league (§24.3). So the guard and the
alerts ship first, then the rhythm that runs each big slate alone in its own
invocation, then the slates.

---

## 16. Parallel-execution map

**M2d is a prerequisite, not a sibling.** `types.ts`, `api-types.ts`, `errors.ts`
and `constants.ts` are imported by every other track — including `odds.ts`, which
throws `AppError('PAYOUT_LIMIT_EXCEEDED')` and reads `MAX_PAYOUT_CENTS`. An earlier
draft of this graph showed M2a–M2d as four independent siblings, which was wrong.

```
M0 ──► M1 ──► M2d (types/errors/constants/validate)   [PREREQ — freezes the contract]
                │
                ├──────────────────────────► M3 (auth)              ─┐
                ├──► M2a (odds) ──► M2b (grading)                    │
                ├──► M2c (espn/time) ──► M4 (ingest) ───────────────┼──► M5 (betting) ──► M6 (settle)
                │                                                    │           │
                └──► M7a (shell/auth UI, after M3) ──────────────────┘           ▼
                                       └──► M7b / M7c / M7d / M7e ──────────► M8
```

Real edges that are easy to miss, now drawn explicitly:

- **M2d → M2a** — `odds.ts` imports `AppError` and `ErrorCode`.
- **M2a → M2b** — `gradeBet` must _multiply prices and floor a payout_, so it
  depends on `odds.ts`'s **implementation**, not just its types. Track B can be
  written test-first against the M2a contract, but it cannot go green until M2a
  is green.
- **M4 → M6** and **M5 → M6** — settlement needs both real games and real bets.

**Safe to run fully in parallel (disjoint file ownership), once M2d is frozen:**

| Track | Owns                                                                                                                                                                             | Depends on                           |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| A     | `src/shared/odds.ts`, `tests/unit/odds.spec.ts`                                                                                                                                  | M2d (errors, constants)              |
| B     | `src/shared/grading.ts`, `tests/unit/grading.spec.ts`                                                                                                                            | M2d + **M2a implementation**         |
| C     | `src/shared/espn.ts`, `src/shared/time.ts`, `tests/unit/{espn,time}.spec.ts`, `tests/unit/fixtures.ts`                                                                           | M2d                                  |
| E     | `src/worker/{crypto,session,auth}.ts`, `src/worker/routes/auth.ts`, `src/web/api/kdf.ts`, `scripts/admin-hash.mjs`, `tests/worker/auth.spec.ts`, `tests/unit/kdf-parity.spec.ts` | M1, M2d                              |
| F     | `src/worker/{providers,espn,ingest}.ts`, `tests/worker/{ingest,fixtures}.ts`                                                                                                     | M1, M2c                              |
| G     | `src/web/{styles.css,components/*,pages/*}` (static shell, mock data)                                                                                                            | M2d only; never touches `src/worker` |

**Shared files — owner and protocol.** These are the ones that will actually
collide, so each has a named rule rather than a hope:

| File                                                               | Touched by                                                                                                                                                     | Protocol                                                                                                                                                       |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shared/types.ts`, `api-types.ts`, `errors.ts`, `constants.ts` | everyone                                                                                                                                                       | **M2d writes them first and freezes at end of M2d.** Read-only thereafter; changes go through one PR that M2d's owner reviews. **M5b is that PR** — see below. |
| `src/worker/middleware.ts`                                         | **M1** (`contextMiddleware`, `errorHandler`) and **M3** (`sessionMiddleware`, `csrfMiddleware`, `requireAuth`, `requireAdmin`)                                 | M1 lands the file with all six exports stubbed; M3 fills only its four. Function-level ownership, no structural edits.                                         |
| `src/worker/db.ts`                                                 | **M1** (`runBatch`, `queryOne`, `queryAll`, `newId`, `nowMs`, `changesAt`), **M5** (`isOverdraftError`, `isUniqueViolation`), **M7/M8** (`reconcileBankrolls`) | Same rule: M1 lands every export stubbed; later milestones fill their own functions only.                                                                      |
| `src/worker/routes/admin.ts`                                       | **M4** (job triggers/history), **M3** (user admin, password reset), **M8** (reconcile)                                                                         | M4 lands the router skeleton with one commented placeholder per group; each milestone adds its own `app.get/post` block.                                       |
| `src/worker/index.ts` (route table)                                | E, F, M5                                                                                                                                                       | Table is a flat list of `app.route('/api/x', xRoutes())` lines; each track adds exactly one. Conflicts are one line.                                           |
| `src/worker/env.ts`                                                | all                                                                                                                                                            | Additive only; append your binding/var, never reorder.                                                                                                         |
| `migrations/0001_init.sql`                                         | —                                                                                                                                                              | **Editable until M8's first remote deploy**, then frozen for good. See below.                                                                                  |
| `package.json`                                                     | M0                                                                                                                                                             | Only M0 adds dependencies. A track that needs one raises it.                                                                                                   |

### 16.1 M5b — the one sanctioned contract change

`types.ts`, `api-types.ts`, `errors.ts` and `constants.ts` were frozen at the end
of M2d, and M5b is the single PR that re-opens them, by the owner's decision and
after M5/M7 were already built. Recorded here so "the contract is frozen" keeps
meaning something afterwards:

- **`types.ts`** — `BetType` gains `'teaser'`; `BetLeague = League | 'mixed'` is
  ADDED rather than `League` being widened, so every `Record<League, …>` label
  table and every board query still means "one real league"; `Bankroll` becomes
  `{id, userId, name, kind, balanceCents}`.
- **`constants.ts`** — `TEASER_POINTS_TENTHS`, `TEASER_PAYOUTS`, `MIN_TEASER_LEGS`.
- **`api-types.ts`** — `PlaceBetRequest` gains `teaserPoints?` and `bankrollId?`
  and widens `league`; `BetView` gains `bankrollId` / `teaserPoints` and widens
  `league`; `BetLegView` gains `league` and `originalLineTenths`;
  `BankrollResponse` is REPLACED by `BankrollView` + `BankrollsResponse`;
  `ConfigResponse` gains `teaserPoints` and `teaserPayouts`; `AdminAdjustRequest`
  is new. `LeaderboardResponse` LOSES `season` (§19 Q5 — a field that could only
  ever be `null` is worse than none) and its `rows` are ranked by `equityCents`
  rather than `balanceCents` (§19 Q2); `LeaderboardRow` and `LedgerResponse` are
  otherwise unchanged.
- **`errors.ts`** — `BANKROLL_NOT_FOUND` (404) and `TEASER_INVALID` (400) added;
  `MIXED_LEAGUE_PARLAY` / `MIXED_SEASON_PARLAY` kept in the enum, marked
  `@deprecated`, and never thrown. **A code is never repurposed or removed**, so a
  deployed client's copy of the vocabulary stays valid.

**`migrations/0001_init.sql` is now FROZEN.** M5b's schema half was folded into
`0001` for the same "the contract re-opens exactly once" reason — at the time
nothing had been deployed, so a `0002` would have immediately rebuilt tables
nobody had ever populated. **That window closed on 2026-09-14**, when
`wrangler d1 migrations apply spicybetting --remote` applied `0001` to the live
D1 and D1 recorded it in `d1_migrations`. Since then the file is frozen for good
and **every schema change is a new numbered `migrations/000N_*.sql`** — an edit
to `0001` is never replayed, so it would silently desynchronise the repo from
production. (Comment-only edits are fine; they change no DDL.) CLAUDE.md rule 9
and the header of the file itself say the same thing, and
`tests/unit/docs.spec.ts` fails if any of the four stops saying it.

### 16.2 Post-deploy additions

The freeze held. Everything after M8's first `--remote` apply is additive and lands
as its own numbered file:

- **`migrations/0002_users_deleted_at.sql`** — `ALTER TABLE users ADD COLUMN
deleted_at INTEGER NULL`, for the soft delete (§3.2 / §10.5 / §11.6). One nullable
  column, no table rebuild, nothing in 0001 touched. Deploying it needs
  `npx wrangler d1 migrations apply spicybetting --remote` BEFORE `npm run deploy` —
  see docs/OPERATIONS.md.
- **`api-types.ts`** — `AdminUserView` gains `deletedAt: EpochMs | null` and
  `isDeleted: boolean`. Purely additive: a field appearing on a response cannot
  break a deployed client.
- **`errors.ts`** — `ACCOUNT_HAS_PENDING_BETS` (409) added, under the same rule as
  M5b's additions: a code is never repurposed or removed, so an existing 409 could
  not be borrowed for a meaning it does not have.
- **`migrations/0006_bug_reports_diagnostics.sql`** — `bug_reports.diagnostics
TEXT NULL` for the browser diagnostics log a report now attaches (§11.7). One
  nullable `ADD COLUMN`. (Numbered after 0005, which is on a parallel branch;
  either order applies — different tables.)
- **Logging (§11.7, docs/OPERATIONS.md "Logs").** `requestLogMiddleware` is
  now the outermost middleware and writes ONE line per request that failed
  (status ≥ 400, with the error code the handler set on `c.var.errorCode`) or
  took over `SLOW_REQUEST_MS` (1 s): `[api] METHOD path status CODE user=name
ms`. `console.error` for 5xx, `console.warn` otherwise; never a body, token or
  query string. Successful fast requests stay silent. Together with the
  existing `[cron]`, `[bugs]`, `[config]` lines and the new `[client-error]`
  beacon this is what `wrangler tail` and the dashboard's Workers Logs
  (`observability.enabled` in wrangler.jsonc) show.
- **`migrations/0003_bug_reports.sql`** — the `bug_reports` table and its two
  indexes, for the in-app bug report → GitHub issue feature (§3.2 / §11.7). A new
  table, nothing in 0001 or 0002 touched. Applied by the Deploy workflow on merge.
- **`api-types.ts`** — `HealthResponse.bugReportsEnabled`; new `BugReportRequest`,
  `BugReportResponse`, `BugReportView`, `AdminBugReportsResponse`. All additive.
- **`env.ts`** — vars `GITHUB_REPO`, `GITHUB_API_BASE_URL`; secret `GITHUB_TOKEN`
  (optional; feature off without it). `RuntimeConfig.github` is the parsed form.
- **`constants.ts`** — `BUG_REPORT_*` limits and `BUG_REPORTS_PER_WINDOW` /
  `BUG_REPORT_WINDOW_MS`. No error code added: `VALIDATION`, `RATE_LIMITED` and
  `UPSTREAM_UNAVAILABLE` already mean exactly the three failures.
- **`migrations/0004_games_conference.sql`** — `games.home_conference_id` /
  `away_conference_id TEXT NULL`, for the CFB board's conference filter (§3.2 /
  §8.3 / §12.1). Two nullable `ADD COLUMN`s; the parser, the ingest live update
  (B) and `GameTeamView.conferenceId` are the code half. Applied by the Deploy
  workflow on merge; the old Worker neither reads nor writes the columns, so the
  order is harmless in both directions. After the apply every existing `games`
  row has NULL in both until its ingest target next runs the (B) pass — and a
  target for a game days away refreshes only every ~6 h (§8.4), so the CFB board
  filter showed every game under "Other" for HOURS after the first deploy, not
  minutes. A backfill needs the feed, so the remedy is to make the targets due
  (`UPDATE ingest_targets SET next_run_at = 0 WHERE league = 'ncaaf'`) and let
  the crons run; one-time cost of about one row write per active game.
- **`migrations/0005_bets_teaser_tiers.sql`** — the teaser tiers 3–14 points
  (§5.8). `bets.teaser_points_tenths` carried `CHECK (... IN (60, 65, 70))`,
  SQLite cannot alter a CHECK, and on D1 a table with children cannot be
  rebuilt the textbook way: foreign-key enforcement cannot be turned off inside
  a migration, only deferred, and `ledger.bet_id` is `ON DELETE RESTRICT`
  (checked immediately even when deferred) while `bet_legs.bet_id` CASCADEs. A
  throwaway worker test on 2026-09-14 proved both `RENAME` + copy and a plain
  `DROP TABLE bets` fail with `FOREIGN KEY constraint failed` and roll back, and
  that `PRAGMA foreign_keys = OFF` is accepted but ignored. The migration
  therefore rebuilds ALL THREE tables children-first: copy `bets`, `bet_legs`
  and `ledger` to plain temp tables, drop the three (leaf first), recreate them
  from 0001's DDL with the one CHECK widened to an integer multiple of 5 in
  [30, 140], copy back — ledger last and BEFORE its five triggers are
  recreated, so `ledger_ai_apply` cannot re-apply history to `balance_cents` —
  then indexes, triggers, drop temps. Locally wrangler runs the file as one
  `db.batch()`; remotely it posts the whole file to D1's query endpoint in one
  request, which 0001 (also multi-statement, with triggers) went through fine —
  but that is D1's transactional guarantee, not one this repo can test, which
  is why the post-deploy `npm run db:reconcile -- --remote` is not optional and
  docs/OPERATIONS.md names Time Travel as the way back.
  `tests/worker/migration-0005.spec.ts` seeds a full money history through the
  real triggers, re-runs the file, and asserts every row and balance is
  byte-identical, `SUM(ledger) = balance_cents` holds, every trigger and index
  is back, and the CHECK accepts every offered tier and refuses 25 / 145 / 33 /
  65.5. Run `npm run db:reconcile -- --remote` after the deploy anyway.
- **`api-types.ts`** — `PlaceBetRequest.teaserPoints` is `number` (one of
  `TEASER_POINTS_TENTHS`) instead of the literal `60 | 65 | 70`. Additive on the
  wire: every value the old client sends is still accepted.
- **`scripts/teaser-card.mjs`** — generates `TEASER_PAYOUTS` and the §5.8 table
  from one model, so the two are regenerated together.
- **`migrations/0007_secondary_odds.sql`** — the secondary odds provider (§21).
  Three metadata-only `ADD COLUMN`s (`game_lines.spread_book` / `total_book` /
  `ml_book`, `games.secondary_tried_at`) plus one new table, `secondary_budget`,
  seeded with its single row. Nothing existing is rewritten, so it is safe on the
  populated remote database and the order against the deploy is harmless in both
  directions: the old Worker neither reads nor writes any of it.
  **Written by M9b, not by the plan PR** — §21.3 carries the file verbatim until
  then, and it is frozen from M9b's merge like every numbered migration before
  it.
- **`api-types.ts`** — `GameLinesView`'s three market objects each gain
  `provider: string`, the per-market provenance the merge produces (§21.4).
  Response-only and additive, under the same rule as M5b's additions: a field
  appearing on a response cannot break a deployed client, and no existing field
  changes meaning. **`stale` DOES change meaning, in one direction only**: it
  becomes "some row offered a COMPLETE market and every row that did is stale at
  `now`" (§21.4), where today `toLinesView` computes it from the row's `seen_at`
  alone. `GameCard.tsx`'s `game.lines?.stale` check is untouched and `bettable`
  is unaffected; the one visible difference is a STALE all-NULL primary row,
  which renders the "Line is stale" banner today and renders "no line" after
  M9b. That is the intended correction — the banner says ingestion is broken, and
  a game DraftKings has simply not priced is not a broken ingest — and it is
  called out in M9b's §15 entry as the milestone's only live behaviour change.
- **`constants.ts`** — `LINE_PROVIDER_PRIMARY` / `LINE_PROVIDER_SECONDARY` /
  `LINE_PROVIDER_PRIORITY`, `ODDS_API_*` (bookmakers, markets, cost, reserve,
  probe, cooldown + its ceiling, timeout), `SECONDARY_*` (retry, re-sweep margin,
  sweep interval, match window); `MONEYLINE_NOT_OFFERED_SPREAD_TENTHS` is
  already on `main` via PR #36. Every numeric one is in §3.1's
  constants-of-record table and `tests/unit/docs.spec.ts` asserts it —
  **including `ODDS_API_MONTHLY_CREDITS` and `ODDS_API_TIMEOUT_MS`**, which an
  earlier draft of this bullet claimed without it being true. The first of those
  matters most: 500 is the number hard-coded in 0007's seed (§21.3), and a seed
  that silently disagrees with the constant is exactly the drift the guard is
  for.
- **`constants.ts`, again, for M9-0** — `NFL_WEEK_ROLLOVER_ET_HOUR`,
  `NCAAF_WEEK_ROLLOVER_ET_HOUR` and the `WEEK_ROLLOVER_ET_HOUR` record (§22).
  `INGEST_WINDOW_MS` is NOT deleted: it stops being the window and becomes the
  planner's hard ceiling, which is a doc-comment change plus a `min(...)` in
  `planTargets`. Keeping the name keeps the blast-radius bound and keeps the
  diff readable; a constant that no longer means what it says is exactly what
  the doc guard exists to catch, so its comment says so in full.
- **`src/shared/time.ts`** — `boardWindowEnd(league, now)`, the one definition of
  where the board and the planner stop (§22). ET now appears in TWO places in
  that file rather than one; CLAUDE.md rule 3 says so.
- **`src/shared/lines.ts`** — `mergeEffectiveLine`, `marketProvider`,
  `providerRank`, `missingMarkets`. New file, pure, imported by the board, by
  placement and by the sweep.
- **`src/worker/secondary.ts`** — new file: `runSecondary`, `sweepSecondary` and
  the secondary's OWN upsert SQL. Deliberately not more of `ingest.ts`, whose
  `LINE_UPSERT_SQL` M9c must not edit (§21.3).
- **`env.ts`** — var `ODDS_API_BASE_URL`; secret `ODDS_API_KEY` (optional; the
  whole feature is OFF without it, exactly like `GITHUB_TOKEN`).
  `RuntimeConfig.oddsApi` is the parsed form and is `null` when the key is unset.
- **No error code is added.** The secondary never produces a user-visible error:
  a market it could not fill is a market that is simply absent, which
  `MARKET_UNAVAILABLE` already means.
- **`api-types.ts`, for M10** — `PlayerView` and `PlayerBetsResponse`
  (§11.8), the response of the new `GET /api/users/:id/bets`. New types only;
  no existing field changes meaning. `BetView` is reused as-is, with
  `cancellable` always `false` in that one response — a value the field could
  already take, so no client reads it differently.
- **`src/worker/routes/users.ts`** — a new router, mounted at `/api/users` by
  one line in `index.ts` like every other. `src/worker/players.ts` holds the
  visibility check and the read-only mapping over `listBets`. No migration, no
  env var, no error code.
- **`migrations/0008_bet_legs_same_game.sql`** — same-game parlays (M11,
  §5.2c). `UNIQUE (bet_id, game_id)` cannot be dropped in place, so `bet_legs`
  is rebuilt the way 0005 rebuilt `bets`: copy to a temp table, drop, recreate
  from 0005's DDL with the UNIQUE widened to `(bet_id, game_id, market)`, copy
  back, indexes, then the new `bet_legs_bi_one_side_per_game` trigger, drop the
  temp. `bet_legs` is a LEAF — nothing references it — so `bets`, `ledger` and
  the five ledger triggers are never touched and no balance is in play; the
  file is one atomic batch. `tests/worker/migration-0008.spec.ts` re-runs it on
  a populated database (including a same-game parlay placed over HTTP) and
  asserts every row, index and trigger comes back identical.
  `tests/worker/migration-0005.spec.ts` now re-runs 0005 AND 0008 in order,
  because 0005 alone would put the pre-M11 `bet_legs` back — which is also the
  reminder that a rebuild migration is only ever composed forward. The trigger
  fires only for a DIFFERENT side market (`market <> NEW.market`): a BEFORE
  INSERT trigger runs before constraints are checked, so without that clause a
  repeated spread would be reported as a side-pick clash instead of by the
  UNIQUE, and `DUPLICATE_GAME_IN_PARLAY` covers both anyway.
- **`validate.ts`** — `LegSlot`, `LegRef`, `legSlot`, `legsConflict`,
  `sameGameConflict`: the one definition of the rule, run by the slip reducer,
  the slip preview and the server. `validatePlaceBet`'s duplicate-game check
  becomes a slot check that names `legs[i].market`. `errors.ts` gains
  `DB_MESSAGES.oneSidePickPerGame`; **no error code is added or changed** —
  `DUPLICATE_GAME_IN_PARLAY` keeps its name and its "one game, too many legs"
  meaning and now covers both 0008 backstops.
- **M12 (MLB, §23) — planned; a re-opening of `types.ts` like M5b's, for one
  league.** The plan PR adds to `constants.ts` ONLY
  values nothing reads yet (`TEASABLE_LEAGUES`, `SECONDARY_LEAGUES` and its type,
  `MLB_OFFICIAL_INNINGS`, `MLB_REGULATION_INNINGS`, `MLB_POSTPONED_CONFIRM_MS`) —
  the M9-plan precedent. **M12a** re-opens `types.ts` (`'mlb'` in `LEAGUES`) and
  `constants.ts` (`WEEK_ROLLOVER_ET_HOUR` narrowed to `WeeklyLeague`);
  `api-types.ts` widens by inference only (`League` gains a member, which on the
  wire is additive: `ConfigResponse.currentSeason` gains a key). **`errors.ts`
  does not change and no error code is added, removed or repurposed** —
  `GAME_NOT_BETTABLE` and `TEASER_INVALID` already say what M12 needs. M12a
  also writes **`migrations/0009_mlb_league.sql`** (§23.3 carries it verbatim),
  a children-first rebuild of `games`, `game_lines`, `bets`, `bet_legs`,
  `ledger` and `ingest_targets` to widen four league CHECKs — frozen from M12a's
  merge like every numbered migration. The plan PR ships no migration. M12a and
  M12b merge back-to-back on 2026-09-25 so MLB betting is live before the Wild
  Card; M12c (UI) follows — neither M12b nor M12c touches the four contract
  files.
- **`migrations/0010_parlay_25_legs.sql`** — parlays up to 25 legs, DraftKings'
  limit (was 10). `MAX_PARLAY_LEGS` goes 10 → 25 and a new `MAX_TEASER_LEGS`
  (10) keeps teasers at the card's width, since `TEASER_PAYOUTS` has no column
  past 10. `bets.leg_count`'s CHECK widens to `BETWEEN 1 AND 25` and `bets`
  gains `CHECK (bet_type <> 'teaser' OR leg_count <= 10)`, which the old column
  CHECK used to cover. Nothing else changed: at 25 legs placement is 27
  statements, an edit 29 and a settlement 27, all under `runBatch`'s 40, and the
  bet INSERT binds 41 parameters against D1's 100. The migration is a
  children-first rebuild of `ledger` → `bet_legs` → `bets` in 0005's pattern,
  with 0009's DDL verbatim except those two CHECKs
  (`tests/unit/migration-0010-ddl.spec.ts`), re-run lossless on a populated
  database by `tests/worker/migration-0010.spec.ts`. The 0005 / 0008 / 0009
  specs now compose forward through 0010. **No contract file changes shape**:
  `ConfigResponse.maxParlayLegs` just reports 25, and the browser reads
  `MAX_TEASER_LEGS` straight from `src/shared/constants.ts`: the slip reducer
  refuses an eleventh tap on a teaser with its own "full" notice
  (`teaserFullNotice`), and the preview's shared validator rejects a parlay of
  11+ legs switched to Teaser with "a teaser has 2-10 legs".
- **`migrations/0011_ledger_refill_buyout.sql`** — bust refills and badge
  buyouts (§4.5). `ledger.kind`'s CHECK gains `'deposit_refill'` and
  `'bust_buyout'`; nothing else changes. `ledger` is a LEAF, so this is 0008's
  one-table pattern (copy, drop, recreate, copy back, then indexes and the five
  triggers — `ledger_ai_apply` last, so the copy-back cannot double a balance)
  rather than 0010's children-first one. Textually 0010's `ledger` with one
  CHECK widened (`tests/unit/migration-0011-ddl.spec.ts`), re-run lossless on a
  populated database by `tests/worker/migration-0011.spec.ts`. Contract files:
  `LedgerKind` widens, `BankrollView` / `LeaderboardRow` gain `depositedCents`,
  `netCents`, `bustCount`, `AdminUserView` gains `balanceCents`, `bustCount`,
  `AdminRefillRequest` is new, and `NOT_BUSTED` / `NO_BUST_BADGE` (409) are
  ADDED to the error vocabulary — never repurposed.
- **`migrations/0014_bet_legs_teaser_middle.sql`** — teaser middles (§5.2d,
  2026-11-25). `UNIQUE (bet_id, game_id, market)` becomes
  `UNIQUE (bet_id, game_id, market, side)` and the new
  `bet_legs_bi_middle_teaser_only` trigger takes over what the old UNIQUE did
  for every bet that is not a teaser. `bet_legs` is a LEAF, so this is 0008's
  one-table pattern again — copy, drop, recreate from 0013's DDL (the last
  definer) with the one UNIQUE widened, copy back, indexes, both triggers, drop
  the temp — and `bets`, `ledger` and every balance are never touched.
  `tests/worker/migration-0014.spec.ts` re-runs it twice on a populated database
  (teaser middles included) and compares every row and every `sqlite_master`
  text; every spec that re-runs an older rebuild now composes forward through 0014. **Write cost**: the rebuild writes about 7 rows per `bet_legs` row
  (§24.9's measured per-row cost for this table), so it is small beside 0013 —
  count the legs first (docs/OPERATIONS.md) and keep it off a Saturday.
  `validate.ts` gains `isMiddlePair` and a `teaser` argument on `legsConflict`
  / `sameGameConflict`; `errors.ts` gains `DB_MESSAGES.middleTeaserOnly`. **No
  error code, route, constant or API field is added or changed**:
  `DUPLICATE_GAME_IN_PARLAY` now covers all three backstops.
- **`migrations/0015_read_budget_indexes.sql`** — the D1 read budget (§8.6b,
  2026-12-31). Three `CREATE INDEX` and nothing else: `idx_job_runs_running`
  (partial, `status = 'running'`), `idx_job_runs_started` and
  `idx_bet_legs_ungraded` (partial, `result IS NULL`). No rebuild, no row
  changes, no contract file touched. **A later rebuild of `bet_legs` must
  recreate `idx_bet_legs_ungraded`** — dropping the table drops it — which is
  why every spec that re-runs an older rebuild now composes forward through
  that one statement of 0015.
- **`migrations/0016_bet_legs_retired_at.sql`** — retired legs (§8.6b,
  2026-12-31). `ALTER TABLE bet_legs ADD COLUMN retired_at INTEGER` (epoch ms,
  NULL = live; no rebuild, no row rewritten, no backfill) and
  `idx_bet_legs_ungraded` dropped and recreated as `WHERE result IS NULL AND
retired_at IS NULL`. The column is a read-budget marker written only by the
  maintenance job's `retireDeadLegs`; no contract file is touched and no API
  field, grade or statistic reads it. **A later rebuild of `bet_legs` must
  carry `retired_at` across and recreate the index with that predicate**; the
  specs that re-run an older rebuild compose forward through all of 0016.
- **Alternate spreads** (§5.2e, 2026-11-29) — no migration. Contract files:
  `api-types.ts` gains the optional `PlaceBetLegRequest.altLineTenths` and the
  optional `LineChangedDetails.legs[i].book`, and nothing else; `types.ts`, `errors.ts` and `constants.ts` are untouched (the
  model and its three constants live in the new `src/shared/alt-lines.ts`).
  `validate.ts` gains the field's validation; `bets.ts` gains `altQuotePrice`
  inside `resolveLegSnapshots` and one refusal in `applyTease`. No error code,
  route or config field is added.

## 17. Risks and mitigations

| #   | Risk                                                                                                            | Likelihood    | Impact                                                                                                                                                                | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | --------------------------------------------------------------------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | CPU limit exceeded on a large slate (an 86-game CFB Saturday; from M13c a 155-game college basketball Saturday) | **Medium**    | **Before M13a: one killed slate freezes EVERY league** (the poison target, §24.3). After M13a: that slate is parked and alerted, and every other league keeps flowing | **Superseded premise**: "10 ms blown = ingest fails" was wrong both ways. S1 MEASURED 30–34 ms on refresh runs that finished `ok` (§18), so the cliff is not at 10 ms and its location is UNKNOWN (two passing runs do not prove every such run passes). Mitigation is to make a kill survivable and visible rather than to stay under an unknown line: M13a's stamp + park + probation guard (§24.4), `/api/health/ingest` + an external monitor (§24.5) and GitHub-issue alerts (§24.6b), and M13b's weight budget, under which a big slate always runs alone (§24.7). **Ladder, if a slate keeps parking**: (1) in-memory compare-skip, i.e. read the slate's current rows and bind statements only for changed games (the SQL guards stay, so this is an optimisation, not a read-then-write guard); (2) **flip the pre-sized per-conference switch for `ncaab`** (§24.8): exit criterion is a parked D-I target or an `exceededCpu` outcome, each conference is then refreshed every ~4 ticks (~12 min) instead of every tick, ESPN requests rise to ~1,750 on a big Saturday and reschedule rows by ~5,600; (3) drop `display_clock` from the compare tuple; (4) Workers Paid, which needs Alex's sign-off (§19 Q1). |
| R2  | ESPN changes the payload shape or rate-limits us                                                                | Medium        | Stale lines/scores                                                                                                                                                    | Total parser, warnings surfaced, backoff, existing rows never corrupted. Provider adapter means a swap to The Odds API is a new file, not a rewrite.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| R3  | D1 "queries per invocation" is really 50 and a batch counts per-statement                                       | Medium        | Settlement throws mid-run                                                                                                                                             | Chunk at 20 bets; the job is safely resumable so a throw just defers work 15 min. Spike S2 confirms before raising.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| R4  | ESPN never posts a line for a CFB game users want to bet                                                        | High (normal) | UX confusion                                                                                                                                                          | `lines: null` is a first-class rendered state ("line not posted"), not an error.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| R5  | A friend finds a way to bet after kickoff                                                                       | Low           | Game integrity                                                                                                                                                        | The guard is a DB-level `WHERE` inside the insert batch, plus a 60 s buffer, plus `status='scheduled'`. Tested.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| R6  | Client-side KDF feels slow / breaks on an old phone                                                             | Low           | Login friction                                                                                                                                                        | 210k iterations ≈ 300 ms on a modern phone; `CLIENT_KDF.iterations` is a versioned constant and §10.4 describes the migration path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| R7  | Free-tier D1 **write** budget exceeded on a big Saturday                                                        | **Medium**    | **D1 returns errors for the rest of the UTC day — this blocks BET PLACEMENT and SETTLEMENT, not just the board.** Hard-enforced since 2026-09-01.                     | Naive design measured ≈ **48,500 rows/day** on a CFB Saturday (49% of cap, with Sunday still to come). Levers are **v1 requirements**, not future work (§8.5): L1 compare-and-skip, **L1b the A/B split** — without which L1 buys NOTHING for a live game, because `display_clock` moves every refresh (measured: 33,196 rows for 86 games × 96 refreshes even WITH L1) — L2 no line writes for non-scheduled games (0 of 84 started games carry odds), L3 touch intervals. **Measured** after the split: **2,979 rows** for that Saturday's ingest, ≈ 5,100/day all in (5% of cap). `job_runs.stats.rowsWritten` is recorded per run, `GET /api/admin/jobs` surfaces a rolling-24h `dayRowsWritten`, and `ingest.spec.ts` asserts < 5,000 rows for 96 refreshes of the sample Saturday with the clock moving every time. Next knob if tight: drop `display_clock` from the compare tuple (~1,200 rows).                                                                                                                                                                                                                                                                                                                   |
| R11 | A money or price value silently becomes a float in D1                                                           | Low (now)     | Unauditable cents; violates the project's first rule                                                                                                                  | SQLite `INTEGER` coerces >i64 to `REAL` (verified) and `bind()` truncates past 2^53. Mitigated structurally: **no rational is persisted** (§5.2), every money column is `CHECK`-bounded to `MAX_PAYOUT_CENTS`, leg prices are `CHECK abs(...) BETWEEN 100 AND 100000`, and eslint bans `Math.round/floor/ceil/trunc` and `parseFloat` in `src/shared` and `src/worker`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| R12 | Settlement queue starved by undecidable bets                                                                    | Low           | Nothing settles at all                                                                                                                                                | `bets.settle_attempts` + `ORDER BY settle_attempts ASC` + `MAX_SETTLE_ATTEMPTS` (§7.1). Columns added before the schema freeze.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| R13 | An `INSERT OR IGNORE` into `ledger` silently breaks `SUM(ledger) = balance`                                     | Low           | Unrepairable drift in an append-only table                                                                                                                            | the two `ledger_bi_*` `BEFORE INSERT` triggers — `RAISE(ABORT)` is not suppressible by `OR IGNORE` (verified both ways), and they raise distinct messages so an orphan-bankroll bug is not misreported to the user as insufficient funds. Plus a CLAUDE.md house rule and four named tests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| R8  | Someone deletes/rewrites `migrations/0001_init.sql` after deploy                                                | Low           | Divergent prod schema                                                                                                                                                 | Frozen-after-M1 rule (§16) + `wrangler d1 migrations` tracking table.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| R9  | ESPN rate limits / blocks the Worker IP range                                                                   | Low           | Total ingest outage                                                                                                                                                   | Backoff + admin visibility; manual `refresh` trigger; documented fallback to The Odds API free tier (500 req/mo is enough at our cadence).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| R10 | Bet slip localStorage holds a stale line and the user is surprised                                              | Medium        | Trust                                                                                                                                                                 | `expected` + `409 LINE_CHANGED` + explicit "accept line change" confirm (§11.4).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

---

## 18. Spikes

Status at a glance: **S1 MEASURED** (2026-11-07: 30–34 ms CPU on refresh runs
that finished `ok`, §24.3), **S2 UNMEASURED** (no longer blocked — the Worker is
deployed; nobody has read the number yet), **S7 / S8 OPEN** (basketball, §24.18),
**S3 RESOLVED**, **S4(a)/(b) RESOLVED**, **S4(c) OPEN until January**,
**S5 RESOLVED** (2026-09-16: `GET /v4/sports` returns the credit headers with
`x-requests-last: 0`, so the budget probe is free — §21.5, §21.12).

**How to measure S1 and S2, now that there is a deployed Worker.** Both answers
come off `wrangler tail`, which prints one JSON log line per invocation carrying
a **`cpuTime`** field (milliseconds) alongside `outcome` and any exception:

```bash
npx wrangler tail --format json                 # leave running in one terminal
# in another, as an admin, force one ingest:
curl -X POST -b "$COOKIE" -H 'x-csrf: 1' https://spicybetting.wardcrazy01894.workers.dev/api/admin/jobs/refresh
# then read `cpuTime` off the tailed line for that invocation (S1).
```

Do it on a Saturday ET date target (the 86-game CFB slate is the worst case) and
take a handful of runs for a p95 rather than one sample. `GET /api/admin/jobs`
gives the matching `stats.rowsWritten` for the same run, so CPU and rows are read
together. For **S2**, the same tail shows whether a `batch()` of 60 statements
returns an error — the probe below — and `outcome` says whether the invocation
was killed for exceeding limits rather than failing in application code.

**S1 — CPU cost of ingesting a full CFB Saturday (RE-SCOPED). MEASURED 2026-11-07.**
_RESULT_: `wrangler tail --format json` on Saturday 2026-11-07 with CFB games
live: refresh cron 18:00 ET **30 ms** CPU (wall 2.8 s) and 18:15 ET **34 ms**
(wall 3.1 s), both `outcome: ok`; settle 18:05 ET 8 ms; API GETs 1–10 ms.
Cloudflare documents 10 ms per cron invocation on Free and reports `exceededCpu`
over it, so enforcement has leeway of UNKNOWN size. Local parse-only: CFB
Saturday sample (86 events, 1.3 MB) `JSON.parse` 1.96 ms + `parseScoreboard`
0.15 ms; CBB Saturday (155 events, 2.8 MB) 4.16 + 0.14 ms; CBB opener (61
events, 1.0 MB) 1.56 + 0.15 ms. Parsing is a small share of the 30 ms; the
split of the rest (statement building, marshalling, batches) is unmeasured.
_Decision_: neither "ship as is" nor a fallback rung. The cliff is unknown, so
M13 makes a kill survivable (§24.4), visible (§24.5, §24.6b) and isolated
(§24.7's weight budget), with §17 R1's ladder pre-sized behind it. The
basketball follow-up is S7 (§24.18). The original framing follows, kept for the
record.
_Background_: an earlier version of this spike assumed `JSON.parse` was the risk.
It is not. Measured locally, `JSON.parse` of the committed 1.3 MB CFB week file is
**~2.0 ms** (20-run mean), and per-ET-date splitting barely helps anyway because
the Saturday is 93% of the week (80 of 86 events).
_Question_: does `map to rows + build ~172 bound statements + batch()` for one
86-game CFB ET date fit inside the 10 ms free-tier CPU limit? (The second half of
this spike — "does the compare-and-skip upsert actually reduce `rows_written` as
modelled in §8.6?" — IS NOW ANSWERED, in the wrong direction and then fixed: L1
alone reduced nothing for a live game, and the A/B split of §8.5 took the measured
Saturday from 33,196 rows to 2,979. `tests/worker/ingest.spec.ts` carries the
numbers. What remains is CPU.)
_Note_: the A/B split is what makes it ~172 statements rather than ~86 — two per
game plus one per line. That trade is deliberate: rows written are hard-enforced,
statements per invocation are the open question of S2.
_Method_: `POST /api/admin/jobs/refresh` against the deployed Worker on a real
Saturday date; read the `cpuTime` field off that invocation's `wrangler tail`
line (see the recipe above) and cross-check the dashboard. Also instrument
`performance.now()` around map/bind separately from parse in a pool-workers test.
_Exit criterion (met, see RESULT)_: a p95 CPU number for the worst target, plus a decision between (a) ship as is,
(b) `REFRESH_TARGETS_PER_RUN=1`, (c) drop `display_clock` from the comparison
tuple (§8.6), (d) split the mapping across two invocations via an internal
self-`fetch`, (e) escalate to Alex re: Workers Paid.
**Blocked raising `REFRESH_TARGETS_PER_RUN` above 2** (no longer: since M13b the var is a count cap of 5 under a weight budget, §24.7).

**S2 — D1 statement accounting per invocation. UNMEASURED.**
_Question_: does a `db.batch([...n])` count as 1 or n against the free-plan
subrequest/query budget, and is the binding number 50 or 1000? The D1 limits page
says 50; the 2026-02-11 changelog says Cloudflare-service subrequests are 1000 on
free. They cannot both be right.
_Method_: a pool-workers test plus one deployed probe that runs a batch of 60
statements and observes whether it errors; cross-check `wrangler tail`.
_Exit criterion_: a documented number in `CLAUDE.md` and a justified
`SETTLE_CHUNK`. **Blocks raising `SETTLE_CHUNK` above 20.**
_Raised urgency after M4_: `db.ts` says "budget ≤ 40 statements per invocation",
and ingestion now issues ~172 in one — chunked into ~5 `batch()` calls of 40. If
the answer is "50 QUERIES per invocation, and a batch of n counts as n", ingest is
already over and the remedy is R1's "split the mapping across two invocations"
rung, not a smaller chunk. `MAX_BATCH_STATEMENTS` is the size of ONE batch, not a
per-invocation total, and db.ts now says so.

**S3 — `@cloudflare/vitest-plugin` (then `vitest-pool-workers`) + D1 migrations ergonomics. RESOLVED.**
`readD1Migrations('./migrations')` + `applyD1Migrations` in
`tests/worker/setup.ts` applies `0001_init.sql` in full — all seven triggers and
every `CHECK` — and `tests/worker/schema.spec.ts` exercises them directly,
including the `INSERT OR IGNORE` overdraft abort. The `better-sqlite3` fallback
was not needed. The secondary question is answered too: the pool tolerates
`assets.directory` pointing at a `dist/client` that `npm run pretest` creates, so
`wrangler.configPath` stayed. (Pool 0.22 on vitest 4 exposes itself as the
`cloudflareTest` Vite plugin rather than `defineWorkersProject`; same options,
new location. The package was renamed `@cloudflare/vitest-plugin` and the repo
followed on 2026-10-12 — same plugin, same `cloudflare:test` module.) Original
framing, kept for the record:
_Question_: does `applyD1Migrations` from `cloudflare:test` apply
`migrations/0001_init.sql` — **including the four `ledger` triggers and every
`CHECK`** — cleanly per test, and is per-test isolation fast enough? Secondary:
does pool-workers tolerate `wrangler.jsonc` pointing `assets.directory` at a
`dist/client` that may not exist? (`npm run pretest` creates it; if the pool still
objects, drop `wrangler.configPath` and configure miniflare explicitly with
`d1Databases: ['DB']`.)
_Method_: write `tests/worker/setup.ts` in M1 and run it, including an assertion
that `INSERT OR IGNORE` of an overdrafting ledger row aborts (§4.2).
_Exit criterion_: green integration test, or a decision to fall back to a
`better-sqlite3` shim — explicitly the worse option, since it would not test D1's
batch semantics and the money invariants live in DDL.

**S4 — ESPN `dates=` bucket timezone. (a) and (b) RESOLVED — VERIFIED
2026-09-13. (c) open until January.**

_(a) Is `dates=YYYYMMDD` a US Eastern calendar day? (b) Does the NFL scoreboard
accept `dates=` with no `seasontype`?_ — **Both yes, measured against live ESPN:**

```
nfl/scoreboard?dates=20260913  -> 13 games, incl. SNF DAL@NYG  2026-09-14T00:20Z
nfl/scoreboard?dates=20260914  -> exactly 1 game, MNF DEN@KC   2026-09-15T00:15Z
nfl/scoreboard?dates=20260915  -> 0 games
```

Sunday night → Sunday's key; Monday night → Monday's key; no `seasontype`
required and nothing filtered out. That is precisely `etDateKey()`'s behaviour, so
the §8.2 design now rests on a measurement rather than an inference from the
committed samples. M2c still lands a unit test pinning `etDateKey` to these cases.

_(c) Do date targets reach the postseason (NFL Wild Card; CFB bowls under
`groups=80`)?_ — **STILL AN ASSUMPTION.** Cannot be probed until January 2027.
_Exit criterion_: on the first January date target, confirm postseason games come
back. _If they do not_, the remedy is additive and does not change the key scheme:
the planner emits a second target per date carrying `seasontype=3`. Flagged in the
M8 runbook so it is checked before the first bowl weekend rather than discovered
by a friend who cannot find a game to bet.

---

## 19. Decisions (answered 2026-09-14)

These were the ten open questions the plan carried. All are now ANSWERED, and
each is stated with the decision first so nothing below reads as still open.
Where an answer reversed an earlier default, the reversal is called out.

1. **Workers Paid ($5/mo) is a LAST RESORT.** Free tier first: exhaust all four
   free rungs of R1's fallback ladder — the last being a CPU-splitting internal
   self-`fetch` — before escalating. The 10 ms free CPU limit is what forces the
   split-KDF design (§10.1) and the plan is built around it; nothing in v1
   assumes paid capacity.
2. **The leaderboard ranks by EQUITY** (`balanceCents + pendingStakeCents`), then
   ROI, then username. **REVERSES the original choice of realized balance.** "If
   I have $2,000 but $1,500 is tied up in a bet, that should be ahead of someone
   with $600." A stake in flight neither helps nor hurts your position until it
   settles. Full reasoning, including why the old "equity lets you lead on money
   in flight" objection does not hold, is in §11.5. **SUPERSEDED 2026-10-05 by
   NET PROFIT** (`equityCents − depositedCents`, §4.5): identical ordering until
   somebody is refilled, and the one that stays honest after. The reasoning
   above is kept because it is why net is built on equity and not on balance.
3. **No per-league bankrolls — ONE account balance.** Opened at signup, never
   rolled over, shared across NFL and CFB. `league` is therefore a property of
   the LEG, cross-league parlays and teasers are legal, and a bet spanning both
   is labelled `'mixed'`. §4.4, §11.4. **This reaches the UI as ONE cross-league
   bet slip** — "tease Michigan and the Steelers together" — with the league tabs
   moving only the board. §12.2. (M5b.)
4. **A push is a refund.** A pushed straight bet is refunded as if it never
   happened and is excluded from record and ROI on both sides of the fraction; a
   parlay or teaser drops the pushed leg and is re-priced from the survivors;
   all-push is refunded at even money. §7.3.
5. **There are NO SEASONS in the product.** Removed from every public filter —
   `GET /api/bankroll`, `GET /api/bets`, `GET /api/leaderboard` — and from the
   UI, which filters by league only (All / NFL / NCAAF). `bets.season` and
   `games.season` survive INTERNALLY for ingestion (§8.2) and the board's `week`
   default, and are not exposed. Balances never reset, so a per-season slice of
   one would describe a boundary that does not exist. This also settles what used
   to be a question about CFB bowls and NFL playoffs: ESPN labels a January bowl
   with the PREVIOUS season year and so do we, but since nothing hangs off that
   label any more it is bookkeeping rather than a money decision. Ingest targets
   are still keyed by ET **date** rather than by week, which is what makes the
   postseason reachable at all (§8.2).
6. **One shared invite code** for the whole friend group. Not single-use codes.
7. **All-in is allowed.** No cap on a single bet's stake beyond the balance
   itself — which already excludes money riding on open bets — and
   `MAX_PAYOUT_CENTS`, which limits the PAYOUT rather than the stake. The slip's
   MAX chip is the full available balance and nothing may cap it lower.
8. **Keep `docs/samples/*.json` committed** (~4.5 MB since M9a: the two ESPN
   week samples, the two Odds API samples, and the two merged same-date ESPN
   captures that turn §21.7's match counts into CI). Trimming them would make
   the fast node project marginally faster at the cost of the "parses the real
   thing" guarantee. The `worker` project already uses small synthesised slates,
   so the big files only cost the project that can afford them.
9. **`MAX_PAYOUT_CENTS = $1,000,000` stands.** It exists mainly so money columns
   provably cannot overflow into floats (§5.2b) and is unreachable at realistic
   prices — a 10-leg −110 parlay at a $1,000 stake returns ~$643k, and the worst
   teaser on the card returns $26k (§5.8).
10. **Keep `display_clock` live.** It is still the single biggest remaining D1
    write stream (§8.6), but the M4 A/B split took a measured CFB Saturday from
    **33,196** rows to **2,979** (5% of the daily cap, all streams in), and a
    clock change now costs 1 row rather than 4. Dropping it from the compare
    tuple would save roughly 1,200 rows a Saturday — worth revisiting only if
    `GET /api/admin/jobs`'s `dayRowsWritten` starts approaching 50,000.

---

## 20. Out of scope for v1 (future work)

Player props · live/in-play betting · round robins · futures ·
multi-book line shopping (the schema is ready: `game_lines` is keyed by provider) ·
line-movement history (`line_history` table) · email/push notifications ·
password reset UI (admin script only) · private leagues/groups (one global friend
group) · other sports (NHL, college baseball, women's basketball, the WNBA) · custom domain · social feed / bet comments ·
CSV export · mobile app · half-point buy · cash-out · pruning of old `games` rows ·
side pots (`bankrolls.kind = 'custom'` — the schema is ready, nothing writes one) ·
DK-style "Super"/"Monster" specialty teasers (10/13 points, ties LOSE — a
materially different rule set, §5.8).

**Moved OUT of this list by M13 (planned, §24): men's college basketball and the
NBA.** Every D-I game and every NBA game, with straights, parlays, same-game and
cross-sport parlays, and boards of today + 2 and today + 1 ET dates. No
basketball teasers and no secondary odds, both by decision rather than omission
(§24.1).

**Moved OUT of this list by M12 (planned, §23): MLB.** Straights, parlays,
same-game and cross-sport parlays on the run line, total and moneyline, a
today-only board, and a settlement rule for shortened and postponed games — but
no MLB teasers and no secondary odds for MLB, both by decision rather than
omission (§23.1).

**Moved OUT of this list by M5b, and shipped:** teasers (6 / 6.5 / 7 point, 2-10
legs, spread and total, §5.8) and mixed-league parlays (§19 Q3 answered "one
account balance", which is what made a cross-league leg legal). "Season archives"
is gone from the list too — not because it shipped, but because §19 Q5 removed
the concept of a season from the product entirely.

---

## 21. Secondary odds provider (The Odds API)

Numbered **21** rather than 20 because §20 ("Out of scope for v1") already
exists and renumbering a chapter every cross-reference points at is a worse
trade than a section that is not the last one in the file.

### 21.1 Goal, and what is deliberately not in it

**Goal.** Fill any market — spread, total, moneyline — that the primary feed
(DraftKings via ESPN) is missing, for NFL games and for CFB games with a top-25
team, on The Odds API's FREE 500-credit/month tier, with a guard that makes
exhausting the quota impossible.

The measurement §8.3 built to answer "is a second provider worth it" answered
yes: on 2026-09-16 ESPN reported the Texas Tech–Houston total and moneyline as
`OFF` while the API carried both from nine books **including DraftKings** (total
53.5, −105/−115). So the common case is not "a worse book's number" — it is
DraftKings' own quote arriving through a different pipe.

**Settled, not up for re-litigation:**

1. The primary stays DraftKings-via-ESPN. The secondary fills only what the
   primary lacks, PER MARKET. A whole market — the line AND both prices — comes
   from ONE bookmaker; never a line from one book and a price from another.
   Bookmaker preference: `draftkings, fanduel, betmgm, betrivers, bovada`
   (`ODDS_API_BOOKMAKERS`). When the primary market reappears it takes the board
   back on the next refresh, with no extra machinery: see §21.4.
2. Eligible for a fill attempt: `status = 'scheduled'`, kickoff in the future and
   inside the **board window** (§22 — the same one the board and the planner
   use), league is `nfl`, OR league is `ncaaf` and `home_rank` or `away_rank` is
   1–25; AND the effective line is missing a market **by §21.2's rule**, which is
   not the same as "any market is null": a missing moneyline past a 30-point
   spread is normal, not a gap.
3. It rides the existing `refresh` cron. No fourth trigger. At most ONE odds call
   per league per run, plus at most one FREE credit probe, so at most 4 external
   subrequests against a limit of 50.
4. The feature is OFF when `ODDS_API_KEY` is absent, exactly like `GITHUB_TOKEN`
   (§11.7): `readConfig` returns `oddsApi: null`, the sweep is never attempted,
   and `job_runs.stats.secondary.enabled` is `false`.

**Out of scope, stated so it is not re-proposed:** the paid tier; a fourth cron;
a dedicated admin sweep endpoint (the three existing refresh paths cover it,
§21.2); filling UNRANKED CFB games; player props; showing more than one book's
price for a market; any change to `settle.ts` (grading reads the `bet_legs`
snapshot and nothing else — CLAUDE.md rule 7); any edit to migrations 0001–0006.

### 21.2 Where the sweep runs, and what counts as a gap

There are three ways a refresh happens and **all three fill**, because an
operator who presses a Refresh button and gets a board that is still missing a
total has been told nothing useful.

| Path                                      | Entry point                                                      | Secondary behaviour                                    |
| ----------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------ |
| cron `*/3 * * * *`                        | `scheduled()` → `runJob('refresh','cron')` → `runRefresh`        | normal decision (§21.5)                                |
| admin `POST /api/admin/jobs/refresh`      | `runJob('refresh','admin')` → `runRefresh`                       | normal decision                                        |
| admin `POST /api/admin/games/:id/refresh` | `bumpTargetForGame` → `runJob('refresh','admin')` → `runRefresh` | `force` for THAT game: skips `SECONDARY_RETRY_MS` only |

The third path already re-ingests through the ordinary refresh job — it makes the
game's ET-date target the most due thing and then takes the **same `refresh`
lease** (`routes/admin.ts`, §9.3). That is load-bearing here: every sweep, from
every path, runs inside one lease, so the credit claim is already serialised and
two operators hammering Refresh cannot both sweep. The conditional `UPDATE` in
§21.5 is the belt to that braces, not a substitute for it.

**ONE implementation**, in `src/worker/secondary.ts` — not in `ingest.ts`, whose
`LINE_UPSERT_SQL` M9c must not touch (§21.3). `runRefresh` gains exactly one call
and one stats field:

```ts
runSecondary(env, now, { force: string | null }): Promise<SecondaryStats>
  // loops SECONDARY_LEAGUES (nfl, ncaaf — never mlb, §23.10), at most one call
  // each, folds secondary_budget into the stats

sweepSecondary(env, league, now, { force }): Promise<SecondarySweep>
  // ALWAYS a value, never null: a refusal is `{ skipped: 'throttled', … }`
```

`sweepSecondary` returning `SecondarySweep | null` was a round-1 mistake and is
corrected here: `null` and "skipped, and here is why" are different facts, and
the stats contract (§21.8) needs the second one. There is no `skipped: 'disabled'`
either — when `ODDS_API_KEY` is unset, `SecondaryStats.enabled` is `false` and
`sweeps` is empty, so nobody has to learn that a disabled feature emits one row
per league saying so.

`runRefresh` calls it once, AFTER the ESPN targets have been ingested (so the
decision sees the board the primary just wrote, and a gap the primary closed this
run costs no credits), and passes `force` through from the route. The route
returns the sweep stats in the SAME shape as a cron run's, inside the
`JobRunResponse` it already returns — no new route, no second stats vocabulary.

`force` waives the 4-hour retry backoff and **nothing else**. It does not waive
the credit reserve, the per-league sweep interval, the failure cooldown, or the
one-call-per-league-per-run rule. That is a decision, not an oversight: if the
league was swept 40 minutes ago, the fill on the board IS the freshest thing the
API has, and spending three credits to re-learn it is the behaviour the reserve
exists to prevent. When a claim is refused the reason travels back in the stats
(`skipped: 'throttled' | 'budget' | 'cooldown'`), so the operator sees why rather
than seeing nothing happen.

#### Eligibility, and the moneyline rule

A game is a CANDIDATE when all of:

- `status = 'scheduled'` and `kickoff_at > now`;
- `kickoff_at <= boardWindowEnd(league, now)` — **the same window the board and
  the planner use** (§22). Not a separate horizon constant: a second definition
  of "how far ahead the app looks" is a second thing to keep in sync, and the
  sweep must never pay for events no candidate could match;
- league is `nfl`, OR league is `ncaaf` and `home_rank` or `away_rank` is 1–25.
  **MLB is never a candidate** (§23.10): it is not in `SECONDARY_LEAGUES`, the
  loop never reaches it, and from M12a the sweep's functions are typed on
  `SecondaryLeague` so passing `'mlb'` does not compile. It appears in no
  `sweeps[]` entry, by the same reasoning as "no `skipped: 'disabled'`" above.

A candidate is GAPPED when `missingMarkets()` (src/shared/lines.ts) says so:

| Market missing from the effective line | Counts as a gap?                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------- |
| spread                                 | always                                                                          |
| total                                  | always                                                                          |
| moneyline                              | only when `abs(spread.homeTenths) < MONEYLINE_NOT_OFFERED_SPREAD_TENTHS` (30.0) |
| moneyline, and there is no spread      | always — with nothing to judge by, assume it is fillable                        |

**The moneyline rule is measured, not guessed.** In
`docs/samples/odds-api-ncaaf.json` (75 events, nine books) fifteen events carry
no moneyline at the five preferred books — and no moneyline at ANY of the nine
either. Every one of them has `|spread| >= 33.5`. The largest spread that DOES
carry a DraftKings moneyline is 35.5, and the largest below the fifteen is 30.5,
so 30.0 sits in a real gap in the data rather than on a cliff edge. The NFL
sample has no moneyline-less event at all.

Without the rule those fifteen games are permanently unfillable AND permanently
gapped: each re-triggers a three-credit sweep every `SECONDARY_RETRY_MS`,
forever. Simulated over a 30-day month (§21.5), four of them cost **471 credits**
of a 500-credit tier and move the reserve block from "never" to **day 19** —
which does not break anything, but does spend the month on games no book prices
and starve the fills that work. With the rule they are not gaps, and the typical
month costs 318 credits with the reserve never blocking.

This is the SWEEP's predicate and deliberately not the COVERAGE measurement in
`ingest.ts` (§8.3), which keeps counting every absent market including those
fifteen. One describes the feed; the other spends money. A single predicate doing
both would have to pick, and picking would silently change the §8.3 series that
justified this whole chapter.

### 21.3 Data model — `migrations/0007_secondary_odds.sql`

**THIS SECTION IS THE FILE.** The plan PR ships NO schema (§15): the block below
is the complete text `M9b` writes to `migrations/0007_secondary_odds.sql`, and
`0007` is frozen from the moment M9b merges, like every numbered migration before
it (CLAUDE.md rule 9, §16.1). Nothing existing is rewritten — three metadata-only
`ADD COLUMN`s and one new table — so it is safe on the populated remote D1 and
the apply/deploy order is harmless in either direction: the old Worker neither
reads nor writes any of it.

```sql
-- ---------------------------------------------------------------------------
-- 1. Per-market bookmaker on a line row.
--
-- The secondary writes ONE row per game with provider = 'odds-api'
-- (LINE_PROVIDER_SECONDARY). A whole market always comes from ONE book — never a
-- line from one book and a price from another — but the three markets of a
-- single game may come from three different books, and `bet_legs.provider` has
-- to be able to say which. Hence one TEXT column per market rather than one per
-- row. NULL on the primary's row, always: ESPN carries exactly one book and
-- `game_lines.provider` already names it. NULL on a secondary row means "that
-- market is not filled", which is what the price columns say too.
-- ---------------------------------------------------------------------------
ALTER TABLE game_lines ADD COLUMN spread_book TEXT NULL;
ALTER TABLE game_lines ADD COLUMN total_book  TEXT NULL;
ALTER TABLE game_lines ADD COLUMN ml_book     TEXT NULL;

-- ---------------------------------------------------------------------------
-- 2. When the secondary last TRIED, and failed, to fill this game.
--
-- Stamped ONLY for a game that still lacks a market AFTER a sweep has written
-- its rows, so the write cost is one row per genuinely unfillable game per
-- sweep rather than one per eligible game. Deliberately NOT INDEXED: the
-- candidate scan is already bounded by (league, kickoff_at) via
-- `idx_games_board`, and an index here would double the cost of every stamp for
-- a predicate that is never selective on its own.
-- ---------------------------------------------------------------------------
ALTER TABLE games ADD COLUMN secondary_tried_at INTEGER NULL;

-- ---------------------------------------------------------------------------
-- 3. The credit budget. EXACTLY ONE ROW, enforced by CHECK (id = 1).
--
-- The free tier is 500 credits per calendar month and every response carries
-- `x-requests-remaining`. That header is the authority; this row is the durable
-- memory of the last reading plus the rate limiters that stop a bug or an
-- outage spending the month in an afternoon.
--
-- NO READ-THEN-WRITE (CLAUDE.md rule 5). A sweep CLAIMS its credits with a
-- conditional UPDATE whose WHERE carries every guard — reserve, per-league
-- interval, cooldown — and `meta.changes = 1` is the permission to make the
-- call. Pessimistic on purpose: a request that times out has already been
-- debited, so an outage cannot overdraw us.
--
-- Concurrency: every sweep runs inside the `refresh` job lease (cron, admin
-- "Run refresh", and the per-game admin Refresh all take it), so the claim is
-- already serialised. The conditional UPDATE is the belt to that braces.
--
-- Per-league columns rather than a row per league because the balance is GLOBAL
-- and must be claimed atomically with the per-league cadence check, in ONE
-- statement. There are exactly two leagues (`LEAGUES`).
-- ---------------------------------------------------------------------------
CREATE TABLE secondary_budget (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  -- Last value of `x-requests-remaining`, decremented pessimistically before
  -- each request and overwritten by the header after each 2xx.
  remaining_credits    INTEGER NOT NULL CHECK (remaining_credits >= 0),
  -- When `remaining_credits` last came from a real response header. 0 = never.
  -- ALSO the throttle for the POST-FAILURE probe, which is exempt from
  -- `last_attempt_at` and from `cooldown_until` (§21.5): the failed request it
  -- follows has already been made, and the probe costs nothing.
  checked_at           INTEGER NOT NULL DEFAULT 0,
  -- When any CREDIT-SPENDING request was last claimed, either league. This is
  -- what throttles the daily reset probe to one per 24 h globally.
  last_attempt_at      INTEGER NOT NULL DEFAULT 0,
  -- Per-league sweep cadence floor (SECONDARY_MIN_SWEEP_INTERVAL_MS).
  nfl_last_sweep_at    INTEGER NOT NULL DEFAULT 0,
  ncaaf_last_sweep_at  INTEGER NOT NULL DEFAULT 0,
  -- Set on 429 and on any transport failure; no SWEEP claim succeeds before it.
  cooldown_until       INTEGER NOT NULL DEFAULT 0,
  -- How many failures in a row. The cooldown DOUBLES with it, from
  -- ODDS_API_COOLDOWN_MS up to ODDS_API_COOLDOWN_MAX_MS, so a provider that is
  -- down for a day costs ~18 credits to notice instead of 144. Cleared to 0 by
  -- a successful SWEEP or by the daily RESET probe — never by the post-failure
  -- probe, which fires right after a failure and would otherwise reset the
  -- counter every time and stop the cooldown ever doubling.
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  -- 'ok' | 'unauthorized' | 'rate_limited' | 'error'. Rendered by the admin view.
  last_status          TEXT,
  last_error           TEXT,
  updated_at           INTEGER NOT NULL DEFAULT 0
);

-- Seeded with the free tier's nominal allowance and `checked_at = 0`, i.e. "we
-- have never asked". The first response replaces it with the truth. Seeding 500
-- rather than 0 is what lets the very first sweep happen at all; seeding it too
-- HIGH is harmless because the reserve is checked against the header value from
-- the first response onwards, and the FREE probe re-reads it daily even if no
-- sweep ever runs.
--
-- THE 500 IS `ODDS_API_MONTHLY_CREDITS` (src/shared/constants.ts), literal here
-- because SQL cannot import it — which is exactly why that constant is in §3.1's
-- constants-of-record table and `tests/unit/docs.spec.ts` asserts it. It is a
-- SEED, not a policy: migrations never replay, so changing the constant does not
-- re-seed this row and does not need to; by then the row holds a real header
-- value. If the tier ever changes, change the constant and let the next response
-- correct the row. Do not write an 0008 to re-seed it.
INSERT INTO secondary_budget (id, remaining_credits) VALUES (1, 500);
```

**ONE secondary row per game, `provider = 'odds-api'`** — not one row per
bookmaker. The reasons, in order of how much they matter:

- It makes "two secondary rows for one game with different `seen_at`"
  **impossible by construction**: the primary key is `(game_id, provider)` and
  the provider is a constant. There is no tie-break to get wrong.
- A WITHDRAWAL becomes free. When a later sweep no longer has a total for the
  game, the next write simply sets `total_tenths = NULL`, bumps `seen_at`, and
  the market leaves the board. With a row per bookmaker we would have to SELECT
  the rows we wrote last time in order to know which ones to blank — an extra
  read per game and an orphan row the first time we got it wrong. (§8.3
  established the same rule for the primary: a withdrawal is a write.)
- Write budget. One row per MATCHED candidate per sweep — not only the gapped
  ones, because a game the secondary un-gapped must keep being re-confirmed or
  the re-sweep rule cannot keep its fill fresh — subject to compare-and-skip,
  instead of up to nine rows per game. The consequence is worth knowing: a game
  with a complete primary line also carries a secondary row, so when a primary
  market goes stale the board switches to the other book's number rather than
  showing no line. Writing all nine books for 75 CFB games would be ~675
  rows a sweep against a 100k/day cap that a Saturday already spends ~5,100 of
  (§8.6).

`games.secondary_tried_at` is stamped **only for a game that still lacks a market
after the sweep's writes**. A game the sweep filled is not stamped and does not
need to be: it is no longer missing a market on the effective line, so the retry
rule cannot select it. That turns the write cost from "one row per eligible game
per sweep" into "one row per genuinely unfillable game per sweep" — on a normal
Saturday, a handful. The column is deliberately NOT indexed: the candidate scan
is already bounded by `(league, kickoff_at)` via `idx_games_board`, and an index
would double the cost of every stamp for a predicate that is never selective on
its own.

#### The secondary's OWN upsert, and why it cannot reuse the primary's

`ingest.ts`'s `LINE_UPSERT_SQL` compares nine price/line columns and **no book
columns**. Reusing it — or copying "the same `WHERE` shape", which is what round 1
said — is a correctness bug, not a style one:

> DraftKings withdraws its total. FanDuel offers 53.5 at the identical
> −105 / −115. The nine-column compare tuple is UNCHANGED, the write is skipped,
> `total_book` stays `draftkings`, and every leg placed afterwards snapshots a
> book that is not quoting that number.

So M9c adds its own constants in `src/worker/secondary.ts` and **edits
`LINE_UPSERT_SQL` not at all**. Two statements, because the all-NULL case must
never INSERT:

**(S1) `SECONDARY_LINE_UPSERT_SQL`** — used when at least one of the three
markets is non-null. Same shape as the primary's, with `spread_book`,
`total_book` and `ml_book` added to the column list, the `SET` list and **both
halves of the compare tuple**:

```sql
INSERT INTO game_lines (
  game_id, provider, spread_home_tenths, spread_home_price, spread_away_tenths,
  spread_away_price, spread_book, total_tenths, total_over_price,
  total_under_price, total_book, ml_home_price, ml_away_price, ml_book,
  captured_at, seen_at
) VALUES (?, 'odds-api', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(game_id, provider) DO UPDATE SET
  … every column above …,
  captured_at = CASE WHEN <OLD12> IS NOT <NEW12> THEN excluded.captured_at
                     ELSE game_lines.captured_at END,
  seen_at = excluded.seen_at
WHERE <OLD12> IS NOT <NEW12>
   OR game_lines.seen_at < excluded.seen_at - <LINE_SEEN_TOUCH_MS>;
```

where `<OLD12>` / `<NEW12>` are the nine market columns **plus the three book
columns**. A book change alone is therefore a write — and, because the same
tuple is inside the `captured_at` CASE, it also advances `captured_at`. That is
correct and deliberate: FanDuel quoting 53.5 at −105/−115 is a DIFFERENT quote
from DraftKings quoting the same numbers, and `bet_legs.line_captured_at` must
say when the quote a leg snapshots was actually captured (§14.3), not when a
book we are no longer reading last moved.

**(S2) `SECONDARY_LINE_BLANK_SQL`** — used when all three markets are null. A
plain `UPDATE … WHERE game_id = ? AND provider = 'odds-api' AND <OLD12> IS NOT
<NEW12>`, which **cannot create a row**.

The split is the answer to a real failure: an INSERT of an all-null secondary row
would give a never-priced game (a ranked CFB matchup in early week, say, or one
whose match yielded no usable market) a fresh `game_lines` row with three null
markets. `mergeEffectiveLine` would then see rows that exist and no market — and
under the naive definition of `stale` the card would read "Line is stale — not
accepting bets right now" on a game that has never been priced at all. Two
guards, both stated so neither is "simplified" away later: **never INSERT an
all-null secondary row**, and `stale` means "some row offered a complete market
and every such row is stale" (§21.4).

### 21.4 The merge — `mergeEffectiveLine`, and why not a merged row

```ts
// src/shared/lines.ts — pure, platform-free, no D1, no DOM
mergeEffectiveLine(
  rows: readonly LineRowView[],   // EVERY game_lines row for one game
  kickoffAt: EpochMs,
  now: EpochMs,
): EffectiveLine | null           // null == the game has never been priced
```

Per market, independently:

1. drop rows that do not offer the market COMPLETE (a spread needs both tenths
   and both prices; a total needs the number and both prices; a moneyline needs
   both prices). A half-market is not a market.
2. drop rows that are stale at `now`:
   `now - seenAt > lineStaleAfterMs(kickoffAt, seenAt)`. Judged **per row**, so a
   fresh secondary fill survives next to a primary row that has gone stale.
3. of what is left, take the first by `LINE_PROVIDER_PRIORITY`
   (`['DraftKings', 'odds-api']`, unknown providers last), then `seenAt` DESC,
   then `provider` ASC. The priority match is NORMALISED (lowercase,
   alphanumerics only), because the string on a row is whatever the feed said
   the day it was written — ESPN served `Draft Kings` for a day (§8.3) — and a
   variant primary row must still outrank the secondary.

Step 3's primary-first ordering is the whole of "when the primary market
reappears it wins": no state, no timer, no cleanup of the secondary row.

**THREE CALL SITES, ONE FUNCTION** — and round 1 named two, which is how the
detail card would have ended up disagreeing with the slip it feeds:

| Caller                             | Must                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------- |
| `GET /api/games` (routes/games.ts) | select ALL rows per game; `LIMIT` moves into a games subquery (§21.10)                            |
| `GET /api/games/:id`               | `queryAll` + merge — **not** `queryOne`, which takes whichever row D1 returns first               |
| `resolveLegSnapshots` (bets.ts)    | select ALL rows per game; take provider, `line_captured_at` and staleness from the MARKET (§14.3) |

All three pass the request's single captured clock (`c.var.now`), never a fresh
`Date.now()`.

**Worked example.** Texas Tech (home) vs Houston, kickoff `K` 20 h away. Two
rows:

| provider     | spread                            | total                                        | moneyline                    | captured_at | seen_at    |
| ------------ | --------------------------------- | -------------------------------------------- | ---------------------------- | ----------- | ---------- |
| `DraftKings` | home `-35` −110 / away `+35` −110 | NULL (`OFF`)                                 | NULL (`OFF`)                 | now − 2 h   | now − 30 m |
| `odds-api`   | NULL                              | `535` o−105 / u−115, `total_book=draftkings` | −180/+150, `ml_book=fanduel` | now − 10 m  | now − 10 m |

`lineStaleAfterMs(K, seen_at)` is 3 h for both rows (each was seen inside 48 h of
kickoff), and both are fresh. Result:

```
spread    { homeTenths: -35, homePrice: -110, awayTenths: 35, awayPrice: -110,
            provider: 'DraftKings',        capturedAt: now-2h,  seenAt: now-30m }
total     { tenths: 535, overPrice: -105, underPrice: -115,
            provider: 'odds-api:draftkings', capturedAt: now-10m, seenAt: now-10m }
moneyline { homePrice: -180, awayPrice: 150,
            provider: 'odds-api:fanduel',  capturedAt: now-10m, seenAt: now-10m }
provider 'DraftKings'   capturedAt now-2h   seenAt now-30m   stale false
```

The headline `provider`/`capturedAt`/`seenAt` describe the highest-priority row
that contributed anything, so the card still reads "DraftKings"; the per-market
strings are the audit trail, and `bet_legs.provider` gets exactly the string the
board showed.

**`stale` means: some row offered a COMPLETE market, and every row that did is
stale at `now`.** The qualifier is not pedantry. `src/shared/espn.ts` writes an
ALL-NULL primary row when DraftKings pulls every market ("OFF"), and that row is
FRESH — today it renders `stale: false` with three null markets, i.e. "no line",
which is the truth and what `GameCard.tsx` shows. The looser definition ("rows
exist, no market survived") would flip that card to the stale banner and tell the
operator ingestion is broken when it is working perfectly. A card with one
surviving market renders that one button and no banner, as before.

One consequence to know before it looks like a bug: once M9c writes secondary
rows, a game with a FRESH all-null primary row and a STALE complete secondary row
renders the stale banner — some row DID offer a complete market and every such
row is stale. That is the definition doing its job (the secondary's market was
real and has gone unconfirmed), and it is unreachable until M9c ships.

**The rejected alternative: ingestion writes a merged `provider='board'` row.**
Its appeal is real — board and placement would each read one row and could not
disagree. It loses on three counts:

- **Provenance.** `bet_legs.provider` would read `board`, which names no book. §14.3
  makes the leg's `provider`/`line_captured_at`/`snapshot_at` trio the audit
  record of a bet; a value that identifies no counterparty empties it.
- **A fabricated `seen_at`.** A merged row's confirmation stamp would have to be
  a min or a max over its sources, and neither is a moment at which anybody
  confirmed anything. Every staleness decision in the app then keys off a
  synthetic number, and the one property the board and placement rely on —
  monotonicity in `now` — becomes an argument instead of a fact.
- **Writes.** A third row per game per refresh, rewritten whenever EITHER source
  moves, against a hard 100k/day cap.

The pure function's own risk is that two call sites feed it different inputs. It
is closed by contract and by test: every call site selects ALL rows for the game
(`WHERE game_id IN (…)`, never `ORDER BY … LIMIT 1`), and
the parity test in `tests/worker/bets.spec.ts` (and the list/detail case in `tests/worker/routes.spec.ts`) asserts that the board's `GameCard.lines`,
the DETAIL route's card and placement's resolved snapshot agree for a crafted
three-row set — including a row that is fresh for one market's window and stale
for another's.

**The "screen said −110, charged −115" hazard is closed by monotonicity, as
before.** `lineStaleAfterMs` keys on `seenAt`, not on `now`, so a market present
at time T is present for every T′ in `[T, T + window]`. The board read and the
placement read happen milliseconds apart in the same direction of time. Do not
"improve" the merge into a window measured from `now`.

**ACCEPTED RISK: a withdrawn secondary market stays bettable for up to ~3 h.**
The same monotonicity that closes the hazard above means a market the API stops
carrying does not leave the board until its row goes stale (3 h inside 48 h of
kickoff; 18 h further out) or until a sweep overwrites it with NULL — and near
kickoff the sweep may not run again in time. So a user can, for up to about three
hours, take a price no book is currently offering. This is accepted, explicitly:
the money is fake, the exposure is bounded by the same window the PRIMARY feed
has always had, and the alternative — suppressing fills inside `LIVE_HORIZON_MS`,
or shortening the window near kickoff — would either remove the markets people
actually bet or break monotonicity and reintroduce the board/placement
disagreement. §21.9 lists it as a failure mode with this resolution so nobody
re-discovers it as a bug.

### 21.5 The sweep decision, and the credit guard

**Decision (per SECONDARY league — `nfl` and `ncaaf`, never `mlb`, §23.10 —
per refresh run). One row read, then at most one candidate scan.** The decision itself writes nothing — with one exception,
flagged in the pseudocode: when the reserve is blocking, `maybeProbe` may issue
the reset probe's claim, which writes the single `secondary_budget` row (and
never a `game_lines` or `games` row).

```
sweepSecondary(league, now, { force }):
  cfg = readConfig(env).oddsApi            # null -> runSecondary never called us

  # 0. Cheap pre-check: ONE row. If the league cannot possibly sweep (missing
  #    row, cooldown, interval, reserve) we never pay for the candidate scan.
  budget = SELECT * FROM secondary_budget WHERE id = 1
  if budget is null:                                    return skipped('no-budget-row')
  if now < budget.cooldown_until:                       return skipped('cooldown')
  if now - budget[league + '_last_sweep_at'] < SECONDARY_MIN_SWEEP_INTERVAL_MS:
                                                        return skipped('throttled')
  if budget.remaining - COST < RESERVE:
      maybeProbe(budget, now)                           # FREE, at most 1/day
      return skipped('budget')

  # 1. Candidates: scheduled, ahead, inside the §22 board window, NFL or top-25 CFB.
  rows = SELECT g.id, g.kickoff_at, g.home_name, g.away_name, g.short_name,
                g.secondary_tried_at, l.*             -- ALL line rows, both providers
           FROM games g LEFT JOIN game_lines l ON l.game_id = g.id
          WHERE g.league = :league AND g.status = 'scheduled'
            AND g.kickoff_at > :now
            AND g.kickoff_at <= :boardWindowEnd
            AND (:league = 'nfl'
                 OR g.home_rank BETWEEN 1 AND 25 OR g.away_rank BETWEEN 1 AND 25)
  for each game:
      eff     = mergeEffectiveLine(itsRows, kickoff_at, now)
      gapped  = missingMarkets(eff).any            # §21.2's table, NOT "any null"

  # 2. Two reasons to spend three credits, plus the operator's.
  retry   = ANY gapped game with (secondary_tried_at IS NULL
                                  OR now - secondary_tried_at >= SECONDARY_RETRY_MS)
  resweep = ANY game where a SECONDARY market survived the merge and
                  now >= m.seenAt + lineStaleAfterMs(kickoff, m.seenAt)
                                  - SECONDARY_RESWEEP_MARGIN_MS
  forced  = force is a candidate id AND that game is gapped
  if not (retry or resweep or forced):                   return skipped('no-gap')
```

`retry` is what discovers a gap; `resweep` is what stops a fill from silently
vanishing three hours after it appeared; `forced` is the operator. Note that a
game the LAST sweep filled satisfies neither `retry` (it is not gapped any more)
nor a stamp — which is why `secondary_tried_at` only ever records failures.

**Claim, then call. The guard is a `WHERE`, never a read-then-write** (CLAUDE.md
rule 5). One statement per league — two constant SQL strings chosen from a
literal map, so the column name is never interpolated from input:

```sql
UPDATE secondary_budget
   SET remaining_credits = remaining_credits - :cost,
       last_attempt_at   = :now,
       nfl_last_sweep_at = :now,          -- or ncaaf_last_sweep_at
       updated_at        = :now
 WHERE id = 1
   AND remaining_credits - :cost >= :reserve
   AND :now - nfl_last_sweep_at >= :minInterval
   AND :now >= cooldown_until;
```

`meta.changes = 1` is the permission to make the call. The debit happens BEFORE
the request, pessimistically: a request that times out has already been paid for,
because we cannot know whether the provider counted it and over-counting is the
safe direction. After a 2xx the row is overwritten from the authoritative
`x-requests-remaining` header, which corrects any drift the pessimism introduced.

**The budget probe is FREE, and that changes its design.** `GET /v4/sports?apiKey=…`
answers 200 with `x-requests-last: 0` and both `x-requests-used` and
`x-requests-remaining` present — **verified twice against the live API on
2026-09-16** (spike S5, §21.12, now RESOLVED). So:

- neither claim may decrement `remaining_credits`;
- there are **TWO probes with two different claims**, and they must not share
  one, because the obvious single gate deadlocks. **(a) THE RESET PROBE**, while
  the reserve is blocking, is what lets us notice the monthly reset without month
  arithmetic or trusting anyone's timezone:

  ```sql
  -- (a) reset probe: global daily throttle, respects the cooldown.
  UPDATE secondary_budget
     SET last_attempt_at = :now, updated_at = :now       -- NO credit arithmetic
   WHERE id = 1
     AND :now - last_attempt_at >= :probeMs
     AND :now >= cooldown_until;
  ```

  **(b) THE POST-FAILURE PROBE**, which replaces the pessimistic debit with the
  provider's own number after a sweep failed, **cannot use that gate at all**:
  the sweep it follows has just set `last_attempt_at = now` AND
  `cooldown_until = now + cooldown`, so both clauses are false by construction
  and the un-debit could never run. It gets its own claim, throttled on
  `checked_at` and **exempt from `cooldown_until`**:

  ```sql
  -- (b) post-failure probe: no daily throttle, no cooldown gate. It costs
  -- nothing and it follows a request that has ALREADY been made, so neither
  -- limiter is protecting anything here.
  UPDATE secondary_budget
     SET updated_at = :now                                -- NOT last_attempt_at
   WHERE id = 1
     AND :now - checked_at >= :postFailureProbeMinMs;     -- 60_000, anti-loop only
  ```

  The `checked_at` floor is one minute and exists solely so a pathological retry
  storm cannot issue a probe per failed request; it is not a budget guard,
  because there is no budget to guard. Deliberately NOT bumping
  `last_attempt_at`: that column means "when did we last spend a credit", and a
  free probe writing it would push the reset probe a day further out every time
  the provider hiccuped.

- **Both** probes, on a 2xx, write `remaining_credits = :fromHeader, checked_at = :now`
  — the only statement in the feature that raises the balance, and it only ever
  copies a header. Only the RESET probe (and a successful sweep) also writes
  `consecutive_failures = 0`; the post-failure probe must NOT, because it runs
  right after a failure whose whole point is to advance the counter — `GET
/v4/sports` usually still answers 200 during an odds-endpoint outage, so a
  probe that cleared the counter would pin the cooldown at its 1 h floor
  forever. A probe that itself fails writes nothing at all: the pessimistic
  debit simply stands, which is the safe direction.
- `ODDS_API_CREDIT_RESERVE` is therefore **25, not 100**. The old figure existed
  to out-size a paid probe ("31 × 3 = 93 < 100"); that arithmetic is dead and is
  deleted rather than left to be quoted. 25 is a cushion for debit drift plus one
  in-flight sweep, i.e. eight sweeps' worth.

**Credit model — simulated, not estimated.** 15-minute ticks, 30-day month, the
rules above, `COST=3`, `RESERVE=25`, `RETRY=4 h`, `MARGIN=45 m`,
`MIN_INTERVAL=2 h`, the real `lineStaleAfterMs` tiers, the §21.2 gap rule and the
§22 window. Re-run from scratch for round 2; the script's numbers, pasted:

| Scenario                                                                       | Sweeps | Credits | Remaining | Reserve first blocks  |
| ------------------------------------------------------------------------------ | ------ | ------- | --------- | --------------------- |
| (a) quiet: one NFL gap, 6 h, once a week                                       | 12     | **36**  | 464       | never                 |
| (b) typical: NFL 1 gap/day for 6 h + CFB Saturday, 4 ranked gaps, 8 h          | 106    | **318** | 182       | never                 |
| (c) pathological: an unfillable ranked CFB game all week + a permanent NFL gap | 158    | **474** | 26        | day 15                |
| (c) with the guard removed — what the DEMAND actually is                       | 337    | 1011    | —         | —                     |
| (d) a decision bug stuck on "yes", with `SECONDARY_MIN_SWEEP_INTERVAL_MS`      | 158    | 474     | 26        | day 7                 |
| (d) the same bug WITHOUT the per-league floor                                  | 158    | 474     | 26        | **day 1**             |
| (e) PRE-(C): four big-spread moneyline chases, guard on                        | 157    | **471** | 29        | never (but see below) |
| (e) POST-(C): the same four games are not gaps at all                          | 0      | **0**   | 500       | never                 |
| (b) + (e) PRE-(C): a typical month PLUS that chase                             | 158    | 474     | 26        | **day 19**            |
| (b) + (e) POST-(C): the same month with §21.2's rule                           | 106    | **318** | 182       | never                 |

Read: (b) fits with 182 credits of headroom. (c) wants 1,011 credits — twice the
tier — and the guard clamps it to 474 and turns the feature off on day 15;
**exhaustion is impossible**, because the reserve refuses the claim and the probe
that rediscovers the reset costs nothing. And the last two rows are why §21.2's
moneyline rule is in the plan rather than in a backlog: without it, a perfectly
ordinary month spends its credits on fifteen games no book prices and stops
filling the ones it can from day 19 onward.

**What degrades when the reserve bites.** Nothing breaks and no bet is affected.
Existing secondary rows stop being re-confirmed, so each one goes stale on its own
schedule (3 h near kickoff, 18 h further out) and those markets leave the board —
which is precisely the pre-§21 behaviour, a card with a spread and no total. Bets
already placed on a secondary market are untouched: grading reads the `bet_legs`
snapshot (§14.3). `job_runs.stats.secondary.budgetSkipped` counts every refusal
and `GET /api/admin/jobs` shows the balance, so "the feature went quiet" is
visible rather than mysterious.

**Row writes.** Per sweep: 1 row on `secondary_budget` (no indexes, so 1 row per
statement — a claim, plus a correction after the response), one `game_lines` row
per MATCHED candidate the sweep actually CHANGED — a filled game keeps being
re-confirmed, §21.3 — (compare-and-skip, §21.3's own SQL),
and one `games` row per game it could NOT fill. A worst-case CFB Saturday sweep
touching 12 ranked gapped games is under 30 rows; four sweeps in a day is ~120
against the ~5,100/day the app already writes (§8.6).

**Row reads.** The pre-check is 1 row. The candidate scan is one league's games
inside the §22 window joined to their line rows: on a CFB Saturday that is ~80
ranked-or-not games before the rank filter and ~12 after, each with 1–2 line
rows — call it 100 rows marshalled, twice per run at the very most. At 96 runs a
day that is under 20k rows read against D1's 5,000,000/day free allowance. The
scan is bounded by the window, which is the second reason §22 ships first: under
the old 10-day window the same scan covered ~40% more games.

### 21.6 The parse contract, and the CPU budget

Pure, in `src/shared/odds-api.ts`, total like `src/shared/espn.ts`: a malformed
event is SKIPPED with a warning, a malformed market is dropped and the rest of
the event survives, and nothing throws. A feed that changes shape must degrade to
"no fill", never to an exception inside a refresh run that has already written
the ESPN slate.

Request: `GET {base}/v4/sports/{sportKey}/odds` with
`apiKey`, `bookmakers=draftkings,fanduel,betmgm,betrivers,bovada`,
`markets=spreads,totals,h2h`, `oddsFormat=american`, `dateFormat=iso`,
`commenceTimeFrom=now`, `commenceTimeTo=boardWindowEnd(league, now)` (§22 — the
same window the board and the planner use; there is no secondary-only horizon).

The probe is a different endpoint and carries none of this: `GET {base}/v4/sports`
with `apiKey` alone, which is free (§21.5).

- `bookmakers=` rather than `regions=us` because a bookmaker list of up to ten
  keys **counts as one region**, so both cost the same three credits
  (`x-requests-last = markets × regions`), while the list cuts the payload.
- `commenceTimeFrom/To` cost nothing and bound the response to the window the
  board covers.
- The URL contains the api key. It is never logged, never put in an error
  message, never echoed into `job_runs.stats`; `redactUrl` is the only form that
  may leave the module.

Parsing rules:

- `commence_time` is ISO-8601 UTC and goes through the existing
  `parseIsoToEpochMs`. **No US Eastern logic appears anywhere in the secondary
  path** — ET exists only for ESPN's `dates=` bucket (§14.10), `games.kickoff_at`
  is already epoch ms, and the API is keyed by an instant range. Nothing here
  needs a calendar.
- `point` arrives as a JS `number` (`7.5`, `53`, `-3.5`) and goes through
  `parseLineToTenths`, which stringifies and does digit arithmetic and REJECTS
  anything finer than a tenth rather than rounding it. `price` is an integer and
  goes through `parseAmericanPrice`. Both enforce `MAX_ABS_LINE_TENTHS` and
  `MIN/MAX_ABS_AMERICAN_PRICE`. eslint bans `Math.round`/`floor`/`ceil`/`trunc`
  and `parseFloat` in this directory, and no float reaches a column.
- `spreads` and `h2h` outcomes are named by FULL TEAM NAME; `totals` outcomes are
  named "Over"/"Under". A spread's two `point` values must MIRROR exactly in
  tenths (`homeTenths === -awayTenths`) and a total's two must be EQUAL; a book
  that disagrees with itself is dropped for that market — the note is recorded as
  a warning only if the market ends up EMPTY after every preferred book has been
  tried, and only against the market it is about; a book out-voted by the next
  book is not an operator problem — the price of that quiet is that "DraftKings
  failed every spread this sweep, FanDuel filled them" is visible only as the
  `*_book` columns on the rows, not as a warning. A market missing a side
  is dropped.
- Books are visited in `ODDS_API_BOOKMAKERS` order, not response order, and the
  first book offering a COMPLETE market wins that market — independently per
  market, which is how a game ends up with a DraftKings total and a FanDuel
  moneyline.
- An event whose three markets are all null is still returned, so the stats can
  tell "the API does not carry this game" (a matching miss) from "the API carries
  it with nothing usable" (a real dead end).

**CPU.** Measured on this machine with node, on the committed samples — not
workerd, but it bounds the order of magnitude:

| Payload                                   | Bytes   | `JSON.parse` + a full walk |
| ----------------------------------------- | ------- | -------------------------- |
| ESPN CFB scoreboard (already in this run) | 1.33 MB | **1.827 ms** (parse only)  |
| Odds API NCAAF, all nine books            | 320 KB  | 0.663 ms                   |
| Odds API NCAAF, five books                | 197 KB  | **0.401 ms**               |
| Odds API NFL, all nine books              | 134 KB  | 0.293 ms                   |
| Odds API NFL, five books                  | 78 KB   | **0.169 ms**               |

Three costs that table omits, because they are not parsing — named here so the
10 ms budget is accounted honestly rather than optimistically:

- **the candidate scan's marshalling**: ~100 D1 result rows per league per run,
  mapped into `LineRowView`s. Bounded by the §22 window and by the rank filter.
- **the per-game merge on the BOARD hot path**: `mergeEffectiveLine` runs once
  per game on every `GET /api/games`, over 1–2 rows and 3 markets. It is a
  handful of comparisons per game and it replaces work `toLinesView` already
  did, but it is now in a request that a person is waiting for, not in a cron
  job. The board is capped at `BOARD_MAX_GAMES` (300) games, which is the bound.
- **the matcher**: pass 1 is a map lookup, but pass 2 is O(leftover ×
  unclaimed) with mascots precomputed once per side. Measured (node): 0.15 ms on
  the real 140 × 75 captures, where nearly everything matches in pass 1; ~1.9 ms
  at 100 × 75 and ~6.6 ms at 300 × 100 if EVERY candidate fell through to pass
  2 — the feed-renames-everything case, measured BEFORE the mascots were
  precomputed; with them (M9a as merged) the same benchmarks are **0.50 ms** and
  **1.19 ms**. Eligibility bounds `leftover` to the NFL plus ranked CFB games,
  which is what keeps that case out of the budget.

The worst refresh invocation sweeps both leagues: `0.401 + 0.169 = 0.57 ms` of
parsing on top of an ESPN parse that already costs ~1.8 ms, plus the scan, inside
a 10 ms budget. The `bookmakers=` narrowing is what keeps the parse half from
being 0.96 ms, which is why it is a requirement and not a nicety. Spike S1 (§18) still owns the real measurement:
the number to read is `cpuTime` off `wrangler tail` for a refresh invocation that
swept, and if it lands anywhere near 10 ms the first lever is
`REFRESH_TARGETS_PER_RUN`, not the sweep.

### 21.7 Matching ESPN games to API events

The two feeds share no id, so the join is on names and kickoffs. Pure, in
`src/shared/odds-api.ts`, and NEVER across leagues.

**Pass 1 — exact and ORIENTED.** Key both sides on
`${normaliseTeamName(home)}|${normaliseTeamName(away)}` — a name that normalises
to NOTHING has no key and never matches, in either pass — where
`normaliseTeamName` is NFD → strip the combining marks (U+0300–U+036F) → lowercase
→ strip everything that is not `[a-z0-9]`. (NFD, not NFC: a precomposed `é`
would survive NFC and then be deleted by the character class, turning "San José
State" into `josstate` and breaking the very match below.) **MEASURED and reproduced by `tests/unit/odds-api.spec.ts`
against the committed same-date captures: 32/32 NFL and 68/75 NCAAF on this key
alone.** (The 2026-09-16 live figure of 69 counted one neutral-site game whose
orientation the live script tried both ways; the committed test does not, and
68 is the honest pass-1 number.) The mascot fallback then recovers ALL FIVE
abbreviation misses, for **73/75**, and the two events left are neutral-site
games the feeds orient the other way round — "Kansas @ Arizona State" and
"Virginia @ West Virginia", which ESPN lists as `ASU VS KU` / `WVU VS UVA` with
the teams swapped. Until 2026-11-09 they were refused and counted in
`swappedCandidates`; **pass 3 below now matches them with their sides
exchanged, for 75/75** (§21.12 is closed). The committed test reads the
re-oriented numbers back: KU +5.5 (−112) / ASU −5.5 (−108), h2h KU +180 / ASU
−218, and UVA −10.5 / WVU +10.5, h2h UVA −395 / WVU +310 — the sign ESPN's own
`details` carry for the same games.

**The capture is one MERGED file per league, not one date.** ESPN's unit is a
single ET date (§8.1) and each API sample spans several — measured exactly:

| API sample                         | events | ET dates its `commence_time`s fall in                            | merged capture                                         |
| ---------------------------------- | ------ | ---------------------------------------------------------------- | ------------------------------------------------------ |
| `docs/samples/odds-api-nfl.json`   | 32     | `20260917, 20260920, 20260921, 20260924, 20260927, 20260928` (6) | `docs/samples/espn-nfl-scoreboard-2026-09-17..28.json` |
| `docs/samples/odds-api-ncaaf.json` | 75     | `20260917, 20260918, 20260919, 20260926` (4)                     | `docs/samples/espn-cfb-scoreboard-2026-09-17..26.json` |

M9a's capture script (`scripts/capture-espn-range.mjs`, committed with the
samples so the next person can re-run it):

1. read the API sample, map every `commence_time` through `etDateKey`, dedupe and
   sort — never hard-code the date list, or the samples and the capture drift
   apart silently;
2. fetch each key from §8.1's URL for that league (`dates=YYYYMMDD&limit=100` for
   the NFL, `groups=80&limit=300&dates=YYYYMMDD` for CFB) with the existing
   `ESPN_USER_AGENT`, in series;
3. keep the FIRST response's root object and replace its `events` with the
   concatenation of every response's `events`.

The merged file is therefore not a byte-real ESPN response: its root `season` and
`week` describe the first date only, and the test must not assert them. That is
fine, because it exists for ONE purpose — feeding `matchOddsApiEvents` a
candidate list drawn from the same days as the events — and the parser's own
tests keep using the untouched per-week samples. A headline measurement that only
its author can reproduce is a claim, not a measurement.
It is what makes "San José State Spartans" equal "San Jose State Spartans" and
"Louisiana Ragin' Cajuns" equal "Louisiana Ragin Cajuns" — verified in a REPL,
both pairs collapse to the same key.

Orientation is part of the key deliberately. If a game at a REAL venue arrives
with home and away the other way round, pass 1 fails, pass 2 fails, the game is
NOT filled and the candidate is counted in `swappedCandidates`: one feed has the
venue wrong, accepting the match would invert every spread sign on the card, and
refusing it costs one unfilled market and leaves a visible counter. A
**neutral-site** game is the exception — pass 3.

**Pass 3 — the neutral-site swap (2026-11-09, the owner's yes to §21.12's
question).** A candidate whose row has `neutral_site = 1` and that passes 1
and 2 left unmatched may take an unclaimed event whose two mascots fit THE
OTHER WAY ROUND, under exactly pass 2's guards — same league, inside the
90-minute window, unique in both directions (the event must fit no other
candidate in EITHER orientation). The match is reported in
`MatchOutcome.swappedMatches` and the sweep exchanges the event's spread and
moneyline sides (`swapOddsApiSides`; a total has no side) before writing, so
the `*_home_*` columns keep meaning the ROW's home team. The sign is safe
because the parser already orients every outcome BY TEAM NAME: the API's number
for ESPN's home team lands on the home column whichever team the API called
"home". At a neutral site neither feed's orientation means anything — ESPN
itself flips it between discovery and game day (§8.5) — so refusing cost a
ranked game its fill for a convention. The sweep names these under
`reoriented` in `job_runs.stats.secondary`; `swapped` keeps the refused ones.

**Pass 2 — mascot fallback.** A candidate matches an unclaimed event only when
ALL of: same league; `|kickoffAt − commenceAt| ≤ SECONDARY_MATCH_WINDOW_MS`
(90 min); `mascotOf(home)` AND `mascotOf(away)` both equal in that orientation;
and **uniqueness IN BOTH DIRECTIONS** — exactly one event satisfies this for the
candidate, AND exactly one candidate satisfies it for that event.

One direction is not enough, and the counterexample is committed to this repo. In
`docs/samples/espn-cfb-scoreboard.json`, "Southern Miss Golden Eagles @ Auburn
Tigers" and "Georgia Southern Eagles @ Clemson Tigers" are both `(eagles, tigers)`
and kick off within 90 minutes of each other. If the API carries only one of the
two, the other candidate finds "exactly one unclaimed event" and takes the wrong
game's spread onto a bettable card. Requiring the event to be unambiguous about
the candidate too makes that a refusal.

This exists for the measured residual mismatches, every one an abbreviation
difference in the PREFIX: "Massachusetts" vs "UMass", "App State" vs
"Appalachian State", "Sam Houston" vs "Sam Houston State", "Southern Miss" vs
"Southern Mississippi", "Nicholls" vs "Nicholls State", "SE Louisiana" vs
"Southeastern Louisiana". The mascot is the token they agree on, and on the
committed captures the fallback recovers every one of them (the five games
those six names appear in), with both-direction uniqueness never refusing a
real match on that data.

The obvious objection — CFB is full of Tigers, Bulldogs and Wildcats — was
measured rather than argued. On the API SIDE (the 75-event
`docs/samples/odds-api-ncaaf.json`) "Tigers" appears 5 times, "Eagles" 5,
"Panthers" 4, "Bulldogs" 4, "Bears" 4, "Wildcats" 4, and the biggest simultaneous
kickoff bucket is 12 games; no pair of API events within 90 minutes shares both
mascots in either orientation. The ESPN side is NOT as clean — see the Auburn /
Clemson pair above — which is exactly why the rule is two-way uniqueness and not
"the API is unambiguous, therefore we are safe". Eligibility does the rest: only
NFL games and top-25 CFB games are candidates, so pass 2 chooses among a handful
of games rather than a 75-game Saturday.

**No alias table.** All six residual mismatches are UNRANKED CFB teams, which are
not eligible for a fill in the first place. An alias table is a hand-maintained
list that goes stale in silence; instead, `unmatchedGames` names the candidates
nothing matched, so if a RANKED team ever appears there the signal is in
`GET /api/admin/jobs` rather than in nobody's head.

**A rescheduled game** — ESPN moved the kickoff, the API has not — still matches
in pass 1, which does not look at the clock at all. Only the fallback is
time-sensitive, and `SECONDARY_MATCH_WINDOW_MS` (90 min) is drawn from the data:
**live-measured 2026-09-16, 106 of 107 matched events agreed to the minute and
the one exception was 30 minutes apart**. Like the match counts above, that is a
live measurement until M9a lands; then the SAME test reproduces it from the
merged captures, asserting the median and max `|kickoffAt − commenceAt|` over the
matched pairs — so the constant has a number behind it in CI rather than only in
this paragraph.

Unmatched API events are counted, not named: most of them are games we do not
carry at all.

### 21.8 Stats

`job_runs.stats.secondary`, on every `refresh` run from every path. The types are
`SecondaryStats` / `SecondarySweep` in `src/worker/secondary.ts`:

```ts
secondary: {
  enabled: boolean,              // false when ODDS_API_KEY is unset; `sweeps` is then []
  remaining: number | null,      // secondary_budget.remaining_credits
  checkedAt: EpochMs | null,     // when that number last came from a real header
  budgetSkipped: number,         // sweeps the reserve refused this run
  sweeps: [{
    league: 'nfl' | 'ncaaf',
    reason: 'retry' | 'resweep' | 'forced' | null,   // null iff skipped
    skipped: null | 'no-gap' | 'throttled' | 'budget' | 'cooldown' | 'no-budget-row' | 'error',
    cost: number,                // credits claimed; 0 when skipped, 0 for a probe
    remaining: number | null,    // from THIS response's header
    events: number,              // events in the response
    matched: number,
    unmatchedEspn: string[],     // eligible games nothing matched, capped
    swapped: string[],           // home/away disagreement at a real venue, refused
    reoriented: string[],        // neutral-site swaps matched with sides exchanged (pass 3)
    filled: { spread: number, total: number, moneyline: number },
    stamped: number,             // games still gapped afterwards (secondary_tried_at)
    rowsWritten: number,         // meta.rows_written, folded into the run total
    warnings: string[],          // parser warnings, same rendering as ESPN's
    error: string | null,        // 'unauthorized' | 'rate_limited' | …
  }]
}
```

`reason` and `skipped` are exclusive: exactly one of them is non-null on every
entry. `skipped: 'error'` is the exception boundary firing BEFORE the claim (no
credits spent; `error` says what threw); a throw AFTER the claim reports the
real `reason` and `cost: 3`. If `runSecondary` itself fails (it cannot read
`secondary_budget`, say), the run carries `enabled: true` with `sweeps: []` and
`remaining: null` — distinguishable from the key being unset, where `enabled`
is false. That is what makes the admin view readable — "ncaaf: retry, 3 credits,
filled 2 totals" or "ncaaf: throttled" — and it is why `sweepSecondary` returns a
value rather than `null` (§21.2).

The admin Jobs tab renders unknown stat values as JSON today, which is enough;
Each run's own `secondary.remaining` / `checkedAt` are the balance AS OF THAT
RUN, recorded by the run itself (`runSecondary` reads the row after its sweeps),
which is what an operator reading a history of runs wants; nothing is folded in
at read time. Each sweep's `rowsWritten` is added to the run's existing
`rowsWritten` total so the §8.6 write budget stays one number.

### 21.9 Failure modes

| Failure                                                  | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ODDS_API_KEY` unset                                     | feature OFF. `readConfig().oddsApi === null`, no candidate scan, `secondary.enabled: false`, `sweeps: []`. `npm run dev` and the fixture server work with no key.                                                                                                                                                                                                                                                                                                                                                   |
| `secondary_budget` has NO row                            | `skipped: 'no-budget-row'`, zero writes, run still `ok`. **Never a throw**: this is reached inside a refresh that has already written the ESPN slate. It means 0007's seed did not run; the runbook says to insert the row by hand.                                                                                                                                                                                                                                                                                 |
| 401 / 403 (key revoked or wrong)                         | sweep abandoned for the run, `last_status='unauthorized'`, warning logged, budget row otherwise untouched — which means the pessimistic debit STANDS (the post-failure probe would 401 too), so a revoked key burns `ODDS_API_COST_PER_SWEEP` per claim, throttled only by `SECONDARY_MIN_SWEEP_INTERVAL_MS` (≈ 36 phantom credits/day) until the reserve blocks. Bounded, visible, and corrected by the first successful probe after the key is fixed. **No cooldown** — a timer would hide a configuration error. |
| 429                                                      | `cooldown_until = now + cooldownFor(consecutive_failures)`. No claim of either league succeeds until it passes.                                                                                                                                                                                                                                                                                                                                                                                                     |
| 5xx / timeout / DNS / TLS                                | same cooldown, and the FREE POST-FAILURE PROBE runs immediately afterwards to replace the pessimistic debit with the provider's own `x-requests-remaining`. It is exempt from `cooldown_until` and does not touch `last_attempt_at` — both of which the failing sweep just set, so the obvious shared gate would make the un-debit unreachable. Throttled only by a 60 s `checked_at` floor. An outage costs ~0 credits. §21.5.                                                                                     |
| A provider outage that lasts for days                    | `consecutive_failures` doubles the cooldown from `ODDS_API_COOLDOWN_MS` (1 h) to `ODDS_API_COOLDOWN_MAX_MS` (8 h), so the burn settles at ≤ 3 attempts × 2 leagues a day instead of 24, and recovery is noticed within 8 h. A successful sweep or the daily reset probe clears it; the post-failure probe never does.                                                                                                                                                                                               |
| 2xx whose body is not JSON, or not an array              | cooldown + a loud warning. Zero events, zero writes. This is the schema-drift alarm.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| An exception anywhere in the sweep                       | caught at the `sweepSecondary` boundary and returned as a stat, exactly as `ingestTarget` isolates a target's error. It can never fail the ESPN ingest that ran FIRST in the same run.                                                                                                                                                                                                                                                                                                                              |
| Budget exhausted by a pathological gap                   | impossible: the reserve refuses the claim (§21.5) and the probe that rediscovers the monthly reset is free. The feature goes quiet; nothing else changes.                                                                                                                                                                                                                                                                                                                                                           |
| A bug that sweeps every run                              | `SECONDARY_MIN_SWEEP_INTERVAL_MS` turns "the month is gone in a day" into "the month is gone in seven", and `secondary.remaining` in the admin view is the thing to watch.                                                                                                                                                                                                                                                                                                                                          |
| Clock skew at the monthly reset                          | no month arithmetic exists. The balance comes only from the header; the daily FREE probe rediscovers a reset within 24 h whatever timezone it happened in. Worst case: nothing, since the probe costs nothing.                                                                                                                                                                                                                                                                                                      |
| Two Workers refreshing at once                           | both sweeps are inside the `refresh` lease (§9.2), including the per-game admin Refresh. The conditional `UPDATE` claim is the second line: `meta.changes` is the only permission.                                                                                                                                                                                                                                                                                                                                  |
| A row fresh on the board, stale at placement             | cannot happen while `lineStaleAfterMs` keys on `seenAt`: the window is fixed at confirmation and monotone in `now`. All THREE call sites run the SAME `mergeEffectiveLine`. §21.4.                                                                                                                                                                                                                                                                                                                                  |
| **A secondary market withdrawn near kickoff**            | **ACCEPTED**: it stays bettable for up to ~3 h (its own staleness window) unless a sweep NULLs it sooner. Fake money, bounded by the same window the primary has always had, and the alternatives break monotonicity. §21.4.                                                                                                                                                                                                                                                                                        |
| A never-priced game showing "Line is stale"              | cannot happen: no all-NULL secondary row is ever INSERTed (§21.3), and `stale` requires that some row offered a COMPLETE market (§21.4).                                                                                                                                                                                                                                                                                                                                                                            |
| A leg snapshotting the wrong book's capture time         | closed by §14.3: `provider`, `line_captured_at` and the staleness decision all come from `EffectiveLine.<market>`, never from a row.                                                                                                                                                                                                                                                                                                                                                                                |
| Two secondary rows for one game with different `seen_at` | impossible: `PRIMARY KEY (game_id, provider)` with `provider` a constant. §21.3.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| A book change the compare-and-skip hides                 | closed by the secondary's own upsert: the three `*_book` columns are in BOTH halves of the compare tuple, so FanDuel replacing DraftKings at the identical number is a write. §21.3.                                                                                                                                                                                                                                                                                                                                |
| A secondary fill vanishing mid-Saturday                  | the re-sweep rule fires `SECONDARY_RESWEEP_MARGIN_MS` (45 min = three cron ticks) before the row's own staleness window closes. If the reserve is blocking it DOES vanish — see §21.5's degradation note, and `budgetSkipped` says why.                                                                                                                                                                                                                                                                             |
| Matching false positive (shared mascots, same kickoff)   | pass 2 requires BOTH mascots AND uniqueness in BOTH directions; the Auburn/Clemson pair in the committed ESPN sample is why one direction is not enough. Pass 1 is oriented, so a home/away swap at a real venue refuses rather than inverting; a NEUTRAL-SITE swap is matched by pass 3 with the sides exchanged (2026-11-09).                                                                                                                                                                                     |
| Chasing a moneyline no book posts                        | §21.2's rule: a missing moneyline is a gap only below a 30.0-point spread. Measured: 15 of 75 NCAAF events have no moneyline anywhere, every one at ≥ 33.5.                                                                                                                                                                                                                                                                                                                                                         |
| A rescheduled game                                       | pass 1 ignores kickoff entirely and still matches. Only the fallback is time-sensitive.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Timezones                                                | the API path has none: `commence_time` is UTC and `games.kickoff_at` is epoch ms. ET enters only through the window bound the caller passes in (`boardWindowEnd`, §22), which is a calendar question and is answered in one place.                                                                                                                                                                                                                                                                                  |
| D1 write amplification                                   | one row per game per sweep, compare-and-skip, plus one `games` stamp per game the sweep could not fill. §21.3 / §21.5.                                                                                                                                                                                                                                                                                                                                                                                              |

### 21.10 File-by-file

**New**

| File                                                                                                       | Contents                                                                            |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `migrations/0007_secondary_odds.sql`                                                                       | §21.3 verbatim — written by **M9b**; the plan PR ships no migration (§15)           |
| `src/shared/odds-api.ts`                                                                                   | `parseOddsApi`, `normaliseTeamName`, `mascotOf`, `matchOddsApiEvents`               |
| `src/shared/lines.ts`                                                                                      | `mergeEffectiveLine`, `marketProvider`, `providerRank`, `missingMarkets`            |
| `src/worker/odds-api.ts`                                                                                   | `TheOddsApiProvider`, `buildOddsUrl`, `redactUrl`, `readCredits`, `fetchCredits`    |
| `src/worker/secondary.ts`                                                                                  | `runSecondary`, `sweepSecondary`, the secondary's own upsert SQL, the budget claims |
| `docs/samples/odds-api-{nfl,ncaaf}.json`                                                                   | the captured payloads (committed, §19 Q8)                                           |
| `docs/samples/espn-nfl-scoreboard-2026-09-17..28.json`                                                     | ESPN, 6 ET dates MERGED — every date the NFL API sample spans (§21.7)               |
| `docs/samples/espn-cfb-scoreboard-2026-09-17..26.json`                                                     | ESPN, 4 ET dates MERGED — every date the CFB API sample spans (§21.7)               |
| `scripts/capture-espn-range.mjs`                                                                           | the one-shot that produced them, driven off the API samples' own dates (§21.7)      |
| `tests/unit/odds-api.spec.ts`                                                                              | parse + match, against the samples                                                  |
| `tests/unit/lines.spec.ts`                                                                                 | the merge and `missingMarkets`                                                      |
| `tests/worker/secondary.spec.ts`                                                                           | the sweep, the budget, the three refresh paths                                      |
| the parity test in `tests/worker/bets.spec.ts` (and the list/detail case in `tests/worker/routes.spec.ts`) | board, detail route and placement agree                                             |

**Changed**

| File                         | Change                                                                                                                                                                                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shared/constants.ts`    | the `LINE_PROVIDER_*` / `ODDS_API_*` / `SECONDARY_*` block (done, in the plan PR); `MONEYLINE_NOT_OFFERED_SPREAD_TENTHS` is already on main via PR #36                                    |
| `src/shared/api-types.ts`    | `provider: string` on each of `GameLinesView`'s three market objects (§16.2)                                                                                                              |
| `src/worker/env.ts`          | `ODDS_API_BASE_URL` var, `ODDS_API_KEY` secret, `RuntimeConfig.oddsApi`                                                                                                                   |
| `src/worker/ingest.ts`       | ONE call to `runSecondary` at the end of `runRefresh`, and `SecondaryStats` folded into `IngestStats.secondary`. `LINE_UPSERT_SQL` is NOT touched                                         |
| `src/worker/jobs.ts`         | `runJob`/`runRefresh` take an optional `{ forceSecondaryGameId }`; additive parameter, every existing call unchanged                                                                      |
| `src/worker/routes/admin.ts` | `POST /games/:id/refresh` passes the game id as `forceSecondaryGameId`                                                                                                                    |
| `src/worker/routes/games.ts` | `BOARD_JOIN` selects ALL rows for a game; the `LIMIT` moves into a games subquery; `GET /:id` uses `queryAll`; `toLinesView` becomes a thin map over `mergeEffectiveLine`                 |
| `src/worker/bets.ts`         | `loadLines` returns ALL rows per game; `quoteFor` reads an `EffectiveLine`; `provider`, `line_captured_at` AND the staleness test all come from `EffectiveLine.<market>` (§14.3)          |
| `src/web/lib/lines.ts`       | nothing — `quoteFor` already reads `GameLinesView`, and no component renders `provider` today                                                                                             |
| `wrangler.jsonc`             | `"ODDS_API_BASE_URL": "https://api.the-odds-api.com"` var + the secret comment                                                                                                            |
| `.dev.vars.example`          | commented `ODDS_API_KEY=` and an `ODDS_API_BASE_URL` override to the fixture server                                                                                                       |
| `scripts/fixture-server.mjs` | serve the two samples at `/v4/sports/{sportKey}/odds` and a credit-header stub at `/v4/sports`, never requiring a key                                                                     |
| `tests/worker/fixtures.ts`   | an Odds API event builder + `stubOddsApi` with `x-requests-*` header injection                                                                                                            |
| `tests/unit/fixtures.ts`     | `oddsApiNfl()` / `oddsApiNcaaf()` and the two same-date ESPN loaders                                                                                                                      |
| `tests/unit/docs.spec.ts`    | the new constants in the §3.1 expected map, `ODDS_API_MONTHLY_CREDITS` and `ODDS_API_TIMEOUT_MS` among them (done, in the plan PR)                                                        |
| `PLAN.md` / `CLAUDE.md`      | this chapter, §2.4, §3.1, §3.2, **§14.3**, §15, §16.2; CLAUDE.md rule 9's migrations bullet and rule 10's secrets list (done, in the plan PR)                                             |
| `docs/OPERATIONS.md`         | **M9b** adds the `0007_secondary_odds.sql` row to the migrations table, in the PR that creates the file; M9c adds `ODDS_API_KEY` to Secrets, a "Data feed" note and a weekly credit check |
| `README.md`                  | M9c: `ODDS_API_KEY` in prerequisites, "optional — the board is primary-only without it"                                                                                                   |

**The board's `LIMIT` is a correctness item, not a tidy-up.** `GET /api/games`
today ends `ORDER BY g.kickoff_at, g.id LIMIT ?` with `BOARD_MAX_GAMES = 300`,
and that `LIMIT` counts JOINED rows. The moment a game can have two line rows,
a full board silently caps at ~150 GAMES with no error anywhere — the last games
of the week just stop existing. The fix is to bound the GAMES, not the rows:
`WHERE g.id IN (SELECT id FROM games WHERE … ORDER BY kickoff_at, id LIMIT 300)`
(or the equivalent subquery join), and then join the line rows to that set.
`tests/worker/routes.spec.ts` gets a case with 300+ games each carrying two rows.

**`GET /api/games/:id` is the second half of the same bug.** It uses `queryOne`,
which returns the FIRST row D1 hands back — so the detail card would render one
provider's markets while `resolveLegSnapshots` merges both. That is exactly the
"screen said −110, charged −115" divergence §21.4 exists to kill, reintroduced on
a route nobody was looking at. It must use `queryAll` + `mergeEffectiveLine`, and
the parity test in `tests/worker/bets.spec.ts` (and the list/detail case in `tests/worker/routes.spec.ts`) asserts the DETAIL route against placement,
not only the list route.

`settle.ts` is NOT in either list, and must not be: grading reads the `bet_legs`
snapshot (CLAUDE.md rule 7).

### 21.11 Milestones

Three PRs, each independently mergeable and each green on its own — **after the
plan PR**, which lands this chapter, the constants and the stubs and **no schema
at all** (§15). `migrations/0007_secondary_odds.sql` does not exist until M9b
writes it from §21.3, and it is FROZEN from M9b's merge, because the Deploy
workflow applies pending migrations to the live D1 on every merge to `main`
(CLAUDE.md rule 9).

**M9a — pure parse + match.** No schema, no HTTP, no behaviour change.
Owns `src/shared/odds-api.ts`, `docs/samples/odds-api-*.json`,
`tests/unit/odds-api.spec.ts`, the `tests/unit/fixtures.ts` loaders and the
`tests/worker/fixtures.ts` builder + `stubOddsApi` (landed early so M9c has it).

**First task, before any test is written**: run `scripts/capture-espn-range.mjs`
to produce `docs/samples/espn-nfl-scoreboard-2026-09-17..28.json` (6 merged ET
dates) and `docs/samples/espn-cfb-scoreboard-2026-09-17..26.json` (4), exactly as
§21.7 specifies — the date list comes from the API samples' own `commence_time`s,
never from a literal. ESPN serves ONE ET date per request, so a single-date
capture cannot cover an API sample that spans six; that is the mistake §21.7's
table exists to prevent. Without these files §21.7's 32/32, 68/75 (73/75 with
the fallback) and the 90-min window all rest on one person's terminal session. Commit them under the §19-Q8
rule that already covers the other samples.

Tests, written first:

- `parseOddsApi` on the real NFL sample: 32 events, every one with a kickoff, two
  team names and a DraftKings-preferred spread/total/moneyline where present.
- Same on the real NCAAF sample: 75 events, zero warnings, zero throws.
- Bookmaker preference: an event where `draftkings` lacks a total picks
  `fanduel`'s, and the two other markets stay DraftKings'.
- A whole market comes from ONE book: never `spread_book != null` with a price
  taken from a different book (asserted structurally by construction).
- `point` of `7.5` → `75` tenths; `53` → `530`; `-3.5` → `-35`.
- `point` of `7.55` → market DROPPED with a warning, never rounded.
- A spread whose two `point`s do not mirror → dropped + warning.
- A total whose two `point`s differ → dropped + warning.
- A market with one outcome → dropped.
- A price of `-99`, `0`, `100001` → dropped (bounds).
- An outcome named neither team → dropped + warning, other markets survive.
- `commence_time` unparseable / absent → event skipped + warning.
- Payload is `{}` / `null` / `"x"` / an array of nulls → zero events, one
  structural warning, no throw.
- An event with all three markets unusable is still returned.
- `normaliseTeamName`: the eight measured discrepancy pairs — asserting exactly
  which two collapse (San José State, Ragin' Cajuns) and which six do not.
- `mascotOf`: "Southern Miss Golden Eagles" and "Southern Mississippi Golden
  Eagles" both give `eagles`.
- `matchOddsApiEvents` pass 1 against the MERGED same-date ESPN captures:
  **32/32 NFL and 68/75 NCAAF**, and the full matcher **75/75** with the two
  neutral-site swaps in `swappedMatches` (73/75 and `swappedCandidates` before
  2026-11-09), asserted as numbers so a future normalisation change cannot
  quietly lose matches; a second test reads the re-oriented spread and
  moneyline of both swapped games back from the captures.
- the same test asserts the kickoff agreement that sizes
  `SECONDARY_MATCH_WINDOW_MS`: over the matched pairs the median
  `|kickoffAt − commenceAt|` is 0 and the max is ≤ 30 min, comfortably inside the
  90-minute fallback window.
- Pass 2 fires for "Massachusetts Minutemen" vs "UMass Minutemen".
- Pass 2 REFUSES when two events within 90 min share both mascots.
- Pass 2 REFUSES in the other direction too: two CANDIDATES sharing both mascots
  within 90 min and one event — the committed "Southern Miss Golden Eagles @
  Auburn Tigers" / "Georgia Southern Eagles @ Clemson Tigers" pair, driven
  straight from `docs/samples/espn-cfb-scoreboard.json` rather than synthesised,
  because that is the shape the data actually has.
- Pass 2 refuses at 91 minutes.
- An oriented swap at a real venue is refused and lands in `swappedCandidates`.
- Pass 3: a neutral-site swap is matched and lands in `swappedMatches`; it
  keeps pass 2's window and league guards; it refuses an ambiguous swap (two
  swapped events, or an event a second candidate fits in orientation);
  `swapOddsApiSides` exchanges spread and moneyline sides, keeps the total and
  the books, and is an involution.
- Worker (`secondary.spec.ts`): a neutral-site game the API lists the other
  way round is filled with its sides exchanged (+3.5 and the away team's
  moneyline land on the row's home columns) and named under `reoriented`; the
  same swap at a real venue is refused, named under `swapped`, and writes no
  row.
- Never matches across leagues, even on identical names and kickoffs.
- A rescheduled candidate (kickoff moved 6 h) still matches in pass 1.
- Unmatched events are counted, unmatched candidates are named.

**M9b — schema, merge, adoption. No sweep yet, and exactly one visible change: a
STALE all-NULL primary row renders "no line" instead of the stale banner (§15).**
CREATES `migrations/0007_secondary_odds.sql`, copying §21.3 — the first file this
work puts under `migrations/`, frozen from this PR's merge. Also owns
`src/shared/lines.ts`, `src/shared/api-types.ts`, and the `routes/games.ts` /
`bets.ts` read paths.

Tests, written first:

- `tests/unit/lines.spec.ts`: one primary row, all three markets → the same
  effective line the old `toLinesView` produced, `provider: 'DraftKings'` on each
  market.
- Zero rows → `null`.
- **An all-NULL primary row that is FRESH → three null markets and
  `stale: false`** (the ESPN "OFF" case, §21.4). The card says "no line", not
  "Line is stale"; this is the one place the merge must NOT simplify.
- `missingMarkets`: spread absent → gap; total absent → gap; moneyline absent at
  a −29.5 spread → gap; moneyline absent at −30.0 and at −40.5 → NOT a gap;
  moneyline absent with no spread at all → gap; `null` line → three gaps.
- A row with a half-spread (one price missing) → spread dropped, others survive.
- The §21.4 worked example, exactly: a primary spread, a secondary DraftKings
  total, a secondary FanDuel moneyline; assert all three provider strings and
  the headline trio.
- Primary comes back: add a total to the primary row → the primary's total wins,
  same call, no other change.
- Staleness is PER ROW: primary `seen_at` 4 h old and secondary 10 min old, game
  20 h out → primary's markets gone, secondary's survive, `stale: false`.
- All rows stale → every market null, `stale: true`, and `bettable` false.
- Monotonicity: for a fixed row set, a market present at `now` is present at
  `now + 1 ms` … up to exactly its window, and never reappears after.
- Unknown provider string sorts last but is still usable when it is the only one.
- `tests/worker/schema.spec.ts`: 0007 composes on 0001–0006 — the three
  `game_lines` book columns, `games.secondary_tried_at`, and
  `secondary_budget` with exactly one row and a `CHECK` that refuses `id = 2`.
- the PARITY test (in `tests/worker/bets.spec.ts`, next to the placement it
  compares against): with a two-row set, the `GameCard` the board returns,
  **the card `GET /api/games/:id` returns** and the snapshot
  `resolveLegSnapshots` produces all agree on line, price and provider for every
  market — including one market whose only row is stale, which the board must not
  offer and placement must refuse with `MARKET_UNAVAILABLE`.
- `tests/worker/routes.spec.ts`: **300+ games, each with TWO line rows** →
  `GET /api/games` still returns `BOARD_MAX_GAMES` GAMES, not half of them. This
  is the test that fails today if the `LIMIT` stays on the joined rows (§21.10).
- A leg's `line_captured_at` comes from ITS market's row: a game whose spread row
  and total row have different `captured_at` values produces two legs with
  different `line_captured_at`, each matching its own market (§14.3).
- `tests/worker/bets.spec.ts`: a leg placed on a secondary market snapshots
  `provider = 'odds-api:draftkings'`, and deleting the `game_lines` row
  afterwards changes nothing about the bet (the §14.3 assertion, extended).
- Regression: the existing board and placement suites pass unchanged.

**M9c — the sweep, the budget, the three paths, the docs.** Owns
`src/worker/odds-api.ts`, `src/worker/{ingest,jobs,env}.ts`,
`src/worker/routes/admin.ts`, `wrangler.jsonc`, `.dev.vars.example`,
`scripts/fixture-server.mjs`, `docs/OPERATIONS.md`, `README.md`.

Tests, written first — `tests/worker/secondary.spec.ts` unless noted:

- Feature OFF with no key: no fetch, `secondary.enabled === false`, the ESPN
  ingest is byte-for-byte what it was.
- A gapped NFL game (primary has a spread, no total, no moneyline) → one sweep,
  one `game_lines` row with `provider='odds-api'`, `total_book`/`ml_book` set,
  and the board now offers all three markets.
- A fully-lined slate → NO fetch at all (`stub.callCount === 0`).
- An unranked CFB gap → no fetch. A top-25 CFB gap → a fetch.
- A game past kickoff, or `in_progress`, or `final` → not a candidate.
- The 4 h backoff: after a sweep that could not fill game X, X is stamped; a
  second run 1 h later does not sweep; a run 4 h 1 min later does.
- A game the sweep FILLED is not stamped (`secondary_tried_at IS NULL`) and does
  not re-trigger.
- The re-sweep rule: with a fill in use on a game 20 h from kickoff, advance the
  clock to `seen_at + 3 h − 45 min` and assert a sweep fires; at
  `seen_at + 3 h − 46 min` assert it does not.
- The fill does NOT vanish: stepping the clock through a simulated Saturday with
  the sweep enabled, the total is bettable at every step.
- Withdrawal: the second sweep's response has no total for a game that had one →
  the row's `total_tenths` is NULLed, `seen_at` advances, the board stops
  offering it.
- Compare-and-skip: an identical second sweep writes 0 rows.
- `SECONDARY_MIN_SWEEP_INTERVAL_MS`: two runs 30 min apart, both with gaps → one
  fetch, the second reports `skipped: 'throttled'`.
- The reserve: with `remaining_credits` at `RESERVE + 2`, a gapped slate produces
  NO odds fetch, `budgetSkipped: 2` (one refusal per league — the reserve is
  checked before the candidate scan, so a league is refused before anyone knows
  whether it had a gap), and the board is unchanged.
- The probe: with the reserve blocking and `last_attempt_at` 25 h old, exactly
  one `GET /v4/sports` happens, `remaining_credits` is NOT decremented by it,
  `checked_at` advances, and a second run 1 h later probes nothing.
- The probe rediscovers a reset: the probe's response says `remaining: 500` and
  the next run sweeps normally.
- The probe cannot exhaust: 40 simulated days of a blocked reserve leave
  `remaining_credits` exactly where it started.
- `secondary_budget` deleted → `skipped: 'no-budget-row'`, run still `ok`, the
  ESPN slate still landed, and nothing throws.
- The moneyline rule: a ranked CFB game with a spread of −40.5 and no moneyline
  is NOT a candidate for a sweep (`stub.callCount === 0`); the same game at −20.5
  is.
- 401 → no rows written, `last_status='unauthorized'`, `cooldown_until`
  UNCHANGED, the run is still `ok`, the ESPN slate still landed.
- 429 → cooldown set; the next run makes no call; after the cooldown it does.
- 500 and a timeout → cooldown set, zero `game_lines`/`games` rows written, and
  the FREE post-failure probe that follows restores `remaining_credits` to the
  provider's number **in the same run**. This is the test that fails if the
  un-debit is gated on `last_attempt_at`/`cooldown_until`, both of which the
  failing sweep has just set (§21.5).
- the post-failure probe does NOT bump `last_attempt_at`: after a failure the
  daily reset probe is still due at its original time.
- two failures a second apart issue ONE post-failure probe, not two (the 60 s
  `checked_at` floor).
- Cooldown escalation: three consecutive failures give 1 h, 2 h then 4 h, capped
  at `ODDS_API_COOLDOWN_MAX_MS`; one success resets `consecutive_failures` to 0.
- A 200 with `"not json"` → cooldown, one warning, zero rows.
- A response that throws inside the parser (forced) → caught, the run is `ok`,
  the ESPN counts are intact.
- Headers: `x-requests-remaining` from the response overwrites the pessimistic
  debit; a MISSING header leaves the stored balance alone (and does not set it
  to 0).
- `POST /api/admin/jobs/refresh` sweeps on the same rules as the cron.
- **(c)** `POST /api/admin/games/:id/refresh` on a gapped eligible game inside
  its 4 h backoff → a sweep happens, and the response's `run.stats.secondary`
  carries the sweep in the run-stats shape.
- **(c)** The same route on a game that is fully lined → no fetch.
- **(c)** The same route on an unranked CFB game → no fetch.
- **(c)** The same route with the reserve hit → no fetch, `budgetSkipped: 2`
  (one per league), still HTTP 200.
- **(c)** The same route while the lease is held → `409 JOB_LOCKED` and no
  fetch (unchanged behaviour, asserted so the sweep cannot smuggle a call out
  from under the lock).
- Two leagues gapped in one run → at most 2 fetches, one per league.
- `tests/unit/docs.spec.ts` stays green: every new constant is in §3.1, 0007 is
  in the OPERATIONS table, `ODDS_API_KEY` is in the OPERATIONS secrets list.
- `npm run dev` with NO `ODDS_API_KEY` starts and serves a board (manual, listed
  in the PR checklist).

### 21.12 Open questions, and the spike that is now closed

**S5 — RESOLVED, 2026-09-16.** _Does `GET /v4/sports?apiKey=…` return the
`x-requests-*` headers with `x-requests-last: 0`?_ **Yes** — verified twice
against the live API with the real key: HTTP 200, `x-requests-last: 0`, and both
`x-requests-used` and `x-requests-remaining` present. Consequences, all already
folded into this chapter: the budget probe is free, its claim `UPDATE` must not
decrement `remaining_credits`, a failed sweep is un-debited for nothing, and
`ODDS_API_CREDIT_RESERVE` drops from 100 to **25** — the reserve now cushions
debit drift only, and the "31 × 3 = 93 < 100" arithmetic that justified the old
figure is deleted rather than left to be quoted at somebody.

**Q — neutral-site games the two feeds orient the other way round (found by
M9a's committed test) — RESOLVED 2026-11-09, owner's yes.** "Kansas @ Arizona
State" and "Virginia @ West Virginia" (ESPN: `ASU VS KU`, `WVU VS UVA`, both
`neutralSite`) were the ONLY two NCAAF events on the captured week that nothing
matched, and both are the kind of game the owner wants filled. The orientation
rule refused them because a swapped match would put the wrong sign on every
spread — but the parser already orients every outcome BY TEAM NAME, so a
swapped match re-oriented by name carries the right sign. The same day's ESPN
incident (§8.5: ESPN flipping `homeAway` on two neutral-site basketball games
between discovery and game day) settled it: at a neutral site neither feed's
orientation is information. Shipped as §21.7's **pass 3**: a `neutral_site`
candidate accepts a swapped match under pass 2's guards, the sweep exchanges
the API's spread and moneyline sides onto the row's (`swapOddsApiSides`), the
committed test asserts exactly those two games with their re-oriented numbers
(75/75), and `swappedCandidates` is now "swapped AND not neutral-site (or
ambiguous)".

Nothing else here needs the product owner. The two choices that are genuinely
his — "is a partly-secondary board acceptable at all" and "what should happen
when the month's credits run out" — are answered by §21.1 (yes, per market, with
the book named) and §21.5 (the board quietly reverts to primary-only, no bet is
affected, and the admin view says so). The third, "may a withdrawn secondary
market stay bettable for up to three hours", is answered in §21.4: yes, on the
record, because the money is fake and the alternative breaks the one property the
board and placement rely on.

---

## 22. Board window ends on Monday

The product owner's rule, decided 2026-09-16 and not up for re-litigation:
**never show a game past the Monday that closes next week.** In days that is
"about a week, at most ~9" rather than a flat seven — the window is anchored to a
weekday, not to a duration, so its width breathes between 1.17 and 9.04 days
across the week (§22.2 measures it). Lines move too much after the weekend for a
number posted nine days early to be worth betting into, and a board full of
next-week games buries this week's.

**MLB is the exception (§23.5, from M12a):** baseball has no week, and its
window is the rest of TODAY — `boardWindowEnd('mlb', now)` is the last instant of
the current ET date. Everything below is the FOOTBALL rule; from M12a
`WEEK_ROLLOVER_ET_HOUR` is keyed on the two football leagues only, so the MLB
case cannot fall into it.

This chapter replaces `now … now + INGEST_WINDOW_MS` as the definition of the
window. It ships as **M9-0**, on its own, BEFORE the secondary-provider work
(§21), because it is a behaviour change to a live app and has nothing to do with
a second odds feed.

### 22.1 The rule

All of it is US Eastern, and all of it is a CALENDAR question — there is no UTC
expression of "Monday Night Football" that is not wrong twice a year.

A football week runs **Tuesday through Monday**, and the window ends at the close
of a Monday ET date — inclusive, because MNF _is_ a Monday ET date and an
exclusive end would hide the one game the week finishes on. Exactly:

> Let **M** be the next Monday ET date at or after today's ET date (today, if
> today is a Monday). The window end is the **last instant of M**, except that
> (a) on a **Sunday** at or after the league's rollover hour, and (b) on a
> **Monday**, it is the last instant of **M + 7 days**.

Clause (b) is what keeps the rollover a rollover: without it the board would show
next week on Sunday evening and hide it again for the whole of Monday. With it,
what Sunday night showed is what Monday shows — MNF plus next week's slate — and
the window then narrows a day at a time from Tuesday on.

The rollover instants are per league, because the two leagues finish their slates
at different times:

| Constant                      | Value | Instant         | Why there                                                                          |
| ----------------------------- | ----- | --------------- | ---------------------------------------------------------------------------------- |
| `NCAAF_WEEK_ROLLOVER_ET_HOUR` | `0`   | Sunday 00:00 ET | Saturday's games are over the moment the ET day ends                               |
| `NFL_WEEK_ROLLOVER_ET_HOUR`   | `20`  | Sunday 20:00 ET | the early and late windows are done; SNF is in flight but its date is already past |

Both are hours of the ET calendar day (minutes are always `:00`), they are
constants of record in §3.1, and `tests/unit/docs.spec.ts` asserts them against
`src/shared/constants.ts`. `WEEK_ROLLOVER_ET_HOUR` is the `Record<League, number>`
the code reads.

### 22.2 `boardWindowEnd(league, now)`

One pure function in `src/shared/time.ts`, returning the **inclusive** last
instant of the window:

```ts
boardWindowEnd(league: League, now: EpochMs): EpochMs;
```

Inclusive, i.e. `etDayBounds(thatMonday).endAt - 1`, because every caller wants
`kickoff_at <= end` and because `etDateKeyRange(from, end)` is inclusive too:
handing it the exclusive midnight would plan an extra ET-date target for the
Tuesday, which is precisely the game the owner does not want shown.

The whole of it: take `now`'s ET calendar date, find the next Monday on or after
it (Monday → 0 days, Tuesday → 6, Sunday → 1), add 7 more days when `now` is a
**Monday** or a **Sunday at or past the league's rollover hour**, and take the end
of that ET day. The weekday comes from the ET parts via
`new Date(Date.UTC(y, m - 1, d)).getUTCDay()` — no second
`Intl.DateTimeFormat`, because constructing one is the expensive part (§1's 10 ms
budget) and this runs per league per planner run.

**Worked, computed in a REPL against the real ET helpers** (around the week of
Tue 2026-09-15 … Mon 2026-09-21; `end` is the last instant of the named ET day):

| `now` (ET)               | league  | window end     | span   | ET date keys planned |
| ------------------------ | ------- | -------------- | ------ | -------------------- |
| Fri 2026-09-18 12:00     | both    | Mon 2026-09-21 | 3.50 d | 0918…0921 (4)        |
| Sat 2026-09-19 12:00     | both    | Mon 2026-09-21 | 2.50 d | 0919…0921 (3)        |
| Sat 2026-09-19 23:59     | both    | Mon 2026-09-21 | 2.00 d | 0919…0921 (3)        |
| **Sun 2026-09-20 00:00** | `ncaaf` | Mon 2026-09-28 | 9.00 d | 0920…0928 (9)        |
| Sun 2026-09-20 00:00     | `nfl`   | Mon 2026-09-21 | 2.00 d | 0920…0921 (2)        |
| Sun 2026-09-20 19:59     | `nfl`   | Mon 2026-09-21 | 1.17 d | 0920…0921 (2)        |
| **Sun 2026-09-20 20:00** | `nfl`   | Mon 2026-09-28 | 8.17 d | 0920…0928 (9)        |
| Mon 2026-09-21 12:00     | both    | Mon 2026-09-28 | 7.50 d | 0921…0928 (8)        |
| Tue 2026-09-22 12:00     | both    | Mon 2026-09-28 | 6.50 d | 0922…0928 (7)        |
| Wed 2026-09-23 12:00     | both    | Mon 2026-09-28 | 5.50 d | 0923…0928 (6)        |

Scanned over August 2026 – January 2027 at 10-minute steps, the span runs from
**1.17 days** (NFL, the last moment before its Sunday 20:00 rollover) to **9.04
days** (CFB, a Sunday-00:00 window that crosses the November fall-back). The
ET-date count is **2 at minimum** (NFL on a Sunday morning: the rest of today and
Monday) and **9 at maximum**, which is where §8.4's "≤ 18 targets" comes from.

**The shortest window is the last moment before a league's Sunday rollover**, and
it is still a day and a half of board: a Sunday-afternoon NFL board covers the
rest of Sunday plus Monday's nighter, which is exactly the set of games that can
still be bet. It is never a sub-day window — clause (b) of §22.1 removed that
case, and removing it is the point: Monday's board IS Sunday night's board, so
nothing visible at 9 pm on Sunday has vanished by breakfast, and the window
narrows only by the day passing.

### 22.3 Who calls it, and what happens to `INGEST_WINDOW_MS`

| Caller                                          | Before                                                                 | After                                                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `planTargets` (src/worker/ingest.ts)            | `etDaysInWindow(now, now + INGEST_WINDOW_MS)` for BOTH leagues at once | per league: `etDaysInWindow(now, min(boardWindowEnd(league, now), now + INGEST_WINDOW_MS))` |
| `GET /api/games` default `to` (routes/games.ts) | `now + INGEST_WINDOW_MS`                                               | `boardWindowEnd(league, now)` — the route already has the league                            |
| the secondary sweep's candidate bound (§21.5)   | (would have been a new 48 h constant)                                  | `boardWindowEnd(league, now)` — the SAME window, no second horizon                          |

Every reader of `INGEST_WINDOW_MS` in the repo, listed so none is missed (line
numbers as of the plan PR):
`src/shared/constants.ts:203` (the definition);
`src/worker/routes/games.ts:11` (import) and `:118` (the default `to`);
`src/worker/ingest.ts:52` (import), `:194` and `:276` (doc comments), `:292`
(the `planTargets` call) and `:413` (the DST footnote inside
`claimDueTargets`, which M9-0 rewrites along with its 22-target budget);
`tests/worker/ingest.spec.ts:6/467/617/915`.
`src/worker/odds-api.ts` does NOT name it — its `SweepWindow` doc and its header
both say `boardWindowEnd`, and they must keep saying that. PLAN's own mentions
are in this chapter, §8.2, §8.4, §11.3 and §21.

**`INGEST_WINDOW_MS` is KEPT, and demoted to a hard ceiling** rather than
deleted. It never binds — the widest window measured is 9.04 days against a
10-day ceiling — and that is deliberate: `planTargets` walks ET day boundaries
and writes one row per day per league, so a bug in the week arithmetic that
returned a date years out would turn a cron invocation into thousands of
statements under a 10 ms CPU budget. The clamp is the blast-radius bound, exactly
as `SECONDARY_MIN_SWEEP_INTERVAL_MS` is for the credit spend. Its doc comment
says all of this, because a constant whose name no longer matches its job is
precisely the drift CLAUDE.md rule 11 exists to catch.

**The retirement rule does not change.** `planTargets` still deletes targets whose
`window_end_at` is more than `TARGET_RETIRE_AFTER_MS` (2 days) old AND which
contain no non-final game. The owner asked for a narrower window, not for faster
cleanup, and the existing rule is what keeps a postponed game's slate alive
(§7.5).

Two consequences of leaving it alone, both intended:

- **A target outside the window keeps refreshing until its own date passes.** The
  window only ever narrows day by day, from Tuesday through to the Sunday
  rollover, and a target already created keeps its cadence until the retirement
  rule takes it — so a game that leaves the BOARD keeps being ingested. Nothing
  discovered is ever un-discovered; the board is a view, not the queue.
- **At deploy there is a one-off tail.** The live database currently has targets
  up to 10 days out. M9-0 stops CREATING them past the Monday; the existing ones
  age out normally, so within ~12 days the queue is at its new size. During that
  window a handful of extra discovery targets consume refresh slots — visible as
  a slightly higher `targetsProcessed` in `GET /api/admin/jobs`, harmless against
  the 96-slot/day supply, and self-healing. No cleanup script, because a script
  that deletes `ingest_targets` rows is a script somebody runs against the wrong
  environment.

### 22.4 DST, and the edges that actually break

DST is handled by **not doing arithmetic**: the Monday is located by ET calendar
date and its end by `etMidnight(y, m, d + 1)`, which re-measures the UTC offset
around the boundary (`src/shared/time.ts` already does this two-pass for
`etDayBounds`). Adding `7 * MS_PER_DAY` would be wrong by an hour twice a year,
in the direction that silently drops or duplicates an ET date key.

Measured at the two 2026 transitions:

- **Fall back, Sun 2026-11-01** (25 h ET day): CFB at 00:30 ET → Mon 2026-11-09,
  span 9.02 d; NFL at 19:59 → Mon 11-02 (1.17 d), at 20:00 → Mon 11-09 (8.17 d).
- **Spring forward, Sun 2026-03-08** (23 h ET day): CFB at 00:30 ET → Mon
  2026-03-16, span 8.94 d; NFL at 20:00 → Mon 03-16, 8.17 d.

**The repeated hour on fall-back Sunday cannot hit either rollover.** When the
clocks go back, 01:00–01:59 ET happens twice, so an `hour` of 1 is ambiguous —
`etParts` reports the same wall clock for two different instants an hour apart.
Neither rollover hour is 1: CFB's is 0 and the NFL's is 20, and midnight and
8 pm are unaffected by a 02:00 transition. The comparison is `>=` anyway, so even
if an ambiguous hour were involved both readings would fall on the same side of
it. No special case, and none is needed.

Other edges, each a test in §22.5: a month boundary (Wed 2026-09-30 → Mon
2026-10-05), a year boundary (Sun 2026-12-27 20:00 → Mon 2027-01-04, which is
also the postseason case §8.2 cares about), and the exact rollover instants —
`hour >= rollover`, so Sunday 20:00:00.000 ET has rolled over and 19:59:59.999
has not.

### 22.5 Tests, written first

`tests/unit/time.spec.ts` (pure, node env):

- every row of §22.2's table, both leagues, asserted as an ET date key pair
  (`etDateKey(now)` … `etDateKey(boardWindowEnd(...))`) rather than as a raw
  epoch, so a failure reads as a date;
- the end is the LAST INSTANT of its Monday: `boardWindowEnd(...) + 1` is the
  `startAt` of the following ET day;
- Sunday, both leagues, at `rollover - 1 ms` and at `rollover`, for each league's
  hour — four assertions, and the CFB pair straddles ET midnight;
- **Monday at 00:00:00.000 and at 23:59:59.999 both give the FOLLOWING Monday's
  end** (clause (b)): spans of 8.00 d and 7.00 d, 8 ET date keys each;
- **Tuesday at 00:00 gives the Monday six days later — 7 ET date keys**, i.e. the
  window does NOT extend again on Tuesday. This is the assertion that pins clause
  (b) to Monday alone;
- a Sunday after the rollover and the Monday that follows it return the SAME
  instant, so the board a user saw on Sunday night is the board they see on
  Monday;
- the two DST Sundays above, and a window that CONTAINS a transition (a Tuesday
  in the week of the fall-back);
- month-boundary and year-boundary cases;
- monotonic and bounded: over a year of 10-minute steps, `boardWindowEnd` is
  always `>= now`, always an ET Monday's last instant, and the span never exceeds
  `INGEST_WINDOW_MS`;
- `etDateKeyRange(now, boardWindowEnd(...))` never exceeds 9 keys.

`tests/worker/ingest.spec.ts`:

- `planTargets` on a Tuesday creates 7 dates × 2 leagues = 14 targets, and is
  idempotent on a second run;
- `planTargets` on a Sunday at 10:00 ET creates 9 CFB dates and 2 NFL dates — the
  test that proves the leagues are planned SEPARATELY;
- `planTargets` on a Monday plans 8 dates per league — and creates none it did
  not already create on Sunday, so `created === 0` on that rerun — and does NOT
  delete the existing future targets;
- the existing slot-starvation soak test is re-based on the new target count.

`tests/worker/routes.spec.ts`:

- `GET /api/games?league=nfl` with no `to` returns a game on the closing Monday
  and does NOT return one on the Tuesday after it;
- an explicit `?to=` still overrides the default, unchanged;
- `GET /api/games/:id` returns a game OUTSIDE the current window (§22.7) — the
  assertion that stops somebody adding a window filter to the detail route.

`tests/worker/ingest.spec.ts`, the ROLLOVER BURST (§22.6, effect 3):

- seed a Sunday just before the CFB rollover, step the clock past it, and run
  `planTargets` + `claimDueTargets` for successive cron ticks: the seven new date
  targets are created at once but are drained at most `REFRESH_TARGETS_PER_RUN`
  per run (one of them through the reserved discovery slot), oldest-overdue
  first. Assert that all seven have been claimed within 7 runs of an idle queue
  and that no single run claims more than `REFRESH_TARGETS_PER_RUN`. This is the test behind the runbook's "it fills
  in over an hour or four" answer; without it that sentence is a guess.
  (Since F2, §24.7, the new dates are stamped one per discovery tick, so the
  idle-queue test runs to the last stamp, and a second test — two live slates
  at the NFL and at the CFB rollover — asserts that the live slates are claimed
  on EVERY general tick while date k drains on discovery tick k.)

### 22.6 What an operator sees, and the docs that must move with it

M9-0 is a user-visible change to a deployed app. The PR updates, in the same PR
(CLAUDE.md rule 11):

- **`docs/OPERATIONS.md`** — the line that says the refresh job "usually fetches
  today's date AND a discovery date up to 10 days out" becomes the Monday rule,
  plus a short "why did next week's games disappear?" note naming the two
  rollover instants. This is the single most likely support question.
- **`README.md`** — **none found**: grepped at plan time, the README describes
  the app and the dev loop and never states the board's range, so there is
  nothing to correct. Listed anyway so the next person does not have to grep it
  again, and so a range sentence added in the meantime gets caught.
- **`PLAN.md`** — this chapter, §8.2, §8.4, §11.3 (done).
- **`CLAUDE.md`** — rule 3's "the only place a timezone appears" sentence, which
  is otherwise false the moment `boardWindowEnd` lands (done).

The two effects to expect, stated for the runbook:

1. **The board shrinks from 10 days to at most ~9, and usually 3–7.** Nobody
   loses a bet: every game that disappears is one whose kickoff is further out
   than the owner wants shown.
2. **On Friday, next week's CFB games are not on the board at all** — they appear
   at Sunday 00:00 ET, the NFL's next week appears at Sunday 20:00 ET, and both
   STAY through the Monday that follows. Before that they are not ingested
   either: `planTargets` creates a target only for dates inside the window, so
   `games` has nothing for next week on a Friday, and that is correct rather
   than a stalled feed. Only already-created targets keep refreshing outside
   the window — the one-off deploy tail of §22.3.
3. **Next week's board fills in over about an hour or four, not at the stroke of
   the rollover.** This is the support answer, so it belongs in the runbook
   rather than being rediscovered at 1am. At the rollover the window gains SEVEN
   ET dates for that league at once, and each is a brand-new `ingest_targets`
   row. Since M13b (§24.7) a never-fetched target weighs "big" and runs ALONE,
   and since F2 (owner decision 2026-11-07, §24.7) `planTargets` stamps the new
   rows ONE PER DISCOVERY TICK (:00 :15 :30 :45), starting at the next one, so
   **the new week's dates appear over ≤ 2.5 h behind live load; live slates are
   never starved** — each date is the discovery pick of its own tick, and the
   four general ticks in five keep serving the live slates. Since M13c the
   basketball windows roll a date at every ET midnight too (NCAAB's third date,
   the NBA's second), so the Sunday 00:00 ET burst is TEN new targets (≤ 2.5 h),
   the NFL's at 20:00 ET seven (≤ 1¾ h), and every other midnight adds three
   (MLB's, NCAAB's, the NBA's: ≤ 45 min). With nothing live and nothing due (a
   fresh database, `npm run dev`) the new rows are due at once instead and
   drain one a tick. (Before F2 they were stamped `next_run_at = now` and
   drained on consecutive ticks AHEAD of the live slates, ~24–30 min with no
   live refresh; before M13b, ~60 min.) So at 00:15 ET on a Sunday a CFB board can legitimately be a
   handful of games with no lines yet, filling as the runs go by. Nothing is
   broken and nothing needs kicking; `GET /api/admin/jobs` shows the targets
   being taken. (An operator in a hurry can force it with the per-game Refresh
   button, which bumps one date to the head of the queue.)

### 22.7 What this does NOT change

The unit of ingest work (one ET date, one request — §8.2), the reschedule tiers
(§8.4), the staleness window (§8.5), the write-budget levers (§8.5/§8.6),
`BOARD_LOOKBACK_MS`, the retirement rule, the cron schedule, and every money
path. No schema change, so no migration: M9-0 adds no column and touches no
table. A rollback is a revert of the PR.

**`GET /api/games/:id` stays UNWINDOWED, deliberately.** It takes an id and
applies no `from`/`to` at all, and M9-0 must not "fix" that for symmetry. The
edit flow reads a bet's games through it (§12), so a bet placed on Sunday night
on a game the window later stops listing must still render, re-price and take an
edit right up to that game's own lock (§14.2's `NOT EXISTS` over
`bet_legs JOIN games`, which is the only thing that decides it). Bettability is decided per game by `kickoff_at`,
`status` and the line's freshness — never by whether the game is inside the
board's current window — so a narrowing window can hide a game from the LIST
without ever making an existing bet unreachable. The list route is the browse
surface; the detail route is an identity lookup.

---

## 23. MLB — a third league (M12)

Planned 2026-09-24, for the MLB postseason: the regular season ends Sunday
2026-09-27 and the Wild Card round starts Tuesday 2026-09-29. **The product
owner's target: MLB betting LIVE before the Wild Card opener, ideally on
2026-09-25/26** (§23.15). The milestones are sequenced so that a read-only MLB
board ships first, the one risky deploy step (a six-table rebuild) is verified
on the live D1 before any MLB stake exists, and money moves on MLB only once the
settlement rule for unfinished games is in, in full (M12b, back-to-back with
M12a).

**THE PLAN PR ADDS NO BEHAVIOUR AND NO SCHEMA.** It ships this chapter, the
constants of record (`TEASABLE_LEAGUES`, `SECONDARY_LEAGUES`,
`MLB_OFFICIAL_INNINGS`, `MLB_REGULATION_INNINGS`, `MLB_POSTPONED_CONFIRM_MS` —
nothing reads them yet), their `tests/unit/docs.spec.ts` assertions, the
type-only stub `src/shared/action.ts` (every body throws), and three `it.todo`
contract files. `'mlb'` is **not** added to `LEAGUES`: that would break every
`Record<League, …>` table in the repo until M12a fills them, and it is M12a's
first line. **No file under `migrations/`**: `0009` ships in M12a with the code
that writes `'mlb'` rows (CLAUDE.md rule 9).

### 23.1 Goal, and what is deliberately not in it

**Goal.** `'mlb'` as a third `League`: the real ESPN scoreboard with DraftKings'
run line (our `spread`), total and moneyline; straight bets, parlays, same-game
parlays and cross-sport parlays; a board that shows **today**; and a settlement
rule for games that are shortened, postponed or suspended.

**Settled, not up for re-litigation** (the product owner's and the
orchestrator's list; the reviewer has the same one):

1. **Primary provider only.** The Odds API never sweeps MLB (§23.10).
2. **Day-only board window**: the end of the current ET calendar date (§23.5).
3. **No teasers on MLB legs**, enforced by `TEASABLE_LEAGUES` with the EXISTING
   `TEASER_INVALID` code (§23.8). NFL + NCAAF cross-league teasers stay legal.
4. **Cross-sport and same-game parlays need no rule change** (§23.9).
5. **One migration, `0009_mlb_league.sql`, a children-first rebuild**, shipped in
   the same PR as the code that writes `'mlb'` (§23.3).
6. **A per-league ESPN URL table** keyed `Record<League, …>` (§23.4).
7. **A pure settlement rule for unfinished games in `src/shared/`** (§23.6/§23.7).
8. **A week-less board** for MLB (§23.12).
9. `REFRESH_TARGETS_PER_RUN` stays 2 (§23.11).
10. `games.season` = ESPN `season.year`; `bets.season` stays INTERNAL (rule 8c).
11. Validation messages derive their league list from `LEAGUES`.
12. `src/shared/{types,api-types,errors,constants}.ts`: the plan PR adds to
    `constants.ts` only values nothing reads yet (the M9-plan precedent, §16.2);
    every other change to the four lands in M12a, the contract PR. **No error
    code is added or removed** (§23.14).

**Out of scope, stated so it is not re-proposed:** first-5-innings / inning /
team-total markets; player props; listed-pitcher bets (every bet is an "action"
bet — DraftKings' own default); 7-inning doubleheader rules (MLB abandoned them
after 2021); an MLB correlation model; the secondary provider for MLB; a
"today + tomorrow" window (the one-line change is in §23.5 if the owner wants
it); college baseball; any change to how football settles.

### 23.2 What ESPN serves for MLB — measured 2026-09-24

Pulled live with the Worker's own User-Agent
(`site.api.espn.com/apis/site/v2/sports/baseball/mlb/scoreboard?dates=…&limit=100`).
Quoted, not paraphrased:

- **The odds block is the football shape.** Event `401817065` (CHW @ KC,
  `dates=20260924`), `competitions[0].odds[0]`: `provider.id "100"`,
  `provider.name "DraftKings"`, `details "CHW -142"`, `overUnder 9`, `spread 1.5`;
  `pointSpread.displayName "Runline"`, `pointSpread.home.close {"line":"+1.5","odds":"-144"}`,
  `pointSpread.away.close {"line":"-1.5","odds":"+119"}`;
  `total.over.close {"line":"o9","odds":"-102"}`, `total.under.close {"line":"u9","odds":"-118"}`;
  `moneyline.home.close.odds "+118"`, `moneyline.away.close.odds "-142"`, each
  with an `open` sibling. `parseLineToTenths("o9")` is `90` and `"+1.5"` is
  `15` by the existing digit surgery; the top-level `spread` is the HOME line
  (`+1.5` for home KC), which is what §8.3's fallback already assumes. 11 of the
  12 events that date carried a DraftKings block; the 12th was in progress.
- **No week, anywhere.** The payload root has no `season` and no `week` (its keys
  are `leagues`, `events`, `provider`); each event has
  `season {"year":2026,"type":2,"slug":"regular-season"}` and no `week`. So
  `games.week` is NULL for every MLB game, which the upsert already tolerates
  (`COALESCE(week, -1)` in (A)'s compare tuple, §8.5).
- **Status and inning.** A live game: `status {"period":5,"displayClock":"0:00",
"type":{"name":"STATUS_IN_PROGRESS","state":"in","detail":"Bottom 5th","shortDetail":"Bot 5th"}}`.
  A scheduled game also has `period 1`. **`displayClock` is always `"0:00"`**, so
  the one column that makes every football refresh cost a row never moves for
  baseball (§23.11). Finals over 2026-09-21…23 (33 games): `period 9` / `"Final"`
  for 30, `period 10` / `"Final/10"` twice, `period 12` / `"Final/12"` once — the
  inning count IS `period`, extras included.
- **A postponement, and its makeup, captured.** `dates=20260922` event
  `401817035` TOR @ BAL: `{"name":"STATUS_POSTPONED","state":"post","completed":false,
"detail":"Postponed"}`, `period 1`, note `"Rain - Makeup date Sep 23"`. On
  `dates=20260923` the makeup is a **NEW event id**, `401923610`, note
  `"Doubleheader - Game 1 - Makeup from Sep 22"`, and the original id is still
  listed on 09-22 as postponed. The same on 09-22 for TB @ NYY
  (`401873648`, `"Makeup from May 23"` — four months later). And in the
  POSTSEASON: `dates=20221017` ALDS Game 5 CLE @ NYY `401467558` is
  `STATUS_POSTPONED` (`"Rain - Makeup date Oct 18"`) and `dates=20221018` plays it
  as `401499418` (`"ALDS - Game 5 - Makeup from Oct 17"`). **Every makeup seen —
  three — has a new id; the two originals checked stay `STATUS_POSTPONED` on
  their own date.** A postponed game does not become final under its own id,
  and that is the fact §23.7 rests on.
- **The postseason is reachable by date.** `dates=20250930` (no `seasontype`)
  returns the four 2025 Wild Card Game 1s with
  `season {"year":2025,"type":3,"slug":"post-season"}`, no `week`, including the
  21:00 ET CIN @ LAD game (`2025-10-01T01:00Z`) under the 0930 key — the S4(a)
  ET bucketing, re-measured for baseball. An "if necessary" game that was not
  needed is simply absent afterwards: 2025 NLWC Game 3 is not on
  `dates=20251002` (3 events, all final).

- **Two captures are committed**, taken with the Worker's User-Agent:
  `docs/samples/espn-mlb-scoreboard-2026-09-24.json` — 12 events, 9
  `STATUS_SCHEDULED` with a DraftKings block and 3 `STATUS_IN_PROGRESS` without
  one (captured later that day than the pull above that saw 11 of 12 priced;
  odds vanish at first pitch) — and `docs/samples/espn-mlb-scoreboard-2026-09-22.json`
  — 16 events, no odds: 14 finals with `period 9`, MIA @ CHC `401817038`
  `"Final/12"` with `period 12`, TOR @ BAL `401817035` `STATUS_POSTPONED`
  (`state "post"`, `completed false`, `period 1`, `"Postponed"`), and the TB @ NYY
  makeup `401873648` under its own new id beside that day's scheduled TB @ NYY
  `401817034`.
- **Lines appear on GAME DAY only.** Measured the afternoon of 2026-09-24 ET:
  `dates=20260925` returns 16 `STATUS_SCHEDULED` events and NONE carries an
  `odds` array, while that same day's still-scheduled games (the list above) all
  do. ESPN publishes DraftKings' MLB lines on the day of the game. How early on
  a postseason game day is not yet observed (S6).
- **A doubleheader is two event ids.** `dates=20260925` carries CHC @ BOS twice,
  `401817104` at 17:05Z and `401817074` at 22:00Z — so `games.id =
"mlb:<eventId>"` is unambiguous, exactly as for football.

Not observed yet, and therefore a spike rather than a design input (S6, §23.17):
the payload of a rain DELAY (`STATUS_DELAYED` / `STATUS_RAIN_DELAY`?) and of a
SUSPENDED game — their `state`, and whether a suspended game keeps its id and
moves `event.date`. §23.7 is written to be correct whichever way those land.

### 23.3 Data model — `migrations/0009_mlb_league.sql`

**What changes:** four `CHECK (league IN (...))` constraints gain `'mlb'` —
`games` (0001), `bets` (0005, keeps `'mixed'`), `bet_legs` (0008) and
`ingest_targets` (0001). Nothing else: no column, no index, no trigger, no
default.

**Why it is a rebuild of SIX tables.** SQLite cannot alter a CHECK, so each
table is recreated. On D1 a parent cannot be dropped while a child that
references it exists (0005's header records the measurement, §16.2), and the
reference graph forces the set:

| Table            | Why it is in the file                                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `games`          | its CHECK                                                                                                                        |
| `game_lines`     | child of `games` with `ON DELETE CASCADE` — dropping `games` under it would DELETE every line, so it is copied and dropped first |
| `bets`           | its CHECK                                                                                                                        |
| `bet_legs`       | its CHECK; also child of `bets` (CASCADE) and of `games` (RESTRICT)                                                              |
| `ledger`         | child of `bets` (`bet_id … ON DELETE RESTRICT`) — `bets` cannot be dropped under it                                              |
| `ingest_targets` | its CHECK; no foreign key in either direction                                                                                    |

`bankrolls`, `users` and everything else are untouched. `bankrolls_bu_balance_guard`
reads `ledger` by NAME and survives the rebuild exactly as it survived 0005.

**Order, and why each step is safe.**

1. **Copy all six** into plain `CREATE TABLE x_copy AS SELECT *` tables — no
   constraints, no triggers, no foreign keys.
2. **Drop leaf-first**: `ledger`, `bet_legs`, `bets`, `game_lines`, `games`,
   `ingest_targets`. At each `DROP` the table being dropped has no remaining
   child, so its implicit `DELETE` violates nothing and **cascades into
   nothing**: `game_lines` is gone before `games` is dropped, which is the whole
   answer to "what does the CASCADE do". `DROP TABLE` fires no triggers, so
   `ledger_bd_block` does not abort the drop (0005 relied on the same SQLite
   rule).
3. **Recreate** from the current DDL with only the CHECKs widened: `games` is
   0001's plus the columns 0004 and 0007 `ALTER`ed on, **in their physical order**
   (after `updated_at`), so `pragma_table_info` is unchanged; `game_lines` likewise
   with 0007's three `*_book` columns; `bets` and `ledger` are 0005's; `bet_legs`
   is 0008's.
4. **Copy back parent-first** — `games`, `game_lines`, `bets`, `bet_legs`,
   `ledger`, `ingest_targets` — with EXPLICIT column lists, so every foreign key
   finds its parent. Plain `INSERT … SELECT`: CLAUDE.md rule 6 bans
   `OR IGNORE` / `OR REPLACE` into `ledger`, and there is nothing to ignore.
5. **Only then** recreate the indexes and the six triggers. **`ledger_ai_apply`
   does not exist while the ledger is copied back**, so no historical amount is
   re-added to `balance_cents` — which is never written at all and therefore
   still equals `SUM(ledger)` afterwards. Created before the copy, it would
   DOUBLE every balance. (`bankrolls_bu_balance_guard` would in fact abort the
   first copied row of any bankroll with a non-zero balance, because it demands
   `balance = SUM(ledger)` and the copy has only just begun — so the likely
   failure is a rolled-back file, not corrupt money. The order is the design;
   the guard is the backstop, and the spec asserts the balances either way.)
   `bet_legs_bi_one_side_per_game` is likewise created after its copy, so the
   copy is a plain copy (0008's reasoning).
6. **Drop the six copies.**

**A correction to the brief that commissioned this chapter:** 0005 does **not**
use `PRAGMA defer_foreign_keys`. Read the file: it has no PRAGMA at all. It works
purely by children-first ordering, and 0009 does the same. Deferral would not
help anyway — `RESTRICT` is checked at the statement, deferred or not (0005's
header, §16.2).

**`ingest_targets` is COPIED, not recreated empty.** Dropping it empty would be
survivable (the planner recreates every in-window date on its next run), but it
would reset `next_run_at` / `consecutive_failures` / `last_run_at` for every
target — and `last_run_at` + `last_status` of a past MLB date is exactly the
EVIDENCE §23.7's void rule reads. Twenty rows cost nothing to carry.

**The file.** Verbatim; M12a writes it. The DDL is the current schema with
comments stripped; the index and trigger statements are copied byte-for-byte
from 0001 / 0005 / 0008 so `sqlite_master.sql` comes back identical, which the
spec asserts.

```sql
-- SpicyBettingSimulator — 0009: 'mlb' as a third league (rebuild of six tables)
-- D1 (SQLite). Applied with: wrangler d1 migrations apply spicybetting [--local|--remote]
--
-- A new file, never an edit to 0001 (CLAUDE.md rule 9, PLAN.md §16.1).
--
-- WHAT CHANGES: CHECK (league IN (...)) on games, bets, bet_legs and
-- ingest_targets gains 'mlb'. Nothing else. PLAN.md §23.3.
--
-- WHY SIX TABLES: SQLite cannot alter a CHECK. On D1 foreign keys cannot be
-- switched off inside a migration, so a parent is dropped only after every
-- child: ledger (child of bets), bet_legs (child of bets and games),
-- game_lines (child of games, ON DELETE CASCADE — dropped FIRST so dropping
-- games cascades into nothing). ingest_targets has no foreign keys.
--
-- ORDER: copy all six; drop leaf-first; recreate; copy back parent-first; THEN
-- indexes and triggers — ledger_ai_apply must not exist while the ledger is
-- copied, or every historical amount is re-added to balance_cents. One file,
-- one batch, atomic: any failure rolls every statement back.

CREATE TABLE ingest_targets_copy AS SELECT * FROM ingest_targets;
CREATE TABLE games_copy          AS SELECT * FROM games;
CREATE TABLE game_lines_copy     AS SELECT * FROM game_lines;
CREATE TABLE bets_copy           AS SELECT * FROM bets;
CREATE TABLE bet_legs_copy       AS SELECT * FROM bet_legs;
CREATE TABLE ledger_copy         AS SELECT * FROM ledger;

DROP TABLE ledger;
DROP TABLE bet_legs;
DROP TABLE bets;
DROP TABLE game_lines;
DROP TABLE games;
DROP TABLE ingest_targets;

CREATE TABLE games (
  id                  TEXT    PRIMARY KEY,
  provider            TEXT    NOT NULL DEFAULT 'espn',
  provider_event_id   TEXT    NOT NULL,
  league              TEXT    NOT NULL CHECK (league IN ('nfl', 'ncaaf', 'mlb')),
  season              INTEGER NOT NULL,
  season_type         INTEGER NOT NULL,
  week                INTEGER,
  name                TEXT    NOT NULL,
  short_name          TEXT    NOT NULL,
  kickoff_at          INTEGER NOT NULL,
  original_kickoff_at INTEGER NOT NULL,
  status              TEXT    NOT NULL
                        CHECK (status IN ('scheduled','in_progress','final','postponed','canceled','unknown')),
  status_detail       TEXT,
  period              INTEGER,
  display_clock       TEXT,
  neutral_site        INTEGER NOT NULL DEFAULT 0 CHECK (neutral_site IN (0, 1)),
  home_team_id        TEXT    NOT NULL,
  home_abbr           TEXT    NOT NULL,
  home_name           TEXT    NOT NULL,
  home_logo           TEXT,
  home_rank           INTEGER,
  home_score          INTEGER,
  away_team_id        TEXT    NOT NULL,
  away_abbr           TEXT    NOT NULL,
  away_name           TEXT    NOT NULL,
  away_logo           TEXT,
  away_rank           INTEGER,
  away_score          INTEGER,
  first_seen_at       INTEGER NOT NULL,
  last_seen_at        INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  home_conference_id  TEXT    NULL,
  away_conference_id  TEXT    NULL,
  secondary_tried_at  INTEGER NULL,
  UNIQUE (provider, league, provider_event_id)
);

CREATE TABLE game_lines (
  game_id            TEXT    NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  provider           TEXT    NOT NULL,
  spread_home_tenths INTEGER,
  spread_home_price  INTEGER,
  spread_away_tenths INTEGER,
  spread_away_price  INTEGER,
  total_tenths       INTEGER,
  total_over_price   INTEGER,
  total_under_price  INTEGER,
  ml_home_price      INTEGER,
  ml_away_price      INTEGER,
  captured_at        INTEGER NOT NULL,
  seen_at            INTEGER NOT NULL,
  spread_book        TEXT    NULL,
  total_book         TEXT    NULL,
  ml_book            TEXT    NULL,
  PRIMARY KEY (game_id, provider)
);

CREATE TABLE bets (
  id                     TEXT    PRIMARY KEY,
  user_id                TEXT    NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  bankroll_id            TEXT    NOT NULL REFERENCES bankrolls(id) ON DELETE RESTRICT,
  league                 TEXT    NOT NULL CHECK (league IN ('nfl', 'ncaaf', 'mlb', 'mixed')),
  season                 INTEGER NOT NULL,
  bet_type               TEXT    NOT NULL CHECK (bet_type IN ('straight', 'parlay', 'teaser')),
  leg_count              INTEGER NOT NULL CHECK (leg_count BETWEEN 1 AND 10),
  teaser_points_tenths   INTEGER
                           CHECK (teaser_points_tenths IS NULL
                                  OR (typeof(teaser_points_tenths) = 'integer'
                                      AND teaser_points_tenths BETWEEN 30 AND 140
                                      AND teaser_points_tenths % 5 = 0)),
  stake_cents            INTEGER NOT NULL CHECK (stake_cents >= 100),
  american_price         INTEGER NOT NULL
                           CHECK (abs(american_price) <= 100000000),
  potential_payout_cents INTEGER NOT NULL
                           CHECK (potential_payout_cents BETWEEN 0 AND 100000000),
  status                 TEXT    NOT NULL
                           CHECK (status IN ('pending','won','lost','push','void','cancelled')),
  payout_cents           INTEGER
                           CHECK (payout_cents IS NULL OR payout_cents BETWEEN 0 AND 100000000),
  placed_at              INTEGER NOT NULL,
  earliest_kickoff_at    INTEGER NOT NULL,
  settled_at             INTEGER,
  cancelled_at           INTEGER,
  settle_run_id          TEXT,
  settle_attempts        INTEGER NOT NULL DEFAULT 0,
  settle_attempted_at    INTEGER,
  settle_error           TEXT,
  replaces_bet_id        TEXT,
  replaced_by_bet_id     TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  CHECK (bet_type <> 'straight' OR leg_count = 1),
  CHECK (bet_type =  'straight' OR leg_count >= 2),
  CHECK ((bet_type = 'teaser') = (teaser_points_tenths IS NOT NULL)),
  CHECK (status = 'pending' OR payout_cents IS NOT NULL OR status = 'cancelled')
);

CREATE TABLE bet_legs (
  id                  TEXT    PRIMARY KEY,
  bet_id              TEXT    NOT NULL REFERENCES bets(id) ON DELETE CASCADE,
  leg_index           INTEGER NOT NULL,
  game_id             TEXT    NOT NULL REFERENCES games(id) ON DELETE RESTRICT,
  league              TEXT    NOT NULL CHECK (league IN ('nfl', 'ncaaf', 'mlb')),
  market              TEXT    NOT NULL CHECK (market IN ('moneyline', 'spread', 'total')),
  side                TEXT    NOT NULL CHECK (side IN ('home', 'away', 'over', 'under')),
  line_tenths         INTEGER,
  original_line_tenths INTEGER,
  american_price      INTEGER NOT NULL
                        CHECK (abs(american_price) BETWEEN 100 AND 100000),
  provider            TEXT    NOT NULL,
  line_captured_at    INTEGER NOT NULL,
  snapshot_at         INTEGER NOT NULL,
  kickoff_at_snapshot INTEGER NOT NULL,
  home_abbr           TEXT    NOT NULL,
  away_abbr           TEXT    NOT NULL,
  result              TEXT    CHECK (result IS NULL OR result IN ('win','loss','push','void')),
  graded_at           INTEGER,
  UNIQUE (bet_id, leg_index),
  UNIQUE (bet_id, game_id, market),
  CHECK (market <> 'moneyline' OR line_tenths IS NULL),
  CHECK (market =  'moneyline' OR line_tenths IS NOT NULL),
  CHECK ((market = 'total') = (side IN ('over','under')))
);

CREATE TABLE ledger (
  id           TEXT    PRIMARY KEY,
  bankroll_id  TEXT    NOT NULL REFERENCES bankrolls(id) ON DELETE RESTRICT,
  kind         TEXT    NOT NULL
                 CHECK (kind IN ('deposit_initial','bet_stake','bet_payout','bet_refund','admin_adjust')),
  ref_id       TEXT    NOT NULL,
  bet_id       TEXT    REFERENCES bets(id) ON DELETE RESTRICT,
  amount_cents INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  memo         TEXT,
  UNIQUE (bankroll_id, kind, ref_id)
);

CREATE TABLE ingest_targets (
  id                   TEXT    PRIMARY KEY,
  league               TEXT    NOT NULL CHECK (league IN ('nfl', 'ncaaf', 'mlb')),
  kind                 TEXT    NOT NULL CHECK (kind IN ('week', 'date')),
  key                  TEXT    NOT NULL,
  window_start_at      INTEGER NOT NULL,
  window_end_at        INTEGER NOT NULL,
  priority             INTEGER NOT NULL DEFAULT 100,
  next_run_at          INTEGER NOT NULL,
  last_run_at          INTEGER,
  last_status          TEXT    CHECK (last_status IS NULL OR last_status IN ('ok','error')),
  last_error           TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  games_seen           INTEGER NOT NULL DEFAULT 0,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

INSERT INTO games (id, provider, provider_event_id, league, season, season_type, week,
                   name, short_name, kickoff_at, original_kickoff_at, status, status_detail,
                   period, display_clock, neutral_site,
                   home_team_id, home_abbr, home_name, home_logo, home_rank, home_score,
                   away_team_id, away_abbr, away_name, away_logo, away_rank, away_score,
                   first_seen_at, last_seen_at, updated_at,
                   home_conference_id, away_conference_id, secondary_tried_at)
  SELECT id, provider, provider_event_id, league, season, season_type, week,
         name, short_name, kickoff_at, original_kickoff_at, status, status_detail,
         period, display_clock, neutral_site,
         home_team_id, home_abbr, home_name, home_logo, home_rank, home_score,
         away_team_id, away_abbr, away_name, away_logo, away_rank, away_score,
         first_seen_at, last_seen_at, updated_at,
         home_conference_id, away_conference_id, secondary_tried_at
    FROM games_copy;
INSERT INTO game_lines (game_id, provider, spread_home_tenths, spread_home_price,
                        spread_away_tenths, spread_away_price, total_tenths,
                        total_over_price, total_under_price, ml_home_price, ml_away_price,
                        captured_at, seen_at, spread_book, total_book, ml_book)
  SELECT game_id, provider, spread_home_tenths, spread_home_price,
         spread_away_tenths, spread_away_price, total_tenths,
         total_over_price, total_under_price, ml_home_price, ml_away_price,
         captured_at, seen_at, spread_book, total_book, ml_book
    FROM game_lines_copy;
INSERT INTO bets (id, user_id, bankroll_id, league, season, bet_type, leg_count,
                  teaser_points_tenths, stake_cents, american_price, potential_payout_cents,
                  status, payout_cents, placed_at, earliest_kickoff_at, settled_at, cancelled_at,
                  settle_run_id, settle_attempts, settle_attempted_at, settle_error,
                  replaces_bet_id, replaced_by_bet_id, created_at, updated_at)
  SELECT id, user_id, bankroll_id, league, season, bet_type, leg_count,
         teaser_points_tenths, stake_cents, american_price, potential_payout_cents,
         status, payout_cents, placed_at, earliest_kickoff_at, settled_at, cancelled_at,
         settle_run_id, settle_attempts, settle_attempted_at, settle_error,
         replaces_bet_id, replaced_by_bet_id, created_at, updated_at
    FROM bets_copy;
INSERT INTO bet_legs (id, bet_id, leg_index, game_id, league, market, side, line_tenths,
                      original_line_tenths, american_price, provider, line_captured_at,
                      snapshot_at, kickoff_at_snapshot, home_abbr, away_abbr, result, graded_at)
  SELECT id, bet_id, leg_index, game_id, league, market, side, line_tenths,
         original_line_tenths, american_price, provider, line_captured_at,
         snapshot_at, kickoff_at_snapshot, home_abbr, away_abbr, result, graded_at
    FROM bet_legs_copy;
INSERT INTO ledger (id, bankroll_id, kind, ref_id, bet_id, amount_cents, created_at, memo)
  SELECT id, bankroll_id, kind, ref_id, bet_id, amount_cents, created_at, memo
    FROM ledger_copy;
INSERT INTO ingest_targets (id, league, kind, key, window_start_at, window_end_at, priority,
                            next_run_at, last_run_at, last_status, last_error,
                            consecutive_failures, games_seen, created_at, updated_at)
  SELECT id, league, kind, key, window_start_at, window_end_at, priority,
         next_run_at, last_run_at, last_status, last_error,
         consecutive_failures, games_seen, created_at, updated_at
    FROM ingest_targets_copy;

CREATE INDEX idx_games_board  ON games(league, kickoff_at);
CREATE INDEX idx_games_status ON games(status, kickoff_at);
CREATE INDEX idx_games_week   ON games(league, season, season_type, week);
CREATE INDEX idx_bets_user     ON bets(user_id, status, earliest_kickoff_at DESC);
CREATE INDEX idx_bets_bankroll ON bets(bankroll_id, status);
CREATE INDEX idx_bets_pending  ON bets(settle_attempts, earliest_kickoff_at) WHERE status = 'pending';
CREATE INDEX idx_bet_legs_bet  ON bet_legs(bet_id, leg_index);
CREATE INDEX idx_bet_legs_game ON bet_legs(game_id);
CREATE INDEX idx_ledger_bankroll ON ledger(bankroll_id, created_at DESC);
CREATE INDEX idx_ledger_sum ON ledger (bankroll_id, amount_cents);
CREATE INDEX idx_ledger_bet      ON ledger(bet_id);
CREATE INDEX idx_ingest_targets_due ON ingest_targets(next_run_at, priority);

CREATE TRIGGER ledger_bi_bankroll_exists BEFORE INSERT ON ledger
WHEN NOT EXISTS (SELECT 1 FROM bankrolls WHERE id = NEW.bankroll_id)
BEGIN
  SELECT RAISE(ABORT, 'ledger: unknown bankroll_id');
END;

CREATE TRIGGER ledger_bi_sufficient_funds BEFORE INSERT ON ledger
WHEN EXISTS (SELECT 1 FROM bankrolls WHERE id = NEW.bankroll_id)
 AND (SELECT balance_cents FROM bankrolls WHERE id = NEW.bankroll_id) + NEW.amount_cents < 0
BEGIN
  SELECT RAISE(ABORT, 'ledger: insufficient funds');
END;

CREATE TRIGGER ledger_ai_apply AFTER INSERT ON ledger BEGIN
  UPDATE bankrolls
     SET balance_cents = balance_cents + NEW.amount_cents,
         updated_at    = NEW.created_at
   WHERE id = NEW.bankroll_id;
END;

CREATE TRIGGER ledger_bu_block BEFORE UPDATE ON ledger BEGIN
  SELECT RAISE(ABORT, 'ledger is append-only');
END;

CREATE TRIGGER ledger_bd_block BEFORE DELETE ON ledger BEGIN
  SELECT RAISE(ABORT, 'ledger is append-only');
END;

CREATE TRIGGER bet_legs_bi_one_side_per_game BEFORE INSERT ON bet_legs
WHEN NEW.market IN ('spread', 'moneyline')
 AND EXISTS (SELECT 1 FROM bet_legs
              WHERE bet_id = NEW.bet_id AND game_id = NEW.game_id
                AND market IN ('spread', 'moneyline')
                AND market <> NEW.market)
BEGIN
  SELECT RAISE(ABORT, 'bet_legs: one side pick per game');
END;

DROP TABLE ledger_copy;
DROP TABLE bet_legs_copy;
DROP TABLE bets_copy;
DROP TABLE game_lines_copy;
DROP TABLE games_copy;
DROP TABLE ingest_targets_copy;
```

**`bet_legs.league` and `bet_legs_bi_one_side_per_game` need no other change.**
`bet_legs.league` is a per-leg SNAPSHOT of the game's league, so an MLB leg says
`'mlb'` forever; the trigger reads only `bet_id`, `game_id` and `market`, never
`league`, and DraftKings' MLB same-game rule is the football one (§23.9).

**Rows written.** The rebuild writes every row of six tables twice (copy, copy
back) plus every index entry on the way back. The live database holds a few
hundred games and line rows and fewer bets, so the whole file is a few thousand
of the 100,000 daily rows — but the number is MEASURED before merge, not
assumed: `docs/OPERATIONS.md` carries the one-line `COUNT(*)` query, and a
result that, × ~8, approaches 20,000 means merging on a weekday morning rather
than a Saturday.

**Deploy order and rollback.** The Deploy workflow applies 0009 before deploying
the Worker. The old Worker runs harmlessly against the widened CHECKs (it never
writes `'mlb'`). In the wrong order (a manual deploy that ships code first), the
only failure is contained: every MLB slate's upsert batch fails its CHECK, the
MLB target backs off, and football is untouched. A code rollback leaves 0009 in
place — a CHECK admitting a superset is harmless to older code. A bad APPLY is
D1 Time Travel, exactly as for 0005 (`docs/OPERATIONS.md`), and
`npm run db:reconcile -- --remote` afterwards is not optional.

**The spec** (`tests/worker/migration-0009.spec.ts`, contracts in the plan PR)
seeds through HTTP and the real triggers, re-runs the file as one batch and
asserts: every row of the six tables deep-equal; `game_lines` and `bet_legs`
COUNTS equal (the CASCADE proof); every balance unchanged and
`SUM(ledger) = balance_cents` (the doubling proof); `PRAGMA foreign_key_check`
empty; `pragma_table_info` equal for all six; every trigger and index equal by
name AND `sqlite_master.sql`; no `_copy` table left; the recreated triggers still
guard money; `'mlb'` accepted by all four CHECKs, `'nba'` refused by all four,
`'mixed'` still bets-only. `migration-0005.spec.ts` and `migration-0008.spec.ts`
compose FORWARD from M12a (0005 + 0008 + 0009, and 0008 + 0009) — re-running an
older rebuild alone would put pre-MLB DDL back.

### 23.4 ESPN client, parser and samples

**The client table** (`src/worker/espn.ts`, M12a). The file stays "the only place
that knows ESPN URLs exist" — the table is NOT in `constants.ts`, because the
browser has no business knowing a scoreboard path. It replaces the hard-coded
`/sports/football/` and the `nfl ? … : groups=80…` ternary:

```ts
interface EspnScoreboardRoute {
  readonly sport: string; // path segment: 'football' | 'baseball'
  readonly league: string; // path segment: 'nfl' | 'college-football' | 'mlb'
  readonly query: (dateKey: string) => string; // parameter ORDER pinned, §8.1
}
const ESPN_SCOREBOARD: Readonly<Record<League, EspnScoreboardRoute>> = {
  nfl: { sport: 'football', league: 'nfl', query: (d) => `dates=${d}&limit=100` },
  ncaaf: {
    sport: 'football',
    league: 'college-football',
    query: (d) => `groups=80&limit=300&dates=${d}`,
  },
  mlb: { sport: 'baseball', league: 'mlb', query: (d) => `dates=${d}&limit=100` },
};
```

`Record<League, …>` makes a fourth league a compile error instead of a silent
NCAAF URL. The NFL and NCAAF URLs must come out byte-identical (asserted). MLB
never sends `seasontype` either (§8.1's reason, and §23.2's 2025 postseason
measurement). A slate is at most ~16 events (15 games plus a makeup —
2026-09-25 has 16), so `limit=100` is ample. Game ids need no MLB special case:
a doubleheader is two ESPN event ids (§23.2), so `mlb:<eventId>` never collides.

**The parser needs no change.** `src/shared/espn.ts` is league-parameterised and
reads the fields §23.2 quotes. What M12a's
`tests/unit/espn.spec.ts` cases (listed in `tests/unit/mlb.spec.ts`) read: the two
committed captures of §23.2 — `espn-mlb-scoreboard-2026-09-24.json` for odds,
the run line, whole-number totals and a live inning, and
`espn-mlb-scoreboard-2026-09-22.json` for finals with `period` (including
`Final/12`) and the postponement. M12a captures nothing further.
`scripts/capture-espn-range.mjs` gains an `mlb` entry taking its dates from argv
(`node scripts/capture-espn-range.mjs mlb 20260922`) so the captures are
reproducible — the football entries derive theirs from an Odds API sample, and
there is none for MLB. `scripts/fixture-server.mjs` gains
`/apis/site/v2/sports/baseball/mlb/scoreboard` serving the 09-24 file.

**Status mapping is NOT changed.** `mapEspnStatus` stays league-neutral and keeps
mapping `STATUS_POSTPONED | STATUS_DELAYED | STATUS_SUSPENDED` to `postponed`.
Remapping `STATUS_DELAYED` by `state` would change football's behaviour in a
lightning delay, depends on a `state` value nobody has captured (S6), and is not
what makes MLB safe — the void rule is (§23.7). A delayed game is not bettable
(`status <> 'scheduled'`), not cancellable (§6's lock reads `status`), and not
settleable (§7.1); the only cost of the mapping is refresh cadence, which §23.7
also covers.

### 23.5 The board window: today only

```ts
boardWindowEnd('mlb', now) === etDayBounds(now).endAt - 1;
```

The inclusive last millisecond of the current ET calendar date, via
`etDayBounds` — never `now + MS_PER_DAY`, because the ET day is 25 h on
2026-11-01 (the World Series may be on) and 23 h in March.

**The type makes the wrong call a compile error.** `WEEK_ROLLOVER_ET_HOUR` becomes
`Readonly<Record<WeeklyLeague, number>>` with
`type WeeklyLeague = Extract<League, 'nfl' | 'ncaaf'>` (an `Extract` of explicit
literals, so a fourth league is NOT silently weekly), and `boardWindowEnd`
becomes an exhaustive `switch (league)` with a `never` default: `case 'mlb'`
returns the day end; `case 'nfl': case 'ncaaf':` run §22 unchanged. A documented
no-op MLB entry in the rollover table was the alternative and was rejected: it
would compile, and it would be read.

**Consequences, all accepted:**

- The planner creates ONE `mlb:date:YYYYMMDD` target per ET day (§8.2's unit of
  work, unchanged). Yesterday's target is not deleted at midnight — the
  retirement rule (§22.3) keeps it until its games are final plus two days — so
  for an hour or two after midnight a late West-coast game keeps yesterday's
  target live while today's is created.
- **Tomorrow's games are invisible until 00:00 ET — and this loses nothing**:
  ESPN carries no MLB line before game day (§23.2, measured), so a day-before
  board would be games without prices. The owner asked for "that day".
- **Until DraftKings posts, the board shows today's games with no bettable
  cells** — "line not posted yet", the normal §14.9 state. The target is on the
  +60 min tier (a game within 48 h), so a line posted in the morning is on the
  board within the hour, and on the +15 min tier from 3 h before first pitch. If that changes, the
  one-line change is `etDayBounds(now).endAt` → the end of the NEXT ET day
  (`etDayBounds(etDayBounds(now).endAt).endAt - 1`); the planner then creates two
  MLB targets, and §23.11's arithmetic gains one discovery target.
- `BOARD_LOOKBACK_MS` (12 h) still applies, so at 09:00 ET last night's finals
  are on the board. `GET /api/games/:id` stays unwindowed (§22.7).
- `expectedRefreshMs` / `lineStaleAfterMs` are kickoff-relative and
  league-neutral, and need no change: an MLB game is inside 48 h of first pitch
  whenever it is on the board, so its line has the 3 h window.

### 23.6 Settlement: shortened and unfinished games

**The house rules we model** — DraftKings Sportsbook, baseball "General Rules"
(the retail house-rules PDF, © 2021, "Baseball — General Rules", p. 45:
<https://www.goldennugget.com/globalassets/lake-charles/_pdfs/draftkings-gnlc-retail-house-rules.pdf>),
**transcribed** from the rendered page — the PDF's text layer did not extract, so
this was read off the page image, not copy-pasted; wording is as printed, `[…]`
marks elisions, bold is the PDF's own. DraftKings' online rules page
(`sportsbook.draftkings.com/help/sport-rules/baseball`) returned 403 and was not
compared:

> - Game must start on the scheduled day (local stadium time) for bets to have action.
> - Bets on games suspended after they have started will have action as long as the game is resumed within 36 hours of the original start time. […]
> - **Moneyline** – "4.5 innings rule" - For bets to have action, the game must go at least 5 full innings (4.5 innings if the home team is ahead). […]
> - **Total Runs** – "8.5 innings rule" – For bets to have action, the game must go at least 9 full innings (8.5 innings if the home team is ahead), unless the result is already determined, and the game is official.
> - **Run Line** - For bets to have action, the game must go at least 9 full innings (8.5 if the home team is ahead).
> - **Playoff Game Rule** - In the case of a halted playoff game (or postseason tournament game), all wagers have action until the completion of the game, as determined by the league's governing body.
> - All bets include extra innings unless otherwise stated.

**Our precision.** ESPN gives us, for a final game, the inning it ended in
(`status.period`) and the score. It does not reliably give half-innings or outs.
So "4.5 innings if the home team is ahead" collapses to `period >= 5` (a game
called in the 5th with the home side ahead is official; one that is not official
is SUSPENDED by MLB's own rules and never reaches `final`), and "8.5 innings" to
`period >= 9` (a home team that does not bat in the 9th still ends in period 9).
The residual imprecision — a game called mid-top-of-the-9th is graded as
complete — is stated, not modelled.

**The decision table.** `MLB_OFFICIAL_INNINGS = 5`, `MLB_REGULATION_INNINGS = 9`.

| Our status                              | `period`        | Moneyline                                              | Run line (`spread`) | Total                                                                              |
| --------------------------------------- | --------------- | ------------------------------------------------------ | ------------------- | ---------------------------------------------------------------------------------- |
| `scheduled` / `in_progress` / `unknown` | —               | pending                                                | pending             | pending                                                                            |
| `final`                                 | NULL            | pending (undecidable → `stuck[]`)                      | pending             | pending                                                                            |
| `final`                                 | `>= 9` (extras) | graded                                                 | graded              | graded                                                                             |
| `final`                                 | `5 … 8`         | graded                                                 | **void**            | graded **if already decided** (runs > line: over wins, under loses), else **void** |
| `final`                                 | `< 5`           | **void**                                               | **void**            | **void** — not an official game, so "already determined" never applies             |
| `postponed` (incl. delayed / suspended) | —               | pending, then void once maintenance cancels it (§23.7) | same                | same                                                                               |
| `canceled`                              | —               | void                                                   | void                | void                                                                               |

"Already decided" is `(home + away) * 10 > line_tenths` — integer tenths, so a
whole-number total with runs EQUAL to it is not decided (another run would have
made it an over). A final at `>= 9` pushes on an exact whole number exactly as
today (`gradeTotal`'s `===`). An MLB game cannot end tied (none of the 33 finals in
§23.2's pull was), and if ESPN ever reported one the moneyline would push through
`gradeMoneyline`'s existing tie branch — no new code. Extra innings count toward
totals and the run line (DraftKings' last bullet), which `period >= 9` already
includes.

The `< 5` total is void even when already decided: DraftKings' total rule
requires the result to be determined **and the game official**, and a game under
five innings is not official — the same reason its moneyline is void.

**In the POSTSEASON the two shortened-game rows (`5 … 8`, `< 5`) never occur.** A halted
playoff game is suspended and completed (MLB's rule; DraftKings' Playoff Game
Rule gives it action throughout), so a playoff `final` always has `period >= 9`.

**All of it ships in M12b, before betting opens.** Betting opens on 2026-09-25
and the regular season runs to 2026-09-27, so a rain-shortened game IS reachable
in that window, and there is no tool that could settle one held pending (an
admin's `retry-settlement` would regrade the same final, and `adjust` never
closes a bet). `undecidable` therefore means exactly one thing FOR MLB: a `final` whose
`period` is NULL (basketball has its own case, a final short of regulation, §24.11) — unparseable, never observed — which takes the §7.1
`settle_attempts` path to `stuck[]`.

**The seam — `gradeLeg` stays league-unaware.** `src/shared/action.ts` (stubbed in
the plan PR) computes a GAME-level verdict; `gradeLeg` applies it generically:

```ts
export type MarketAction = 'action' | 'no-action' | 'no-action-unless-decided';
export type GameAction =
  | { kind: 'graded'; markets: Readonly<Record<Market, MarketAction>> }
  | { kind: 'undecidable'; reason: string };
export const FULL_ACTION: GameAction; // every market 'action'
gameAction(league: League, game: { status; period }): GameAction; // exhaustive switch
mlbGameAction(game: { status; period }): GameAction; // the table above
totalDecided(homeScore, awayScore, lineTenths): boolean;
```

`grading.ts` (M12b) gains `interface GradableGame extends GameResult { readonly
action: GameAction }` — `GameResult` in the frozen `types.ts` is NOT widened.
**`action` is REQUIRED**, on `gradeLeg`, `gradeBet`'s map
(`ReadonlyMap<string, GradableGame>`) and `projectLeg` alike. An optional field
defaulting to `FULL_ACTION` would fail OPEN: a production call site that forgot
it (`gradeSettleableBet` in `settle.ts`, `projectLeg` in `src/worker/bets.ts`) would
grade an MLB Final/7's run line and pay it. Required, a missed site is a compile
error. The existing `grading.spec.ts` vectors, which are all football, gain a
test-only helper `full(result) = { ...result, action: FULL_ACTION }` — a
mechanical change, every expected value untouched. The order inside `gradeLeg`
becomes:

```
canceled                                  -> void          (unchanged, first)
status !== 'final'                        -> pending       (unchanged)
action.kind === 'undecidable'             -> pending       (NEW; pendingReason names the game)
action.markets[leg.market] === 'no-action' -> void         (NEW; no score needed)
scores not gradeable integers             -> pending       (unchanged)
'no-action-unless-decided' && !totalDecided -> void        (NEW; totals only)
otherwise                                 -> §5.7          (unchanged)
```

Why here and not in `settle.ts`: `gradeBet` grades the legs itself, and the
verdict is per MARKET, so a per-game `GameResult` map cannot express "moneyline
graded, run line void" for a same-game parlay on one shortened game. A game-level
object in the map CAN, and it keeps §7.3's contract readable in one place. Why not
a `league` field on `GameResult`: then `gradeLeg` would learn baseball; this way
it learns only "a market can have no action", which is a sportsbook concept, and
`action.ts` is the one file that knows which league implies what.

**Rule 7 holds.** The LINE is still `bet_legs.line_tenths`. `period` is a GAME
fact read beside the score: §7.2's query gains ONLY `g.period AS g_period`.
**The league comes from `bet_legs.league`**, which `loadLegsForBets` already reads
into the snapshot (`settle.ts` `LegDbRow.league`; `projectLeg`'s snapshot in `src/worker/bets.ts` for the
projection) — one source, not two. It is authoritative because it cannot
disagree: it is snapshotted from the game row at placement, a game's league is
part of its id (`"<league>:<eventId>"`, §3.1) and never changes, and every leg on
one game therefore carries the same value. `loadLegsForBets` builds
`{ status, homeScore, awayScore, action: gameAction(snapshot.league, { status, period }) }`.
`settle.ts` still imports no `game_lines` accessor. The OPEN-bet projection
(`bets.ts` → `projectLeg`, also serving `players.ts`) builds the same object from
its own join, so a shortened final shows its void legs before settle runs.

**§7.1 is unchanged**: selection still waits for every leg's game to be `final`
or `canceled` (a leg that already LOST ends the bet earlier through §7.1b). A shortened game is `final`, so it is selected; a postponed one is
not, until maintenance cancels it.

**The cross-sport trace the reviewer will ask for.** A parlay: MLB over 8.5 on a
game that ends Final/7 with 6 runs, plus an NFL spread that LOSES. Legs grade
`void` (not decided) and `loss`. `gradeBet` step 1 finds no pending leg; **step 2
(`gradeBet` step 2 in `grading.ts`, `if (graded.some((l) => l.grade === 'loss'))`) returns `lost`,
payout 0**, before step 3's survivor count is reached. A void leg never
rescues a losing parlay. Had the NFL leg WON, step 3 keeps one survivor and the
bet is `won` at the NFL leg's price alone, with `american_price` written back
(§7.4). Both are `settle.spec`-level cases in `tests/worker/mlb.spec.ts` (M12b).

### 23.7 Postponed and suspended games, and the rain-delay race

**The rule.** A postponed MLB game is voided (maintenance sets `status =
'canceled'`; the next settle run voids its legs) once ESPN has STILL called it
postponed on a successful fetch of its own ET date made at least
`MLB_POSTPONED_CONFIRM_MS` (3 h) after that date ended — i.e. at or after 03:00
ET the next morning. Not after `VOID_AFTER_MS` (7 days): §23.2 found every makeup
it could see — three, regular season and postseason alike — played under a NEW
event id, so the original will never become final and holding its
stakes a week achieves nothing. It matches DraftKings' "must start on the
scheduled day".

**Why "evidence", and not "the ET day is over".** "Postponed and the day is
over" is not safe on its own, because of how the refresh cadence treats a
postponed game. Walk it:

| ET              | What happens                                                                                                                                                                                                              | Without the evidence rule                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| D 19:05         | first pitch; `in_progress`; target on the +15 min tier                                                                                                                                                                    |                                                                     |
| D 22:40         | rain delay; if ESPN calls it `STATUS_DELAYED` we store `postponed`; if it is the slate's last unfinished game, `computeNextRunAt` (which gives a postponed game NO kickoff grace) schedules the next run +6 h = D+1 04:40 |                                                                     |
| D+1 00:30       | play resumes                                                                                                                                                                                                              | not seen — no fetch until 04:40                                     |
| D+1 02:30       | final                                                                                                                                                                                                                     | not seen                                                            |
| D+1 04:30 (EDT) | maintenance (`30 8 * * *` UTC)                                                                                                                                                                                            | row still says `postponed`, day is over → **voids a finished game** |

So the rule requires evidence observed AFTER the latest instant a game could
still be resuming, and the planner is made to produce that evidence on time:

1. **Maintenance** (`src/worker/maintenance.ts`, M12b) adds one branch to
   `AUTO_VOID_PREDICATE`, bound to `MLB_POSTPONED_CONFIRM_MS`:

   ```sql
   OR (league = 'mlb' AND status = 'postponed'
       AND EXISTS (SELECT 1 FROM ingest_targets t
                    WHERE t.league = games.league
                      AND games.kickoff_at >= t.window_start_at
                      AND games.kickoff_at <  t.window_end_at
                      AND t.last_status = 'ok'
                      AND t.last_run_at >= t.window_end_at + :confirmMs))
   ```

   "Its own ET date" is the target whose window contains the game's CURRENT
   `kickoff_at`. `window_start_at` / `window_end_at` were computed by
   `etDayBounds` when the target was planned, so the SQL needs no timezone and
   the 23 h / 25 h days are already right. `last_status = 'ok'` is written only
   after the slate's upsert succeeded (§8.4). So on that post-day fetch ESPN
   either still listed the game as postponed — the §23.2 case, the original stays
   on its date — or no longer listed it on that date at all, in which case the
   row is merely STALE: nothing refreshed it. The void is right in both cases —
   a game its own date's slate no longer carries was not played on that date
   either — but only the first is "ESPN said postponed". What the rule does
   guarantee is the direction that matters: had that fetch carried the game as
   final or in progress, the upsert would have written it, and the row would not
   match. The `status_detail` written is `'auto-void: MLB postponed, not played
on its date'`. The 7-day branch is untouched and still covers every league.

2. **The planner** (`computeNextRunAt` in `src/worker/ingest.ts`, M12b) caps the
   next run of a target that holds an unfinished game at
   `postponedVoidConfirmAt(league, target.windowEndAt)` — `windowEndAt + 3 h` for
   MLB, `null` (no cap) for football — whenever that instant is still ahead:
   `next = min(tierNext, max(now + REFRESH_LIVE_MS, confirmAt))`. The cap only
   ever makes a run EARLIER, binds only in the six hours before 03:00 ET, and
   costs at most one extra ESPN request per MLB date. In the walk above the next
   run is 03:00, which sees the final, and nothing is voided.

3. **`canceled` becomes terminal in the ingest upsert** (M12b). ESPN keeps
   publishing the original event as `STATUS_POSTPONED` on its date (§23.2 — the
   09-22 slate still lists it on 09-24), and an MLB target lives two days past
   its date, so without this the very next refresh flips `canceled` back to
   `postponed` — possibly before the 08:35 UTC settle run sees it. (A)'s guard
   becomes `(games.status <> 'final' OR excluded.status = 'final') AND
games.status <> 'canceled'`, and (B)'s gains `AND status <> 'canceled'`, so
   the auto-void `status_detail` survives too. This is league-neutral and closes
   the same (narrower) window for §7.5's 7-day voids; nothing legitimately
   un-cancels a game whose bets may already be void. It can only REMOVE writes,
   and the §8.5 rows-written table gains the row "canceled game re-reported: 0".
   **Its one real behavioural change, for football:** a game auto-voided by
   §7.5's "not seen > 2 d" branch that ESPN later re-lists stays `canceled`
   forever, so it can never be bet on again. That branch needs 7 days past the
   original kickoff AND 2 days unseen, so a re-listing would be 9+ days late for
   a game with a fixed date — negligible, and stated so it is not a surprise.

**What happens if the evidence never arrives** — the target fails, or slot
contention delays the 03:00 run past 04:30: the game is voided at the NEXT
morning's maintenance instead. The failure mode of every step is "a day late",
never "wrong". Two contracts pin it (`tests/worker/mlb.spec.ts`): a failed
confirm fetch followed by a later OK fetch voids at the NEXT maintenance run;
and a past MLB target holding a `postponed` game is NOT retired by
`planTargets` (its `NOT EXISTS … status NOT IN ('final','canceled')` guard,
the retire guard in `planTargets`, `ingest.ts`), so the evidence can still arrive, and IS retired once the
game is `canceled`. The slack is 1 h 30 m under EDT (03:00 EDT is 07:00 UTC; maintenance
is 08:30 UTC) and 30 minutes under EST — i.e. only the World Series games after the
2026-11-01 fall-back, when there is one game a day and nothing else competes for
the slot.

**The residual of the race closure, and its direction.** 03:00 ET is a bet on
play not resuming later than that, not a proof. A late game — a West-coast start
at 22:10 ET with a long delay — that ESPN still reports delayed (→ `postponed`)
on the 03:00 ET fetch is voided at the 04:30 run, and canceled-terminal keeps it
voided even if it then finishes. The error is always a REFUND of a bet that
might have been graded, never a payout on a game that was not played: stated,
not modelled, like the mid-top-of-the-9th residual in §23.6.

**Deliberate simplifications, safe because the money is fake:**

- **Suspended games are voided like postponed ones** (both map to `postponed`).
  DraftKings lets a suspended game resumed within 36 hours stand, and gives a
  halted PLAYOFF game action until completion. If ESPN keeps a suspended game's
  id and moves `event.date` to the resumption day, our rule already lets it
  stand — the evidence is read against the CURRENT `kickoff_at`, which is why the
  SQL uses `kickoff_at` and not `original_kickoff_at`. If ESPN leaves the date,
  we void where DraftKings would not. The last suspended MLB postseason game was
  2008; S6 records whichever ESPN does when it next happens.
- **A game rescheduled under the SAME id** (never observed; 3 of 3 used a new
  id) that ESPN flips back to `scheduled` before 03:00 would keep its bets, which
  then grade on the rescheduled game. The maintenance stats name any MLB game
  whose `kickoff_at` ET date differs from its `original_kickoff_at` ET date
  (`stats.mlbRescheduled[]`), so a human sees it rather than a rule guessing.
- **An "if necessary" playoff game that is not needed** vanishes from the feed
  (§23.2). DraftKings does not price those in advance; if one ever carried a
  bet, §7.5's dropped-from-feed rule voids it after 7 days.

### 23.8 Teasers

`TEASABLE_LEAGUES = ['nfl', 'ncaaf']`, in `constants.ts` since the plan PR.
Teasability today is by MARKET only (`TEASABLE_MARKETS`, `validate.ts:83`), and
`validatePlaceBet` never sees a leg's league — the request carries `gameId`,
`market`, `side`. So:

- **Pure helper** (M12a): `isTeasableLeague(league: League): boolean` in
  `validate.ts`, reading the constant. One definition for server and client.
- **Server** (M12b): `applyTease` (`src/worker/bets.ts`) runs on `ResolvedLeg`s, whose
  `league` came from the `games` row (`bets.ts:619`). A leg with
  `!isTeasableLeague(leg.league)` throws `AppError('TEASER_INVALID', 'MLB legs
cannot be teased.', { field: 'legs[i]' })` — 400, before any statement is built,
  so no money moves. A game's league never changes, so this is not a
  read-then-write race and needs no SQL guard. An EDIT into such a teaser takes
  the same path. **No error code is added.**
- **Client** (M12c): `GameCard.tsx`'s `unteasable` becomes
  `teasing && (cell.market === 'moneyline' || !isTeasableLeague(game.league))`
  with its own hint; `teaseText` (in `state/slip-preview.ts`) renders "MLB can't be teased"
  for such a leg instead of silently dropping it (the same rule it applies to a
  moneyline today); `slip-preview.ts`'s `computePreview` returns an error for a
  teaser slip holding one, because slip legs DO carry `league`.

### 23.9 Same-game and cross-sport parlays — no rule change

- **Cross-sport**: `betLeagueOf` (`bets.ts`) labels a bet whose legs span
  leagues `'mixed'` — an MLB + NFL parlay is `'mixed'` exactly as NFL + NCAAF is
  (M5b). `bets.season` is the earliest-kickoff leg's season, INTERNAL only
  (rule 8c).
- **Same-game**: rule 8f — one side pick (spread OR moneyline) plus one total per
  game — is exactly DraftKings' MLB same-game rule ("run line OR moneyline, plus
  total"). `legsConflict`, `sameGameConflict`, the `bet_legs` UNIQUE
  (`(bet_id, game_id, market)` then, `(…, side)` since 0014)
  and `bet_legs_bi_one_side_per_game` are league-blind and stay so. **No
  correlation model**: refusing run line + moneyline IS the correlation guard,
  as for football (§5.2c). A run-line + total parlay on a SHORTENED game grades
  with the run line void and the total per §23.6 — one or zero survivors,
  handled by `gradeBet` step 3 as it stands.
- **Doubleheaders** are two game ids (§23.2), so a same-game parlay can never
  straddle them.

### 23.10 The secondary provider does not sweep MLB

`SECONDARY_LEAGUES = ['nfl', 'ncaaf']`, in `constants.ts` since the plan PR, with
`type SecondaryLeague`. M12a keys everything the sweep touches on it:
`runSecondary`'s loop (`secondary.ts:180`, today `for (const league of LEAGUES)`),
`sweepSecondary(league: SecondaryLeague, …)`, `CLAIM_SQL: Record<SecondaryLeague, …>`
(`secondary.ts:219`), `ODDS_API_SPORT_KEY` (`src/worker/odds-api.ts:62`), `buildOddsUrl`,
`fetchOdds`. With `League` there, `secondary.ts:570`'s
`league === 'nfl' ? nfl_last_sweep_at : ncaaf_last_sweep_at` would have silently
throttled an MLB sweep on the NCAAF column — the narrowed type makes that a
compile error. **No `mlb_last_sweep_at` column, no `CLAIM_SQL` entry, no sport
key.** §21.1 item 2 and §21.5's candidate query name the two football leagues
already, so they need no edit.

Why: 500 credits a month at 3 credits a sweep cannot fund a sport that plays
every day (a sweep per MLB day is 90 credits a month on its own, before any
re-sweep), and §21.7's pass-1 matcher ignores start time, so a series — the same
two teams three days running, twice in one day in a doubleheader — collides.

**What `job_runs.stats.secondary` shows: MLB is ABSENT from `sweeps[]`**, not a
`skipped: 'not-eligible'` row. That is §21.2's own precedent — "there is no
`skipped: 'disabled'`": an entry for a league that can never sweep is a row an
operator has to learn to ignore, and a new `SweepSkipped` member is a contract
change for no information. `docs/OPERATIONS.md` says "MLB is primary-only"
where it describes the stats.

### 23.11 Scheduling and write budget

**Targets.** In-window targets are §22's football count plus ONE: at most
9 + 9 + 1 = **19** (Sunday after the NFL rollover), 15 on a Tuesday. Past MLB
dates linger on the +24 h tier until retired two days after their date — two or
three rows, one slot-use a day each. Discovery demand at the widest point:
17 non-live football targets × 4/day + ~2 lingering MLB × 1/day ≈ **70 of the 96**
slot-uses the reserved slot alone supplied — it fits, because that slot served
discovery however many targets were live. (Since M13b the supply is the 96
discovery-first ticks a day, §24.7: the same number, reserved in time.)

**Live contention, accepted.** The MLB day target is "live" (a game in progress
or within 3 h) from ~10:00 to ~01:00 ET every day. Slot 1 alternates among live
targets, so on a CFB Saturday or an NFL Sunday each live target is refreshed
every **30 minutes** instead of 15, and on a Thursday or Friday night with a CFB
game, TNF and MLB all live, every **45 minutes**. §8.4 already accepts this for
two live targets — "settlement tolerates that (it is a fake-money app, and the
settle job runs independently of ingest)" — and the cost is score freshness and
a later settlement, never a wrong one. Raising `REFRESH_TARGETS_PER_RUN` to 3 is
the fix, and **Spike S1 (unmeasured ingest CPU) is what gates it** — an MLB
slate is ~15 events and ~45 statements against CFB's 86 and ~172, so it is not
the target that will blow the 10 ms budget, but nobody has measured the one that
might.

**Rows written.** MLB is CHEAPER per live refresh than football:
`display_clock` is always `"0:00"` (§23.2), so the (B) live update writes only
when the score or the inning changes. Per game per day: first insert 6, two
status transitions 8, ~9 inning changes + ~8 scoring changes ≈ 17 (B) rows, a
few L3 touches, and pre-game line rows (L2 stops them at first pitch) — about
20–25 over a morning of 45-minute touches and price moves. ≈ **55 rows/game**,
× 15 games ≈ **850**, plus the MLB target's reschedules (≤ 96 × 2 = 192) ≈
**1,050/day ESTIMATED, about 1% of the cap** (MEASURED in M12a: 684 + ≤ 192 ≈
900, below). Upper bound, every game changing on every
refresh for all 96: 15 × 96 + 15 × 32 line touches + 210 ≈ 2,100. The
postseason is 1–4 games a day. The §8.6 table gains the row; the CFB-Saturday
figure is unchanged.

**The regression test** (`tests/worker/mlb.spec.ts`, M12a) drives 15 games
through 96 refreshes — scheduled, then live, then final — with the score and
inning moving on every refresh **during which that game is live**. The
assumption behind the bound: a game is live for ~3 h, i.e. about **12 of the 96**
15-minute refreshes, staggered across the day like a real slate (the CFB test's
four kickoff waves). That is the realistic worst case, and it is why the bound
sits well under the ~2,100 upper bound above, which assumes every game changes
on all 96 refreshes — a day that cannot happen, since no game is live for 24 h.
It asserts **< 1,000** rows, cross-checked against
an `env.DB.batch` probe. 1,000 is the CFB measurement scaled (2,979 × 15/86 ≈ 520)
with the same ~2× headroom the CFB bound has; it is **to be measured**, and the
measured value is recorded in the PR. **Measured in M12a: 684 rows** (games +
lines; the target's reschedules are the separate ≤ 192 above). If it exceeds 1,000 the arithmetic above
is wrong and is re-derived — the bound is not raised to fit. The CFB `< 5,000`
assertion stays as it is, beside it.

### 23.12 UI

| Where                                                            | Change                                                                                                                                                                             | Milestone |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| League tabs, leaderboard, My Bets                                | none — all built from `config.leagues` / `LEAGUE_LABEL`, so MLB appears when `LEAGUES` gains it                                                                                    | M12a      |
| `labels.ts` `LEAGUE_LABEL` / `LEAGUE_BADGE` / `BET_LEAGUE_LABEL` | `mlb: 'MLB'` in all three (the `Record<League, …>` types force it)                                                                                                                 | M12a      |
| `BET_LEAGUE_LABEL.mixed`                                         | `'NFL + NCAAF'` → `'Mixed'` — it would be false for MLB + NFL. `BetSlipBar`'s `leagueSummary` already builds "NFL + MLB" from the legs                                             | M12a      |
| `gameClockLabel`                                                 | gains `league`; MLB in progress renders `statusDetail` ("Bottom 5th") or `Inning ${period}`, never `Q5 · 0:00`. Football unchanged                                                 | M12c      |
| `routes/meta.ts` `currentSeason`                                 | a third key (`ConfigResponse.currentSeason` is `Record<League, …>`, additive on the wire)                                                                                          | M12a      |
| `GamesPage.tsx` week picker                                      | hidden when the league has no weeks (`BOARD_HAS_WEEKS`, a `Record<League, boolean>` in `src/web/lib/grouping.ts`); `groupBoardGames` groups MLB games by their ET date (see §12.3) | M12c      |
| `GameCard.tsx` market heads                                      | "Run line" instead of "Spread" for MLB (`MARKET_HEAD_LABEL`, a `Record<League, …>` in `labels.ts`)                                                                                 | M12c      |
| teaser mode                                                      | §23.8's three client changes                                                                                                                                                       | M12c      |
| My Bets grouping                                                 | none — `groupBetsByWeek` buckets by `(bet.league, footballWeekStart)`, a local Tuesday-anchored calendar week that is as good a bucket for MLB bets as for anything else           | —         |
| default board league                                             | stays `'nfl'`                                                                                                                                                                      | —         |

**Status: M12c DONE 2026-09-24.** As shipped: `gameClockLabel(league, status,
statusDetail, period, displayClock)` — MLB returns ESPN's `statusDetail` as is
("Top 7th", "Bottom 1st", "Final/12", "Postponed", "Scheduled", all from the
committed samples), `Inning N` only for a live game with no detail; football is
pinned byte-identical in `labels.spec.ts`. The MLB day groups are **US Eastern**
dates (`groupBoardGames`, via the shared `etDateKey`), not the viewer-local
`groupGamesByLocalDate` the row above first named: the board is an ET day
(§23.5), and a viewer-local key would put a 10:15 PM EDT first pitch under
tomorrow for anyone east of New York. `boardEmptyCopy` gives MLB "lines post on
game day" instead of "try another week". Teaser mode: the cell reason is
`unteasableReason(league, market)` in `lib/lines.ts`, and `teaseText` moved from
`BetSlip.tsx` to `state/slip-preview.ts` so it is unit-tested; the preview's MLB
error is checked BEFORE `validatePlaceBet`, so a one-leg MLB teaser is told the
rule rather than "add a leg". My Bets is unchanged, as the row above says.

The board query for MLB is `?league=mlb&season=<config.currentSeason.mlb>` with
no `week`; postseason games are `season.type 3` of the same `season.year`
(§23.2), so the default season finds them. **A browser tab open across the M12a
deploy** receives `leagues: [..., 'mlb']` from `/api/config` while running the
old bundle: the third tab renders with an empty label until reload. Cosmetic;
the SPA and the Worker deploy together, so a reload fixes it.

### 23.13 Tests, written first

The plan PR lands the contracts: `tests/unit/mlb.spec.ts` (every row of §23.6's
table, `totalDecided`, the gradeBet traces, `postponedVoidConfirmAt` with DST,
`boardWindowEnd('mlb')` with both DST Sundays, `isTeasableLeague`, the parser on
the two committed MLB captures, `espn-mlb-scoreboard-2026-09-24.json` and
`-2026-09-22.json`), `tests/worker/migration-0009.spec.ts` (§23.3), and
`tests/worker/mlb.spec.ts` (ingest, the race, canceled-terminal, settlement,
placement). The milestone that discharges each — M12a or M12b — is named in its
`describe`.

**Every existing test whose two-league facts change**, so none is discovered by
CI:

| File                                                                   | What moves                                                                                                                                                           | In     |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `tests/worker/ingest.spec.ts`                                          | planner counts `:501/:508/:656` (18 → 19) and the §22.5 per-weekday counts (+1); the soak at `:1882` (target count read from the planner, not a literal)             | M12a   |
| `tests/worker/routes.spec.ts`                                          | `:114` `currentSeason` gains `mlb: null`; the default-window cases gain an MLB one                                                                                   | M12a   |
| `tests/worker/migration-0005.spec.ts` / `-0008`                        | compose forward through 0009                                                                                                                                         | M12a   |
| `tests/worker/schema.spec.ts`                                          | `'mlb'` accepted on four tables; the two `*_last_sweep_at` column assertions STAY (no MLB column)                                                                    | M12a   |
| `tests/worker/secondary.spec.ts`                                       | a gapped MLB game is never swept; `sweeps.length` stays 2                                                                                                            | M12a   |
| `tests/unit/time.spec.ts`                                              | `boardWindowEnd('mlb')`; every §22.2 football row unchanged                                                                                                          | M12a   |
| `tests/unit/espn.spec.ts` / `validate.spec.ts`                         | the MLB sample; league error messages derived from `LEAGUES`                                                                                                         | M12a   |
| `tests/web/grouping.spec.ts:129-137`, `labels.spec.ts`                 | `'NFL + NCAAF'` → `'Mixed'` (M12a); the innings clock label (M12c)                                                                                                   | M12a/c |
| `tests/unit/grading.spec.ts`                                           | `action` is REQUIRED: every existing (football) vector is wrapped in a test helper `full()` = `FULL_ACTION`, expected values untouched; the full §23.6 table's cases | M12b   |
| `tests/worker/settle.spec.ts` / `maintenance.spec.ts` / `bets.spec.ts` | untouched cases stay green; MLB cases live in `tests/worker/mlb.spec.ts`                                                                                             | M12b   |
| `tests/web/slip-preview.spec.ts`                                       | a teaser slip with an MLB leg is an error                                                                                                                            | M12c   |
| `tests/unit/docs.spec.ts`                                              | the five constants (plan PR, done); any new stale phrase                                                                                                             | plan   |

### 23.14 File-by-file, and who owns what

`src/shared/{types,api-types,errors,constants}.ts` are frozen (§16) and re-open
for M12a ONLY: `types.ts` gains `'mlb'` in `LEAGUES`; `constants.ts` narrows
`WEEK_ROLLOVER_ET_HOUR` to `WeeklyLeague` (its five MLB values landed with the plan
PR); `api-types.ts` changes by type inference alone (`League` widens); `errors.ts`
does not change — **no error code is added, removed or repurposed**:
`GAME_NOT_BETTABLE` (the M12a gate), `TEASER_INVALID` (MLB teasers) and the
existing void/pending machinery mean exactly what M12 needs. M12b and M12c touch
none of the four.

| File                                                            | M12a                                                                                                                      | M12b                                                                                             | M12c                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| `migrations/0009_mlb_league.sql`                                | **new**, §23.3 verbatim                                                                                                   | —                                                                                                | —                                                      |
| `src/shared/types.ts`, `constants.ts`                           | `'mlb'`; `WeeklyLeague`                                                                                                   | —                                                                                                | —                                                      |
| `src/shared/time.ts`                                            | `boardWindowEnd` switch                                                                                                   | —                                                                                                | —                                                      |
| `src/shared/validate.ts`                                        | messages from `LEAGUES`; `isTeasableLeague`                                                                               | —                                                                                                | —                                                      |
| `src/shared/action.ts`                                          | —                                                                                                                         | fill every stub: the full §23.6 table, `totalDecided`, `postponedVoidConfirmAt`                  | —                                                      |
| `src/shared/grading.ts`                                         | —                                                                                                                         | `GradableGame` with REQUIRED `action`; `gradeLeg` order                                          | —                                                      |
| `src/worker/espn.ts`                                            | `ESPN_SCOREBOARD`                                                                                                         | —                                                                                                | —                                                      |
| `src/worker/secondary.ts`, `odds-api.ts`                        | `SecondaryLeague`                                                                                                         | —                                                                                                | —                                                      |
| `src/worker/bets.ts`                                            | `LEAGUE_BETTING_OPEN` (mlb `false`) → `GAME_NOT_BETTABLE`                                                                 | `applyTease` league check; projection `action`; flip mlb to `true`                               | —                                                      |
| `src/worker/routes/games.ts`                                    | `bettable` reads the gate; `readLeague`/`readBetLeague` messages                                                          | —                                                                                                | —                                                      |
| `src/worker/routes/leaderboard.ts`, `routes/meta.ts`            | message; `currentSeason.mlb`                                                                                              | —                                                                                                | —                                                      |
| `src/worker/ingest.ts`                                          | budget comments only (the planner loops `LEAGUES` already)                                                                | canceled-terminal (A)/(B); `computeNextRunAt` confirm cap                                        | —                                                      |
| `src/worker/settle.ts`, `maintenance.ts`                        | —                                                                                                                         | §7.2 gains `g.period`; `action` from `bet_legs.league`; the MLB void branch + `mlbRescheduled[]` | —                                                      |
| `src/web/lib/labels.ts`                                         | three tables, `'Mixed'`                                                                                                   | —                                                                                                | `gameClockLabel(league, …)` innings; Run-line head     |
| `src/web/components/GameCard.tsx`, `BetLegRow.tsx`              | —                                                                                                                         | —                                                                                                | `gameClockLabel` call sites; `GameCard` teaser greying |
| `src/web/pages/GamesPage.tsx`, `lib/grouping.ts`                | —                                                                                                                         | —                                                                                                | week-less mode                                         |
| `src/web/components/BetSlip.tsx`, `state/slip-preview.ts`       | —                                                                                                                         | —                                                                                                | teaser text / pre-validation                           |
| `scripts/capture-espn-range.mjs`, `fixture-server.mjs`, samples | argv MLB entry (reproducibility), route; READS the committed `espn-mlb-scoreboard-2026-09-24.json` and `-2026-09-22.json` | —                                                                                                | —                                                      |
| docs (`PLAN`, `CLAUDE`, `README`, `OPERATIONS`)                 | §3.2 enums, §8.1 row, §8.4/§8.6 numbers, 0009 row, target id                                                              | §7.3/§7.5 rows, the void rule in OPERATIONS                                                      | §12 notes                                              |

**`LEAGUE_BETTING_OPEN`** (`src/worker/bets.ts`, M12a):
`Readonly<Record<League, boolean>>`, `mlb: false` until M12b flipped it to `true`
(2026-09-24). The board's
`bettable` ANDs it in (`routes/games.ts:224`), and `resolveLegSnapshots` refuses a
leg on a closed league with `409 GAME_NOT_BETTABLE` beside its `isLeague` check
(`bets.ts:619`) — a pure check on an immutable column, so no race. It stays after
M12b as a one-line per-league kill switch.

### 23.15 Milestones

**The target, set by the product owner: MLB betting LIVE before the Wild Card
opener on 2026-09-29, ideally on 2026-09-25/26.** Each PR is green on the gate
and leaves football behaviour byte-identical.

| PR           | What lands                                                                                                                                                          | Depends on | Target merge        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------- |
| **M12-plan** | this chapter, five constants, `action.ts` stubs, three contract files, docs guard                                                                                   | —          | 2026-09-24          |
| **M12a**     | `0009`, `'mlb'` in `LEAGUES`, every `Record<League>` (incl. `'Mixed'`), ESPN table, planner, window, sample, `isTeasableLeague` — **board visible, betting CLOSED** | plan       | **DONE** 2026-09-24 |
| **M12b**     | the FULL §23.6 table (`>= 9`, `5 … 8`, `< 5`, `totalDecided`), postponed-void rule + planner cap, canceled-terminal, server MLB-teaser refusal — **betting OPENS**  | M12a       | **DONE** 2026-09-24 |
| **M12c**     | week-less board, innings clock label, Run-line head, client teaser greying and pre-validation                                                                       | M12a       | **DONE** 2026-09-24 |
| ~~M12d~~     | folded into M12b — 2026-09-24                                                                                                                                       | —          | —                   |

**Two PRs back-to-back, not one "M12ab".** Their file overlap is small —
`bets.ts` (M12a adds `LEAGUE_BETTING_OPEN`, M12b flips it and adds the teaser
check and the projection's `action`), `ingest.ts` (M12a touches only comments)
and the docs — so M12b is written on a branch STACKED on M12a and both are
reviewed IN PARALLEL on 09-24/25. One PR would save no review time (the reviewer
reads the same diff either way) and would lose the one thing the split buys:
**0009 goes to the live D1 and is verified while no MLB stake can exist.** The
merge order is therefore M12a → verify (below, ~1 hour) → M12b. If M12a's
verification fails, M12b does not merge and nothing about money has changed;
if M12b's review slips, the board is live read-only and nothing is wrong, only
unbettable.

**Why the whole settlement rule ships in M12b** (an earlier draft split the
shortened-game rows into a later M12d behind a "pending for a human"
fail-safe): betting opens before the regular season ends on 2026-09-27, so a
rain-shortened game is reachable, and "a human settles it" had no tool behind it
— `retry-settlement` regrades the same final as undecidable again, and `adjust`
moves money without closing the bet. The rows are ~30 lines of pure code whose
contracts were already written.

**Proving the rebuild before the first MLB stake** (M12a's deploy; the runbook
steps are in `docs/OPERATIONS.md`):

1. `tests/worker/migration-0009.spec.ts` green in CI (the gate).
2. Before merging, the remote row-count query (OPERATIONS) — to size the
   rebuild against the day's write cap.
3. Merge **right after a `:00/:15/:30/:45` refresh tick completes** (watch
   `wrangler tail`). The Deploy workflow applies 0009 after its install, gate
   and build steps — its last four runs took 78–87 s end to end — so the apply
   lands a minute or two after the merge, well before the next refresh tick and
   clear of the `:05/:20/:35/:50` settle ticks.
4. After the deploy: `npm run db:reconcile -- --remote` clean; `wrangler tail`
   on the next refresh shows an `mlb:date:<today>` target fetched with no
   CHECK error; `GET /api/admin/jobs` shows its `coverage[]` row. Then merge
   M12b.

**M12c** follows within days and needs nothing from M12b; until it lands the MLB
board shows a week picker with only "Current", an in-progress game labelled
`Q5 · 0:00`, and a teaser-mode tap on an MLB cell refused by the server with the
existing `TEASER_INVALID` copy — cosmetic, all of it.

**DoD, each:** the gate green; the milestone's `it.todo`s in the three contract
files discharged; the docs in §23.14's last row moved in the same PR (rule 11);
for M12a, steps 1–4 above; for M12b, one MLB final settled end-to-end on the
live app with the ledger reconciled.

### 23.16 Operator: the first postseason morning

`docs/OPERATIONS.md` carries this from M12a; the plan PR adds the 0009 row
(marked not yet written), the pre-merge row count, the merge-timing rule and a
short MLB note.

1. **Is the date planned?** The MLB target id is `mlb:date:YYYYMMDD` (US
   Eastern), created by the first refresh after 00:00 ET. `GET /api/admin/jobs` →
   a refresh run's `stats.coverage[]` has a row `{ targetId: 'mlb:date:20260929',
upcomingGames, lineGaps }`. Wild Card day is 4 games; `lineGaps: 0` is normal
   once DraftKings has posted. **Empty price cells before ~noon ET are
   expected**: ESPN carries MLB lines on game day only, and when DraftKings
   posts on a postseason day is not yet measured (S6). Check this row's
   `lineGaps` before assuming a parser failure.
2. **Nothing there?** The planner runs on every refresh tick, so a missing row is a
   failing target: `stats.failures[]` names it. Force it with the Refresh button
   on any MLB game card (`POST /api/admin/games/:id/refresh` — it bumps that
   game's date to the head of the queue) or `POST /api/admin/jobs/refresh`.
3. **`stats.secondary.sweeps` has no MLB entry.** Correct: MLB is primary-only.
4. **A rained-out game** shows `postponed` all day and is voided by the NEXT
   morning's maintenance run (`stats.autoVoidedGames`, `status_detail`
   `auto-void: MLB postponed, not played on its date`); the settle run after it
   refunds the stakes. The makeup is a separate game on its own date.
5. **After any deploy that carries a migration**, `npm run db:reconcile --
--remote`.

### 23.17 Open questions and spikes

- **S6 — ESPN delay and suspension payloads. OPEN.** _Question_: what `name`,
  `state` and `completed` does ESPN send for an in-game rain delay and for a
  suspended game, and does a suspended game keep its id and move `event.date` to
  the resumption? _Why it does not block_: §23.7 is correct either way — the
  evidence rule never voids a game ESPN reports final by 03:00 ET, and an id that
  moves its date is read against its current date. _Also record_: when the first
  Wild Card game's DraftKings block appears on ESPN (lines are game-day only,
  §23.2) — the operator's "empty cells" window. _Exit_: one captured payload
  of each (the next rain delay in the postseason, or a September regular-season
  one), recorded in §23.2; then decide whether remapping `STATUS_DELAYED` by
  `state` is worth doing for refresh cadence alone.
- **S1 — ingest CPU. UNMEASURED** (§18), now also the gate on a third refresh
  slot for MLB + football weekends (§23.11).
- **Refinements beyond the brief, flagged for the owner:** (a) a shortened game's
  TOTAL is graded when already decided rather than always voided — DraftKings'
  "unless the result is already determined"; (b) the postponed void waits for a
  03:00 ET confirmation fetch rather than firing on "status postponed" alone;
  (c) `canceled` becomes terminal in the ingest upsert for every league. Each is
  argued above; together they change one existing football outcome, a
  negligible one (§23.7 item 3).

---

## 24. Basketball — college and NBA — after hardening the scheduler (M13)

Planned 2026-11-07, the day the 2026-27 men's college basketball season opened
(61 Division I games, 48 of them priced by DraftKings on ESPN), with the NBA a
few weeks into its season. **The product owner's ask: every Division I game and
every NBA game on the board, bettable like any other league.** The milestones
put two things first. The scheduler had a way to freeze the whole app that
nobody had seen happen yet: M13a closes it. M13b then moves to a 3-minute tick
with live slates refreshed on every tick and a per-run weight budget, so a
155-game basketball Saturday never shares a CPU budget with an 86-game football
Saturday. Both leagues arrive together after that (M13c read-only, M13d
betting), on the MLB pattern (§23.15).

**THE PLAN PR ADDS NO BEHAVIOUR AND NO SCHEMA.** It ships this chapter, the
small edits other chapters need, nineteen numeric constants of record plus
`ALERT_GITHUB_LABEL` and `CBB_CONFERENCES` in `src/shared/constants.ts` (nothing reads them yet), their
`tests/unit/docs.spec.ts` assertions, and two `it.todo` contract files
(`tests/worker/scheduler-hardening.spec.ts`, `tests/unit/basketball.spec.ts`).
Neither `'ncaab'` nor `'nba'` is added to `LEAGUES`: that breaks every
`Record<League, …>` in the repo until M13c fills them all (§24.16 is the
checklist). **No file under `migrations/`, no change to `wrangler.jsonc`**: 0012
ships with M13a's code, 0013 with M13c's, and the crons and
`REFRESH_TARGETS_PER_RUN` change in M13b, together with §9.1 and
`docs/OPERATIONS.md` (the docs guard asserts all three agree). Wherever this PR
has to leave a current value standing, the text gives it together with "what
ships in M13x".

**STATUS: M13a SHIPPED 2026-11-07** (`migrations/0012_ingest_guard.sql`, the
poison-target guard, `GET /api/health/ingest`, ESPN status counters, the
reaper, GitHub-issue alerts; `wrangler.jsonc` gained only
`ALERT_MENTION_LOGIN`). Every M13a `it.todo` in
`tests/worker/scheduler-hardening.spec.ts` is a real test. **M13b SHIPPED
2026-11-07**: crons `*/3` / `1-59/3`, `REFRESH_TARGETS_PER_RUN` a count cap of
5 under the weight budget, tick-relative cadences, the discovery tick, leases
2.5 min, `MAX_SETTLE_ATTEMPTS` 480, `job_runs` 600; every M13b `it.todo` is a
real test, and "M13b as built" closes §24.7. **M13c SHIPPED 2026-11-07**
(`migrations/0013_basketball_leagues.sql`, `'ncaab'` and `'nba'` in `LEAGUES`,
every `Record` filled, the two URLs, pull counting, the shared settlement arm,
the postponed rule by league, the dormant `NCAAB_TARGET_SHAPE` switch, the three
captures): **boards visible, betting CLOSED**; every M13c `it.todo` is a real
test and "M13c as built" closes §24.11. **M13d SHIPPED 2026-11-07**: the
board filter keyed by league (`BOARD_FILTERS` in `src/web/lib/board-filter.ts`,
`top25` by default for `ncaab`, none for the NBA), the basketball empty copy,
and **betting OPEN** for both leagues (`LEAGUE_BETTING_OPEN.ncaab` / `.nba`
`true`, the only server change); every M13d `it.todo` is a real test. The implementation choices §24.4–§24.6b left open are recorded
in "M13a as built" at the end of §24.6b.

### 24.1 Goal, and what is deliberately not in it

**Goal.** Two new `League`s: `'ncaab'` (men's college basketball, every Division
I game ESPN lists) and `'nba'`. Both carry DraftKings' spread, total and
moneyline, with straight bets, parlays, same-game and cross-sport parlays. The
college board covers today and the next two ET dates, the NBA board today and
tomorrow. And, first, a refresh scheduler that survives an invocation killed for
CPU, says so out loud, and refreshes every live slate on every 3-minute tick.

**Settled, not up for re-litigation** (the owner's and orchestrator's list,
including the three amendments of 2026-11-07; the reviewer has it too):

1. **Every D-I game is ingested.** No team or conference limit. One full fetch
   per ET date, `groups=50` (all of D-I), the CFB pattern (§24.10).
2. **Board windows**: `ncaab` today + 2 ET dates (`NCAAB_BOARD_ET_DAYS = 3`), so a
   game is seen BEFORE its day, which is when ESPN still sends its conference;
   `nba` today + 1 (`NBA_BOARD_ET_DAYS = 2`), because NBA lines are posted a day
   ahead (§24.2).
3. **Scheduler hardening ships FIRST and gates the leagues** (M13a): the
   poison-target guard (§24.4), an ingest health check for an external uptime
   monitor (§24.5), ESPN response-status counters (§24.6), **in-app alerts as
   deduplicated, throttled GitHub issues** (§24.6b), and S1 written up as
   MEASURED (§24.3).
4. **Rhythm (M13b, the owner's decision)**: refresh `*/3` (480 runs a day) and
   settle `1-59/3`, both leases 2.5 min. **Live slates are due at the next tick,
   in every league.** Every cadence is a tick multiple measured from the tick's
   nominal instant. A per-run **weight budget** lets small slates share an
   invocation and keeps big ones alone (§24.7).
5. **Per-conference sharding of `ncaab` is a pre-sized SWITCH, off by
   default**: one planner decision, with every other piece shipped dormant
   (§24.8).
6. **Migrations**: 0013's four league CHECKs admit `'ncaab'` AND `'nba'`;
   children-first, 0009's pattern (§24.9).
7. **No teasers on basketball legs** (`TEASABLE_LEAGUES` unchanged,
   `400 TEASER_INVALID`). **No secondary odds** (`SECONDARY_LEAGUES` unchanged).
   `LEAGUE_BETTING_OPEN` gains both keys, landing `false` in M13c and flipped in
   M13d (§24.12).
8. **Settlement**: ONE basketball branch in `action.ts` that both leagues share.
   A final has full action on every market, overtime included — except a final
   short of regulation (an abandoned game), which is held `undecidable` for an
   admin; `gradeLeg` stays league-unaware (§24.11).
9. **UI (M13d)**: two new tabs; day grouping for both leagues; the CFB board
   filter generalised per league with `CBB_CONFERENCES`, for `ncaab` only, with
   default `top25`. The NBA has 30 teams and no filter (§24.14).

**Out of scope, stated so nobody re-proposes it:** women's basketball; the WNBA;
first-half, quarter and team-total markets; player props; basketball teasers
(4 / 4.5 / 5-point cards exist at some books, but `TEASER_PAYOUTS` is a football
card, §5.8); a correlation model; The Odds API for basketball (500 credits a
month cannot fund two daily sports, §21.5); NBA Summer League and preseason
beyond what ESPN's date scoreboard returns; any change to how football or MLB
settle.

### 24.2 What ESPN serves for basketball — measured 2026-11-07

Pulled live with the Worker's own User-Agent from
`site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard?groups=50&limit=500&dates=…`.

- **Volume.** The season opener, Sat 2026-11-07: **61 events, 1.04 MB, 48 with
  a DraftKings block** (a morning capture, all scheduled). Mid-season Sat
  2026-02-07: **155 events, 2.83 MB**; 18 ranked games; 30 distinct conference
  ids. Wed 2026-02-11: 54 events, 1.14 MB. Conference-tournament Sat 2026-03-14: 21. NCAA first round 2026-03-19: 16, every one with a ranked team. A
  155-event Saturday is **1.8 × the 86-event CFB Saturday** this design was
  sized on, and the biggest slate the app will ever fetch.
- **Lines are posted on game day, except for marquee games.** From the morning
  of 11-07: that day 48 of 61 priced; +1 day, 36 events and 0 priced; +2, 50 and
  0; +3 (Tue 11-10), 69 and 1 (the neutral-site Duke–Michigan State). The MLB
  pattern (§23.2). The +1 / +2 targets are about schedule and conferences,
  hardly about prices, so they can run at the slow tiers (§24.7).
- **The odds block is the football shape**: `pointSpread / moneyline / total`,
  `.home / .away .close` (with `open`), `overUnder`, `spread` = the HOME line.
  The existing parser reads it unchanged (§24.10).
- **Moneyline can be the literal string `"OFF"`.** Louisville −36.5 against
  Morehead State carried `"OFF"` for the moneyline. §8.3's `pulled()` already
  drops such a market as "off the board" before any leaf is read. Today, though,
  that note also lands in `stats.warnings`, and on a 155-game slate with dozens
  of 30-point favourites that would bury real schema drift under the
  20-warning cap. M13c moves pull notes out of `warnings` (§24.10).
- **Shape facts.** `season {year: 2027, type: 2}` for a November 2026 game (the
  season is named for the year it ends); **no `week`** anywhere; a scheduled
  game has `period 0` and `displayClock "0:00"`. Statuses seen:
  `STATUS_SCHEDULED`, `STATUS_IN_PROGRESS`, `STATUS_END_PERIOD`,
  `STATUS_FINAL`, all mapped by §8.3's `state`-driven table with no change. A
  final has `period 2`, one overtime `3`, double overtime `4`. **The clock moves
  in-game**, so a live game costs one (B) row per refresh, exactly like
  football (§8.5).
- **Rank**: `curatedRank.current`, 99 for unranked; the existing `parseRank`
  keeps 1..25.
- **`team.conferenceId` disappears on game day.** At 02:40 ET every team in the
  11-07 slate carried it. At 18:30 ET the same date, 0 of 122 teams did,
  whatever the game's status, in the full feed and the per-conference feeds
  alike. The (B) live update already writes
  `home_conference_id = COALESCE(?, home_conference_id)` (§8.5), so a game first
  seen BEFORE its day keeps its ids, and one first seen on its day has NULL ids
  and lands in the board filter's "Other" bucket. That is the reason for the
  three-day window, and why the residual (a game added to ESPN's schedule on its
  own day) is accepted, not fixed.
- **`groups=<id>` filters ONE conference per request.** A comma list gets HTTP
  400; a repeated parameter means the first one wins. A conference feed is a
  faithful subset (same ids, odds and fields) and includes that conference's
  non-conference games (either team). `…/scoreboard/conferences?groups=50` lists
  32 D-I conferences plus the parent, and there is **no independents group**.
  `limit=` truncates silently and has no offset. These are the facts §24.8's
  reserve is built on.

**The conferences** (ESPN BASKETBALL group ids, different from football's: the
SEC is 8 in football and 23 here). The constant is `CBB_CONFERENCES`, and
`tests/unit/docs.spec.ts` asserts this table against it, both ways:

| ESPN id | Board label     | ESPN's name              |
| ------- | --------------- | ------------------------ |
| `2`     | ACC             | Atlantic Coast           |
| `8`     | Big 12          | Big 12                   |
| `4`     | Big East        | Big East                 |
| `7`     | Big Ten         | Big Ten                  |
| `23`    | SEC             | Southeastern             |
| `21`    | Pac-12          | Pac-12                   |
| `3`     | A-10            | Atlantic 10              |
| `1`     | America East    | America East             |
| `62`    | American        | American Athletic        |
| `46`    | ASUN            | Atlantic Sun             |
| `5`     | Big Sky         | Big Sky                  |
| `6`     | Big South       | Big South                |
| `9`     | Big West        | Big West                 |
| `10`    | CAA             | Coastal Athletic         |
| `11`    | Conference USA  | Conference USA           |
| `45`    | Horizon         | Horizon League           |
| `12`    | Ivy             | Ivy League               |
| `13`    | MAAC            | Metro Atlantic           |
| `14`    | MAC             | Mid-American             |
| `16`    | MEAC            | Mid-Eastern Athletic     |
| `18`    | Missouri Valley | Missouri Valley          |
| `44`    | Mountain West   | Mountain West            |
| `19`    | NEC             | Northeast                |
| `20`    | Ohio Valley     | Ohio Valley              |
| `22`    | Patriot         | Patriot League           |
| `24`    | SoCon           | Southern                 |
| `25`    | Southland       | Southland                |
| `49`    | Summit          | Summit League            |
| `27`    | Sun Belt        | Sun Belt                 |
| `26`    | SWAC            | Southwestern Athletic    |
| `30`    | UAC             | United Athletic (ex-WAC) |
| `29`    | WCC             | West Coast               |

**The NBA, measured the same day** with the Worker User-Agent at
`{BASE}/apis/site/v2/sports/basketball/nba/scoreboard?dates=YYYYMMDD&limit=100`:

- **Volume**: today (Sat 11-07) **7 events, 135 KB, 6 priced by DraftKings**. The
  seventh was in progress at `period 4`: quarters, with ESPN's `period` counting them
  (overtime as 5, 6, … by the same rule. Not yet observed, and nothing depends
  on it, §24.11). +1 day: 7 events, **6 priced**. +2: 8 events, 0
  priced. +3: 6 events, 0 priced. **NBA lines ARE posted a day ahead**, unlike
  CBB and MLB, and not two days ahead. Hence `NBA_BOARD_ET_DAYS = 2`. A slate is
  at most 15 games (all 30 teams playing) and ≤ 8 on most nights, so
  `limit=100` is ample and an NBA slate is always "small" under §24.7's weight
  budget.
- **The odds block is the identical football/CBB shape**: `pointSpread /
moneyline / total`, `.home / .away .close`, `overUnder`, top-level `spread`.
  One captured event has `details "PHI -9.5"` with `spread 9.5` for home CHI,
  i.e. Chicago +9.5. The top-level `spread` is the HOME team's line, exactly as
  §8.3's fallback assumes, and `details` is still never parsed.
- **No week, no conference, no rank to filter on.** `team.conferenceId` is
  irrelevant (30 teams, no board filter). `curatedRank` is absent, so
  `parseRank` yields NULL as for NFL competitors.
- Statuses and clock follow the football pattern (`STATUS_SCHEDULED`,
  `STATUS_IN_PROGRESS`, `STATUS_FINAL`; the clock moves in-game), so a live NBA
  game costs one (B) row per refresh.

**Captures for M13c's parser tests: taken, NOT committed in this PR.** M13c
commits them under `docs/samples/`, the way M12a committed the MLB pair. The two
NBA captures are listed in §24.10. College:

- `espn-ncaab-scoreboard-2026-11-07.json`: 61 events, 48 priced, including the
  `"OFF"` moneyline and every team's `conferenceId` (a morning capture);
- the evening capture of the same date (live and final, no `conferenceId`
  anywhere, ~980 KB) is **not committed** either, by the owner's decision
  (2026-11-07): the 1 MB opening-day capture is THE committed college sample.
  The game-day fact is tested by stripping `conferenceId` from that capture in
  the test itself, which is what the evening payload amounts to for the parser.
- The 155-event Saturday (`dates=20260207`, 2.83 MB) is **not committed**. It
  would raise the committed samples from ~4.5 MB to ~7.3 MB to prove one number
  (the 155-event parse cost, already recorded in §24.3). M13c's write-budget test
  synthesises its 155 games (§24.13) as `tests/worker/fixtures.ts` already does
  for CFB.

### 24.3 Spike S1, measured — and why the scheduler is hardened first

**S1 is MEASURED** (§18 carries the record): `wrangler tail --format json` on
Sat 2026-11-07, with CFB games live:

| Invocation             | `cpuTime` | wall  | `outcome` |
| ---------------------- | --------- | ----- | --------- |
| refresh cron, 18:00 ET | **30 ms** | 2.8 s | `ok`      |
| refresh cron, 18:15 ET | **34 ms** | 3.1 s | `ok`      |
| settle cron, 18:05 ET  | 8 ms      | —     | `ok`      |
| API GETs (several)     | 1–10 ms   | —     | `ok`      |

Cloudflare's limits page says a Free-plan cron invocation gets **10 ms** of CPU
and reports `exceededCpu` when it goes over. Two refresh runs used 3× that and
finished `ok`. So enforcement has leeway, **and nobody knows how much**: it is
undocumented, it may differ by invocation type, and it may change without
notice.

Local parse-only figures (V8, `JSON.parse` + `parseScoreboard`, mean of runs),
for scale:

| Payload                         | Events | Size    | `JSON.parse` | `parseScoreboard` |
| ------------------------------- | ------ | ------- | ------------ | ----------------- |
| CFB Saturday (committed sample) | 86     | 1.3 MB  | 1.96 ms      | 0.15 ms           |
| CBB mid-season Saturday         | 155    | 2.83 MB | 4.16 ms      | 0.14 ms           |
| CBB opener                      | 61     | 1.0 MB  | 1.56 ms      | 0.15 ms           |

Parsing is a small share of the 30 ms. The rest is statement building, D1
marshalling and the batches, and how it splits is **unmeasured**. A 155-game
target builds ~430 statements against CFB's ~172 (§24.13), so a basketball
Saturday will cost well over 30 ms, at a cliff whose height is unknown.

**What this replaces.** §17 R1 used to say "10 ms blown = ingest fails on the day
that matters". The premise was wrong both ways. 10 ms is not the cliff (30 ms
passed), and failing ingest on one slate was never the worst outcome. The
worst outcome is the **poison target**:

1. A refresh invocation is killed for CPU. A kill is not an exception:
   `ingestTarget`'s `try/catch` never runs, so neither reschedule `UPDATE`
   (success or failure) is written.
2. The target keeps its old `next_run_at`, which is now the oldest in the queue.
   `claimDueTargets` orders `priority ASC, next_run_at ASC`, so it wins slot 1
   on **every** later run.
3. It is processed first, and killed again. With two targets per run, the
   second never gets its turn either.
4. **Every league freezes**: no scores, no lines, nothing settles, and
   `job_runs` shows a row stuck in `running` that nobody is paged about.

R1's replacement: **the cliff is unknown; M13a's guard makes a kill survivable
(one slate parks, every other league keeps flowing), M13a's health check makes it
visible to a human within minutes (and M13a's alerts email the owner, §24.6b),
and M13b's weight budget runs the biggest slates alone.**

### 24.4 M13a — the poison-target guard (`migrations/0012_ingest_guard.sql`)

**Definition.** An attempt is _incomplete_ when the target was stamped as
started and **neither** reschedule path ran afterwards. The failure path (a
thrown fetch, a non-2xx, a timeout, bad JSON, a D1 error inside `upsertSlate`)
DOES write its reschedule, so it is not incomplete. Only a run that died between
the stamp and the reschedule counts: a CPU kill, a wall-clock kill, an evicted
isolate. **A legitimately slow run is never incomplete.** An 8 s ESPN timeout
(`ESPN_TIMEOUT_MS`) throws a `ProviderError`, the failure path writes, and the
counter resets.

**The columns** (0012, plain `ALTER TABLE … ADD COLUMN`, no rebuild; the same
file also creates §24.6b's `alerts` table):

```sql
-- SpicyBettingSimulator — 0012: the poison-target guard, sharding groundwork,
-- and the alerts table (PLAN.md §24.6b; its CREATE TABLE follows these ALTERs)
-- D1 (SQLite). A new file, never an edit to 0001 (CLAUDE.md rule 9, PLAN.md §16.1).
--
-- attempt_started_at / incomplete_attempts: stamped immediately before THAT
-- target's own fetch, reset by BOTH reschedule paths, so only the target in
-- flight when a run is killed is left raised. PLAN.md §24.4.
-- last_ok_at: written by the success path only; NULL = size unknown (§24.7).
-- conference_id: NULL for every target the planner emits today; the scoping SQL
-- that reads it is PLAN.md §24.8.
ALTER TABLE ingest_targets ADD COLUMN attempt_started_at  INTEGER;
ALTER TABLE ingest_targets ADD COLUMN incomplete_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (incomplete_attempts >= 0);
ALTER TABLE ingest_targets ADD COLUMN last_ok_at          INTEGER;
ALTER TABLE ingest_targets ADD COLUMN conference_id       TEXT;
```

**The stamp**: one `UPDATE` per target, issued **immediately before THAT
target's own fetch**, never for the whole claim at once. A run processes its
targets sequentially, so when an invocation dies, exactly one target is in
flight, and only that one is blamed. A target later in the run that never
started is untouched: no increment and no provisional backoff. So innocent
targets cannot be parked in lock-step with the poisonous one. All of it happens
under the refresh lease, which is what makes claim-then-stamp race-free (§9.2):

```sql
UPDATE ingest_targets
   SET attempt_started_at  = :now,
       incomplete_attempts = incomplete_attempts + 1,
       next_run_at         = :provisionalNext,   -- see below
       updated_at          = :now
 WHERE id = :id;
```

`:provisionalNext` is `base + min(REFRESH_BACKOFF_BASE_TICKS × 2^incomplete_attempts,
REFRESH_DISCOVERY_TICKS) × REFRESH_TICK_MS`, computed in code from the claimed
row and measured from the tick's nominal instant (§24.7): **15, 30, then 60 min**,
in M13a as in M13b. The formula reads constants, not the cron: `REFRESH_BACKOFF_BASE_TICKS
× REFRESH_TICK_MS` is 15 min whatever cron is deployed. Under M13a's `*/15` cron
the base was §24.7's floor fallback, `floor(now / REFRESH_TICK_MS) × REFRESH_TICK_MS`;
since M13b a cron run passes `scheduledTime` through `runJob` and the stamp uses
it, and only an admin run uses the floor. It is a provisional reschedule. A completed run overwrites it, so it
changes nothing for a healthy target. A killed one falls BEHIND the other due
targets instead of winning the very next tick, so three kills take at least
45 minutes and do not take three consecutive ticks from everyone else.
`next_run_at` is indexed (`idx_ingest_targets_due`), so the stamp costs 2 rows
written (§24.13).

**Both reschedule paths** gain `incomplete_attempts = 0, attempt_started_at =
NULL` in their existing `SET` lists, and the success path also sets
`last_ok_at = :now`. None of these columns is indexed, so this costs no extra row.

**A blamed target runs alone next time.** CPU accumulates across one
invocation, so a light target can be killed by the budget a heavy target
before it consumed. Therefore a target with `incomplete_attempts > 0` is never
packed BEHIND another target. In M13a (2 slots) it is claimed only into slot 1,
with no slot 2: (a) when slot 1 holds a blamed target the reserved query is
skipped, and (b) the reserved `NO_LIVE_GAME` query AND its fall-through general
query both add `AND incomplete_attempts = 0`, so a blamed non-live target can
never land in slot 2 behind another target. Under M13b's weight budget (§24.7) the packing loop stops at it,
or adds nothing after it when it is first. A wrongly blamed light target then
runs alone, completes, and resets. Of the three strikes that park a target, at
least the last two were taken alone. That is evidence the slate itself is too
heavy, not its neighbour.

**Parked**: `incomplete_attempts >= INGEST_MAX_INCOMPLETE_ATTEMPTS` (3). Both
claim queries (general and discovery, §24.7) gain:

```sql
AND (incomplete_attempts < :maxIncomplete
     OR attempt_started_at <= :now - :parkedRetryMs)   -- INGEST_PARKED_RETRY_MS, 6 h
```

**Un-parking: three ways, every one deliberate.**

1. **Automatic probation.** Six hours after its last attempt a parked target is
   claimable again for ONE attempt. The counter is not reset by waiting, so if
   the probation run is killed the target is parked again on the spot, and if it
   completes the reschedule resets the counter. A deterministically poisonous
   slate therefore costs at most four killed invocations a day after the first
   three, and a transient one (a CPU spike, an ESPN payload bloated for an
   afternoon) heals without a human.
2. **The admin's per-game Refresh** (`bumpTargetForGame`, §9.3): its upsert's
   `DO UPDATE` also sets `incomplete_attempts = 0, attempt_started_at = NULL`.
   The run it then triggers stamps attempt 1. That run is an HTTP invocation
   with the same CPU budget, so for a really poisonous slate the admin sees the
   request die (Cloudflare's 1102 page). The runbook says so (OPERATIONS
   "Parked target").
3. **A fix**: §24.8's sharding, the R1 ladder's in-memory skip (§17), or the
   owner's Workers Paid decision (§19 Q1). Each makes the slate cheaper, and the
   next probation run completes.

**A parked target must not strand money.** Its games keep whatever status they
last had. Settlement selects only bets whose games are all `final`/`canceled`
(§7.1), so a bet on a parked slate stays `pending`, which is correct and visible.
The backstop already exists. §7.5's "dropped from the feed" branch voids a game
still `scheduled`/`in_progress` more than `VOID_AFTER_MS` (7 d) past its original
kickoff and unseen for 2 days, and a parked target sees nothing. So the
worst case is a 7-day refund, never a wrong payout. Health is what stops it
reaching that: it goes 503 the moment a target parks.

**Reporting.** Every refresh run's `stats.parked` lists
`{ targetId, incompleteAttempts, attemptStartedAt }` (one read of a ~30-row
table; `stats` is `Record<string, unknown>`, so this is no change to the frozen
`api-types.ts`). The admin Jobs page shows the newest run's list as a banner.

**Killed runs become visible rows.** A killed run leaves its `job_runs` row in
`running` forever. `withJobRun` (`jobs.ts`) gains one statement after it takes
the lease. It sets that job's `running` rows that STARTED more than
`JOB_REAP_AFTER_MS` (15 min) ago to `status = 'error'`,
`error = 'no finish recorded: killed (CPU or wall limit) or crashed'`, and
`finished_at = started_at`. It writes zero rows on a normal run.

**Why 15 minutes and not the lease TTL.** An expired lease does NOT prove the
old run is dead. A slow but live run can outlast its 2.5-minute lease, and
reaping it would fire a false `job-error` "killed" email before its own
finalize overwrote the status. Two bounds make the reaper safe instead:

- _Worst-case wall time of a live refresh run_: 5 targets × 8 s ESPN timeout
  (40 s) + one Odds API call at 8 s + D1 batches (~11 for the 155-game slate,
  well under 1 s each) ≈ **50–60 s**. The alert evaluation runs AFTER the
  finalize-and-release batch (2 × 10 s GitHub), so it never holds the lease.
  That is under the 2.5-minute TTL with ~90 s to spare, so the lease itself is
  not overrun in practice.
- _The reaper's bound is the platform's_: 15 minutes is Cloudflare's wall-clock
  ceiling for a cron invocation. A `running` row older than that cannot belong
  to a live cron invocation, whatever happened to the lease. (An admin-triggered
  refresh is an HTTP invocation without that ceiling, but its work is bounded at
  the same ~60 s, so the bound holds there too.)

The cost is that a kill shows up as a `job-error` up to 15 minutes later. The
`refresh-stale` alert and health (5 ticks, §24.5) fire on the same timescale
anyway.
That turns a kill from "a row that never ends" into an error on the Jobs page.

**Guard and lease, together.** A killed run never releases its lease, so the
lease expires on its own after `JOB_LEASE_TTL_MS.refresh`: 2.5 min since M13b
(5 min under M13a), in both cases shorter than the cron period (3 and 15 min). So
**the next cron tick is NOT skipped** by a kill. It acquires normally, reaps the
dead row, and claims the next target (not the killed one, thanks to the
provisional `next_run_at`). Only an admin trigger that lands inside those 2.5–5
minutes gets `409 JOB_LOCKED`. The 2.5-minute lease leaves 30 s of margin
before the next 3-minute tick. A cron that fires more than 30 s late after a
kill finds the lease still held and records one `skipped` run. That is
harmless: the next tick runs normally.

**False positives, enumerated.**

- _A D1 outage that eats the reschedule write._ Then the counter stays raised,
  because the guard cannot tell a kill from a lost write. It needs three
  consecutive attempts on the same target, at least 45 minutes apart (the
  provisional backoff), all losing their final write. After such an outage a
  target may sit out 6 h, health says so, and the admin Refresh clears it.
  Accepted.
- _A deploy that lands mid-run._ At most one increment. The next completed run
  resets it.
- _An ESPN timeout or 5xx._ Not incomplete. The failure path writes (above).
- _A light target killed after a heavy one finished in the same run._ The heavy
  one completed and reset. The light one takes ONE strike, then runs alone
  (above) and clears it. It cannot reach three. Meanwhile the heavy slate keeps
  flowing. If it is genuinely the CPU hog, it is killed in its own turn (under
  M13b it always runs alone anyway).
- _Targets later in a killed run._ Never stamped, never blamed (the stamp is per
  target, immediately before its fetch).

### 24.5 M13a — `GET /api/health/ingest` and the uptime monitor

**This is the only alert that can see a kill.** The run that was killed records
nothing, and the job that would notice is the same job. An outside observer
polls, and alerts when the answer stops being 200.

**The route: a NEW `GET /api/health/ingest`, not a change to `/api/health`.**
The settled brief said "`/api/health` returns 503", and this is the one
mechanical point where §24 departs from it. The SPA calls `/api/health` on every
page load (`useHealth`) for `inviteRequired`, `bugReportsEnabled` and the build
version. If it went 503 during an ingest stall, `apiGet` would throw, the
"Report a bug" button would disappear (it renders only on
`bugReportsEnabled === true`), and the diagnostics would lose the version, all
exactly when a user is trying to report "the board is stale". It would also put
D1 reads into every page load of a route documented as "no DB access" (§11.1).
A sibling route keeps `/api/health` and its frozen `HealthResponse` byte-identical
and gives the monitor a URL whose status means one thing. (Owner question 1 in
§24.18. Collapsing the two later is a one-line change.)

**Contract.** Public, no auth, no session, `200` or `503`, body (a type local to
`src/worker/routes/meta.ts`; the browser never reads it, so `api-types.ts` is
untouched):

```ts
interface IngestHealthBody {
  readonly ok: boolean; // false ⇔ 503
  readonly now: EpochMs;
  readonly lastRefreshOkAt: EpochMs | null; // newest refresh job_runs row with status 'ok'
  readonly parkedTargets: number; // incomplete_attempts >= INGEST_MAX_INCOMPLETE_ATTEMPTS
  readonly reasons: readonly ('refresh-stale' | 'targets-parked' | 'espn-all-failing')[];
}
```

**The query: ONE statement, three scalar subqueries, each on an index or a
~30-row table:**

```sql
SELECT
  (SELECT MAX(started_at) FROM job_runs
    WHERE job = 'refresh' AND status = 'ok')                 AS last_ok,   -- idx_job_runs_recent
  (SELECT COUNT(*) FROM ingest_targets
    WHERE incomplete_attempts >= ?1)                          AS parked,
  (EXISTS (SELECT 1 FROM ingest_targets WHERE last_status = 'error')
   AND NOT EXISTS (SELECT 1 FROM ingest_targets WHERE last_status = 'ok')) AS all_failing;
```

| Reason             | Condition                                                                                                                        | What it catches                                                                                                                                                                                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refresh-stale`    | `last_ok` NULL or older than `HEALTH_STALE_TICKS` (5) refresh periods: 15 min at the 3-min tick, 75 min under M13a's 15-min cron | crons not firing, every run killed, the lease wedged, D1 unreachable                                                                                                                                                                                     |
| `targets-parked`   | `parked > 0`                                                                                                                     | a poison slate (§24.4), probation runs included until one completes                                                                                                                                                                                      |
| `espn-all-failing` | some target errored AND none is `ok`                                                                                             | an ESPN-wide failure once every target has been retried: ≤ 24 h, because an all-final target sits on the 24 h tier still saying `ok`. The `espn-status` streak alert (§24.6b) covers that gap once one target has failed three times in a row (≥ 18 min) |

**Quiet periods are not outages.** `runRefresh` with zero due targets still
completes. `planTargets` runs, `claimDueTargets` returns `[]`, `runSecondary`
never throws, and `withJobRun` records `ok`. M13a pins that with a test. So at
4 AM `last_ok` is never older than one cron period. `espn-all-failing` ignores
targets the planner just created (`last_status` NULL), and it cannot fire while
any target's newest fetch succeeded.

**Cost.** A 5-minute monitor is 288 requests and 288 one-statement reads a day,
against 100,000 requests and millions of D1 reads. Nothing is written. Like
`/api/config`, it is public and unthrottled. Hammering it costs reads, not
writes, and reveals two timestamps and a count.

**The monitor** is an operator step (`docs/OPERATIONS.md` "Uptime monitor"): a
free UptimeRobot-class HTTP monitor on
`https://spicybetting.wardcrazy01894.workers.dev/api/health/ingest`, 5-minute
interval, alert on any non-200, email to the owner. When M13a deploys, the first
check after the deploy must come back 200.

### 24.6 M13a — ESPN response-status counters

A 403 or 429 regime should be a number on the Jobs page, not something found by
reading `failures[]` strings.

- `ProviderError` (`src/worker/providers.ts`) gains `kind: 'http' | 'timeout' |
'network' | 'bad-json' | 'unsupported'`. That is an additive constructor
  argument, and its three throw sites in `src/worker/espn.ts` already know which
  is which: an `AbortSignal.timeout` rejection is a `TimeoutError`, any other
  `fetch` rejection is network, `!response.ok` is http with `status`, and a
  `response.json()` failure is bad-json.
- `IngestTargetResult` gains `espn: string`, one of `'200'`, `'403'`, `'429'`,
  `'5xx'` (any 500–599), `'4xx'` (any other 400–499), `'timeout'`, `'network'`,
  `'bad-json'`, plus `'skipped'` for a target whose guard stamp could not be
  written and which was therefore never fetched (no alert streak counts it).
  That is a fixed vocabulary, so the totals are summable.
- Each refresh run records `stats.espnStatus: Record<string, number>`, one count
  per target claimed. `recentRuns` (`jobs.ts`) folds a rolling-24h
  `dayEspnStatus` into every run's `stats` the way it folds `dayRowsWritten`
  (§8.6). It reads `CASE WHEN json_valid(stats) THEN json_extract(stats,
'$.espnStatus') END` for refresh runs in the window (≤ 480 tiny JSON strings,
  never the whole `stats` blob) and sums them in code. The `json_valid` guard is
  load-bearing for the reason `dayRowsWritten` gives.
- Parser warnings are NOT a status. A 200 whose events partly failed to parse is
  `'200'`, and its warnings stay in `stats.warnings` as today.

### 24.6b M13a — in-app alerts, as GitHub issues (deduplicated and throttled)

**The owner's requirement:** an email when something fails, and no spam. The
transport is the bug-report plumbing that already exists (`src/worker/bugs.ts`,
`GITHUB_TOKEN` with Issues read+write on this one repo, `GITHUB_REPO`, §11.7). A
new GitHub issue is the email, because GitHub notifies the repo's watchers. The
feature is **OFF without the token**, like bug reports: every evaluation still
records fingerprints in D1 and reports `stats.alerts = { enabled: false, … }`,
and posts nothing.

**Complementary to §24.5's monitor, not a replacement.**

| Failure                                                                      | In-app alert (this section)                                      | External monitor (§24.5)                     |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------- |
| refresh killed for CPU every run                                             | **yes**: the next SETTLE or MAINTENANCE run sees `refresh-stale` | yes                                          |
| a slate parked, ESPN 403/429, a stuck bet, budget exhausted, D1 near the cap | **yes**, with the detail                                         | parked and ESPN-wide failure only, no detail |
| ALL jobs dead (cron outage, a broken deploy, every invocation killed)        | no: nothing runs to notice                                       | **yes**                                      |
| D1 unreachable (the `alerts` table with it), token revoked                   | no                                                               | **yes** (503 or no answer)                   |

**Fingerprints.** `kind` + `:` + `key`. The issue title is `[alert] <kind>: <key>`
and the issue carries the fixed label `ALERT_GITHUB_LABEL` (`ops-alert`), so if
the table is ever lost the state is recoverable from GitHub (open issues with the
label, keyed by title). The kinds M13a ships with, and who evaluates each:

| Kind                         | Key                                                        | Fires when                                                                                                                                                                                                                                                                                                                                      | Evaluated by                                                                                                                                                      |
| ---------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refresh-stale`              | `-`                                                        | §24.5's predicate: no `ok` refresh run within `HEALTH_STALE_TICKS` periods                                                                                                                                                                                                                                                                      | **settle and maintenance** (and refresh, for completeness)                                                                                                        |
| `target-parked`              | the target id                                              | `incomplete_attempts >= INGEST_MAX_INCOMPLETE_ATTEMPTS` (§24.4)                                                                                                                                                                                                                                                                                 | refresh and settle                                                                                                                                                |
| `job-error`                  | the job name                                               | a run recorded `error`, including one the reaper turns from `running` to `error` (§24.4, a kill)                                                                                                                                                                                                                                                | every job, for itself                                                                                                                                             |
| `espn-status`                | `403` / `429` / `5xx` / `timeout` / `network` / `bad-json` | a target reached `consecutive_failures >= 3` with that outcome (a blip is not an email; with §8.4's backoff that is ≥ 18 min of one slate failing). `403` and `429` fired on the FIRST until 2026-11-08, as a "regime signal" — then the edge started 403ing the Worker's egress intermittently (§14.8) and each one was an alert about nothing | refresh                                                                                                                                                           |
| `espn-all-failing`           | `-`                                                        | §24.5's predicate                                                                                                                                                                                                                                                                                                                               | refresh and settle                                                                                                                                                |
| `settle-stuck`               | `-` (one fingerprint)                                      | the settle run's `stats.stuck[]` is non-empty (past `MAX_SETTLE_ATTEMPTS`, §7.1); the detail lists the stuck bet ids and their games. One `period`-NULL final with ten bets is ONE issue, not ten                                                                                                                                               | settle                                                                                                                                                            |
| `secondary-budget-exhausted` | `-`                                                        | a sweep was skipped for budget (`stats.secondary.budgetSkipped > 0`, §21.5)                                                                                                                                                                                                                                                                     | refresh                                                                                                                                                           |
| `d1-rows-near-cap`           | `-`                                                        | rolling-24h `dayRowsWritten >= ALERT_D1_ROWS_NEAR_CAP` (60,000, §24.13's retreat trigger)                                                                                                                                                                                                                                                       | refresh on **discovery-first ticks** (every 15 min, 96 a day) plus maintenance, since M13b (`withJobRun` reads the 24 h sum only then); every refresh run in M13a |

Every condition that is a STATE (stale, parked, all-failing, stuck, budget, rows)
is re-recorded on every evaluating run while it holds. That is what keeps it
"firing" and what lets it resolve when it stops. EVENTS (`job-error`,
`espn-status`) fire once per occurrence.

**Storage: `alerts`, in 0012** beside the guard columns (one migration for
M13a):

```sql
CREATE TABLE alerts (
  fingerprint      TEXT    PRIMARY KEY,                 -- '<kind>:<key>'
  kind             TEXT    NOT NULL,
  key              TEXT    NOT NULL,
  state            TEXT    NOT NULL CHECK (state IN ('firing', 'resolved')),
  issue_number     INTEGER,                             -- NULL until GitHub accepted the create
  opened_at        INTEGER NOT NULL,
  last_seen_at     INTEGER NOT NULL,
  last_notified_at INTEGER NOT NULL DEFAULT 0,          -- the throttle and the claim
  resolved_at      INTEGER,                             -- non-NULL while firing = "issue is closed, reopen it"
  occurrences      INTEGER NOT NULL DEFAULT 0 CHECK (occurrences >= 0),
  pending          INTEGER NOT NULL DEFAULT 0 CHECK (pending >= 0),  -- since the last notification
  comments         INTEGER NOT NULL DEFAULT 0 CHECK (comments >= 0), -- drives the comment backoff
  last_detail      TEXT                                 -- ≤ 500 chars, no stack, no secret
);
```

**Every transition is ONE guarded statement**, and `meta.changes` is the only
permission to call GitHub (CLAUDE.md rule 5: no read-then-write). So two
overlapping jobs (a settle tick and a refresh tick in the same minute) cannot
double-post.

1. **Occurrence** (always, for each condition that holds):
   `INSERT … ON CONFLICT(fingerprint) DO UPDATE SET last_seen_at = :now,
occurrences = occurrences + 1, pending = pending + 1, last_detail = :detail,
…`. The recurrence-after-resolve cases are `CASE`s inside the same `SET`:
   - `state = 'resolved' AND resolved_at >= :now - ALERT_REOPEN_WINDOW_MS` →
     `state = 'firing'`, keep `issue_number` and `resolved_at` (the "reopen it"
     marker);
   - `state = 'resolved'` and older than that → a NEW alert: `state = 'firing'`,
     `issue_number = NULL`, `resolved_at = NULL`, `occurrences = 1`,
     `comments = 0`, `opened_at = :now`, `last_notified_at = 0`.
2. **Create** (rule 1, "no open issue → one email"): `UPDATE alerts SET
last_notified_at = :now WHERE fingerprint = ? AND state = 'firing' AND
issue_number IS NULL AND last_notified_at <= :now - ALERT_COMMENT_INTERVAL_MS`.
   **The claim changes `last_notified_at` ONLY.** On `changes = 1`, read the
   row (safe: the claim is held), POST the issue, then on success `UPDATE … SET
issue_number = ?, pending = pending - :sentPending`, where `:sentPending` is
   the count the post reported. Subtracting it, instead of zeroing, keeps
   occurrences that arrived during the call. If GitHub fails, the only write is
   `SET last_notified_at = 0`. Nothing else was touched, so nothing is lost, and
   the next run retries instead of waiting an hour.
3. **Reopen** (a recurrence inside 24 h → the SAME issue, one email): the same
   claim with `resolved_at IS NOT NULL AND issue_number IS NOT NULL`. On success,
   PATCH `state: open` plus a comment, and `SET resolved_at = NULL`.
4. **Comment** (rule 2, while open): `… WHERE state = 'firing' AND resolved_at
IS NULL AND issue_number IS NOT NULL AND pending > 0 AND last_notified_at <=
:now - MIN(ALERT_COMMENT_INTERVAL_MS × 2^comments, ALERT_COMMENT_MAX_INTERVAL_MS)`,
   a claim that again sets `last_notified_at` only. Success then writes
   `pending = pending - :sentPending, comments = comments + 1`, and failure
   writes `last_notified_at = 0` and nothing else (the create's pattern), so a
   failed post loses neither the pending count nor the backoff step. The comment says
   "N occurrences since the last comment, the last at <ET time>: <last_detail>".
5. **Resolve** (rule 3): `UPDATE alerts SET state = 'resolved', resolved_at =
:now WHERE state = 'firing' AND issue_number IS NOT NULL AND last_seen_at <=
:now - ALERT_RESOLVE_AFTER_MS`. On `changes = 1`, post "quiet for 6 h,
   closing" and PATCH `state: closed`. A firing alert whose create never
   succeeded and has gone quiet is simply set `resolved` with no call.

**The values, argued.**

- `ALERT_COMMENT_INTERVAL_MS` = **1 h** (the owner's figure), as the FIRST
  interval. **Every comment @mentions the alert login**, so every comment is an
  email, and a flat hourly comment would be 24 emails a day for an alert that stays on all day, which is exactly the
  spam the owner ruled out. The interval therefore doubles per comment on the
  same open issue, 1, 2, 4, 8, 16, then capped at `ALERT_COMMENT_MAX_INTERVAL_MS`
  = **24 h**. That is ~6 emails on day one and 1 a day after. The occurrence
  count in D1 is never throttled.
- `ALERT_RESOLVE_AFTER_MS` = **6 h**. A parked target's probation (§24.4) and the
  discovery tier both run on 6 h, so a still-broken target re-fires inside the
  window and does not flap closed and open. Shorter would close an alert between
  probation attempts. Longer leaves the issue list stale after a real fix.
- `ALERT_REOPEN_WINDOW_MS` = **24 h**. A condition that comes back the same day
  is the same incident: one reopen email, with the history in one thread. After
  a day it is a new incident, and a new issue is easier to read than a comment
  on a closed one. A flapping condition is bounded at ~4 reopen emails a day
  (resolve needs 6 quiet hours), and each reopen also passes the create/comment
  throttle.
- `ALERT_D1_ROWS_NEAR_CAP` = **60,000**, the retreat trigger of §24.13: the email
  is the instruction to set `REFRESH_LIVE_TICKS` to 2.

**Where it runs.** `withJobRun` (`jobs.ts`) calls `evaluateAlerts(env, now, job,
run)` AFTER the run's own `job_runs` row is finalised, inside its own
`try/catch`. **It never throws, and an alert that cannot be sent never fails or
re-statuses the job.** Its stats ride in the NEXT run's `stats.alerts`
(`{ enabled, recorded, created, commented, reopened, resolved, failed }`), plus a
`[alert]` log line, because the current row is already final. The order inside:
record occurrences, then ONE `SELECT` of alerts with an action due
(`LIMIT ALERT_MAX_GITHUB_CALLS_PER_RUN`), creates first, then reopens, resolves
and comments. A killed run cannot alert, which is the point of the
`refresh-stale` row being evaluated by SETTLE: within ~15 min of the refresh job
dying (`HEALTH_STALE_TICKS`), the next settle tick opens the issue.

**Budget.** At most `ALERT_MAX_GITHUB_CALLS_PER_RUN` = **2** GitHub subrequests a
run (a create or reopen is a POST/PATCH plus, for a reopen, a comment, so 2),
each with a 10 s timeout (`ALERT_GITHUB_TIMEOUT_MS`), against 50 subrequests.
Further due actions wait for the next run, at most 3 minutes later. Row writes:
zero in a healthy run (no condition holds, so no occurrence and no claim). In an
incident, one upsert per firing condition per evaluating run plus one claim per
call. A STATE alert evaluated by refresh and settle on every tick is ≈ 960
upserts a day (1–2 rows each, since `alerts` has only its primary key). So a bad
day with three state alerts firing all day is ≈ 3,000–6,000 rows. That is real,
but inside §24.13's margin, and it lasts only as long as the incident. GitHub's REST
limit is 5,000 requests an hour per token, and even 2 calls on every one of ~960
runs a day could not approach it. The secondary limit on content creation
(roughly 80 a minute) is out of reach at one create per fingerprint.

**Recipients: the @mention IS the email.** `GITHUB_TOKEN` belongs to
`wardcrazy01894`, the account that owns the repo, and GitHub never notifies an
account of its own activity. The repo has no watchers today either. So an issue
the token opens emails NOBODY by default. M13a therefore adds a `wrangler.jsonc`
var, **`ALERT_MENTION_LOGIN`** (not a secret, read additively in `env.ts`;
empty means no mention). When it is set, the issue body AND every throttled
comment and reopen begin with `@<login>`. That mention is what produces the
email. The mentioned account needs GitHub's notification setting "Participating,
@mentions and custom → Email" on. Watching the repo (Watch → Custom → Issues) is
the alternative, and it only works for an account DIFFERENT from the token's.
Because every email is a mention on a throttled post, the comment throttle bounds
the emails too: one when the issue opens, then at most one per comment interval
per open issue (1 h, doubling to 24 h), and one per reopen. A comment with no
mention (login empty) emails only the repo's watchers. OPERATIONS' M13a step sets
the var, then forces one alert and confirms the email arrives.

**Tests first** (`tests/worker/scheduler-hardening.spec.ts`, GitHub stubbed like
`bugs.spec.ts`):

- the throttle: two occurrences within the hour → ONE comment, `pending` carried
  to the next; the doubling interval and the 24 h cap;
- reopen vs new: a recurrence 5 h after resolve PATCHes the same issue open; one
  25 h after creates a new issue and resets the counters;
- resolve: quiet for 6 h → a closing comment and `closed`; a create that never
  succeeded goes quiet with no call;
- no token → no GitHub call, occurrences still recorded, `stats.alerts.enabled =
false`;
- the issue body, each comment and each reopen begin with `@<ALERT_MENTION_LOGIN>`
  when it is configured, and contain no mention when it is empty;
- **the settle run detects a dead refresh**: no `ok` refresh row for 6 periods →
  a settle run opens `refresh-stale`;
- concurrency: two evaluations racing on one fingerprint post once
  (`meta.changes`);
- a GitHub 500 / timeout: logged, `failed` counted, the job's status untouched,
  and the claim released (`last_notified_at = 0`) so the next run retries.

**M13a as built (2026-11-07).** Where the text above left a detail open, the
code chose:

- _Where `stats.alerts` lands._ Not in the NEXT run: there is no durable place
  for it without a write or isolate state. `withJobRun` folds it into the SAME,
  already-final row with one `json_set` UPDATE of `stats` (never `status`), and
  only when the evaluation recorded or did something, so a healthy run still
  writes zero alert rows. The returned `JobRun` (the admin trigger's response)
  carries it too, and the `[alert]` log line is unchanged.
- _Timestamps in issue text_ are ISO-8601 UTC, like the bug-report issue body,
  because CLAUDE.md rule 3 keeps time zones out of the server; "ET time" above
  reads as UTC.
- _The closing comment does not @mention_ (§24.6b's email list is one per open,
  per comment interval and per reopen); the issue body, every throttled comment
  and every reopen comment do.
- _A reopen_ PATCHes `state: open`, posts its comment, and subtracts the
  reported `pending`; it does not advance the comment backoff.
- _A failed close_ (comment or PATCH) undoes the resolve (`state = 'firing',
resolved_at = NULL`, guarded on the resolve's own `resolved_at`) so the next
  run retries.
- _A silent resolve_ — a quiet alert whose create never succeeded, or whose
  reopen never landed — is one statement run by every evaluation, token or
  not; it makes no call.
- _Call budget._ A create or comment costs 1 of `ALERT_MAX_GITHUB_CALLS_PER_RUN`,
  a reopen or resolve 2; due actions past the budget wait for the next run.
- _A failed guard stamp_ (D1 could not write it) reports the ESPN outcome
  `'skipped'` and writes NOTHING more: no reschedule, so no earlier strike is
  erased and `consecutive_failures` does not move; no streak alert counts it;
  the target is simply still due at the next tick. A non-`ProviderError` fetch
  failure still counts as `network`, and an `unsupported` target kind as `4xx`.
- _Only a failed GitHub call releases a claim._ A bookkeeping write that fails
  AFTER the post landed is retried once and otherwise logged with the claim
  left standing. No later write recovers what was lost (a create's issue
  number, a comment's `pending`/`comments` step), so the residual is a
  duplicate create — or a repeated comment or reopen — one
  `ALERT_COMMENT_INTERVAL_MS` later, behind two consecutive D1 failures: a
  narrowed window, not a closed one.
- _The admin Jobs page_ shows the newest refresh run's `stats.parked` as an
  error banner and the rolling `dayEspnStatus` as one line under it
  (`src/web/lib/ingest-health.ts`).

### 24.7 M13b — a three-minute tick, live slates every tick, a weight budget per run — **SHIPPED 2026-11-07**

**The owner's decision** (2026-11-07, superseding this chapter's first draft of
`*/5` and one target per run): a refresh tick every **3 minutes**, and **a live
slate is due again at the very next tick, in every league**. Everything ships in
M13b, in ONE PR with `wrangler.jsonc`, §9.1 and `docs/OPERATIONS.md`, so the docs
guard stays green.

| Knob                                | Before M13b                   | Since M13b                                                                                                                                                        | Why                                                                                                                      |
| ----------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| refresh cron                        | `*/15 * * * *` (96/day)       | `*/3 * * * *` (**480/day**)                                                                                                                                       | `REFRESH_TICK_MS`. Every invocation has its own CPU budget                                                               |
| settle cron                         | `5-59/15 * * * *`             | `1-59/3 * * * *` (480/day)                                                                                                                                        | one minute after each refresh tick, so a final is graded within ~4–6 minutes of ESPN calling it                          |
| maintenance cron                    | `30 8 * * *`                  | unchanged                                                                                                                                                         | still exactly 3 crons                                                                                                    |
| refresh / settle `JOB_LEASE_TTL_MS` | 5 min / 5 min                 | **2.5 min / 2.5 min**                                                                                                                                             | strictly under the 3-minute period (§9.2), so a killed run's lease is gone by the next tick                              |
| live cadence                        | 15 min                        | **1 tick** (`REFRESH_LIVE_TICKS`)                                                                                                                                 | every league, every tick                                                                                                 |
| within 48 h of a kickoff            | 60 min                        | 20 ticks (`REFRESH_SOON_TICKS`) = 60 min                                                                                                                          | pre-game lines move slowly, and §8.5's staleness window is `max(3 h, 3 × cadence)`, so this tier is what keeps it at 3 h |
| discovery                           | 6 h                           | 120 ticks (`REFRESH_DISCOVERY_TICKS`) = 6 h                                                                                                                       | ESPN posts CBB and MLB lines on game day only (§24.2, §23.2). Faster discovery buys nothing                              |
| all final                           | 24 h                          | 480 ticks = 24 h                                                                                                                                                  | unchanged                                                                                                                |
| failure backoff base                | 15 min                        | 5 ticks (`REFRESH_BACKOFF_BASE_TICKS`) = 15 min, doubling, capped at 120 ticks; since F5 from the SECOND consecutive failure — the first retries on the next tick | a failing ESPN must not be retried 20 times an hour (§24.6); one transient 403 must not freeze a live slate (§14.8)      |
| targets per run                     | 2 (`REFRESH_TARGETS_PER_RUN`) | a **weight budget** (below); the var becomes a COUNT cap of `5`                                                                                                   | a big slate runs alone, small ones share                                                                                 |
| `MAX_SETTLE_ATTEMPTS`               | 96 (24 h at 15 min)           | **480** (24 h at 3 min)                                                                                                                                           | the constant means "24 h of patience" (§7.1); at 96 it would park a bet after 4.8 h. A §3.1 value change in M13b         |
| `JOB_RUNS_KEPT_PER_JOB`             | 200                           | **600**                                                                                                                                                           | 480 runs per job a day, and `dayRowsWritten` sums the last 24 h (below)                                                  |

**Invocations**: 480 refresh + 480 settle + 1 maintenance ≈ **960 cron
invocations a day**, plus 288 monitor checks and the friends' own requests.
Workers Free allows 100,000 requests a day, so this is ~1%.

**The alignment trap, and the rule that avoids it.** Every cadence above is a
whole number of ticks **measured from the tick's NOMINAL instant**, not from
`now`:

```ts
const base = scheduledTime ?? Math.floor(now / REFRESH_TICK_MS) * REFRESH_TICK_MS; // admin: floor
next_run_at = base + ticks * REFRESH_TICK_MS;
```

The claim compares `next_run_at <= now`. A cron run starts a few seconds after
its nominal minute. If the next run were stamped `now + 15 min` at `:00:05`, it
would be `:15:05`, the `:15` tick would find it NOT due, and it would wait for
`:18`. That is slower than today's 15 minutes, on the change meant to make
things faster. `now + 1 tick` has the same trap: it would be picked every SECOND
tick. A base on the nominal instant makes "due at the next tick" exactly true.
So `computeNextRunAt` takes `scheduledTime` (passed from
`controller.scheduledTime` through `runJob`), and §8.4's four tiers become tick
multiples. The confirm cap of §23.7 (`postponedVoidConfirmAt`) is an absolute
instant and stays one. M13b's test drives a run that starts 5 s late and asserts
that a live slate is claimed on the very next tick.

**The weight budget: who shares an invocation.** Each target has a WEIGHT, its
`games_seen` from its last SUCCESSFUL fetch. A target that has never succeeded
(`last_ok_at IS NULL`, 0012's column, written only by the success path) weighs
`REFRESH_WEIGHT_BUDGET + 1`, i.e. "big", because its size is unknown. A failed
first fetch sets `last_run_at` but leaves `games_seen = 0`, and must not make a
155-game date look empty. An empty slate that DID succeed weighs 1. A run:

1. reads the due candidates in claim order, at most `REFRESH_TARGETS_PER_RUN`
   (`"5"` from M13b, an existing var bounded 1–10 by `env.ts`) plus one;
2. **always takes the first**, whatever it weighs;
3. adds the next candidate while the running sum stays `<= REFRESH_WEIGHT_BUDGET`
   (40) and the count stays `<= REFRESH_TARGETS_PER_RUN`, and **stops at the
   first candidate that does not fit**. It does not skip ahead, so a big slate
   is never overtaken indefinitely by small ones.

So an NFL date (≤ 16 games), an MLB day (≤ 16) and an NBA night (≤ 15, usually
≤ 8) share invocations: NBA + NFL, NBA + MLB or NBA + NBA tomorrow fit under 40. A CFB Saturday (60–86) or a D-I basketball slate (61–155) **always runs
alone**, never sharing a CPU budget with another big slate, and empty future
dates pack up to five to a run. **A typical winter evening** (a Tuesday in
January) is CBB today alone on one tick, NBA today paired with NBA tomorrow or
an NFL date on another, and future CBB dates on the discovery-first ticks. Two
live slates, so each is refreshed about every second general tick. The SQL change is one read in place of the per-slot queries:

```sql
SELECT id, …, games_seen, last_ok_at, incomplete_attempts FROM ingest_targets AS t
 WHERE next_run_at <= :now
   AND (incomplete_attempts < :maxIncomplete OR attempt_started_at <= :now - :parkedRetryMs)
   /*DISCOVERY*/          -- on a discovery-first tick: AND <NO_LIVE_GAME> (§24.8)
 ORDER BY priority ASC, next_run_at ASC, id ASC
 LIMIT :countCap + 1;
```

The packing is done in code on those rows (pure, unit-tested). On a
discovery-first tick, if the `NO_LIVE_GAME` read returns nothing, the run falls
back to the plain read, so no tick is wasted. Each target is stamped (§24.4)
immediately before its own fetch, not all at claim time, so a kill blames only
the target in flight. A candidate with `incomplete_attempts > 0` ends the
packing: nothing is added after it, and if it is first it runs alone.

**Discovery: the reservation moves from space to time.** At one slot per big
run there is no slot 2 to reserve. A tick is _discovery-first_ when
`floor(scheduledTime / REFRESH_TICK_MS) % REFRESH_DISCOVERY_EVERY_NTH_TICK === 0`,
i.e. every fifth tick (`:00 :15 :30 :45`), **96 a day, exactly the supply the
reserved slot gives today**. Admin runs are always general, so a per-game Refresh
still claims what it bumped (§9.3).

**The bounds, proved.**

- _No discovery starvation._ A discovery-first tick serves the most overdue
  non-live target if one is due, and live slates cannot take that tick. So a due
  non-live target with k others ahead of it waits at most `15·(k + 1)` minutes.
- _A rollover burst fills on discovery ticks; live slates never wait_ (F2,
  owner decision 2026-11-07 — this closes the OPEN note M13b left here). A new
  date is never-fetched, so it weighs big and runs alone. `planTargets` stamps
  each one **1 ms before a discovery tick, one per discovery tick**: the first
  at `nextDiscoveryTick(tick)` (the next one strictly after the planning tick,
  never that tick itself), each further one a discovery period (15 min) after
  the latest stamp of a never-attempted date still waiting (`last_ok_at IS NULL`,
  no failure, no blame, `next_run_at > now` — only planner stamps match, so the
  chain stays on the grid), all inside the INSERT. So each new date is the
  discovery pick of its own tick and is never the oldest due row on a general
  tick. **A burst of k new dates fills within k discovery ticks, ≤ 15·k
  minutes** (the Sunday 00:00 ET burst of ten, ≤ 2.5 h; the NFL's seven at
  20:00 ET, ≤ 1¾ h), and the live slates keep every general tick — including
  Sunday Night Football's last pre-kickoff line moves, ~20 minutes after the
  NFL rollover (a single tick's slip is possible there; see the residual
  below). Both parts are load-bearing, and the burst test in
  `tests/worker/ingest.spec.ts` fails without either: sharing ONE stamp leaves
  all but the first as the oldest due rows on the next general tick; stamping
  exactly ON the tick ties with tier rows a discovery-tick run stamped there,
  and a tie lost on id leaks the date onto a general tick. The 1 ms costs
  nothing (the general tick before is a whole tick earlier). **The quiet
  exception**: if no game anywhere is in progress AND no target is due, there
  is no live load to protect and the wait is pure latency (a fresh database,
  `npm run dev`'s first board load, 4 AM), so the run stamps `now`. One read
  decides it before the INSERTs — a planner input, not a guard on a write, and
  every INSERT of the run must share the answer. Residual, two causes: a
  discovery tick whose pick goes to an OLDER due non-live target leaves that
  tick's new date for a general tick, where it runs alone (one tick's slip, no
  money moves). (a) A discovery backlog — steady-state demand is ≈ 70 of 96
  ticks, so transient. (b) `NO_LIVE_GAME` counts only `in_progress` games, so a
  PRE-KICKOFF slate on the live tier (within 3 h of tip or kickoff — SNF's own
  date between 20:00 and 20:20 ET is one) counts as non-live for the discovery
  pick; if it missed the previous tick because big slates were taking turns, it
  is older than the T − 1 ms stamp and wins. The burst test uses `in_progress`
  slates only, so it cannot see (b); it is bounded to one tick per slip. (c)
  Fetch FAILURES interact with the grid (F5): a never-fetched date whose fetch
  fails retries on the DISCOVERY grid, never a general tick — for a
  `last_ok_at IS NULL` target `computeNextRunAt` snaps EVERY failure's step to
  the first discovery tick at or after it (the step itself from a grid tick,
  since each step is a whole number of discovery periods; at most one period
  later from a general tick). The snap is unconditional because a retry that
  has spilled onto a general tick (next sentence) would otherwise anchor every
  later step off the grid too. Alone — outside a burst — a never-fetched date
  therefore costs no general tick however many times it fails (tested, with a
  date that 403s on every call). INSIDE A BURST the grid slot the retry lands
  on may already belong to the next burst date, stamped 1 ms earlier, which
  wins the discovery pick; the failed date is then the oldest due row on a
  general tick shortly after it (the first such tick a live slate was not
  already due on) and runs alone there — **one live tick per failed retry
  that collides with the burst, none once the burst has drained**, accepted
  and tested as a bound (two of ~22 fetches 403'd on the first night, so a
  10-date burst expects about one such tick; two failures in a row on one
  date, at most about one burst in ten; a date that fails on EVERY call inside
  a 10-date burst — about 50 ticks — collides on steps 1, 5, 10 and 20, so the
  worst case is four live ticks per burst). The F2 chain anchor excludes failed rows, so
  the chain does not step around the retry; the fix, if this ever matters, is
  to re-stamp a failed never-fetched date at the END of the chain in the
  reschedule itself. A target that has fetched before retries on the very
  next tick and pays with its own slot. Before F2 the planner
  stamped `next_run_at = now`, and the burst drained on consecutive general
  ticks ahead of every live slate for ~24–30 minutes (~60 before M13b); bet
  locks are kickoff-based, so no money ever moved.
- _Live slates degrade explicitly._ Between bursts live slates are perpetually
  due, so the four general ticks in every five serve them round-robin
  (`next_run_at ASC`; a non-live target whose tier expires takes one tick). With L
  BIG live slates, each is refreshed every L general ticks, i.e. every
  `≈ L × 3.75` minutes of wall clock. **On a Saturday with CFB and CBB live, each
  gets roughly every 2nd tick (~7.5 min). Add a December NFL Saturday slate and
  the three get every ~3rd tick (~11 min)**, though NFL often rides along with a
  small target. That is the stated degradation, and still better than today's
  15 min (one live slate) and 30–45 min (two or three).
- _Supply versus demand, December Saturday._ Live demand at one tick each:
  CBB 17 h + CFB 17 h + NFL 13.5 h + NBA 9 h (16:00 → 01:00) of live tier =
  56.5 h × 20 ticks = **1,130 slate-refreshes** against 384 general ticks (NBA
  and NFL often share one). So the day is deliberately
  oversubscribed while the slates overlap, and the round-robin above is what
  happens. Non-live demand is unchanged by the tick (its tiers are the same
  wall-clock intervals): ≈ 90 slate-refreshes (the §8.4 tiers over the non-live
  targets; NFL Sunday, CBB +1 and NBA +1 are each 24 on the 60-minute tier).
  That is still under the 96 discovery-first ticks, so the correction changes no
  conclusion, and many of them pack into one run because their slates are small
  or empty.

**The settle cron.** Settle now runs one minute after every refresh tick, so it
reads scores the refresh just wrote, and it moves to its own 3-minute cadence
with a 2.5-minute lease. `MAX_SETTLE_ATTEMPTS` becomes 480 to keep its meaning
(24 h). Settle CPU was 8 ms on the 2026-11-07 tail. More frequent runs each
carry LESS work (the same bets spread over five times the runs), and
`SETTLE_CHUNK` stays 20 (S2).

**`job_runs` retention.** 480 runs per job a day. With the daily prune keeping
200, `dayRowsWritten` (the last 24 h) would cover ~10 h right after the prune
and under-count the budget on exactly the busy days. 600 keeps a full day per
job plus margin (§7.5's row moves with it). The admin list of the last 50 runs
is now ~1.3 h of mixed history. The parked banner and `dayEspnStatus` do not
depend on scrolling it.

**The secondary provider is unaffected.** `runSecondary` now runs 480 times a
day, costing one budget-row read per league when nothing is gapped. Its spending
is gated by `SECONDARY_MIN_SWEEP_INTERVAL_MS` (2 h per league, a TIME throttle)
and the credit claim's `WHERE` (§21.5), neither of which counts runs, so **five
times the runs moves no credit**.

**ESPN volume.** ~480 requests a day typical (one slate per tick), more on days
when small slates pack (≤ 5 per invocation, against 50 subrequests). That is
2.5× today's ≤ 192, from one User-Agent, on an unmetered API whose tolerance is
unknown. The status counters of §24.6 (`dayEspnStatus`) are the gauge. A 429 or
403 regime takes the existing backoff path (a 403 after one in-flight retry, §14.8) (since F5: the next tick once, then
5 ticks × 2^(n−2) per target, capped at 6 h — at most 4 fetches in any hour), and `espn-all-failing` in §24.5 pages the owner. The retreat is the same
lever as for the write budget: `REFRESH_LIVE_TICKS`.

**§9.3's ACCEPTED RACE** (a cron tick between an admin's bump and its run)
widens from one tick per 15 minutes to one per 3. The game is still refreshed,
by the cron. Still not worth moving the bump inside the lease.

**M13b as built** (2026-11-07). The choices the text above left open:

- `refreshTickBase(now, scheduledTime)` floors whichever instant it is given to
  the tick, so a cron's `scheduledTime` (already on the tick) is unchanged and
  anything else still lands on one. `computeNextRunAt`, the guard's
  provisional stamp and `ingestTarget` all take that base; `now` still decides
  WHICH tier (distances to kickoff), the base decides WHEN.
- The candidate read is `LIMIT countCap`, not `countCap + 1`: the packing never
  takes more than the cap, so the extra row would be read and discarded. A
  general tick is ONE read; a discovery-first tick is two (the non-live head,
  then the general order excluding it) or, with nothing non-live due, one.
- `packCount` is the pure rule (unit-tested through `claimDueTargets`), and
  `targetWeight` floors a successful empty slate at 1.
- An admin run passes no `scheduledTime` (its base is the floor), takes ONE
  target (`refreshTargetsPerRun`) and is never discovery-first.
- `d1-rows-near-cap` reads the 24 h sum only on discovery-first refresh ticks
  and in maintenance (§24.6b's table), not on all 480 refresh runs.
- `RESERVED_DISCOVERY_SLOTS` stays in `constants.ts`, value unchanged and read
  by nothing, because that file changes only by value outside a contract PR.
- The soaks, measured: CFB 7,922 rows over 480 ticks (bound < 13,300), MLB 741
  (bound < 1,000 unchanged), §24.13.

### 24.8 Per-conference sharding: a pre-sized SWITCH, not a rewrite

**Why it exists, and why it is off.** If a 155-game D-I slate is killed for CPU
(the guard parks it, §24.4), the remedy is to fetch that date as conference
segments (`groups=<id>`, §24.2), each ~1/32 of the work. The owner chose the
3-minute tick partly so this would be cheap to turn on. It stays OFF until the
evidence says otherwise.

**The switch must revisit F2 before it is flipped.** §24.7's planner chains
every NEW target one discovery period behind the last waiting one; with 32
segments per date that is ~8 h to stamp one day's segments and ~8 h more every
midnight. Before `NCAAB_TARGET_SHAPE` becomes `'conference'`, exempt segment
targets (non-NULL `conference_id`) from the chain — stamp a date's segments as
one group at the next discovery tick, or let them pack under the weight budget
on general ticks — and re-run the burst fairness test with segments in it.

**The switch is ONE planner decision.** M13c ships every piece the sharded shape
needs, dormant. Turning it on is a one-line change of
`NCAAB_TARGET_SHAPE: 'full' | 'conference'` in `src/worker/ingest.ts` (a code
constant, so it gets a reviewed PR and the Deploy workflow, no migration):

| Piece                       | `'full'` (M13c default)          | `'conference'` (the switch)                                                                                      | Shipped dormant in |
| --------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------ |
| planner targets per ET date | `ncaab:date:<day>`               | `ncaab:conf:<id>:date:<day>` for each of the 32 `CBB_CONFERENCES`, `conference_id = <id>`, `kind 'date'`         | M13c               |
| ESPN query                  | `groups=50&limit=500&dates=<d>`  | `groups=<id>&limit=500&dates=<d>` (from `SlateTarget.conferenceId`)                                              | M13c               |
| `NO_LIVE_GAME`, retirement  | NULL-scoped (identical to today) | scoped to the segment's conference (SQL below)                                                                   | M13a               |
| run packing                 | the slate is big and runs alone  | segments of ~5 games weigh ~5, so up to 5 pack into one run (weight budget 40, count cap 5)                      | M13b               |
| `bumpTargetForGame`         | the date target                  | the segment(s) matching the game's home/away conference id, or ALL of the date's segments when both ids are NULL | M13c               |
| §23.7's evidence `EXISTS`   | the date target                  | any target of the date (unchanged predicate: league + window)                                                    | already true       |
| leftover full targets       | —                                | the planner deletes in-window `ncaab:date:*` targets, since the segments cover them                              | M13c               |

**The groundwork SQL** (`ingest_targets.conference_id`, 0012). Wherever a target
is judged by "the games in its window", a NON-NULL `conference_id` also scopes by
team conference, and a NULL one, which is every target that exists until the
switch, behaves **byte-for-byte as today**:

```sql
NOT EXISTS (
  SELECT 1 FROM games g
   WHERE g.league = t.league
     AND g.kickoff_at >= t.window_start_at
     AND g.kickoff_at <  t.window_end_at
     AND (t.conference_id IS NULL
          OR t.conference_id IN (g.home_conference_id, g.away_conference_id))
     AND g.status = 'in_progress')
```

With `t.conference_id IS NULL` the parenthesis is TRUE, so the predicate is
today's. With a value, `IN` against a NULL team id is NULL, not TRUE, so a game
with unknown conferences matches no segment. The retire rule gains the same
parenthesis on `ingest_targets.conference_id`. M13a's test asserts both
predicates select exactly what today's SQL selects for NULL.

**The degradation, sized now at 480 ticks a day** (a mid-season Saturday
evening):

- _Live segments._ ~15–20 conferences have a game in progress at once; take 18.
  At ~4.5 segments a run, one round of all 18 takes 4 runs, so **each conference
  is refreshed every ~4 ticks ≈ 12 min**, against every tick for the single D-I
  fetch when it runs uncontended. With a CFB Saturday slate also live, a round
  is 4 + 1 runs plus the discovery ticks, so ~15 min.
- _Future segments._ 2 dates × 32 = 64 targets. Their games are within 48 h, so
  §8.4 would put them on the 60-minute tier, 64 × 24 = 1,536 target-refreshes a
  day, for slates that carry no lines (lines are game-day only, §24.2). **The
  switch therefore includes one rule**: a conference segment for a date after
  today runs on the discovery tier (120 ticks). That gives 64 × 4 = 256
  target-refreshes; at 1–3 games a segment they pack five to a run, so **~51
  runs a day**.
- _Rows._ `games` and `game_lines` rows follow GAMES, not fetches, so they do not
  grow. The live stream actually FALLS, because each game is refreshed every ~4
  ticks instead of every tick. Reschedule rows grow, at 4 per target-refresh
  (stamp 2 + reschedule 2): today's segments (~1,500 refreshes) plus futures
  (256) come to ≈ 7,000 rows against ≈ 1,400 for one full target, about +5,600 a
  day. That fits §24.13's margin.
- _ESPN requests_ grow to the target-refresh count, ≈ 1,750 a day on a big
  Saturday (≤ 5 per invocation), against ~480. That is a real increase for one
  User-Agent, and a reason the switch is not the default.
- _Residual._ A game between two teams with no conference group (independents,
  non-D-I opponents) appears in no segment's feed. A conference team's
  non-conference game is still in that conference's feed (§24.2), so in practice
  this is the handful of independent-vs-independent games. Under the switch those
  are not refreshed, and §7.5's 7-day void covers any bet on one.

**Exit criterion: turn it on when** the D-I target for a date is PARKED (§24.4),
or any `ncaab` refresh comes back `exceededCpu` in `wrangler tail`. It is rung 2
of §17 R1's ladder. Rung 1, in-memory compare-skip, is cheaper and is tried
first only if it can ship the same day.

### 24.9 Data model — `migrations/0013_basketball_leagues.sql` (M13c)

**Two migrations, by ship order.** 0012 (§24.4) is four `ADD COLUMN`s and one new table: no
rebuild, no money table touched, safe to apply on any day. It ships with
M13a, which must go first. 0013 is a children-first rebuild of six tables, the
ledger among them. It ships with the code that writes basketball rows (M13c), and is
verified on the live D1 while no basketball stake can exist (the M12a
precedent, §23.15). Folding 0012's columns into 0013 would save one trivial file
at the price of either delaying the hardening behind the riskiest migration in
the milestone or dragging that migration forward into the hardening PR.

**What changes:** four `CHECK (league IN (...))` constraints gain `'ncaab'` and
`'nba'`. `games`, `bet_legs` and `ingest_targets` become `('nfl', 'ncaaf', 'mlb',
'ncaab', 'nba')`, and `bets` becomes the same plus `'mixed'`. Nothing else.

**Both leagues in one rebuild.** `'nba'` is a real league in M13c (§24.10–§24.14),
not a placeholder, and the two share one six-table rebuild rather than two.
`'nhl'` is what the spec now proves is refused.

**The six tables and their order are §23.3's, verbatim in reasoning.** `games`
and `game_lines` (CASCADE child, copied and dropped first), `bets`, `bet_legs`,
`ledger` (child of `bets`), `ingest_targets`. Copy all six; drop leaf-first;
recreate; copy back parent-first with explicit column lists; **only then**
indexes and triggers (`ledger_ai_apply` must not exist during the copy, or every
balance doubles); drop the copies. No PRAGMA, no `OR IGNORE`.

**The DDL source is each table's LAST definer, not 0009.** A reviewer who
diffs 0013 against 0009 alone will miss this, and an implementer who copies
0009 will silently revert two later migrations:

| Table            | Recreated from                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| `games`          | 0009 (incl. 0004's and 0007's columns in physical order)                                                            |
| `game_lines`     | 0009 (incl. 0007's `*_book` columns)                                                                                |
| `bets`           | **0010** (`leg_count BETWEEN 1 AND 25`, the teaser ≤ 10 CHECK)                                                      |
| `bet_legs`       | **0010** (and its `bet_legs_bi_one_side_per_game` trigger, as 0010 recreated it)                                    |
| `ledger`         | **0011** (kinds `deposit_refill` / `bust_buyout`; the five ledger triggers as 0011 recreated them)                  |
| `ingest_targets` | 0009 **plus 0012's four columns**, appended after `updated_at` in 0012's order, so `pragma_table_info` is unchanged |

**Write cost: count first, and it is a GATE.** A rebuild writes every row twice
(the copy and the copy back) plus every index entry on the way back (`games`
carries five per row, the most of any table), and D1 counts all of it against
the same hard 100,000 rows a UTC day as the app's own traffic. Since 0009
(2026-09-24) the database has taken a full MLB postseason and two more months
of football and betting, so 0013 is the biggest single write the app has ever
made. A rough guess at M13c time is ~10,000 rows held across the six tables,
which is ~45,000 rows written. M13c's PR states the measured figure:
`Σ rows × (2 + index entries per row)`, from the OPERATIONS row-count query and
`sqlite_master`. **Apply only if that estimate is under 60,000, and only on a
Tuesday or Wednesday.** That day's own traffic is NOT a few thousand rows any
more. After M13b, job bookkeeping is ≈ 5,800, target stamps and reschedules
≈ 2,900, and M13c starts basketball ingest in the same deploy (a weekday CBB
slate of ~50–70 games plus the NBA, ≈ 3,000–6,000 at the every-tick cadence).
So the baseline is **≈ 10–20k**, and 60,000 + 20,000 = 80,000 stays under the
100,000 cap with 20k to spare. Never on a football or basketball Saturday (§8.6). **Above 60,000, stop and ask the
owner**: the remedies (pruning old `games` rows, which §20 lists as future
work, or paid D1) are not this milestone's to choose. The D1 dashboard's
rows-written for that day goes in the PR afterwards.

**MEASURED at M13c (2026-11-07), `tests/worker/migration-0013.spec.ts`.** The
per-row cost of the rebuild is `2 + index entries`: **games 7, game_lines 3,
bets 6, bet_legs 7, ledger 7, ingest_targets 4** (read off `sqlite_master` and
pinned by the spec). On a D1 seeded with 10,078 games, 8,101 line rows, 494
bets, 919 legs, 505 ledger rows and 106 targets, applying 0013 wrote
**107,827 rows** (D1's own `meta.rows_written`, every statement of the file)
against the formula's 108,205 — the formula over-estimates by 0.35% (the
partial `idx_bets_pending` skips settled bets) and the spec holds it within 1%.
**So "~10,000 rows held, ~45,000 written" was optimistic about what 10,000
means: 10,000 GAMES alone cost 70,000, over the gate and ~70% of the daily
cap.** The gate is still the live database's: run the OPERATIONS row-count
query and compute `7·games + 3·lines + 6·bets + 7·legs + 7·ledger + 4·targets`.
Since the deploy (2026-09-14) the planner has ingested roughly 1,000–1,500 games
(nine FBS weeks of ~65, nine NFL weeks of ~15, MLB's last fortnight and
postseason, and the first basketball day), which puts the estimate near
20,000–30,000 and under 60,000 — but that is an estimate from the schedule, not
a count, and **the count is what decides. Above 60,000, stop and ask the owner.**
About 8,500 games are the most the gate admits with nothing else held.

**Specs (M13c).** `tests/worker/migration-0013.spec.ts`, 0009's spec with the
league sets moved on: seeded through HTTP and the real triggers, then the file is
re-run as one batch. It asserts every row of the six tables deep-equal; the
`game_lines` and `bet_legs` counts equal; balances unchanged and
`SUM(ledger) = balance_cents`; `PRAGMA foreign_key_check` empty; `pragma_table_info`
equal; triggers and indexes equal by name AND `sqlite_master.sql`; no `_copy`
left; `'ncaab'` and `'nba'` accepted by all four CHECKs, `'nhl'` refused, and
`'mixed'` still bets-only. Plus `tests/unit/migration-0013-ddl.spec.ts`, which
textually compares each recreated table, index and trigger against its last
definer from the table above (the 0010/0011 DDL-spec pattern), so that the only
permitted differences are the four CHECK lists and `ingest_targets`' four
appended columns.

**Deploy order and rollback.** As for 0009: applied by the Deploy workflow
before the Worker; the old Worker runs harmlessly on wider CHECKs; a code
rollback leaves 0013 in place; a bad apply is D1 Time Travel; and
`npm run db:reconcile -- --remote` afterwards is not optional.

### 24.10 ESPN client, parser, board windows (M13c)

**URLs**: two `ESPN_SCOREBOARD` entries (`src/worker/espn.ts`). `query` gains
the target so the dormant conference switch (§24.8) is a value, not a branch:

```ts
ncaab: {
  sport: 'basketball',
  league: 'mens-college-basketball',
  query: (d, conferenceId) => `groups=${conferenceId ?? '50'}&limit=500&dates=${d}`,
},
nba: { sport: 'basketball', league: 'nba', query: (d) => `dates=${d}&limit=100` },
```

Parameter order is pinned as in §8.1, and no `seasontype` is sent, for §8.1's
reason. The four existing URLs come out byte-identical (asserted).
`limit=500` is 3.2× the largest D-I slate measured (155). ESPN truncates
silently (§24.2), so `fetchScoreboard` adds one warning when a payload holds
exactly `limit` events: "slate may be truncated at limit=N". That costs nothing
until it is true, and every league gets it.

**Parser.** `src/shared/espn.ts` is league-parameterised and needs **one**
change, league-neutral. In `parseLines`, a note produced by `pulled()` (a market
the book has taken off the board) no longer becomes a `ParseWarning`. It goes to
a new `ParsedScoreboard.pulled` count, which the refresh run records as
`stats.offTheBoard`. Notes from malformed values (`unusable …`,
`sides disagree`, `dropped unusable …`) stay warnings. Coverage loses nothing:
the pulled market still counts in `lineGaps` / `noMoneyline` and in
`lineGapDetails` ("LOU @ MORE: no moneyline"), and a 36.5-point favourite is past
`MONEYLINE_NOT_OFFERED_SPREAD_TENTHS` (30.0), where the UI already says "No ML".
Football's occasional "off the board" warning moves to the same counter. It is
not schema drift and never was. `pulled()` itself is untouched, so a pull is
still an all-null WRITE that withdraws a stored line (§8.3). `parseAmericanPrice`
and `selectOddsEntry` never see the string `"OFF"`, because `pulled()` runs
before any leaf parse. Rank, conference, the missing `week` and the statuses need
no change (§24.2).

**M13c as built — one more parser change, found by the captures.** "The existing
parser reads it unchanged" was wrong in one respect: `MAX_ABS_LINE_TENTHS` was
±100.0 points, a football bound, and every basketball TOTAL (140.5–176.5 for
college, 220.5–238.5 for the NBA on 2026-11-07) came back "unusable line" — 48
warnings on the college capture and no total anywhere. The bound is ±400.0
points since M13c (`constants.ts`, §8.3); with it the 11-07 college capture
parses 61 games and 48 line rows (47 with all three markets) with ZERO warnings
and one pulled market, and both NBA captures parse 7 games and 6 line rows with
zero warnings. `ProviderSlate` and `ParsedScoreboard` carry `pulled`;
`IngestTargetResult` and the run's stats carry `offTheBoard`.

**Board windows** (`src/shared/time.ts`). `boardWindowEnd`'s exhaustive switch
gains ONE basketball arm, shared by both leagues, through a helper M13c adds,
`etDaysEnd(now, days)`:

```ts
case 'ncaab': return etDaysEnd(now, NCAAB_BOARD_ET_DAYS); // today + 2
case 'nba':   return etDaysEnd(now, NBA_BOARD_ET_DAYS);   // today + 1
// etDaysEnd: walk `days` ET days with etDayBounds from today's; return the last end - 1
```

ET days come from `etDayBounds`, never `+ 86_400_000` (CLAUDE.md rule 3). The
2026-11-01 and 2027-03-14 DST days both fall inside both seasons, and each has a
test. MLB's `case` becomes `etDaysEnd(now, 1)`, byte-identical (asserted).
`WeeklyLeague` is unchanged: an `Extract` of explicit literals, so neither
basketball league is silently weekly. The planner keeps one target per league
per ET date (§8.2), which is three `ncaab:date:*` and two `nba:date:*` a day,
retired like MLB's two days after their date once every game is final or
canceled. Out of season the slates are empty and sit on the discovery tier. There
is still no league calendar.

**Samples and dev.** M13c commits three captures under `docs/samples/`:
`espn-ncaab-scoreboard-2026-11-07.json` (the one college sample, §24.2),
`espn-nba-scoreboard-2026-11-07.json` (7 events, 6 priced, one in progress
at `period 4`; scratchpad `nba-20261107.json`). The +1 capture
(`nba-20261108.json`, 6 of 7 priced) is the "lines a day ahead" fixture, and
M13c commits it too, as `espn-nba-scoreboard-2026-11-08.json` (131 KB). `scripts/capture-espn-range.mjs`
gains `ncaab` and `nba` entries taking dates from argv (MLB's pattern), and
`scripts/fixture-server.mjs` serves both scoreboard paths.

### 24.11 Settlement (M13c) — one basketball branch

**The rule, both leagues.** A FINAL basketball game has action on every market,
overtime included. That is DraftKings' basketball default and how every US book
grades a spread, total or moneyline. ESPN's `period` (halves for college,
quarters for the NBA, overtimes beyond) is consulted for ONE thing only: a final
whose period is known and SHORT of regulation is an abandoned game and is held
`undecidable` (below). `src/shared/action.ts`, as built:

```ts
case 'nfl':
case 'ncaaf':
  return FULL_ACTION;
case 'ncaab':
case 'nba': {
  const regulation = BASKETBALL_REGULATION_PERIODS[league]; // ncaab 2, nba 4
  if (game.status === 'final' && game.period !== null && game.period < regulation) {
    return { kind: 'undecidable', reason: '… (abandoned game): an admin decides' };
  }
  return FULL_ACTION;
}
```

A final with a NULL `period` is graded, since nothing about the verdict depends
on the clock label. **The one `undecidable` case is FAIL-CLOSED (owner decision,
M13c review):** a final whose `period` is KNOWN and short of regulation —
college below `BASKETBALL_REGULATION_PERIODS.ncaab` (2 halves), NBA below
`.nba` (4 quarters) — can only be an abandoned game, so the arm returns
`undecidable` and the bet stays pending in `stuck[]` for an admin, instead of
being paid on a result some books void (college games below 35 played minutes,
NBA below 43). **An admin voids it in-app (F1):** "Void game…" on the final
game's card, or beside the game in the settle run's `stats.stuckGames` on the
Jobs page, calls `POST /api/admin/games/:id/void` (§11.6) — `status =
'canceled'`, `status_detail = 'admin void: <reason>'`, `updated_at = now` in
ONE guarded UPDATE — and the next settle run re-selects the parked bets
(`RESET_DEFERRED_SQL`) and voids every leg on it. The hand-run SQL in
docs/OPERATIONS.md stays as the fallback, and is still the only way to take the
other branch (correct an under-reported `period` so the game grades). ESPN does not give minutes played, so the period is the only
evidence; a game called early in its FINAL period still grades as final, which
is the remaining, smaller residual. `gradeLeg`, `gradeBet` and `projectLeg` are
untouched and league-unaware (rule 7, rule 8g(i)).

**Postponed and canceled.** `canceled` voids, as for every league. A
`postponed` game reuses MLB's evidence rule (§23.7), generalised by league
rather than copied, for both basketball leagues:

- `postponedVoidConfirmAt` returns `windowEndAt + MLB_POSTPONED_CONFIRM_MS`
  (03:00 ET the next morning) for `'mlb' | 'ncaab' | 'nba'`, the same constant and
  the same instant. The rain-delay race of §23.7 has a basketball twin (a delayed
  tip, or `STATUS_DELAYED` for a leak in the roof, mapped to `postponed` per
  §23.4), and the evidence rule is correct for it unchanged;
- `maintenance.ts`'s predicate becomes `league IN ('mlb', 'ncaab', 'nba') AND
status = 'postponed' AND EXISTS (…)` with the same `EXISTS`. `status_detail`
  names the league, so MLB's `'auto-void: MLB postponed, not played on its
date'` is byte-identical and basketball's reads `'auto-void: NCAAB postponed,
…'` / `'auto-void: NBA postponed, …'`;
- `computeNextRunAt`'s confirm cap applies, because it already reads
  `postponedVoidConfirmAt(target.league, …)`. Football keeps `null`.

Whether ESPN replays a postponed basketball game under the same id (moving
`event.date`) or a new one has **not been observed** (S8). The rule is safe
either way, because a moved id is judged against its current date (§23.7). It is
an **owner question** (§24.18) only because it refunds the next day where some
books would hold the stakes for a replay inside the week.

**M13c as built.** `gameAction` and `postponedVoidConfirmAt` gained the arms
above. In `maintenance.ts` the league list is `NEXT_DAY_VOID_LEAGUES`
(`['mlb', 'ncaab', 'nba']`), which `tests/worker/basketball.spec.ts` asserts
equals the leagues `postponedVoidConfirmAt` covers, and `status_detail` is
`'auto-void: ' || UPPER(league) || ' postponed, not played on its date'` — MLB's
string byte-identical. The dormant switch (§24.8) ships as
`NCAAB_TARGET_SHAPE = 'full'` in `ingest.ts`; `planTargets` and
`bumpTargetForGame` take the shape as a defaulted parameter so the conference
shape is exercised by tests without flipping the constant. The client's teaser
copy names the league (`"NBA can't be teased"`, `"remove the NBA pick"`); MLB's
strings are unchanged.

### 24.12 Teasers, secondary odds, same-game parlays

- **Teasers**: `TEASABLE_LEAGUES` stays `['nfl', 'ncaaf']`. `applyTease`'s
  existing league check refuses a basketball leg with `400 TEASER_INVALID`, and
  the client's `unteasableReason` / `teaseText` / preview check do the same from
  the slip leg's `league`. M13c adds the tests. No code path changes.
- **Secondary**: `SECONDARY_LEAGUES` stays `['nfl', 'ncaaf']`. Basketball is
  absent from `stats.secondary.sweeps[]` (§23.10's precedent) and costs no credit.
- **Same-game and cross-sport parlays**: rule 8f is league-blind and matches
  DraftKings' basketball same-game rule (spread OR moneyline, plus the total). A
  CBB + NBA parlay, or NBA + NFL, is `'mixed'` (M5b). No change.
- **Kill switch**: `LEAGUE_BETTING_OPEN` gained `ncaab: false, nba: false` in M13c
  (boards read-only, placement `409 GAME_NOT_BETTABLE`), and both flipped to
  `true` in M13d (2026-11-07): **basketball betting is OPEN**. Setting either
  back to `false` is still the one-line kill switch.

### 24.13 Write budget, requests, statements — at the 3-minute tick

**The model.** Rows split into a part that follows the GAMES (first insert 6,
two status transitions 8, pre-game line rows bounded by L3's 45-minute touch,
L3 game touches) and a part that follows the REFRESHES of a live game (one (B)
row per live game per refresh, because the clock moves). §8.6's measured CFB
Saturday, 2,979 rows for 86 games, contains ~14 live refreshes per game (3.5 h at
15 min). That is ~1,200 live rows and ~1,775 game-driven rows. At one tick, a
game live 3.5 h gets **70** refreshes uncontended, five times as many.

Two estimates per slate. **Model**: the game-driven part unchanged, plus the
live part at the new count. **Ceiling**: every stream × 5, which is what the
measurement would read if everything scaled with refreshes. Budget on the
ceiling.

| Slate (one day, uncontended, live every tick) | Model                                                                                         | Ceiling (× 5)                           |
| --------------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------- |
| CFB Saturday, 86 games, live 3.5 h            | 1,775 + 86 × 70 = **≈ 7,800**                                                                 | 14,900                                  |
| CBB Saturday, 155 games, live ~2 h (40 ticks) | 3,200 + 155 × 40 = **≈ 9,400**                                                                | 26,850                                  |
| NBA night, 15 games, live ~2.5 h (50 ticks)   | 310 + 15 × 50 = **≈ 1,060**                                                                   | ≈ 2,600 (CFB's 34.6 rows/game × 5 × 15) |
| NFL Sunday, 13 games                          | 270 + 13 × 70 = **≈ 1,180**                                                                   | ≈ 2,250                                 |
| MLB day, 15 games                             | ≈ 900 measured; writes on run/inning change, not clock (§23.11), so more refreshes add little | ≈ 1,500                                 |

**Worst day.** Live refreshes cannot exceed the ticks (§24.7), so two big slates
live together each get about half of them. The worst day is therefore a
**February Saturday**: CBB at 155 games with nothing big to share with, plus the
NBA:

| Stream                                | Arithmetic                                                                                                                     | Rows/day                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| CBB Saturday (ceiling)                | above                                                                                                                          | 26,850                                          |
| NBA tonight + tomorrow (ceiling)      | above, plus tomorrow's line rows                                                                                               | ≈ 2,800                                         |
| CBB +1 / +2 targets                   | first inserts 6 × ≤ 155, L3 touches 4 × ≤ 175 (the Thursday before is worse for this line, but has no 155-game live slate)     | ≈ 1,600                                         |
| `ingest_targets` stamps + reschedules | ≈ 480 runs × ~1.5 targets × 4 rows (stamp 2, reschedule 2, both rewriting `idx_ingest_targets_due`)                            | ≈ 2,900                                         |
| `job_runs` / `job_locks`              | ≈ 960 runs × ~6 (run INSERT 3 incl. PK and `idx_job_runs_recent`, finalize 1, lease 2). ESTIMATED. +2 a run since 0015 (§8.6b) | ≈ 5,800 (≈ 7,700 since 0015)                    |
| bets / legs / ledger, sessions        | §8.6                                                                                                                           | < 800                                           |
| **Total**                             |                                                                                                                                | **≈ 40,750 → call it 41–45k, ≈ 45% of the cap** |

A **November or December Saturday** with CFB, CBB and NFL live comes to about
the same total: each big slate gets ~half or a third of the ticks (CFB ceiling
× ½ ≈ 7,500, CBB × ½ ≈ 13,400), and NFL, NBA and a larger fixed part make up
the rest, ≈ 36,000. The impossible bound, with every big slate uncontended at
once, is ≈ 57,000.

**Say it plainly.**

- **This roughly halves the headroom.** The measured worst day today is ≈ 5,100
  rows. This chapter's first draft (15-minute live cadence plus basketball) was
  ≈ 15,000, about 6.6× under the cap. At every-tick live cadence it is ≈ 40–45k,
  about **2× under the cap**.
- **The cap is a HARD error.** Past 100,000 rows in a UTC day D1 refuses writes,
  and that blocks **bet placement and settlement**, not just the board (§8.5).
- **The gauge** is `dayRowsWritten` in every run's stats on the admin Jobs page
  (§8.6), now with a full day of `job_runs` behind it (600 kept, §24.7).
  OPERATIONS' weekly check says: if it passes 60,000 on any day, retreat.
- **The one-line retreat is the live-cadence multiple**: `REFRESH_LIVE_TICKS`
  1 → 2 halves the live stream, the only part that grew, and 5 restores today's
  15 minutes. Nothing else moves.
- The `job_runs` line is ESTIMATED from statement shapes, and it also puts §8.6's
  "< 300" for sessions, throttle and `job_runs` under review: at 96 + 96 runs a
  day before M13b it is already nearer 1,100, and ≈ 5,800/day from M13b (960 runs).
  Recording the bookkeeping's own `meta.rows_written` is DEFERRED (the finalize
  write cannot count itself), so **`dayRowsWritten` under-reads by that ≈ 5,800
  a day** and the 60k retreat line is read with that blind spot (OPERATIONS).

**Regression bounds moved with the cadence (M13b), re-derived, NOT raised to
fit.** `tests/worker/ingest.spec.ts`'s CFB soak (96 refreshes, < 5,000) became
480 ticks with the slate refreshed on every one, the clock moving each time.
**MEASURED at M13b: 7,922 rows** (6,385 changed games, 593 line rows) against
the model's ≈ 7,800, so the model holds. The bound is 7,922 × 1.68 (the headroom
5,000 had over 2,979) ≈ **< 13,300**. `tests/worker/mlb.spec.ts` re-ran at 480
ticks with the score and inning moving on the 15-minute wall-clock grid (12
changes per game): **741 rows** against 684 at 96 refreshes. The fixture is
OPTIMISTIC — fewer changes than a real game, which changes state ~18 or more
times, and pinned to the 15-minute grid — so five times the refreshes added
only 57 rows, and the figure measures the fixture's design as much as the
cadence; the extra rows are consistent with the 45-minute L3 line touch firing
on the first tick past it (~every 48 min instead of every 60). The live stream
follows the score, not the refresh count, as §23.11 says. The ~1.35× headroom
under §23.11's < 1,000 is headroom for the FIXTURE: the bound may not hold for
a real MLB day at the 3-minute tick (still trivial against 100k), and a
worst-case fixture (~20 changes per game) is worth adding if it is ever
questioned. M13c's
`tests/worker/basketball.spec.ts` drives 155 synthesised CBB games through 480
ticks in six tip-off waves (12:00, 14:00, 16:00, 18:00, 19:00, 21:00 ET), each
live 40 ticks with the clock moving every tick, plus a 15-game NBA night (19:00
and 22:00 ET waves, 50 ticks live). It asserts **< 16,000** (CBB, the 9,400
model × 1.68) and **< 1,800** (NBA), each cross-checked against an
`env.DB.batch` probe. **MEASURED at M13c (2026-11-07): 12,032 rows for the
155-game CBB day** — above the 9,400 model, because the fixture moves the score
on every live tick as well as the clock, so every live tick writes its (B) row
and the game-driven part is larger than CFB's — and under the 16,000 bound;
**1,295 rows for the NBA night** (the 22:00 wave's last 10 live ticks fall after
midnight, outside the measured day), under 1,800. Neither bound moved.

**Requests.** ~480 ESPN calls a day typical, more when small slates pack (§24.7),
≤ 5 per invocation against 50 subrequests. Plus the secondary's credit-gated
calls.

**Statements per invocation.** ~2 per game plus 1 per line row worth writing
(L2: scheduled games only). A 155-game morning slate with ~120 priced games is
~430 statements, `MAX_BATCH_STATEMENTS = 40` a batch, so **~11 batches** in one
invocation, against CFB's ~172 in ~5. **S2 is still UNMEASURED** (§18). What can
be said is that the CFB Saturday target, ~2 statements a game in one invocation,
has run every Saturday since the deploy (first 2026-09-19) with no
statement-limit failure reported in `job_runs`. If "50 statements per
invocation, each counted" were the rule, every one of those runs would have
failed, so that reading is ruled out whatever the true rule is. (This is an
inference from the absence of reported failures. Nobody has read the counts off
a tail.) ~430 is a new magnitude. M13c's first production basketball Saturday
reads `wrangler tail` for a D1 error, and S2's exit is now "the largest slate's
statement count, observed OK". A packed run of small slates (weight ≤ 40 games, so
≈ 80 game statements plus their line rows) stays under the CFB figure by construction.

### 24.14 UI (M13d, with the `Record` fills in M13c) — **SHIPPED 2026-11-07**

| Where                                                                                  | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | In   |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `labels.ts` `LEAGUE_LABEL` / `LEAGUE_BADGE` / `BET_LEAGUE_LABEL` / `MARKET_HEAD_LABEL` | `ncaab`: `'NCAAB'` / `'NCAAB'` (the owner's choice, 2026-11-07; not a `CBB` badge) / `'NCAAB'` / football's heads. `nba`: `'NBA'` / `'NBA'` / `'NBA'` / football's heads. The `Record` types force all eight entries                                                                                                                                                                                                                                                                                                                                                                                                               | M13c |
| `labels.ts` `CLOCK_STYLE`, `gameClockLabel`                                            | `nba: 'quarters'` (exists: "Q3 · 4:12"). `ncaab` gets a NEW style `'halves'`: `"1st · 12:34"`, `"2nd · 4:12"`, `"OT · 1:05"`, `"2OT · 0:44"`, from `period` + `displayClock`; halftime and finals use ESPN's `statusDetail`. Football and MLB pinned byte-identical in `labels.spec.ts`                                                                                                                                                                                                                                                                                                                                            | M13c |
| `grouping.ts` `BOARD_HAS_WEEKS`                                                        | both `false`: no week picker, and `groupBoardGames` groups by ET date (the MLB path, §23.12) across each window                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | M13c |
| `routes/meta.ts` `currentSeason`                                                       | two more keys (ESPN's season year for each)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | M13c |
| `GamesPage.tsx`'s two `league === 'ncaaf'` sites                                       | become `BOARD_FILTERS[league] !== null`: `board-filter.ts` keyed by league (`Record<League, BoardFilterSpec \| null>`): `ncaaf` → `CFB_CONFERENCES`, default `'all'`; `ncaab` → `CBB_CONFERENCES`, **default `'top25'`**; `nfl`, `mlb`, `nba` → null (no filter)                                                                                                                                                                                                                                                                                                                                                                   | M13d |
| `BoardFilterSelect`                                                                    | takes the league's spec. The "Other" bucket is "not a listed conference OR no conference id" (the game-day fact, §24.2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | M13d |
| `boardEmptyCopy`                                                                       | `ncaab`: "No Top 25 games in the next three days — try All games" when the default filter empties the board. `nba`: "Tomorrow's games appear with their lines a day ahead"                                                                                                                                                                                                                                                                                                                                                                                                                                                         | M13d |
| `day-filter.ts` + the board's **Day** control (follow-up F4, 2026-11-07)               | `ncaab` and `nba` only (`DAY_FILTER_LEAGUES`): a `Segmented` row **All · Today · Tomorrow · Monday** (college's third ET date by name, e.g. "Monday"; the NBA's window has two dates). Options are the window's ET dates — `etDateKeyRange(etDayBounds(now).startAt, boardWindowEnd(league, now))` — that hold a game in the UNFILTERED slate; a game's day is `etDateKey(kickoffAt)`. Labels follow `useNow`, so they roll over at ET midnight; a stale pick falls back to All. Default **All** (the grouped board as before). Composes with the conference filter; `boardEmptyCopy` names the day ("No Top 25 games on Monday.") | F4   |
| league tabs, leaderboard, My Bets                                                      | none: built from `config.leagues`, so two tabs appear when `LEAGUES` gains both (M13c, read-only boards)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | M13c |
| default board league                                                                   | stays `'nfl'`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | —    |

**Board payload.** `/api/games?league=ncaab` returns the window's games, capped
by `BOARD_MAX_GAMES` (300, applied to games ordered by kickoff, so an overflow
would drop the LAST day's latest games). The worst realistic window: a
mid-season Saturday 155 + Sunday ~30 + Monday ~40 + the 12 h lookback ~20, so
**~245 cards**. At an estimated ~1 KB of JSON a card (two team views with logo
URLs, one line row, since there is no secondary) that is ~250 KB raw and ~30–40 KB
gzipped, re-polled every 60 s (`BOARD_POLL_MS`) per open tab. The NBA's is ≤ 30
cards. Rendering 155 cards a day is why the college default filter is Top 25.
**No new query parameter is needed**, because `from` / `to` already exist on
`GET /api/games` (§11.3). M13d's DoD reads the real payload size and the route's
`cpuTime` on the first big Saturday. If either is uncomfortable (> 300 KB raw,
near the 300 cap, or a GET near the refresh runs' 30 ms), the client fetches one
ET day per request with `from` / `to` and a day selector replaces the grouping,
with no contract change.

### 24.15 Tests, written first

The plan PR lands the contracts as `it.todo`:
`tests/worker/scheduler-hardening.spec.ts` (M13a's guard, health, counters,
reaper and alerts, §24.6b's list; M13b's tick bases, weight packing, discovery tick, leases and retention)
and `tests/unit/basketball.spec.ts` (M13c's windows, URLs, parser on the
captures, pull counting, `gameAction`, `postponedVoidConfirmAt`; M13d's filter
specs). M13c adds `tests/worker/basketball.spec.ts` (ingest budget, kill switches,
settlement end to end, the postponed void, the teaser refusal) and the two 0013
specs (§24.9). Each `describe` names its milestone.

**Existing tests whose facts move**, so CI does not discover them:

| File                                                                      | What moves                                                                                                                                                                                                                                                                         | In   |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `tests/worker/ingest.spec.ts`                                             | claim: parked targets skipped, probation after 6 h, stamp and reset on both paths; `NO_LIVE_GAME` / retire unchanged for NULL `conference_id`                                                                                                                                      | M13a |
| `tests/worker/jobs.spec.ts`                                               | the reaper; a zero-target run records `ok`; `dayEspnStatus`                                                                                                                                                                                                                        | M13a |
| `tests/worker/routes.spec.ts`                                             | `/api/health` byte-identical; `/api/health/ingest` 200 / 503 per reason                                                                                                                                                                                                            | M13a |
| `tests/worker/schema.spec.ts`                                             | 0012's four columns, the `incomplete_attempts` CHECK and the `alerts` table                                                                                                                                                                                                        | M13a |
| `tests/worker/ingest.spec.ts`                                             | tick-relative reschedule (a run 5 s late still claims a live slate on the next tick); weight packing (NFL + MLB pair, CFB alone, a fresh target alone, stop at the first misfit); discovery tick; admin always general; the CFB soak re-run at 480 ticks with its re-derived bound | M13b |
| `tests/unit/time.spec.ts`                                                 | the four tiers as tick multiples; `lineStaleAfterMs` unchanged (3 h floor)                                                                                                                                                                                                         | M13b |
| `tests/worker/mlb.spec.ts`                                                | the MLB soak re-run at 480 ticks                                                                                                                                                                                                                                                   | M13b |
| `tests/unit/docs.spec.ts`                                                 | crons and `REFRESH_TARGETS_PER_RUN` follow wrangler (automatic); `MAX_SETTLE_ATTEMPTS` 480 in §3.1; NEW: both leases `< REFRESH_TICK_MS`, and wrangler's refresh cron is `*/(REFRESH_TICK_MS / 60 000)`                                                                            | M13b |
| `tests/worker/settle.spec.ts`, `maintenance.spec.ts`                      | `MAX_SETTLE_ATTEMPTS` 480; `JOB_RUNS_KEPT_PER_JOB` 600                                                                                                                                                                                                                             | M13b |
| `tests/worker/ingest.spec.ts`, `routes.spec.ts`                           | planner counts +5 a day (3 `ncaab` + 2 `nba`); `currentSeason` gains two keys                                                                                                                                                                                                      | M13c |
| `tests/worker/migration-0005/0008/0009/0010.spec.ts`                      | every spec that re-runs an older rebuild composes FORWARD through 0013 (re-running 0009 or 0010 alone would narrow the CHECKs again); 0009's "`'nba'` refused" moves to 0013's `'nhl'`                                                                                             | M13c |
| `tests/worker/schema.spec.ts:351`                                         | `insertBet('nba')` is now ACCEPTED; the refusal case moves to `'nhl'`                                                                                                                                                                                                              | M13c |
| `tests/unit/espn.spec.ts`                                                 | OFF notes counted, not warned (football fixtures included); the limit-truncation warning; the four existing URLs byte-identical                                                                                                                                                    | M13c |
| `tests/unit/time.spec.ts`, `validate.spec.ts`, `tests/web/labels.spec.ts` | `boardWindowEnd` for both leagues incl. both DST days, MLB unchanged; league messages from `LEAGUES`; the halves clock                                                                                                                                                             | M13c |
| `tests/web/board-filter.spec.ts`, `grouping.spec.ts`                      | per-league filter specs, `top25` default, NBA none, "Other" includes NULL ids                                                                                                                                                                                                      | M13d |

### 24.16 File-by-file, and the `Record<League, …>` checklist

`src/shared/{types,api-types,errors,constants}.ts` re-open for **M13c**
(both leagues in `LEAGUES`; `api-types.ts` changes by inference alone). M13a
touches none of the four. M13b touches only `constants.ts` values: the two
leases and `MAX_SETTLE_ATTEMPTS`. **No error code is added, removed or
repurposed**: `GAME_NOT_BETTABLE`, `TEASER_INVALID` and `VALIDATION` mean exactly
what M13 needs.

**One league-add PR for both basketball leagues, not two.** The MLB precedent was
one league per PR because MLB brought its own settlement rule, window and race.
The two basketball leagues share every code path: one `action.ts` arm, one
`boardWindowEnd` arm differing by a constant, one URL shape, one migration
(0013 admits both), and the same `Record` tables. Two PRs would edit every one of
those sites twice and verify the same rebuild twice. One M13c of roughly M12a +
M12b's size is the smaller total review.

**Every site the two leagues must fill when they join `LEAGUES`** (grep
`Record<League`, `switch (league)` and `satisfies readonly League[]`,
2026-11-07). The compiler finds all but the two marked. The list exists so M13c
is a checklist, not a hunt:

| Site                                                                                                           | `ncaab`                                                          | `nba`                   |
| -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------- |
| `src/worker/espn.ts` `ESPN_SCOREBOARD`                                                                         | §24.10                                                           | §24.10                  |
| `src/worker/bets.ts` `LEAGUE_BETTING_OPEN`                                                                     | `false` → `true` (M13d)                                          | `false` → `true` (M13d) |
| `src/shared/action.ts` `gameAction`, `postponedVoidConfirmAt`                                                  | the shared arm (§24.11)                                          | the shared arm          |
| `src/shared/time.ts` `boardWindowEnd`                                                                          | `etDaysEnd(now, 3)`                                              | `etDaysEnd(now, 2)`     |
| `src/web/lib/labels.ts` `LEAGUE_LABEL`, `LEAGUE_BADGE`, `BET_LEAGUE_LABEL`, `MARKET_HEAD_LABEL`, `CLOCK_STYLE` | §24.14, `'halves'`                                               | §24.14, `'quarters'`    |
| `src/web/lib/grouping.ts` `BOARD_HAS_WEEKS`                                                                    | `false`                                                          | `false`                 |
| `ConfigResponse.currentSeason` → `src/worker/routes/meta.ts`                                                   | a `currentSeasonFor` call (the object literal must gain the key) | same                    |
| `src/web/lib/board-filter.ts` (M13d)                                                                           | `CBB_CONFERENCES`, default `'top25'`                             | `null`                  |
| `src/worker/maintenance.ts` `MLB_POSTPONED_CONFIRMED` **(SQL, invisible to the compiler)**                     | in the `IN (…)` list                                             | in the `IN (…)` list    |
| `src/worker/ingest.ts` `NCAAB_TARGET_SHAPE` **(the dormant switch, §24.8)**                                    | `'full'`                                                         | —                       |
| `TEASABLE_LEAGUES`, `SECONDARY_LEAGUES`, `WeeklyLeague`                                                        | **unchanged**: explicit lists, which is the point                | unchanged               |
| `src/shared/validate.ts` `BET_LEAGUES`, league messages                                                        | derived from `LEAGUES`                                           | derived                 |

| File                                                                    | M13a                                                                                                             | M13b                                                                | M13c                                                                   | M13d                               |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------- |
| `migrations/0012_ingest_guard.sql`                                      | **new**, §24.4 verbatim                                                                                          | —                                                                   | —                                                                      | —                                  |
| `migrations/0013_basketball_leagues.sql`                                | —                                                                                                                | —                                                                   | **new**, §24.9                                                         | —                                  |
| `src/worker/ingest.ts`                                                  | stamp, reset, parked predicate, `stats.parked`, `espn` per target, conference scoping                            | tick-based `computeNextRunAt`, weight packing, discovery tick       | `stats.offTheBoard`, the dormant `NCAAB_TARGET_SHAPE`, budget comments | —                                  |
| `src/shared/time.ts`                                                    | —                                                                                                                | the four tiers as tick multiples                                    | `etDaysEnd`, two window arms                                           | —                                  |
| `src/worker/alerts.ts` (new), `bugs.ts`                                 | `evaluateAlerts`, the five guarded transitions, the GitHub calls (reusing `bugs.ts`'s client, label `ops-alert`) | —                                                                   | —                                                                      | —                                  |
| `src/worker/jobs.ts`                                                    | reaper, `dayEspnStatus`, `evaluateAlerts` after finalise                                                         | `scheduledTime` through `runJob`                                    | —                                                                      | —                                  |
| `src/worker/espn.ts`, `providers.ts`                                    | `ProviderError.kind`                                                                                             | —                                                                   | two routes, `query(d, conferenceId)`, truncation warning               | —                                  |
| `src/worker/routes/meta.ts`                                             | `/api/health/ingest`                                                                                             | threshold factor → `REFRESH_TICK_MS`                                | `currentSeason` keys                                                   | —                                  |
| `src/worker/index.ts`                                                   | —                                                                                                                | pass `controller.scheduledTime`; dispatch the two new cron strings  | —                                                                      | —                                  |
| `src/worker/maintenance.ts`                                             | —                                                                                                                | `JOB_RUNS_KEPT_PER_JOB` 600                                         | the postponed predicate                                                | —                                  |
| `src/shared/constants.ts`                                               | —                                                                                                                | leases 2.5 min, `MAX_SETTLE_ATTEMPTS` 480                           | —                                                                      | —                                  |
| `wrangler.jsonc`, `src/worker/env.ts`                                   | the `ALERT_MENTION_LOGIN` var (string, empty = off), read additively                                             | `*/3`, `1-59/3`, `REFRESH_TARGETS_PER_RUN` `"5"` (a count cap now)  | —                                                                      | —                                  |
| `src/shared/types.ts`, `action.ts`, `espn.ts`                           | —                                                                                                                | —                                                                   | both leagues, the shared arm, pull counting                            | —                                  |
| `src/worker/bets.ts`                                                    | —                                                                                                                | —                                                                   | both keys `false`                                                      | both `true`                        |
| `src/web/lib/labels.ts`, `grouping.ts`                                  | —                                                                                                                | —                                                                   | the five tables, halves clock, `BOARD_HAS_WEEKS`                       | —                                  |
| `src/web/pages/AdminPage.tsx`                                           | parked banner, ESPN status tally                                                                                 | —                                                                   | —                                                                      | —                                  |
| `src/web/lib/board-filter.ts`, `BoardFilterSelect.tsx`, `GamesPage.tsx` | —                                                                                                                | —                                                                   | —                                                                      | per-league filter, `top25` default |
| samples, `capture-espn-range.mjs`, `fixture-server.mjs`                 | —                                                                                                                | —                                                                   | three captures, argv entries, two routes                               | —                                  |
| docs (`PLAN`, `CLAUDE`, `README`, `OPERATIONS`)                         | §11.1 row live, §9.2 reaper, OPERATIONS monitor                                                                  | §7.1 / §7.5 / §8.4 / §8.6 / §9.1 / §9.2 values, crons in OPERATIONS | §3.2 enums, §8.1 / §8.2 live, the 0013 row                             | README, §12 notes                  |

### 24.17 Milestones and the parallel-execution map

**The target, set by the owner: both basketball leagues bettable while the
seasons are young**, with the hardening and the new rhythm in production first.
Each PR is green on the gate and leaves football and MLB behaviour byte-identical
except where this chapter says otherwise: pull notes leave `warnings` (§24.10),
and the rhythm and cadences change (§24.7).

| PR           | What lands                                                                                                                                                                                                                         | Depends on               |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| **M13-plan** | this chapter, nineteen constants + `ALERT_GITHUB_LABEL` + `CBB_CONFERENCES`, docs assertions, two contract files                                                                                                                   | —                        |
| **M13a**     | **DONE 2026-11-07** — 0012 (guard columns + `alerts`), the poison guard (stamp, reset, park, probation, admin un-park), `/api/health/ingest`, ESPN status counters, the reaper, GitHub-issue alerts; the monitor set up            | plan                     |
| **M13b**     | **DONE 2026-11-07** — `*/3` refresh and `1-59/3` settle, leases 2.5 min, tick-relative cadences, live every tick, the weight budget, the discovery tick, `MAX_SETTLE_ATTEMPTS` 480, `job_runs` 600                                 | **M13a merged**          |
| **M13c**     | **DONE 2026-11-07** — 0013, `'ncaab'` and `'nba'` in `LEAGUES`, every `Record`, URLs, windows, pull counting, the shared settlement arm, the postponed rule, the dormant shard switch, samples: **boards visible, betting CLOSED** | **M13a and M13b merged** |
| **M13d**     | **DONE 2026-11-07** — the per-league board filter with the `top25` default, empty copy: **betting OPEN** for both (the payload check is the first big Saturday's, below)                                                           | M13c merged and verified |

```
M13-plan ──► M13a ──► M13b ──► M13c ──► M13d
               │                  ▲        ▲
               └─ (M13c written on a stacked branch, reviewed in parallel)
                                  └─ (M13d written on M13c's branch)
```

**Why M13b waits for M13a to MERGE, not just be written.** With five times the
invocations, a poison target freezes the app five times as fast. The rhythm
change is only safe once a kill is survivable and visible. **Why M13c waits for
both**: its first deploy is the first time a 155-game slate can reach
production. It must land in a scheduler that runs it alone (M13b) and parks it if
it is killed (M13a), and M13b's write-budget measurement must be in hand before
basketball adds ~30k rows on a Saturday. Writing and reviewing can overlap:
M13c and M13d are disjoint from M13a/M13b except `ingest.ts` (M13c adds one stats
field, the dormant switch and comments), `time.ts` (separate functions),
`meta.ts` (separate handlers) and the docs.

**Verification gates** (OPERATIONS carries the steps):

- _M13a_: the monitor is created and green; one forced alert reaches the
  owner's inbox (§24.6b's recipient check); one `wrangler tail` refresh shows the
  stamp and the reset (`incomplete_attempts` back to 0); a forced zero-target run
  records `ok`; the Jobs page shows `espnStatus`.
- _M13b_: 30 minutes of `wrangler tail` after the merge show refresh at every
  3-minute tick and settle a minute after, a live slate claimed on CONSECUTIVE
  ticks (the alignment check), and NFL + MLB sharing a run. The next day,
  `dayRowsWritten` is within §24.13's model, and the PR records it.
- _M13c_: the 0013 write estimate under its gate before merging (§24.9), then a
  merge right after a refresh tick on a Tuesday or Wednesday;
  `db:reconcile -- --remote` clean; three `ncaab:date:*` and two `nba:date:*`
  targets in `coverage[]`; **Spike S7 data recorded**: `cpuTime` and game count
  for every basketball target refreshed over the first weekend.
- _M13d_: S7 shows a college slate of at least 60 games completing
  (`outcome: ok`) with no park; one final of each league settled end to end with
  the ledger reconciled.

**DoD, each**: the gate green; that milestone's `it.todo`s discharged; the docs
in §24.16's last row moved in the same PR (rule 11).

### 24.18 Open questions and spikes

**For the owner:**

**ANSWERED by the owner, 2026-11-07.** These are decisions now, recorded where
the chapter relies on them:

1. **Health URL: `/api/health/ingest`, kept.** `/api/health` stays DB-free and
   always 200 for the SPA (§24.5).
2. **Postponed basketball: the next-morning evidence void (the MLB rule),
   kept** (§24.11).
3. **Labels: `NCAAB` and `NBA`**, in every label table including the slip badge.
   There is no `CBB` badge (§24.14). `CBB_CONFERENCES` stays the constant's name.
4. **The 155-game Saturday sample is NOT committed.** The 1 MB opening-day
   capture is the one committed college sample. The evening capture is not
   committed either, and its fact is tested by stripping `conferenceId` (§24.2).
5. **Retreat trigger CONFIRMED**: `dayRowsWritten` at 60,000 → set
   `REFRESH_LIVE_TICKS` to 2 (§24.13; it is also the `d1-rows-near-cap` alert,
   §24.6b).
6. **0013 above 60,000 rows written: stop and ask the owner**, as written
   (§24.9).

The comment-interval doubling of §24.6b (1 h → 24 h) is also agreed.

**Spikes:**

- **S7: CPU of a basketball slate, by game count. OPEN** (opened by this
  chapter). _Question_: `cpuTime` for an `ncaab` refresh as the slates grow from
  61 (November) to 155 (February); is the curve linear in games, and does any run
  come back `exceededCpu`? _Method_: `wrangler tail --format json` filtered to
  refresh runs, joined to `stats.coverage[]` from `GET /api/admin/jobs`. _Exit_:
  a per-game slope and the largest slate observed OK. **If the D-I target parks
  or any `ncaab` run reports `exceededCpu`, flip §24.8's switch** (R1, §17). _Does
  not block M13c_ (read-only, guarded). It gates M13d only to the extent of "one
  ≥ 60-game slate observed OK".
- **S8: ESPN's handling of a postponed basketball game. OPEN.** Same id with a
  moved `event.date`, or a new id? _Exit_: one observed postponement recorded in
  §24.2. §24.11 is correct either way.
- **S2** (§18) gains §24.13's ~430-statement data point as its exit.
- **S1 is MEASURED** (§24.3, §18). Unknown and not measurable from outside: the
  size of Cloudflare's CPU leeway. The design no longer depends on knowing it.
