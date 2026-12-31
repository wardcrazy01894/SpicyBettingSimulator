import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type {
  BankrollView,
  BankrollsResponse,
  LeaderboardResponse,
  LedgerResponse,
  UserResponse,
} from '../../src/shared/api-types.js';
import type { ApiErrorBody } from '../../src/shared/errors.js';
import {
  INITIAL_BANKROLL_CENTS,
  REFILL_DEFAULT_CENTS,
  SELF_REFILL_MEMO,
} from '../../src/shared/constants.js';
import { LEAGUES } from '../../src/shared/types.js';
import { buildApp } from '../../src/worker/index.js';
import { summariseSettled } from '../../src/worker/bankroll.js';
import { applyStat, emptyAccumulator } from '../../src/worker/leaderboard.js';
import {
  balanceOf,
  bankrollDrift,
  mainBankrollId,
  seedBankroll,
  seedGameWithLine,
  seedSettledBet,
} from './seed.js';

/**
 * PLAN.md §11.5 — the bankroll, ledger and leaderboard read paths.
 *
 * The seven canonical leaderboard semantics live in `routes.spec.ts` (they were
 * the `it.todo`s there); this file covers the surrounding endpoints, the lazy
 * bankroll, pagination, and the ranking/scoping edges that only show up with
 * several bankrolls in play.
 *
 * Isolation, as in bets.spec.ts: the pool does not roll back between tests and
 * `ledger` cannot be truncated, so every test allocates its own user, its own
 * season and its own game ids.
 */

const ORIGIN = 'https://example.com';
const INVITE = 'test-invite';
const HOUR = 60 * 60 * 1000;

let userSeq = 0;
let scopeSeq = 0;

function scope(): { gid: (n: string | number, league?: string) => string; season: number } {
  scopeSeq += 1;
  const n = scopeSeq;
  return {
    gid: (k, league = 'nfl') => `${league}:L${String(n)}-${String(k)}`,
    season: 4000 + n,
  };
}

function get(path: string, cookie?: string): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie !== undefined) headers['cookie'] = cookie;
  return Promise.resolve(buildApp().request(`${ORIGIN}${path}`, { headers }, env));
}

async function register(base = 'user'): Promise<{ cookie: string; id: string; name: string }> {
  userSeq += 1;
  const username = `${base}${String(userSeq)}`;
  const res = await buildApp().request(
    `${ORIGIN}/api/auth/signup`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-SBS-Client': '1' },
      body: JSON.stringify({ username, dk: 'a'.repeat(64), inviteCode: INVITE }),
    },
    env,
  );
  expect(res.status, await res.clone().text()).toBe(201);
  const parsed = await res.json<UserResponse>();
  return {
    cookie: /sbs_session=[^;]*/.exec(res.headers.get('set-cookie') ?? '')?.[0] ?? '',
    id: parsed.user.id,
    name: username,
  };
}

async function errorCode(res: Response): Promise<string> {
  return (await res.json<ApiErrorBody>()).error.code;
}

/** The caller's main balance out of `GET /api/bankroll`'s `{ balances }` list. */
async function mainBalance(res: Response): Promise<BankrollView> {
  const body = await res.json<BankrollsResponse>();
  const main = body.balances.find((b) => b.kind === 'main');
  if (main === undefined) throw new Error(`no main balance in ${JSON.stringify(body)}`);
  return main;
}

