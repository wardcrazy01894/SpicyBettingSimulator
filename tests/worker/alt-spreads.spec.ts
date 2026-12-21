import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type {
  BetResponse,
  LineChangedDetails,
  PlaceBetRequest,
  UserResponse,
} from '../../src/shared/api-types.js';
import type { ApiErrorBody } from '../../src/shared/errors.js';
import { altSpreadPrice } from '../../src/shared/alt-lines.js';
import { INITIAL_BANKROLL_CENTS } from '../../src/shared/constants.js';
import { payoutCents, priceFromLegs, priceToAmerican } from '../../src/shared/odds.js';
import { buildApp } from '../../src/worker/index.js';
import { runSettle } from '../../src/worker/settle.js';
import { balanceOf, bankrollDrift, mainBankrollId, seedGameWithLine, updateGame } from './seed.js';

/**
 * Alternate spreads (PLAN.md §5.2e), end to end: the request names a LINE, the
 * server prices it from the book's current spread, and the leg is stored,
 * parlayed and graded on the alternate line.
 *
 * `fullLine` is an NFL home −3.5 / away +3.5 at −110 each way, so the prices
 * here are `node scripts/alt-spread-model.mjs` output for that ladder:
 * −2.5 → −159, −4.5 → +102, away +4.5 → −125.
 */

const ORIGIN = 'https://example.com';
const INVITE = 'test-invite'; // vitest.workers.config.ts
const HOUR = 60 * 60 * 1000;

let NOW = 0;
let testIndex = 0;
let userSeq = 0;

beforeEach(() => {
  NOW = Date.now();
  testIndex += 1;
});

function g(n: number): string {
  return `nfl:alt${String(testIndex)}-${String(n)}`;
}