/** Opening deposits belonging to ONE user. A global count would see every test. */
async function depositCount(userId: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM ledger le JOIN bankrolls bk ON bk.id = le.bankroll_id
      WHERE bk.user_id = ?1 AND le.kind = 'deposit_initial'`,
  )
    .bind(userId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

describe('GET /api/bankroll', () => {
  it('returns the ONE account balance signup opened, and creates nothing', async () => {
    const alex = await register();
    // M5b: signup already did this. The GET is a pure read.
    expect(await depositCount(alex.id)).toBe(1);

    const res = await get('/api/bankroll', alex.cookie);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json<BankrollsResponse>();
    expect(body.balances).toHaveLength(1);
    expect(body.balances[0]).toEqual({
      id: await mainBankrollId(env.DB, alex.id),
      name: 'Main',
      kind: 'main',
      balanceCents: INITIAL_BANKROLL_CENTS,
      pendingStakeCents: 0,
      equityCents: INITIAL_BANKROLL_CENTS,
      depositedCents: INITIAL_BANKROLL_CENTS,
      netCents: 0,
      bustCount: 0,
      record: { won: 0, lost: 0, push: 0, void: 0 },
      roi: null,
      profitCents: 0,
      settledCount: 0,
    });
    // The balance came from a ledger row, not from an application UPDATE.
    expect(await depositCount(alex.id)).toBe(1);
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('reading it repeatedly deposits nothing and opens no second balance', async () => {
    const alex = await register();
    for (let i = 0; i < 3; i += 1) {
      const res = await get('/api/bankroll', alex.cookie);
      expect(res.status).toBe(200);
      expect((await mainBalance(res)).balanceCents).toBe(INITIAL_BANKROLL_CENTS);
    }
    expect(await depositCount(alex.id)).toBe(1);
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM bankrolls WHERE user_id = ?1`)
      .bind(alex.id)
      .first<{ n: number }>();
    expect(n?.n).toBe(1);
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('the MONEY is account-wide; only record/ROI respect ?league=&season=', async () => {
    const alex = await register();
    const { season } = scope();
    // One settled NFL loss and one settled CFB loss, on the SAME balance.
    await seedSettledBet(env.DB, {
      id: `b1-${String(season)}`,
      userId: alex.id,
      league: 'nfl',
      season,
      status: 'lost',
      stakeCents: 5000,
      payoutCents: 0,
    });
    await seedSettledBet(env.DB, {
      id: `b2-${String(season)}`,
      userId: alex.id,
      league: 'ncaaf',
      season,
      status: 'lost',
      stakeCents: 3000,
      payoutCents: 0,
    });

    const all = await mainBalance(await get('/api/bankroll', alex.cookie));
    expect(all.balanceCents).toBe(INITIAL_BANKROLL_CENTS - 8000);
    expect(all.settledCount).toBe(2);

    const nfl = await mainBalance(
      await get(`/api/bankroll?league=nfl&season=${String(season)}`, alex.cookie),
    );
    const cfb = await mainBalance(
      await get(`/api/bankroll?league=ncaaf&season=${String(season)}`, alex.cookie),
    );
    // Same money under every filter — there is only one pot.
    expect(nfl.balanceCents).toBe(INITIAL_BANKROLL_CENTS - 8000);
    expect(cfb.balanceCents).toBe(INITIAL_BANKROLL_CENTS - 8000);
    // ...and a record that actually narrows.
    expect(nfl.record).toEqual({ won: 0, lost: 1, push: 0, void: 0 });
    expect(cfb.record).toEqual({ won: 0, lost: 1, push: 0, void: 0 });
    expect(nfl.roi).toBeCloseTo(-1, 12);
    // Profit narrows with the record: it is the ROI numerator in cents, so
    // "how much did I lose on college football" has an exact integer answer.
    expect(all.profitCents).toBe(-8000);
    expect(nfl.profitCents).toBe(-5000);
    expect(cfb.profitCents).toBe(-3000);
  });

  it('profitCents is Σ payout − Σ stake over won+lost; a push or void adds nothing', async () => {
    const alex = await register();
    const { season } = scope();
    await seedSettledBet(env.DB, {
      id: `won-${String(season)}`,
      userId: alex.id,
      league: 'mlb',
      season,
      status: 'won',
      stakeCents: 2000,
      payoutCents: 5500,
    });
    await seedSettledBet(env.DB, {
      id: `lost-${String(season)}`,
      userId: alex.id,
      league: 'mlb',
      season,
      status: 'lost',
      stakeCents: 1500,
      payoutCents: 0,
    });
    // A push and a void both refund the stake: payout === stake, so neither
    // can move the figure even if a future accumulator counted them.
    await seedSettledBet(env.DB, {
      id: `push-${String(season)}`,
      userId: alex.id,
      league: 'mlb',
      season,
      status: 'push',
      stakeCents: 7000,
      payoutCents: 7000,
    });
    await seedSettledBet(env.DB, {
      id: `void-${String(season)}`,
      userId: alex.id,
      league: 'nfl',
      season,
      status: 'void',
      stakeCents: 9000,
      payoutCents: 9000,
    });
    // A pending bet is money in flight, not a result: it must not touch the
    // figure, the record or the settled count.
    await seedSettledBet(env.DB, {
      id: `open-${String(season)}`,
      userId: alex.id,
      league: 'mlb',
      season,
      status: 'pending',
      stakeCents: 4000,
    });
    const all = await mainBalance(await get('/api/bankroll', alex.cookie));
    // (5500 − 2000) + (0 − 1500) = 2000
    expect(all.profitCents).toBe(2000);
    expect(all.settledCount).toBe(4);
    expect(all.pendingStakeCents).toBe(4000);
    const mlb = await mainBalance(await get('/api/bankroll?league=mlb', alex.cookie));
    expect(mlb.profitCents).toBe(2000);
    expect(mlb.record).toEqual({ won: 1, lost: 1, push: 1, void: 0 });
    const nfl = await mainBalance(await get('/api/bankroll?league=nfl', alex.cookie));
    expect(nfl.profitCents).toBe(0);
    expect(nfl.roi).toBeNull();
    expect(nfl.record).toEqual({ won: 0, lost: 0, push: 0, void: 1 });
  });

  it('a cross-league bet counts under `all` and under neither single league', async () => {
    const alex = await register();
    const { season } = scope();
    await seedSettledBet(env.DB, {
      id: `mix-${String(season)}`,
      userId: alex.id,
      league: 'mixed',
      season,
      status: 'lost',
      stakeCents: 4000,
      payoutCents: 0,
    });
    const all = await mainBalance(await get('/api/bankroll', alex.cookie));
    expect(all.record).toEqual({ won: 0, lost: 1, push: 0, void: 0 });
    const nfl = await mainBalance(
      await get(`/api/bankroll?league=nfl&season=${String(season)}`, alex.cookie),
    );
    expect(nfl.record).toEqual({ won: 0, lost: 0, push: 0, void: 0 });
    // ...but the money it cost is in the balance under both.
    expect(nfl.balanceCents).toBe(all.balanceCents);

    // `?league=mixed` is that bet on its own (My Bets' Mixed tab), so the
    // per-league figures plus mixed add up to the unfiltered one.
    const mixed = await mainBalance(await get('/api/bankroll?league=mixed', alex.cookie));
    expect(mixed.record).toEqual({ won: 0, lost: 1, push: 0, void: 0 });
    expect(mixed.profitCents).toBe(-4000);
    let sum = 0;
    for (const league of [...LEAGUES, 'mixed']) {
      sum += (await mainBalance(await get(`/api/bankroll?league=${league}`, alex.cookie)))
        .profitCents;
    }
    expect(sum).toBe(all.profitCents);
  });

  it('requires auth; the league filter is optional but must be a known value', async () => {
    const anon = await get('/api/bankroll');
    expect(anon.status).toBe(401);
    const alex = await register();
    // Absent is legal now — it means "every league".
    expect((await get('/api/bankroll', alex.cookie)).status).toBe(200);
    const bad = await get('/api/bankroll?league=cricket', alex.cookie);
    expect(bad.status).toBe(400);
    expect(await errorCode(bad)).toBe('VALIDATION');
  });

  it('counts pending stakes as exposure, not as balance', async () => {
    const alex = await register();
    const { gid, season } = scope();
    const now = Date.now();
    await seedGameWithLine(env.DB, { id: gid(1), season, kickoffAt: now + 4 * HOUR });
    const placed = await buildApp().request(
      `${ORIGIN}/api/bets`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-SBS-Client': '1',
          cookie: alex.cookie,
        },
        body: JSON.stringify({
          league: 'nfl',
          betType: 'straight',
          stakeCents: 2500,
          legs: [{ gameId: gid(1), market: 'spread', side: 'home' }],
        }),
      },
      env,
    );
    expect(placed.status, await placed.clone().text()).toBe(201);

    const body = await mainBalance(await get('/api/bankroll', alex.cookie));
    expect(body.balanceCents).toBe(97_500);
    expect(body.pendingStakeCents).toBe(2500);
    expect(body.equityCents).toBe(100_000);
    expect(body.settledCount).toBe(0);
    expect(body.roi).toBeNull();
  });

  it('exposure is NOT filtered, so equity === balance + pending under every tab', async () => {
    const alex = await register();
    const { gid, season } = scope();
    const now = Date.now();
    await seedGameWithLine(env.DB, { id: gid(1), season, kickoffAt: now + 4 * HOUR });
    const placed = await buildApp().request(
      `${ORIGIN}/api/bets`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-SBS-Client': '1',
          cookie: alex.cookie,
        },
        body: JSON.stringify({
          league: 'nfl',
          betType: 'straight',
          stakeCents: 2500,
          legs: [{ gameId: gid(1), market: 'spread', side: 'home' }],
        }),
      },
      env,
    );
    expect(placed.status, await placed.clone().text()).toBe(201);
    // Filtering to the league the open bet is NOT in must not make the exposure
    // vanish, or `equityCents` would stop being `balance + pending`.
    const cfb = await mainBalance(await get('/api/bankroll?league=ncaaf', alex.cookie));
    expect(cfb.pendingStakeCents).toBe(2500);
    expect(cfb.equityCents).toBe(cfb.balanceCents + cfb.pendingStakeCents);
  });
});

describe('GET /api/ledger', () => {
  it('lists the balance history newest first, with a working cursor', async () => {
    const alex = await register();
    const { season } = scope();
    const now = Date.now();
    // The opening deposit is written by signup and is strictly the oldest row;
    // the seeded stakes are stamped after it so the cursor order is total (it
    // orders by (created_at, id) and a tie would be decided by a UUID).
    await seedBankroll(env.DB, alex.id, now);
    for (let i = 0; i < 4; i += 1) {
      await seedSettledBet(env.DB, {
        id: `b-${String(season)}-${String(i)}`,
        userId: alex.id,
        season,
        status: 'lost',
        stakeCents: 100 + i,
        payoutCents: 0,
        placedAt: now + 1 + i,
      });
    }
    const page1 = await (await get('/api/ledger?limit=3', alex.cookie)).json<LedgerResponse>();
    expect(page1.entries).toHaveLength(3);
    expect(page1.entries[0]?.kind).toBe('bet_stake');
    expect(page1.nextCursor).toBeTypeOf('string');

    const page2 = await (
      await get(
        `/api/ledger?limit=3&cursor=${encodeURIComponent(page1.nextCursor ?? '')}`,
        alex.cookie,
      )
    ).json<LedgerResponse>();
    // 4 stakes + 1 opening deposit = 5 rows total.
    expect(page2.entries).toHaveLength(2);
    expect(page2.nextCursor).toBeNull();
    expect(page2.entries[1]?.kind).toBe('deposit_initial');
    expect(page2.entries[1]?.amountCents).toBe(INITIAL_BANKROLL_CENTS);

    const ids = [...page1.entries, ...page2.entries].map((e) => e.id);
    expect(new Set(ids).size).toBe(5);
  });

  it('defaults to the main balance and accepts it explicitly', async () => {
    const alex = await register();
    const bkId = await mainBankrollId(env.DB, alex.id);
    const implicit = await (await get('/api/ledger', alex.cookie)).json<LedgerResponse>();
    const explicit = await (
      await get(`/api/ledger?bankrollId=${encodeURIComponent(bkId)}`, alex.cookie)
    ).json<LedgerResponse>();
    expect(implicit.entries.map((e) => e.id)).toEqual(explicit.entries.map((e) => e.id));
  });

  it('never leaks another user’s ledger — a foreign balance id is a 404', async () => {
    const alex = await register();
    const { season } = scope();
    await seedSettledBet(env.DB, {
      id: `b-alex-${String(season)}`,
      userId: alex.id,
      season,
      status: 'lost',
      stakeCents: 4200,
      payoutCents: 0,
    });
    const bob = await register();
    const body = await (await get('/api/ledger', bob.cookie)).json<LedgerResponse>();
    // Bob's own balance holds only his opening deposit.
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]?.kind).toBe('deposit_initial');

    // Naming ALEX's balance is BANKROLL_NOT_FOUND, not 403: a balance id must
    // not be an existence oracle (PLAN.md §11.4's rule, applied to balances).
    const alexBk = await mainBankrollId(env.DB, alex.id);
    const res = await get(`/api/ledger?bankrollId=${encodeURIComponent(alexBk)}`, bob.cookie);
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe('BANKROLL_NOT_FOUND');
    // ...and an id that exists nowhere gets the IDENTICAL answer.
    const missing = await get('/api/ledger?bankrollId=no-such-balance', bob.cookie);
    expect(missing.status).toBe(404);
    expect(await errorCode(missing)).toBe('BANKROLL_NOT_FOUND');
  });
});