function post(path: string, payload: unknown, cookie?: string): Promise<Response> {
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

async function register(): Promise<{ cookie: string; id: string; bkId: string }> {
  userSeq += 1;
  const res = await post('/api/auth/signup', {
    username: `alt${String(userSeq)}`,
    dk: 'a'.repeat(64),
    inviteCode: INVITE,
  });
  expect(res.status, await res.clone().text()).toBe(201);
  const parsed = await res.json<UserResponse>();
  const raw = res.headers.get('set-cookie') ?? '';
  return {
    cookie: /sbs_session=[^;]*/.exec(raw)?.[0] ?? '',
    id: parsed.user.id,
    bkId: await mainBankrollId(env.DB, parsed.user.id),
  };
}

function altStraight(gameId: string, altLineTenths: number, stakeCents = 1000): PlaceBetRequest {
  return {
    league: 'nfl',
    betType: 'straight',
    stakeCents,
    legs: [{ gameId, market: 'spread', side: 'home', altLineTenths }],
  };
}

interface LegRow {
  market: string;
  side: string;
  line_tenths: number | null;
  original_line_tenths: number | null;
  american_price: number;
  provider: string;
  result: string | null;
}

async function legRows(betId: string): Promise<LegRow[]> {
  const res = await env.DB.prepare(`SELECT * FROM bet_legs WHERE bet_id = ?1 ORDER BY leg_index`)
    .bind(betId)
    .all<LegRow>();
  return [...res.results];
}

async function errorOf(res: Response): Promise<ApiErrorBody['error']> {
  return (await res.json<ApiErrorBody>()).error;
}

describe('alternate spreads — placement', () => {
  it('a straight at an alternate line stores the line, the book line and the computed price', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    const res = await post('/api/bets', altStraight(g(1), -25), alex.cookie);
    expect(res.status, await res.clone().text()).toBe(201);
    const { bet } = await res.json<BetResponse>();
    expect(bet.betType).toBe('straight');
    expect(bet.americanPrice).toBe(-159);
    expect(bet.potentialPayoutCents).toBe(payoutCents(1000, priceFromLegs([-159])));
    expect(bet.legs[0]).toMatchObject({
      lineTenths: -25,
      originalLineTenths: -35,
      americanPrice: -159,
    });
    const [leg] = await legRows(bet.id);
    expect(leg).toMatchObject({
      line_tenths: -25,
      original_line_tenths: -35,
      american_price: -159,
      // Still the book the ladder was anchored to.
      provider: 'DraftKings',
    });
    expect(await balanceOf(env.DB, alex.bkId)).toBe(INITIAL_BANKROLL_CENTS - 1000);
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('a pick-em rung pays exactly the book moneyline, and follows it when it moves', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    // The seeded book: home -3.5, moneyline -198 / +164.
    const home = await post('/api/bets', altStraight(g(1), 0), alex.cookie);
    expect(home.status, await home.clone().text()).toBe(201);
    const { bet } = await home.json<BetResponse>();
    expect(bet.americanPrice).toBe(-198);
    const [leg] = await legRows(bet.id);
    // Still a SPREAD leg at line 0 — graded as one — carrying the moneyline's price.
    expect(leg).toMatchObject({
      market: 'spread',
      line_tenths: 0,
      original_line_tenths: -35,
      american_price: -198,
    });

    await seedGameWithLine(env.DB, { id: g(2), kickoffAt: NOW + 2 * HOUR });
    const awayLeg = { gameId: g(2), market: 'spread', side: 'away', altLineTenths: 0 } as const;
    const away = await post(
      '/api/bets',
      { league: 'nfl', betType: 'straight', stakeCents: 1000, legs: [awayLeg] },
      alex.cookie,
    );
    expect(away.status, await away.clone().text()).toBe(201);
    expect((await away.json<BetResponse>()).bet.americanPrice).toBe(164);

    // The moneyline moves and the spread does not: a slip still showing -198 is
    // told, and the details say where the moneyline now is.
    await seedGameWithLine(env.DB, { id: g(3), kickoffAt: NOW + 2 * HOUR });
    await env.DB.prepare(`UPDATE game_lines SET ml_home_price = -210 WHERE game_id = ?1`)
      .bind(g(3))
      .run();
    const stale = await post(
      '/api/bets',
      {
        league: 'nfl',
        betType: 'straight',
        stakeCents: 1000,
        legs: [
          {
            gameId: g(3),
            market: 'spread',
            side: 'home',
            altLineTenths: 0,
            expected: { americanPrice: -198, lineTenths: 0 },
          },
        ],
      },
      alex.cookie,
    );
    expect(stale.status).toBe(409);
    const details = (await errorOf(stale)).details as LineChangedDetails;
    expect(details.legs[0]).toMatchObject({
      current: { americanPrice: -210, lineTenths: 0 },
      book: { lineTenths: -35, americanPrice: -110, otherPrice: -110, moneylinePrice: -210 },
    });
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('with no moneyline posted, the pick-em rung is the model price', async () => {
    const alex = await register();
    await seedGameWithLine(
      env.DB,
      { id: g(1), kickoffAt: NOW + 2 * HOUR },
      { mlHomePrice: null, mlAwayPrice: null },
    );
    const res = await post('/api/bets', altStraight(g(1), 0), alex.cookie);
    expect(res.status, await res.clone().text()).toBe(201);
    const { bet } = await res.json<BetResponse>();
    expect(bet.americanPrice).toBe(
      altSpreadPrice(
        'nfl',
        { homeTenths: -35, homePrice: -110, awayTenths: 35, awayPrice: -110 },
        'home',
        0,
      ),
    );
    expect(bet.americanPrice).not.toBe(-198);
  });

  it('moves either way, on either side: a harder line pays more', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    await seedGameWithLine(env.DB, { id: g(2), kickoffAt: NOW + 2 * HOUR });
    const harder = await post('/api/bets', altStraight(g(1), -45), alex.cookie);
    expect(harder.status, await harder.clone().text()).toBe(201);
    expect((await harder.json<BetResponse>()).bet.americanPrice).toBe(102);
    const away = await post(
      '/api/bets',
      {
        league: 'nfl',
        betType: 'straight',
        stakeCents: 500,
        legs: [{ gameId: g(2), market: 'spread', side: 'away', altLineTenths: 45 }],
      },
      alex.cookie,
    );
    expect(away.status, await away.clone().text()).toBe(201);
    const awayBet = (await away.json<BetResponse>()).bet;
    expect(awayBet.americanPrice).toBe(-125);
    expect(awayBet.legs[0]).toMatchObject({ lineTenths: 45, originalLineTenths: 35 });
  });

  it('the book line asked for as an "alternate" is an ordinary leg', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    const res = await post('/api/bets', altStraight(g(1), -35), alex.cookie);
    expect(res.status, await res.clone().text()).toBe(201);
    const { bet } = await res.json<BetResponse>();
    expect(bet.americanPrice).toBe(-110);
    expect(bet.legs[0]).toMatchObject({ lineTenths: -35, originalLineTenths: null });
  });

  it('parlays with the same game total and another game, priced leg by leg', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    await seedGameWithLine(env.DB, { id: g(2), kickoffAt: NOW + 3 * HOUR });
    const res = await post(
      '/api/bets',
      {
        league: 'nfl',
        betType: 'parlay',
        stakeCents: 1000,
        legs: [
          { gameId: g(1), market: 'spread', side: 'home', altLineTenths: -25 },
          { gameId: g(1), market: 'total', side: 'over' },
          { gameId: g(2), market: 'moneyline', side: 'home' },
        ],
      } satisfies PlaceBetRequest,
      alex.cookie,
    );
    expect(res.status, await res.clone().text()).toBe(201);
    const { bet } = await res.json<BetResponse>();
    const price = priceFromLegs([-159, -110, -198]);
    expect(bet.americanPrice).toBe(priceToAmerican(price));
    expect(bet.potentialPayoutCents).toBe(payoutCents(1000, price));
    expect((await legRows(bet.id)).map((l) => [l.line_tenths, l.original_line_tenths])).toEqual([
      [-25, -35],
      [455, null],
      [null, null],
    ]);
  });

  it('one side pick per game still holds: no second spread, no moneyline beside it', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    const base = { league: 'nfl', betType: 'parlay', stakeCents: 500 } as const;
    // Steelers -2.5 with Steelers -4.5 is the same pick twice…
    const twice = await post(
      '/api/bets',
      {
        ...base,
        legs: [
          { gameId: g(1), market: 'spread', side: 'home', altLineTenths: -25 },
          { gameId: g(1), market: 'spread', side: 'home', altLineTenths: -45 },
        ],
      },
      alex.cookie,
    );
    expect(twice.status).toBe(400);
    // …both sides at different lines is a middle, which only a teaser may hold…
    const middle = await post(
      '/api/bets',
      {
        ...base,
        legs: [
          { gameId: g(1), market: 'spread', side: 'home', altLineTenths: -25 },
          { gameId: g(1), market: 'spread', side: 'away', altLineTenths: 85 },
        ],
      },
      alex.cookie,
    );
    expect(middle.status).toBe(400);
    // …and a spread beside the moneyline is still two side picks.
    const withMoneyline = await post(
      '/api/bets',
      {
        ...base,
        legs: [
          { gameId: g(1), market: 'spread', side: 'home', altLineTenths: -25 },
          { gameId: g(1), market: 'moneyline', side: 'home' },
        ],
      },
      alex.cookie,
    );
    expect(withMoneyline.status).toBe(400);
    expect(await balanceOf(env.DB, alex.bkId)).toBe(INITIAL_BANKROLL_CENTS);
  });
});

describe('alternate spreads — refusals', () => {
  it('a rung further than 5 points from the book line is 409 MARKET_UNAVAILABLE', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    for (const line of [-90, 20]) {
      const res = await post('/api/bets', altStraight(g(1), line), alex.cookie);
      expect(res.status).toBe(409);
      expect((await errorOf(res)).code).toBe('MARKET_UNAVAILABLE');
    }
    // The last rung each way is still on the ladder.
    const edge = await post('/api/bets', altStraight(g(1), -85), alex.cookie);
    expect(edge.status, await edge.clone().text()).toBe(201);
    expect((await edge.json<BetResponse>()).bet.americanPrice).toBe(186);
  });

  it('MLB has no ladder', async () => {
    const alex = await register();
    const id = `mlb:alt${String(testIndex)}`;
    await seedGameWithLine(
      env.DB,
      { id, league: 'mlb', kickoffAt: NOW + 2 * HOUR },
      { spreadHomeTenths: -15, spreadAwayTenths: 15 },
    );
    const res = await post(
      '/api/bets',
      {
        league: 'mlb',
        betType: 'straight',
        stakeCents: 500,
        legs: [{ gameId: id, market: 'spread', side: 'home', altLineTenths: -25 }],
      },
      alex.cookie,
    );
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('MARKET_UNAVAILABLE');
  });

  it('400: a teaser, a total, a moneyline and an off-grid line', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    await seedGameWithLine(env.DB, { id: g(2), kickoffAt: NOW + 2 * HOUR });
    const teaser = await post(
      '/api/bets',
      {
        league: 'nfl',
        betType: 'teaser',
        teaserPoints: 60,
        stakeCents: 500,
        legs: [
          { gameId: g(1), market: 'spread', side: 'home', altLineTenths: -25 },
          { gameId: g(2), market: 'spread', side: 'home' },
        ],
      },
      alex.cookie,
    );
    expect(teaser.status).toBe(400);
    expect((await errorOf(teaser)).details).toMatchObject({ field: 'legs[0].altLineTenths' });

    const straight = { league: 'nfl', betType: 'straight', stakeCents: 500 } as const;
    for (const leg of [
      { gameId: g(1), market: 'total', side: 'over', altLineTenths: 445 },
      { gameId: g(1), market: 'moneyline', side: 'home', altLineTenths: -25 },
      { gameId: g(1), market: 'spread', side: 'home', altLineTenths: -27 },
      { gameId: g(1), market: 'spread', side: 'home', altLineTenths: '-25' },
    ]) {
      const res = await post('/api/bets', { ...straight, legs: [leg] }, alex.cookie);
      expect(res.status, JSON.stringify(leg)).toBe(400);
    }
    expect(await balanceOf(env.DB, alex.bkId)).toBe(INITIAL_BANKROLL_CENTS);
  });
});