describe('summariseSettled', () => {
  // Real data cannot produce a push or void whose payout differs from its
  // stake, so the HTTP tests above cannot tell "excluded" from "added zero".
  // This can: a push paying 999 on a 100 stake moves the figure by 899 if it
  // is ever counted.
  it('profitCents sums won and lost only; push, void and anything else add nothing', () => {
    const summary = summariseSettled([
      { status: 'won', n: 1, stake: 100, payout: 250 },
      { status: 'lost', n: 2, stake: 300, payout: 0 },
      { status: 'push', n: 1, stake: 100, payout: 999 },
      { status: 'void', n: 1, stake: 100, payout: 999 },
      { status: 'pending', n: 1, stake: 5000, payout: 0 },
      { status: 'cancelled', n: 1, stake: 5000, payout: 5000 },
    ]);
    // (250 − 100) + (0 − 300) = −150
    expect(summary.profitCents).toBe(-150);
    expect(summary.record).toEqual({ won: 1, lost: 2, push: 1, void: 1 });
    expect(summary.settledCount).toBe(5);
    expect(summary.roi).toBeCloseTo(-150 / 400, 12);
  });

  it('is zero, not null, with no decided bets', () => {
    expect(summariseSettled([]).profitCents).toBe(0);
    expect(summariseSettled([]).roi).toBeNull();
  });
});

describe('applyStat (the leaderboard accumulator)', () => {
  // The board does not go through `summariseSettled`, so the same proof is
  // owed here: a push or void paying 999 on a 100 stake moves the sum by 899
  // the moment anybody counts it.
  it('profit and the ROI denominator take won and lost only; pending is exposure', () => {
    const acc = emptyAccumulator(1000);
    for (const row of [
      { user_id: 'u', status: 'won', n: 1, stake: 100, payout: 250 },
      { user_id: 'u', status: 'lost', n: 2, stake: 300, payout: 0 },
      { user_id: 'u', status: 'push', n: 1, stake: 100, payout: 999 },
      { user_id: 'u', status: 'void', n: 1, stake: 100, payout: 999 },
      { user_id: 'u', status: 'pending', n: 1, stake: 5000, payout: 0 },
      { user_id: 'u', status: 'cancelled', n: 1, stake: 5000, payout: 5000 },
    ]) {
      applyStat(acc, row);
    }
    // (250 − 100) + (0 − 300) = −150, over a 400 denominator
    expect(acc.roiNumerator).toBe(-150);
    expect(acc.roiDenominator).toBe(400);
    expect(acc.record).toEqual({ won: 1, lost: 2, push: 1, void: 1 });
    expect(acc.pendingStakeCents).toBe(5000);
    expect(acc.balanceCents).toBe(1000);
  });
});