describe('alternate spreads — the book line moves', () => {
  it('`expected` is checked against the ALTERNATE quote, and accepting re-prices', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    const request: PlaceBetRequest = {
      league: 'nfl',
      betType: 'straight',
      stakeCents: 1000,
      legs: [
        {
          gameId: g(1),
          market: 'spread',
          side: 'home',
          altLineTenths: -25,
          expected: { americanPrice: -159, lineTenths: -25 },
        },
      ],
    };
    // The book moves from -3.5 to -4.5: the same rung is now two points off
    // the book line instead of one, and dearer.
    await env.DB.prepare(
      `UPDATE game_lines SET spread_home_tenths = -45, spread_away_tenths = 45 WHERE game_id = ?1`,
    )
      .bind(g(1))
      .run();

    const moved = await post('/api/bets', request, alex.cookie);
    expect(moved.status).toBe(409);
    const error = await errorOf(moved);
    expect(error.code).toBe('LINE_CHANGED');
    const details = error.details as LineChangedDetails;
    expect(details.legs).toEqual([
      {
        gameId: g(1),
        market: 'spread',
        side: 'home',
        expected: { americanPrice: -159, lineTenths: -25 },
        current: { americanPrice: -180, lineTenths: -25 },
        // Where the book now is, so the slip can re-anchor its picker.
        book: { lineTenths: -45, americanPrice: -110, otherPrice: -110, moneylinePrice: -198 },
      },
    ]);

    const accepted = await post('/api/bets', { ...request, acceptLineChange: true }, alex.cookie);
    expect(accepted.status, await accepted.clone().text()).toBe(201);
    const { bet } = await accepted.json<BetResponse>();
    expect(bet.americanPrice).toBe(-180);
    expect(bet.legs[0]).toMatchObject({ lineTenths: -25, originalLineTenths: -45 });
  });

  it('a matching `expected` places without a prompt', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    const res = await post(
      '/api/bets',
      {
        league: 'nfl',
        betType: 'straight',
        stakeCents: 1000,
        legs: [
          {
            gameId: g(1),
            market: 'spread',
            side: 'home',
            altLineTenths: -25,
            expected: { americanPrice: -159, lineTenths: -25 },
          },
        ],
      },
      alex.cookie,
    );
    expect(res.status, await res.clone().text()).toBe(201);
  });
});

describe('alternate spreads — editing a bet (PUT)', () => {
  function put(path: string, payload: unknown, cookie: string): Promise<Response> {
    return Promise.resolve(
      buildApp().request(
        `${ORIGIN}${path}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json', 'X-SBS-Client': '1', cookie },
          body: JSON.stringify(payload),
        },
        env,
      ),
    );
  }

  it('an edit prices the alternate line the same way, and refuses one off the ladder', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    const placed = await post('/api/bets', altStraight(g(1), -25), alex.cookie);
    const original = (await placed.json<BetResponse>()).bet;

    // Off the ladder: nothing changes — the old bet stands, no money moves.
    const tooFar = await put(`/api/bets/${original.id}`, altStraight(g(1), -95), alex.cookie);
    expect(tooFar.status).toBe(409);
    expect((await errorOf(tooFar)).code).toBe('MARKET_UNAVAILABLE');
    expect(await balanceOf(env.DB, alex.bkId)).toBe(INITIAL_BANKROLL_CENTS - 1000);

    // To another rung, at a new stake: the replacement carries that rung.
    const moved = await put(`/api/bets/${original.id}`, altStraight(g(1), -45, 2000), alex.cookie);
    expect(moved.status, await moved.clone().text()).toBe(200);
    const { bet } = await moved.json<BetResponse>();
    expect(bet.id).not.toBe(original.id);
    expect(bet.americanPrice).toBe(102);
    expect(bet.legs[0]).toMatchObject({ lineTenths: -45, originalLineTenths: -35 });
    expect(await balanceOf(env.DB, alex.bkId)).toBe(INITIAL_BANKROLL_CENTS - 2000);
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('LINE_CHANGED on an ordinary spread leg also says where the book is', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    const res = await post(
      '/api/bets',
      {
        league: 'nfl',
        betType: 'straight',
        stakeCents: 500,
        legs: [
          {
            gameId: g(1),
            market: 'spread',
            side: 'away',
            expected: { americanPrice: -110, lineTenths: 25 },
          },
          // A total has no ladder, so it carries no `book`.
        ],
      },
      alex.cookie,
    );
    expect(res.status).toBe(409);
    const details = (await errorOf(res)).details as LineChangedDetails;
    expect(details.legs[0]).toMatchObject({
      current: { americanPrice: -110, lineTenths: 35 },
      book: { lineTenths: 35, americanPrice: -110, otherPrice: -110 },
    });
  });
});

describe('alternate spreads — settlement', () => {
  it('grades on the ALTERNATE line and pays its price', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    await seedGameWithLine(env.DB, { id: g(2), kickoffAt: NOW + 2 * HOUR });
    // Home wins both by 3. -2.5 covers where the book's -3.5 would not;
    // -4.5 does not.
    const win = await post('/api/bets', altStraight(g(1), -25), alex.cookie);
    const loss = await post('/api/bets', altStraight(g(2), -45), alex.cookie);
    expect(win.status, await win.clone().text()).toBe(201);
    expect(loss.status, await loss.clone().text()).toBe(201);
    const winId = (await win.json<BetResponse>()).bet.id;
    const lossId = (await loss.json<BetResponse>()).bet.id;

    for (const id of [g(1), g(2)]) {
      await updateGame(env.DB, id, {
        status: 'final',
        homeScore: 20,
        awayScore: 17,
        kickoffAt: NOW - 4 * HOUR,
      });
    }
    await runSettle(env, NOW, 20);

    const status = async (id: string): Promise<unknown> =>
      env.DB.prepare(`SELECT status, payout_cents FROM bets WHERE id = ?1`).bind(id).first();
    expect(await status(winId)).toEqual({
      status: 'won',
      payout_cents: payoutCents(1000, priceFromLegs([-159])),
    });
    expect(await status(lossId)).toMatchObject({ status: 'lost' });
    expect((await legRows(winId))[0]?.result).toBe('win');
    expect((await legRows(lossId))[0]?.result).toBe('loss');
    expect(await balanceOf(env.DB, alex.bkId)).toBe(
      INITIAL_BANKROLL_CENTS - 2000 + payoutCents(1000, priceFromLegs([-159])),
    );
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });

  it('a pick-em leg grades as a spread at 0: a win pays the moneyline price, a tie pushes', async () => {
    const alex = await register();
    await seedGameWithLine(env.DB, { id: g(1), kickoffAt: NOW + 2 * HOUR });
    await seedGameWithLine(env.DB, { id: g(2), kickoffAt: NOW + 2 * HOUR });
    const win = await post('/api/bets', altStraight(g(1), 0), alex.cookie);
    const tie = await post('/api/bets', altStraight(g(2), 0), alex.cookie);
    expect(win.status, await win.clone().text()).toBe(201);
    expect(tie.status, await tie.clone().text()).toBe(201);
    const winId = (await win.json<BetResponse>()).bet.id;
    const tieId = (await tie.json<BetResponse>()).bet.id;

    await updateGame(env.DB, g(1), {
      status: 'final',
      homeScore: 20,
      awayScore: 17,
      kickoffAt: NOW - 4 * HOUR,
    });
    await updateGame(env.DB, g(2), {
      status: 'final',
      homeScore: 20,
      awayScore: 20,
      kickoffAt: NOW - 4 * HOUR,
    });
    await runSettle(env, NOW, 20);

    const status = async (id: string): Promise<unknown> =>
      env.DB.prepare(`SELECT status, payout_cents FROM bets WHERE id = ?1`).bind(id).first();
    expect(await status(winId)).toEqual({
      status: 'won',
      payout_cents: payoutCents(1000, priceFromLegs([-198])),
    });
    expect(await status(tieId)).toEqual({ status: 'push', payout_cents: 1000 });
    expect((await legRows(tieId))[0]?.result).toBe('push');
    expect(await bankrollDrift(env.DB)).toEqual([]);
  });
});