describe('GET /api/leaderboard', () => {
  it('requires auth', async () => {
    const res = await get('/api/leaderboard?league=nfl&season=2026');
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe('UNAUTHENTICATED');
  });

  it('the league filter narrows the RECORD; the balance is the account either way', async () => {
    const alex = await register();
    const { season } = scope();
    await seedSettledBet(env.DB, {
      id: `b-nfl-${String(season)}`,
      userId: alex.id,
      league: 'nfl',
      season,
      status: 'won',
      stakeCents: 1000,
      payoutCents: 3000,
    });
    await seedSettledBet(env.DB, {
      id: `b-cfb-${String(season)}`,
      userId: alex.id,
      league: 'ncaaf',
      season,
      status: 'lost',
      stakeCents: 50_000,
      payoutCents: 0,
    });
    // 100000 - 1000 + 3000 - 50000 = 52000, on ONE balance.
    const expectedBalance = INITIAL_BANKROLL_CENTS - 1000 + 3000 - 50_000;

    const nfl = await (
      await get('/api/leaderboard?league=nfl', alex.cookie)
    ).json<LeaderboardResponse>();
    expect(nfl.league).toBe('nfl');
    // There is no `season` on the response at all: the product has no seasons.
    expect('season' in nfl).toBe(false);
    const nflRow = nfl.rows.find((r) => r.username === alex.name);
    expect(nflRow?.balanceCents).toBe(expectedBalance);
    expect(nflRow?.record).toEqual({ won: 1, lost: 0, push: 0, void: 0 });
    expect(nflRow?.profitCents).toBe(2000);

    const cfb = await (
      await get('/api/leaderboard?league=ncaaf', alex.cookie)
    ).json<LeaderboardResponse>();
    const cfbRow = cfb.rows.find((r) => r.username === alex.name);
    // SAME balance under the other tab — that is the whole point of M5b.
    expect(cfbRow?.balanceCents).toBe(expectedBalance);
    expect(cfbRow?.record).toEqual({ won: 0, lost: 1, push: 0, void: 0 });
    expect(cfbRow?.profitCents).toBe(-50_000);

    const all = await (await get('/api/leaderboard', alex.cookie)).json<LeaderboardResponse>();
    expect(all.league).toBe('all');
    const allRow = all.rows.find((r) => r.username === alex.name);
    expect(allRow?.balanceCents).toBe(expectedBalance);
    expect(allRow?.record).toEqual({ won: 1, lost: 1, push: 0, void: 0 });
    // Profit is the settled P&L in cents, under the same filter as the record.
    expect(allRow?.profitCents).toBe(2000 - 50_000);
  });

  it('?league=mixed is the cross-league bets, so the tabs sum to All', async () => {
    const alex = await register();
    const { season } = scope();
    await seedSettledBet(env.DB, {
      id: `sum-nfl-${String(season)}`,
      userId: alex.id,
      league: 'nfl',
      season,
      status: 'won',
      stakeCents: 1000,
      payoutCents: 3000,
    });
    await seedSettledBet(env.DB, {
      id: `sum-mix-${String(season)}`,
      userId: alex.id,
      league: 'mixed',
      season,
      status: 'lost',
      stakeCents: 4000,
      payoutCents: 0,
    });
    const rowFor = async (league: string): Promise<LeaderboardResponse['rows'][number]> => {
      const res = await get(`/api/leaderboard?league=${league}`, alex.cookie);
      expect(res.status, await res.clone().text()).toBe(200);
      const body = await res.json<LeaderboardResponse>();
      expect(body.league).toBe(league);
      const row = body.rows.find((r) => r.username === alex.name);
      if (row === undefined) throw new Error(`no row under ${league}`);
      return row;
    };

    const mixed = await rowFor('mixed');
    expect(mixed.record).toEqual({ won: 0, lost: 1, push: 0, void: 0 });
    expect(mixed.profitCents).toBe(-4000);
    expect(mixed.roi).toBe(-1);

    const all = await rowFor('all');
    // The money is the whole account under Mixed too.
    expect(mixed.balanceCents).toBe(all.balanceCents);
    expect(mixed.netCents).toBe(all.netCents);

    // Every bet has exactly one `bets.league`, so the tabs partition All.
    let sum = 0;
    for (const league of [...LEAGUES, 'mixed']) sum += (await rowFor(league)).profitCents;
    expect(sum).toBe(all.profitCents);
    expect(all.profitCents).toBe(2000 - 4000);
  });

  it('an unknown ?league= is a 400', async () => {
    const alex = await register();
    const res = await get('/api/leaderboard?league=cricket', alex.cookie);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('VALIDATION');
  });

  it('a ?season= a stale client still sends is IGNORED, not a 400', async () => {
    const alex = await register();
    const res = await get('/api/leaderboard?league=nfl&season=2026', alex.cookie);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json<LeaderboardResponse>();
    expect(body.league).toBe('nfl');
    expect('season' in body).toBe(false);
  });

  it('ranks by EQUITY, so money riding on an open bet still counts', async () => {
    // The product owner's own example: "$2,000 with $1,500 tied up in a bet
    // should be ahead of someone with $600." Under the M5 balance ranking the
    // bettor was LAST; equity is what makes an open stake neither help nor hurt.
    const { season } = scope();
    const bettor = await register('zbettor'); // 'z' so username cannot save it
    const sitter = await register('asitter'); // 'a' so username cannot sink it

    // bettor: won 2000 on a 1000 stake, then put 1500 on tonight's game.
    //   balance = 100000 - 1000 + 2000 - 1500 = 99500   <- BELOW the sitter
    //   equity  = 99500 + 1500                = 101000  <- ABOVE the sitter
    await seedSettledBet(env.DB, {
      id: `eq-won-${String(season)}`,
      userId: bettor.id,
      season,
      status: 'won',
      stakeCents: 1000,
      payoutCents: 2000,
    });
    await seedSettledBet(env.DB, {
      id: `eq-open-${String(season)}`,
      userId: bettor.id,
      season,
      status: 'pending',
      stakeCents: 1500,
    });
    // sitter: nothing at all -> balance 100000, equity 100000.

    const body = await (await get('/api/leaderboard', bettor.cookie)).json<LeaderboardResponse>();
    const rows = body.rows.filter((r) => [bettor.name, sitter.name].includes(r.username));
    const b = rows.find((r) => r.username === bettor.name);
    const s = rows.find((r) => r.username === sitter.name);

    expect(b?.balanceCents).toBe(99_500);
    expect(b?.pendingStakeCents).toBe(1500);
    expect(b?.equityCents).toBe(101_000);
    expect(s?.balanceCents).toBe(100_000);
    expect(s?.equityCents).toBe(100_000);

    // THE DISCRIMINATING ASSERTION. Balance alone would put the bettor SECOND
    // (99,500 < 100,000) and the username tie-break would not rescue them
    // either ('zbettor' > 'asitter'). Only equity puts them first.
    expect(rows.map((r) => r.username)).toEqual([bettor.name, sitter.name]);
    expect((b?.rank ?? 0) < (s?.rank ?? 0)).toBe(true);
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('breaks an equity+roi tie by username, ascending', async () => {
    const { season } = scope();
    const bob = await register('bob');
    const alex = await register('alex');
    const carol = await register('carol');
    // Identical histories -> identical balance AND identical roi.
    for (const user of [bob, alex, carol]) {
      await seedSettledBet(env.DB, {
        id: `b-${user.id}`,
        userId: user.id,
        season,
        status: 'won',
        stakeCents: 1000,
        payoutCents: 1500,
      });
    }
    const body = await (
      await get(`/api/leaderboard?league=nfl&season=${String(season)}`, alex.cookie)
    ).json<LeaderboardResponse>();
    const three = body.rows.filter((r) => [alex.name, bob.name, carol.name].includes(r.username));
    expect(three.map((r) => r.username)).toEqual([alex.name, bob.name, carol.name]);
    expect(three.map((r) => r.rank)).toEqual([...three].map((r) => r.rank).sort((a, b) => a - b));
  });

  it('a push leaves the ROI null, so username breaks the tie at equal balance', async () => {
    const { season } = scope();
    const alex = await register('alex');
    const bob = await register('bob');
    // bob has a settled PUSH, which is excluded from ROI entirely; alex has no
    // action at all. Both ROIs are null at the same balance.
    await seedSettledBet(env.DB, {
      id: `b-bob-${String(season)}`,
      userId: bob.id,
      season,
      status: 'push',
      stakeCents: 2000,
      payoutCents: 2000,
    });

    const body = await (
      await get(`/api/leaderboard?league=nfl&season=${String(season)}`, alex.cookie)
    ).json<LeaderboardResponse>();
    const pair = body.rows.filter((r) => [alex.name, bob.name].includes(r.username));
    expect(pair.map((r) => r.balanceCents)).toEqual([100_000, 100_000]);
    expect(pair.map((r) => r.roi)).toEqual([null, null]);
    expect(pair.map((r) => r.username)).toEqual([alex.name, bob.name]);
    // bob's push is in the record for the season it belongs to.
    const bobRow = pair.find((r) => r.username === bob.name);
    expect(bobRow?.record).toEqual({ won: 0, lost: 0, push: 1, void: 0 });
  });

  it('/all-time is an ALIAS of the unfiltered board, not a second query', async () => {
    const alex = await register();
    const a = scope();
    const b = scope();
    await seedSettledBet(env.DB, {
      id: `b1-${String(a.season)}`,
      userId: alex.id,
      league: 'nfl',
      season: a.season,
      status: 'won',
      stakeCents: 1000,
      payoutCents: 2500,
    });
    await seedSettledBet(env.DB, {
      id: `b2-${String(b.season)}`,
      userId: alex.id,
      league: 'ncaaf',
      season: b.season,
      status: 'pending',
      stakeCents: 4000,
    });
    const legacy = await (
      await get('/api/leaderboard/all-time', alex.cookie)
    ).json<LeaderboardResponse>();
    const current = await (await get('/api/leaderboard', alex.cookie)).json<LeaderboardResponse>();
    expect(legacy).toEqual(current);

    // 100000 + 2500 - 1000 (settled) - 4000 (open stake, already deducted).
    const row = legacy.rows.find((r) => r.username === alex.name);
    expect(row?.balanceCents).toBe(INITIAL_BANKROLL_CENTS + 2500 - 1000 - 4000);
    expect(row?.pendingStakeCents).toBe(4000);
    expect(row?.equityCents).toBe(INITIAL_BANKROLL_CENTS + 2500 - 1000);
    expect(row?.record).toEqual({ won: 1, lost: 0, push: 0, void: 0 });
  });

  it('ignores a CUSTOM balance: equity is main balance + MAIN pending only', async () => {
    const alex = await register('sidepot');
    const s = scope();
    const mainId = await mainBankrollId(env.DB, alex.id);

    // A future side pot (`kind='custom'`), funded through the real triggers so
    // `SUM(ledger) === balance_cents` still holds for it. v1 writes none of
    // these; the point is that the leaderboard is already correct when one
    // exists, rather than correct only because none does.
    const customId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO bankrolls (id, user_id, name, kind, balance_cents, created_at, updated_at)
         VALUES (?1, ?2, 'Bowl season', 'custom', 0, ?3, ?3)`,
      ).bind(customId, alex.id, Date.now()),
      env.DB.prepare(
        `INSERT INTO ledger (id, bankroll_id, kind, ref_id, bet_id, amount_cents, created_at, memo)
         VALUES (?1, ?2, 'admin_adjust', ?1, NULL, 50000, ?3, 'side pot')`,
      ).bind(crypto.randomUUID(), customId, Date.now()),
    ]);

    // One OPEN bet on the main balance, and one on the side pot.
    const gid = s.gid(1);
    await seedGameWithLine(env.DB, { id: gid, season: s.season, kickoffAt: Date.now() + HOUR });
    await seedSettledBet(env.DB, {
      id: `main-open-${String(s.season)}`,
      userId: alex.id,
      season: s.season,
      status: 'pending',
      stakeCents: 3000,
    });
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO bets (id, user_id, bankroll_id, league, season, bet_type, leg_count,
                           stake_cents, american_price, potential_payout_cents, status,
                           placed_at, earliest_kickoff_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'nfl', ?4, 'straight', 1, 7000, -110, 13363, 'pending', ?5, ?5, ?5, ?5)`,
      ).bind(`custom-open-${String(s.season)}`, alex.id, customId, s.season, Date.now()),
      env.DB.prepare(
        `INSERT INTO ledger (id, bankroll_id, kind, ref_id, bet_id, amount_cents, created_at, memo)
         VALUES (?1, ?2, 'bet_stake', ?3, ?3, -7000, ?4, 'side pot stake')`,
      ).bind(crypto.randomUUID(), customId, `custom-open-${String(s.season)}`, Date.now()),
    ]);

    const body = await (await get('/api/leaderboard', alex.cookie)).json<LeaderboardResponse>();
    const row = body.rows.find((r) => r.username === alex.name);

    // balanceCents is the MAIN row only — the 50,000¢ side pot is invisible.
    expect(row?.balanceCents).toBe(INITIAL_BANKROLL_CENTS - 3000);
    // ...and so is the 7,000¢ riding on it. Counting that stake here would add
    // money that was never deducted from balanceCents.
    expect(row?.pendingStakeCents).toBe(3000);
    expect(row?.equityCents).toBe(INITIAL_BANKROLL_CENTS);
    expect(row?.equityCents).toBe((row?.balanceCents ?? 0) + (row?.pendingStakeCents ?? 0));

    // Both balances still reconcile, so the fixture itself is honest.
    expect(await bankrollDrift(env.DB)).toEqual([]);
    expect(await balanceOf(env.DB, customId)).toBe(50000 - 7000);
    expect(await balanceOf(env.DB, mainId)).toBe(INITIAL_BANKROLL_CENTS - 3000);
  });

  /**
   * The board is the scoreboard of people who are PLAYING. A throwaway test
   * account that has been disabled — the case this was built for — was still
   * being ranked, which is the bug. Disabled AND soft-deleted accounts are both
   * off it now; the admin list still shows them.
   */
  it('excludes DISABLED and soft-DELETED accounts', async () => {
    const alex = await register();
    const disabled = await register();
    const deleted = await register();
    const s = scope();
    // Give both of them a settled win, so they would otherwise rank ABOVE alex
    // and the filter cannot be passing by accident.
    for (const [i, who] of [disabled, deleted].entries()) {
      await seedSettledBet(env.DB, {
        id: `hide-${String(s.season)}-${String(i)}`,
        userId: who.id,
        season: s.season,
        status: 'won',
        stakeCents: 1000,
        payoutCents: 50_000,
      });
    }

    const before = await (await get('/api/leaderboard', alex.cookie)).json<LeaderboardResponse>();
    expect(before.rows.map((r) => r.username)).toEqual(
      expect.arrayContaining([disabled.name, deleted.name]),
    );

    await env.DB.prepare('UPDATE users SET is_disabled = 1 WHERE id = ?1').bind(disabled.id).run();
    await env.DB.prepare('UPDATE users SET is_disabled = 1, deleted_at = ?2 WHERE id = ?1')
      .bind(deleted.id, Date.now())
      .run();

    const after = await (await get('/api/leaderboard', alex.cookie)).json<LeaderboardResponse>();
    const names = after.rows.map((r) => r.username);
    expect(names).not.toContain(disabled.name);
    expect(names).not.toContain(deleted.name);
    expect(names).toContain(alex.name);
    // The board is still a contiguous 1..n after the removals.
    expect(after.rows.map((r) => r.rank)).toEqual(after.rows.map((_, i) => i + 1));
    // ...and nobody else's numbers moved.
    const mine = (u: LeaderboardResponse) => u.rows.find((r) => r.username === alex.name);
    expect(mine(after)).toMatchObject({
      balanceCents: mine(before)?.balanceCents ?? -1,
      equityCents: mine(before)?.equityCents ?? -1,
    });

    // A league tab is the same query with a narrower stats filter — same exclusion.
    const nfl = await (
      await get('/api/leaderboard?league=nfl', alex.cookie)
    ).json<LeaderboardResponse>();
    expect(nfl.rows.map((r) => r.username)).not.toContain(disabled.name);
    expect(nfl.rows.map((r) => r.username)).not.toContain(deleted.name);

    // Money is untouched — this is a visibility filter, not a delete.
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('puts a re-enabled account straight back on the board, unchanged', async () => {
    const alex = await register();
    const paused = await register();
    const s = scope();
    await seedSettledBet(env.DB, {
      id: `pause-${String(s.season)}`,
      userId: paused.id,
      season: s.season,
      status: 'won',
      stakeCents: 1000,
      payoutCents: 3000,
    });
    const board = async (): Promise<LeaderboardResponse> =>
      (await get('/api/leaderboard', alex.cookie)).json<LeaderboardResponse>();
    const before = (await board()).rows.find((r) => r.username === paused.name);

    await env.DB.prepare('UPDATE users SET is_disabled = 1 WHERE id = ?1').bind(paused.id).run();
    expect((await board()).rows.map((r) => r.username)).not.toContain(paused.name);

    await env.DB.prepare('UPDATE users SET is_disabled = 0 WHERE id = ?1').bind(paused.id).run();
    const after = (await board()).rows.find((r) => r.username === paused.name);
    expect(after).toMatchObject({
      balanceCents: before?.balanceCents ?? -1,
      equityCents: before?.equityCents ?? -1,
      record: before?.record ?? {},
    });
  });
});

// ---------------------------------------------------------------------------
// M5b: POST /api/admin/users/:id/adjust
// ---------------------------------------------------------------------------

describe('POST /api/admin/users/:id/adjust', () => {
  function send(path: string, payload: unknown, cookie?: string): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'X-SBS-Client': '1',
    };
    if (cookie !== undefined) headers['cookie'] = cookie;
    return Promise.resolve(
      buildApp().request(
        `${ORIGIN}${path}`,
        { method: 'POST', headers, body: JSON.stringify(payload) },
        env,
      ),
    );
  }

  /** A signed-in admin. Promoted directly so the test does not depend on being
   *  the first signup in the file. */
  async function admin(): Promise<{ cookie: string; id: string }> {
    const user = await register('admin');
    await env.DB.prepare('UPDATE users SET is_admin = 1 WHERE id = ?1').bind(user.id).run();
    return user;
  }

  async function balanceOfUser(userId: string): Promise<number> {
    const row = await env.DB.prepare(
      `SELECT balance_cents AS b FROM bankrolls WHERE user_id = ?1 AND kind = 'main'`,
    )
      .bind(userId)
      .first<{ b: number }>();
    return row?.b ?? -1;
  }

  it('credits and debits the target’s main balance through the ledger', async () => {
    const boss = await admin();
    const target = await register();

    expect(
      (
        await send(
          `/api/admin/users/${target.id}/adjust`,
          {
            amountCents: 5000,
            memo: 'bonus',
          },
          boss.cookie,
        )
      ).status,
    ).toBe(204);
    expect(await balanceOfUser(target.id)).toBe(INITIAL_BANKROLL_CENTS + 5000);

    expect(
      (
        await send(
          `/api/admin/users/${target.id}/adjust`,
          {
            amountCents: -2500,
          },
          boss.cookie,
        )
      ).status,
    ).toBe(204);
    expect(await balanceOfUser(target.id)).toBe(INITIAL_BANKROLL_CENTS + 2500);

    // The balance moved because a LEDGER row moved it — nothing UPDATEs it.
    const rows = await env.DB.prepare(
      `SELECT le.amount_cents AS amount, le.memo AS memo
         FROM ledger le JOIN bankrolls bk ON bk.id = le.bankroll_id
        WHERE bk.user_id = ?1 AND le.kind = 'admin_adjust'
        ORDER BY le.amount_cents DESC`,
    )
      .bind(target.id)
      .all<{ amount: number; memo: string | null }>();
    expect(rows.results.map((r) => r.amount)).toEqual([5000, -2500]);
    expect(rows.results[0]?.memo).toBe('bonus');
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('the same amount twice is TWO events, not an idempotent one', async () => {
    const boss = await admin();
    const target = await register();
    for (let i = 0; i < 2; i += 1) {
      expect(
        (
          await send(
            `/api/admin/users/${target.id}/adjust`,
            {
              amountCents: 100,
            },
            boss.cookie,
          )
        ).status,
      ).toBe(204);
    }
    expect(await balanceOfUser(target.id)).toBe(INITIAL_BANKROLL_CENTS + 200);
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('an overdraft is 409 INSUFFICIENT_FUNDS from the TRIGGER, and moves nothing', async () => {
    const boss = await admin();
    const target = await register();
    const res = await send(
      `/api/admin/users/${target.id}/adjust`,
      { amountCents: -(INITIAL_BANKROLL_CENTS + 1) },
      boss.cookie,
    );
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('INSUFFICIENT_FUNDS');
    expect(await balanceOfUser(target.id)).toBe(INITIAL_BANKROLL_CENTS);
    // Exactly to zero IS allowed — the guard is `< 0`, not `<= 0`.
    expect(
      (
        await send(
          `/api/admin/users/${target.id}/adjust`,
          {
            amountCents: -INITIAL_BANKROLL_CENTS,
          },
          boss.cookie,
        )
      ).status,
    ).toBe(204);
    expect(await balanceOfUser(target.id)).toBe(0);
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('validates the amount and refuses a user with no balance', async () => {
    const boss = await admin();
    const target = await register();
    for (const amountCents of [0, 2.5, '100', null, 1e9]) {
      const res = await send(`/api/admin/users/${target.id}/adjust`, { amountCents }, boss.cookie);
      expect(res.status, JSON.stringify(amountCents)).toBe(400);
      expect(await errorCode(res)).toBe('VALIDATION');
    }
    const ghost = await send('/api/admin/users/nobody/adjust', { amountCents: 100 }, boss.cookie);
    expect(ghost.status).toBe(404);
    expect(await errorCode(ghost)).toBe('BANKROLL_NOT_FOUND');
  });

  it('is invisible to a non-admin (404) and to an anonymous caller (401)', async () => {
    const boss = await admin();
    const target = await register();
    const before = await balanceOfUser(target.id);

    const nonAdmin = await send(
      `/api/admin/users/${target.id}/adjust`,
      { amountCents: 100_000 },
      target.cookie,
    );
    expect(nonAdmin.status).toBe(404);
    const anon = await send(`/api/admin/users/${target.id}/adjust`, { amountCents: 100_000 });
    expect(anon.status).toBe(401);
    expect(await balanceOfUser(target.id)).toBe(before);
    // `boss` is only here to prove the route exists at all for an admin.
    expect(
      (
        await send(
          `/api/admin/users/${target.id}/adjust`,
          {
            amountCents: 1,
          },
          boss.cookie,
        )
      ).status,
    ).toBe(204);
  });
});

// ---------------------------------------------------------------------------
// Bust refills, badge buyouts and net-profit ranking (PLAN.md §4.5, §11.5)
// ---------------------------------------------------------------------------

describe('bust refills, buyouts and net ranking', () => {
  function send(path: string, payload: unknown, cookie?: string): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'X-SBS-Client': '1',
    };
    if (cookie !== undefined) headers['cookie'] = cookie;
    return Promise.resolve(
      buildApp().request(
        `${ORIGIN}${path}`,
        { method: 'POST', headers, body: JSON.stringify(payload) },
        env,
      ),
    );
  }

  async function admin(): Promise<{ cookie: string; id: string }> {
    const user = await register('boss');
    await env.DB.prepare('UPDATE users SET is_admin = 1 WHERE id = ?1').bind(user.id).run();
    return user;
  }

  async function balanceOfUser(userId: string): Promise<number> {
    const row = await env.DB.prepare(
      `SELECT balance_cents AS b FROM bankrolls WHERE user_id = ?1 AND kind = 'main'`,
    )
      .bind(userId)
      .first<{ b: number }>();
    return row?.b ?? -1;
  }

  /** Drain the whole balance through the real admin route — a LOST bet, in effect. */
  async function bust(boss: { cookie: string }, target: { id: string }): Promise<void> {
    const balance = await balanceOfUser(target.id);
    if (balance === 0) return;
    const res = await send(
      `/api/admin/users/${target.id}/adjust`,
      { amountCents: -balance, memo: 'lost it all' },
      boss.cookie,
    );
    expect(res.status, await res.clone().text()).toBe(204);
  }

  async function rowFor(name: string): Promise<LeaderboardResponse['rows'][number] | undefined> {
    const res = await get('/api/leaderboard', (await register('viewer')).cookie);
    expect(res.status).toBe(200);
    return (await res.json<LeaderboardResponse>()).rows.find((r) => r.username === name);
  }

  async function ledgerKinds(userId: string): Promise<{ kind: string; amount: number }[]> {
    const rows = await env.DB.prepare(
      `SELECT le.kind AS kind, le.amount_cents AS amount
         FROM ledger le JOIN bankrolls bk ON bk.id = le.bankroll_id
        WHERE bk.user_id = ?1 AND le.kind IN ('deposit_refill', 'bust_buyout')
        ORDER BY le.created_at ASC, le.id ASC`,
    )
      .bind(userId)
      .all<{ kind: string; amount: number }>();
    return rows.results;
  }

  it('refills a busted account at the default, adds a badge, and net keeps the loss', async () => {
    const boss = await admin();
    const target = await register('busted');
    await bust(boss, target);
    expect(await balanceOfUser(target.id)).toBe(0);
    const before = await rowFor(target.name);
    expect(before).toMatchObject({ equityCents: 0, depositedCents: 100_000, netCents: -100_000 });

    const res = await send(`/api/admin/users/${target.id}/refill`, {}, boss.cookie);
    expect(res.status, await res.clone().text()).toBe(204);

    expect(await balanceOfUser(target.id)).toBe(INITIAL_BANKROLL_CENTS);
    expect(await ledgerKinds(target.id)).toEqual([{ kind: 'deposit_refill', amount: 100_000 }]);
    const after = await rowFor(target.name);
    // Equity is back to the start, but the house has now put in $2,000, so net
    // still says -$1,000 — the whole point of the feature.
    expect(after).toMatchObject({
      equityCents: 100_000,
      depositedCents: 200_000,
      netCents: -100_000,
      bustCount: 1,
    });
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('honours a typed amount and a memo; the admin list shows the balance and the badge', async () => {
    const boss = await admin();
    const target = await register('busted');
    await bust(boss, target);
    const res = await send(
      `/api/admin/users/${target.id}/refill`,
      { amountCents: 25_000, memo: 'pity money' },
      boss.cookie,
    );
    expect(res.status, await res.clone().text()).toBe(204);
    expect(await balanceOfUser(target.id)).toBe(25_000);
    const memo = await env.DB.prepare(
      `SELECT le.memo AS memo FROM ledger le JOIN bankrolls bk ON bk.id = le.bankroll_id
        WHERE bk.user_id = ?1 AND le.kind = 'deposit_refill'`,
    )
      .bind(target.id)
      .first<{ memo: string }>();
    expect(memo?.memo).toBe('pity money');
    expect(await rowFor(target.name)).toMatchObject({
      depositedCents: 125_000,
      netCents: -100_000,
      bustCount: 1,
    });

    const list = await get('/api/admin/users', boss.cookie);
    expect(list.status).toBe(200);
    const listed = (
      await list.json<{ users: { id: string; balanceCents: number | null; bustCount: number }[] }>()
    ).users.find((u) => u.id === target.id);
    expect(listed).toMatchObject({ balanceCents: 25_000, bustCount: 1 });
  });

  it('is 409 NOT_BUSTED while the account can still bet or has a bet that may pay', async () => {
    const boss = await admin();
    const target = await register('solvent');
    // Full balance.
    const full = await send(`/api/admin/users/${target.id}/refill`, {}, boss.cookie);
    expect(full.status).toBe(409);
    expect(await errorCode(full)).toBe('NOT_BUSTED');

    // Exactly the minimum stake left: still able to bet, still not busted.
    await send(
      `/api/admin/users/${target.id}/adjust`,
      { amountCents: -(INITIAL_BANKROLL_CENTS - 100) },
      boss.cookie,
    );
    expect(await balanceOfUser(target.id)).toBe(100);
    const edge = await send(`/api/admin/users/${target.id}/refill`, {}, boss.cookie);
    expect(edge.status).toBe(409);

    // The last $1 goes on a bet: balance is ZERO, but the stake may yet pay,
    // so not busted until it settles.
    const s = scope();
    await seedSettledBet(env.DB, {
      id: s.gid('open'),
      userId: target.id,
      season: s.season,
      status: 'pending',
      stakeCents: 100,
    });
    expect(await balanceOfUser(target.id)).toBe(0);
    const pending = await send(`/api/admin/users/${target.id}/refill`, {}, boss.cookie);
    expect(pending.status).toBe(409);
    expect(await errorCode(pending)).toBe('NOT_BUSTED');

    // Once it loses, 40¢ of winnings elsewhere would still not cover a stake:
    // under MIN_STAKE_CENTS with nothing open IS busted, not only exactly zero.
    await env.DB.prepare(
      `UPDATE bets SET status = 'lost', payout_cents = 0, settled_at = 1 WHERE id = ?1`,
    )
      .bind(s.gid('open'))
      .run();
    await send(`/api/admin/users/${target.id}/adjust`, { amountCents: 40 }, boss.cookie);
    expect(await balanceOfUser(target.id)).toBe(40);
    expect(await ledgerKinds(target.id)).toEqual([]);
    const stuck = await send(`/api/admin/users/${target.id}/refill`, {}, boss.cookie);
    expect(stuck.status, await stuck.clone().text()).toBe(204);
    expect(await balanceOfUser(target.id)).toBe(40 + INITIAL_BANKROLL_CENTS);
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('validates the amount, 404s a deleted or unknown account, and is invisible to non-admins', async () => {
    const boss = await admin();
    const target = await register('busted');
    await bust(boss, target);
    for (const amountCents of [0, -1, 2.5, '100', 1e9]) {
      const res = await send(`/api/admin/users/${target.id}/refill`, { amountCents }, boss.cookie);
      expect(res.status, JSON.stringify(amountCents)).toBe(400);
      expect(await errorCode(res)).toBe('VALIDATION');
    }
    const ghost = await send('/api/admin/users/nobody/refill', {}, boss.cookie);
    expect(ghost.status).toBe(404);
    expect(await errorCode(ghost)).toBe('BANKROLL_NOT_FOUND');

    const nonAdmin = await send(`/api/admin/users/${target.id}/refill`, {}, target.cookie);
    expect(nonAdmin.status).toBe(404);
    const anon = await send(`/api/admin/users/${target.id}/refill`, {});
    expect(anon.status).toBe(401);
    expect(await balanceOfUser(target.id)).toBe(0);

    await env.DB.prepare(
      `UPDATE users SET deleted_at = 1, is_disabled = 1, username = 'deleted_' || substr(id, 1, 12)
        WHERE id = ?1`,
    )
      .bind(target.id)
      .run();
    const deleted = await send(`/api/admin/users/${target.id}/refill`, {}, boss.cookie);
    expect(deleted.status).toBe(404);
    expect(await errorCode(deleted)).toBe('NOT_FOUND');
    expect(await ledgerKinds(target.id)).toEqual([]);
  });

  // --- self-serve refill (PLAN.md §4.5, 2026-10-28) ---------------------------

  /** The player's own refill rows: kind, amount and the memo that marks who asked. */
  async function refillRows(
    userId: string,
  ): Promise<{ kind: string; amount: number; memo: string | null }[]> {
    const rows = await env.DB.prepare(
      `SELECT le.kind AS kind, le.amount_cents AS amount, le.memo AS memo
         FROM ledger le JOIN bankrolls bk ON bk.id = le.bankroll_id
        WHERE bk.user_id = ?1 AND le.kind = 'deposit_refill'
        ORDER BY le.created_at ASC, le.id ASC`,
    )
      .bind(userId)
      .all<{ kind: string; amount: number; memo: string | null }>();
    return rows.results;
  }

  it('a busted player refills themself: the default amount, the same kind and badge, a memo saying who asked', async () => {
    const boss = await admin();
    const target = await register('selfbust');
    await bust(boss, target);
    expect(await balanceOfUser(target.id)).toBe(0);

    const res = await send('/api/bankroll/refill', {}, target.cookie);
    expect(res.status, await res.clone().text()).toBe(204);

    expect(await balanceOfUser(target.id)).toBe(REFILL_DEFAULT_CENTS);
    // Indistinguishable from an admin refill on the board — same kind, so the
    // same badge and the same "bought in" — except for the memo.
    expect(await refillRows(target.id)).toEqual([
      { kind: 'deposit_refill', amount: REFILL_DEFAULT_CENTS, memo: SELF_REFILL_MEMO },
    ]);
    expect(await rowFor(target.name)).toMatchObject({
      equityCents: REFILL_DEFAULT_CENTS,
      depositedCents: INITIAL_BANKROLL_CENTS + REFILL_DEFAULT_CENTS,
      netCents: -INITIAL_BANKROLL_CENTS,
      bustCount: 1,
    });
    // And it is the newest line of their own ledger, labelled as a refill.
    const ledger = await get('/api/ledger', target.cookie);
    expect(ledger.status).toBe(200);
    const newest = (await ledger.json<LedgerResponse>()).entries[0];
    expect(newest).toMatchObject({
      kind: 'deposit_refill',
      amountCents: REFILL_DEFAULT_CENTS,
      memo: SELF_REFILL_MEMO,
    });
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('is 409 NOT_BUSTED while the player can still bet or has a bet that may pay; 401 anonymous', async () => {
    const boss = await admin();
    const target = await register('selfsolvent');
    // Full balance.
    const full = await send('/api/bankroll/refill', {}, target.cookie);
    expect(full.status).toBe(409);
    expect(await errorCode(full)).toBe('NOT_BUSTED');

    // Exactly the minimum stake left: still able to bet.
    await send(
      `/api/admin/users/${target.id}/adjust`,
      { amountCents: -(INITIAL_BANKROLL_CENTS - 100) },
      boss.cookie,
    );
    expect(await balanceOfUser(target.id)).toBe(100);
    expect((await send('/api/bankroll/refill', {}, target.cookie)).status).toBe(409);

    // The last $1 on a bet: balance ZERO, equity $1 — "at 0 in equity, not
    // balance" is the rule, so not busted until it settles.
    const s = scope();
    await seedSettledBet(env.DB, {
      id: s.gid('self-open'),
      userId: target.id,
      season: s.season,
      status: 'pending',
      stakeCents: 100,
    });
    expect(await balanceOfUser(target.id)).toBe(0);
    const pending = await send('/api/bankroll/refill', {}, target.cookie);
    expect(pending.status).toBe(409);
    expect(await errorCode(pending)).toBe('NOT_BUSTED');
    expect(await refillRows(target.id)).toEqual([]);

    // Lost, with 40¢ of change: under the minimum stake with nothing open IS
    // busted — the same rule the admin route applies.
    await env.DB.prepare(
      `UPDATE bets SET status = 'lost', payout_cents = 0, settled_at = 1 WHERE id = ?1`,
    )
      .bind(s.gid('self-open'))
      .run();
    await send(`/api/admin/users/${target.id}/adjust`, { amountCents: 40 }, boss.cookie);
    const stuck = await send('/api/bankroll/refill', {}, target.cookie);
    expect(stuck.status, await stuck.clone().text()).toBe(204);
    expect(await balanceOfUser(target.id)).toBe(40 + REFILL_DEFAULT_CENTS);

    const anon = await send('/api/bankroll/refill', {});
    expect(anon.status).toBe(401);
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('cannot be hit twice: a concurrent pair and a repeat both write exactly one refill per bust', async () => {
    const boss = await admin();
    const target = await register('selfdouble');
    await bust(boss, target);

    // Two clicks in flight at once: the guard is inside the INSERT, so the
    // second finds a funded balance and writes nothing.
    const pair = await Promise.all([
      send('/api/bankroll/refill', {}, target.cookie),
      send('/api/bankroll/refill', {}, target.cookie),
    ]);
    expect(pair.map((r) => r.status).sort()).toEqual([204, 409]);
    expect(await balanceOfUser(target.id)).toBe(REFILL_DEFAULT_CENTS);
    expect(await refillRows(target.id)).toHaveLength(1);

    // A later repeat is refused the same way.
    const again = await send('/api/bankroll/refill', {}, target.cookie);
    expect(again.status).toBe(409);
    expect(await errorCode(again)).toBe('NOT_BUSTED');

    // Bust again and it works again — a second badge, net still the losses.
    await bust(boss, target);
    expect((await send('/api/bankroll/refill', {}, target.cookie)).status).toBe(204);
    expect(await refillRows(target.id)).toHaveLength(2);
    expect(await rowFor(target.name)).toMatchObject({
      bustCount: 2,
      netCents: -2 * INITIAL_BANKROLL_CENTS,
    });
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('a buyout pays the price, retires ONE badge, and repays the house, so net does not move', async () => {
    const boss = await admin();
    const target = await register('comeback');
    await bust(boss, target);
    for (let i = 0; i < 2; i += 1) {
      expect((await send(`/api/admin/users/${target.id}/refill`, {}, boss.cookie)).status).toBe(
        204,
      );
      // Two refills need two busts; drain again between them.
      if (i === 0) await bust(boss, target);
    }
    expect(await rowFor(target.name)).toMatchObject({ bustCount: 2, netCents: -200_000 });

    // Exactly the price is NOT enough — strictly above, or you bust again paying.
    const broke = await send('/api/bankroll/buyout', {}, target.cookie);
    expect(broke.status).toBe(409);
    expect(await errorCode(broke)).toBe('NO_BUST_BADGE');

    await send(`/api/admin/users/${target.id}/adjust`, { amountCents: 1 }, boss.cookie);
    expect(await balanceOfUser(target.id)).toBe(100_001);
    const ok = await send('/api/bankroll/buyout', {}, target.cookie);
    expect(ok.status, await ok.clone().text()).toBe(204);
    expect(await balanceOfUser(target.id)).toBe(1);

    const kinds = await ledgerKinds(target.id);
    expect(kinds.map((k) => k.kind)).toEqual(['deposit_refill', 'deposit_refill', 'bust_buyout']);
    expect(kinds[2]?.amount).toBe(-100_000);
    // The buyout names the OLDEST refill it retired.
    const link = await env.DB.prepare(
      `SELECT b.ref_id = (SELECT r.id FROM ledger r
                           WHERE r.bankroll_id = b.bankroll_id AND r.kind = 'deposit_refill'
                           ORDER BY r.created_at ASC, r.id ASC LIMIT 1) AS oldest
         FROM ledger b JOIN bankrolls bk ON bk.id = b.bankroll_id
        WHERE bk.user_id = ?1 AND b.kind = 'bust_buyout'`,
    )
      .bind(target.id)
      .first<{ oldest: number }>();
    expect(link?.oldest).toBe(1);

    // One badge left. The buyout REPAID the house: bought in fell by the
    // price (300,000 − 100,000), equity fell by the same price, so net is
    // exactly where it was before the buyout (+$1 adjust is a correction, so
    // it is the one cent of profit on top of two whole bankrolls lost).
    expect(await rowFor(target.name)).toMatchObject({
      bustCount: 1,
      depositedCents: 200_000,
      equityCents: 1,
      netCents: -199_999,
    });

    // Nothing left to afford the second one.
    const again = await send('/api/bankroll/buyout', {}, target.cookie);
    expect(again.status).toBe(409);
    expect(await errorCode(again)).toBe('NO_BUST_BADGE');
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it("Tyler's story: bust, refill, win it back, buy the badge off — net is betting results only", async () => {
    // 2026-10-20: the first real buyout. The player lost $1,000, was refilled
    // $1,000, bet his way to $1,400 and paid $1,000 for the badge — and the
    // board then said −$1,600 for a player whose BETS had netted −$600. A
    // buyout is the refill paid back, not a wager lost: it moves equity and
    // "bought in" by the same amount and leaves net alone.
    const boss = await admin();
    const tyler = await register('tyler');
    await bust(boss, tyler);
    expect(await rowFor(tyler.name)).toMatchObject({ netCents: -100_000, bustCount: 0 });

    expect((await send(`/api/admin/users/${tyler.id}/refill`, {}, boss.cookie)).status).toBe(204);
    expect(await rowFor(tyler.name)).toMatchObject({
      balanceCents: 100_000,
      depositedCents: 200_000,
      netCents: -100_000,
      bustCount: 1,
    });

    // "Won bets": +$400 of results, booked as an adjustment (profit, not a deposit).
    await send(`/api/admin/users/${tyler.id}/adjust`, { amountCents: 40_000 }, boss.cookie);
    const before = await rowFor(tyler.name);
    expect(before).toMatchObject({ balanceCents: 140_000, netCents: -60_000, bustCount: 1 });

    const ok = await send('/api/bankroll/buyout', {}, tyler.cookie);
    expect(ok.status, await ok.clone().text()).toBe(204);
    const after = await rowFor(tyler.name);
    expect(after).toMatchObject({
      balanceCents: 40_000,
      depositedCents: 100_000,
      netCents: -60_000,
      bustCount: 0,
    });
    // (Not the rank: every `rowFor` registers one more viewer at net 0, so
    // the shared pool shifts ranks under us; net equality is the claim.)
    expect(after?.netCents).toBe(before?.netCents);

    // And had he reached $2,400 first, $1,400 after the buyout would be +$400:
    // the $400 his bets actually made.
    await send(`/api/admin/users/${tyler.id}/adjust`, { amountCents: 100_000 }, boss.cookie);
    expect(await rowFor(tyler.name)).toMatchObject({ balanceCents: 140_000, netCents: 40_000 });

    // The account page agrees with the board on every figure.
    const mine = await mainBalance(await get('/api/bankroll', tyler.cookie));
    expect(mine).toMatchObject({
      balanceCents: 140_000,
      depositedCents: 100_000,
      netCents: 40_000,
      bustCount: 0,
    });
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('a custom $1 refill bought off for the fixed price: net still does not move, bought in goes net', async () => {
    const boss = await admin();
    const target = await register('penny');
    await bust(boss, target);
    expect(
      (await send(`/api/admin/users/${target.id}/refill`, { amountCents: 100 }, boss.cookie))
        .status,
    ).toBe(204);
    expect(await rowFor(target.name)).toMatchObject({
      depositedCents: 100_100,
      netCents: -100_000,
      bustCount: 1,
    });
    // Win it back and then some, as an adjustment (profit).
    await send(`/api/admin/users/${target.id}/adjust`, { amountCents: 150_000 }, boss.cookie);
    const before = await rowFor(target.name);
    expect(before).toMatchObject({ balanceCents: 150_100, netCents: 50_000 });

    const ok = await send('/api/bankroll/buyout', {}, target.cookie);
    expect(ok.status, await ok.clone().text()).toBe(204);
    // Bought in is NET of the repayment: $1,001 − $1,000 = $1 — $999 below the
    // opening bankroll, because the player gave back $999 more than the house
    // put in on the refill. Net is still the bets' result (PLAN.md §4.5).
    expect(await rowFor(target.name)).toMatchObject({
      balanceCents: 50_100,
      depositedCents: 100,
      netCents: 50_000,
      bustCount: 0,
    });
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('a buyout with no badge is 409 even with money, and anonymous is 401', async () => {
    const rich = await register('rich');
    const res = await send('/api/bankroll/buyout', {}, rich.cookie);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('NO_BUST_BADGE');
    expect(await balanceOfUser(rich.id)).toBe(INITIAL_BANKROLL_CENTS);
    expect((await send('/api/bankroll/buyout', {})).status).toBe(401);
  });

  it('ranks by net, so a refilled account sits below an untouched one at the same equity', async () => {
    const boss = await admin();
    const fresh = await register('aaa_fresh');
    const refilled = await register('zzz_refilled');
    await bust(boss, refilled);
    expect((await send(`/api/admin/users/${refilled.id}/refill`, {}, boss.cookie)).status).toBe(
      204,
    );
    const viewer = await register('viewer');
    const res = await get('/api/leaderboard', viewer.cookie);
    const rows = (await res.json<LeaderboardResponse>()).rows;
    const a = rows.find((r) => r.username === fresh.name);
    const z = rows.find((r) => r.username === refilled.name);
    expect(a?.equityCents).toBe(z?.equityCents);
    expect(a?.netCents).toBe(0);
    expect(z?.netCents).toBe(-100_000);
    expect(a?.rank).toBeLessThan(z?.rank ?? -1);
    // Ranks are consistent with the sort key across the whole board.
    for (let i = 1; i < rows.length; i += 1) {
      expect(rows[i - 1]?.netCents ?? 0).toBeGreaterThanOrEqual(rows[i]?.netCents ?? 0);
    }
    // And the account view agrees with the board on every money figure.
    const mine = await mainBalance(await get('/api/bankroll', refilled.cookie));
    expect(mine).toMatchObject({
      depositedCents: 200_000,
      netCents: -100_000,
      bustCount: 1,
      equityCents: 100_000,
    });
  });
});
