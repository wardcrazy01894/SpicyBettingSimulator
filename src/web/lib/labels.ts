/**
 * Human labels for the domain enums. One table per enum, typed as a total
 * `Record<...>` so adding a member to `src/shared/types.ts` breaks the build here
 * instead of rendering a raw enum value to a user.
 */

import { INITIAL_BANKROLL_CENTS, MIN_TEASER_LEGS } from '../../shared/constants.js';
import { formatAmerican } from '../../shared/odds.js';
import { distinctGameIds, formatCents, formatLineTenths } from '../../shared/validate.js';
import type {
  BetLeague,
  BetStatus,
  BetType,
  GameStatus,
  League,
  LedgerKind,
  LegGrade,
  LineTenths,
  Market,
  Side,
} from '../../shared/types.js';

export const LEAGUE_LABEL: Readonly<Record<League, string>> = {
  nfl: 'NFL',
  ncaaf: 'NCAAF',
  mlb: 'MLB',
  ncaab: 'NCAAB',
  nba: 'NBA',
};

/**
 * A BET's league, which may be `'mixed'` — a cross-league parlay or teaser
 * (M5b). Separate from `LEAGUE_LABEL` because a GAME is never mixed, and a
 * `Record<League, …>` that quietly accepted a third key would stop failing the
 * build when a real fourth league appeared.
 */
export const BET_LEAGUE_LABEL: Readonly<Record<BetLeague, string>> = {
  nfl: 'NFL',
  ncaaf: 'NCAAF',
  mlb: 'MLB',
  ncaab: 'NCAAB',
  nba: 'NBA',
  // Not 'NFL + NCAAF' since M12a: that would be false for MLB + NFL. The slip's
  // `leagueSummary` names the actual leagues from the legs (PLAN.md §23.12).
  mixed: 'Mixed',
};

/**
 * The SHORT badge shown on each leg of a cross-league slip, where the label sits
 * beside a pick and has to stay out of the way. "CFB" rather than "NCAAF"
 * because it is three characters and is what the product owner calls it; the
 * long form stays for headings, where the room exists.
 */
export const LEAGUE_BADGE: Readonly<Record<League, string>> = {
  nfl: 'NFL',
  ncaaf: 'CFB',
  mlb: 'MLB',
  // The owner's choice (2026-11-07, PLAN.md §24.18): NCAAB, not a "CBB" badge.
  ncaab: 'NCAAB',
  nba: 'NBA',
};

export const MARKET_LABEL: Readonly<Record<Market, string>> = {
  moneyline: 'Moneyline',
  spread: 'Spread',
  total: 'Total',
};

/**
 * The column heads over a game card's market grid. Baseball's spread is the
 * RUN LINE (almost always ±1.5); it is stored and graded exactly like a
 * football spread (`market = 'spread'`), so only the words change. The total
 * stays "Total" everywhere. PLAN.md §23.12.
 */
export const MARKET_HEAD_LABEL: Readonly<Record<League, Readonly<Record<Market, string>>>> = {
  nfl: { spread: 'Spread', total: 'Total', moneyline: 'Money' },
  ncaaf: { spread: 'Spread', total: 'Total', moneyline: 'Money' },
  mlb: { spread: 'Run line', total: 'Total', moneyline: 'Money' },
  ncaab: { spread: 'Spread', total: 'Total', moneyline: 'Money' },
  nba: { spread: 'Spread', total: 'Total', moneyline: 'Money' },
};

export const SIDE_LABEL: Readonly<Record<Side, string>> = {
  home: 'Home',
  away: 'Away',
  over: 'Over',
  under: 'Under',
};

export const BET_TYPE_LABEL: Readonly<Record<BetType, string>> = {
  straight: 'Straight',
  parlay: 'Parlay',
  teaser: 'Teaser',
};

/** Whether any two legs are on one game — a same-game parlay or teaser (M11). */
export function hasSameGameLegs(legs: readonly { readonly gameId: string }[]): boolean {
  return distinctGameIds(legs).length < legs.length;
}

/**
 * The bet card's shape line: "Straight", "Parlay · 3 legs", "6.5-pt teaser ·
 * 2 legs", and "Same game parlay · 2 legs" when two legs share a game. The
 * word order is the industry's; nothing here changes how the bet is priced.
 */
export function betShapeLabel(bet: {
  readonly betType: BetType;
  readonly teaserPoints: number | null;
  readonly legs: readonly { readonly gameId: string }[];
}): string {
  if (bet.betType === 'straight') return BET_TYPE_LABEL.straight;
  // The noun is composed for its position in the sentence, never re-cased
  // from a heading label: "6-pt teaser" / "parlay" mid-sentence after "Same
  // game", or capitalised on its own.
  const noun =
    bet.teaserPoints === null ? 'parlay' : `${teaserPointsLabel(bet.teaserPoints)} teaser`;
  const shape = hasSameGameLegs(bet.legs)
    ? `Same game ${noun}`
    : bet.teaserPoints === null
      ? BET_TYPE_LABEL[bet.betType]
      : noun;
  return `${shape} · ${String(bet.legs.length)} legs`;
}

/**
 * A teaser tier in TENTHS rendered as points: 60 → "6-pt", 65 → "6.5-pt".
 *
 * Reuses `formatLineTenths`, which is the only thing in the app allowed to turn
 * tenths into a decimal string — a second implementation here is exactly how
 * "6.5" starts rendering as "6".
 */
export function teaserPointsLabel(pointsTenths: number): string {
  return `${formatLineTenths(pointsTenths, false)}-pt`;
}

/**
 * The tier dropdown's entry: "6-pt · -120". The price is the card's cell for
 * the slip's CURRENT leg count; a slip below the teaser minimum (not yet
 * placeable) previews the smallest row rather than nothing. Any cell the
 * server's card does not have — an unknown tier, or more legs than it prices —
 * falls back to the bare points label: the card is the truth, and the label
 * must never invent a number (no upper clamp, on purpose).
 */
export function teaserTierOptionLabel(
  pointsTenths: number,
  legCount: number,
  card: Readonly<Record<number, Readonly<Record<number, number>>>>,
): string {
  const legs = Math.max(legCount, MIN_TEASER_LEGS);
  const price = card[pointsTenths]?.[legs];
  const points = teaserPointsLabel(pointsTenths);
  return price === undefined ? points : `${points} · ${formatAmerican(price)}`;
}

/**
 * One entry of a spread leg's alternate-line picker: "-2.5 · -159", and
 * "-3.5 · -110 (book)" for the book's own line (PLAN.md §5.2e).
 */
export function altRungLabel(
  rung: { readonly lineTenths: LineTenths; readonly americanPrice: number },
  bookLineTenths: LineTenths | null,
): string {
  const text = `${formatLineTenths(rung.lineTenths, true)} · ${formatAmerican(rung.americanPrice)}`;
  return rung.lineTenths === bookLineTenths ? `${text} (book)` : text;
}

export const BET_STATUS_LABEL: Readonly<Record<BetStatus, string>> = {
  pending: 'Open',
  won: 'Won',
  lost: 'Lost',
  push: 'Push',
  void: 'Void',
  cancelled: 'Cancelled',
};

export const LEG_GRADE_LABEL: Readonly<Record<LegGrade, string>> = {
  win: 'Win',
  loss: 'Loss',
  push: 'Push',
  void: 'Void',
  pending: 'Live',
};

export const GAME_STATUS_LABEL: Readonly<Record<GameStatus, string>> = {
  scheduled: 'Scheduled',
  in_progress: 'Live',
  final: 'Final',
  postponed: 'Postponed',
  canceled: 'Canceled',
  unknown: 'Unknown',
};

export const LEDGER_KIND_LABEL: Readonly<Record<LedgerKind, string>> = {
  deposit_initial: 'Opening bankroll',
  bet_stake: 'Bet placed',
  bet_payout: 'Bet payout',
  bet_refund: 'Bet refunded',
  admin_adjust: 'Admin adjustment',
  deposit_refill: 'Bust refill',
  bust_buyout: 'Bust badge removed',
};

/** Hover copy for the leaderboard's ranked column (PLAN.md §11.5). */
export const NET_HELP =
  'Net profit: equity minus what the house has put in — the opening bankroll plus any bust ' +
  'refills, less any refill you have paid back by removing a badge. The leaderboard ranks on ' +
  'this, so a refill never erases the money lost before it, and removing a badge neither helps ' +
  'nor hurts it: that money goes back to the house, not to your bets.';

export const NET_HINT = 'equity minus what the house put in';

/** Hover copy for "Bought in": a NET figure, because a buyout pays a refill back (PLAN.md §4.5). */
export const BOUGHT_IN_HELP =
  'Bought in: the opening bankroll plus any bust refills, less what you have paid back by ' +
  `removing a badge. Net of repayments, so it can sit below the ${formatCents(INITIAL_BANKROLL_CENTS)} everyone starts with.`;

/**
 * Profit is the ROI numerator in dollars: what settled bets actually won or
 * lost, narrowed by sport with the record. The reader most likely to be
 * confused is the one comparing it with Net on the All tab, so the help says
 * exactly what Net counts that this does not.
 */
export const PROFIT_HELP =
  'Profit: winnings minus stakes on bets that won or lost, in the selected sport. Pushes, voids ' +
  'and open bets are left out. Unlike net profit it ignores adjustments, and it never includes ' +
  'money still riding.';

export const PROFIT_HINT = 'won minus lost on settled bets';

/**
 * Title text for a player's bust badges, so a screen reader and a hover both
 * say what the skull means. Pluralised by hand: three cases, no library.
 */
/**
 * "1 bust, 1 bought off" — the two facts behind a player's badges: every
 * refill ever, and how many of them have been paid back. `—` for a player who
 * never busted, so the stat cell reads like its neighbours.
 */
export function bustSummary(total: number, boughtOff: number): string {
  if (total <= 0) return '—';
  const busts = `${String(total)} ${total === 1 ? 'bust' : 'busts'}`;
  return boughtOff <= 0 ? busts : `${busts}, ${String(boughtOff)} bought off`;
}

/**
 * The receipt shown after a bust refill. `priorBadges` is how many badges the
 * account wore BEFORE this refill: none reads "One bust badge added", any
 * reads "Another … you now have N" — the old fixed "One bust badge added" on a
 * second or third bust looked as if the count had not moved. `null` (the
 * caller could not tell) claims neither. `whose` picks the player's own
 * wording or the admin's.
 */
export function refillReceipt(
  amountCents: number,
  priorBadges: number | null,
  whose: 'mine' | 'theirs',
): string {
  const where = whose === 'mine' ? ' beside your name' : '';
  const refilled = `Refilled ${formatCents(amountCents)}.`;
  if (priorBadges === null) return `${refilled} Bust badge added${where}.`;
  if (priorBadges <= 0) return `${refilled} One bust badge added${where}.`;
  const owner = whose === 'mine' ? 'you' : 'they';
  return `${refilled} Another bust badge added${where} — ${owner} now have ${String(priorBadges + 1)}.`;
}

/**
 * What the i-th bust badge (0-based) shows (PLAN.md §4.5, owner decision
 * 2026-11-08): a skull for the first bust, a shrimp for the second, and a
 * photo for the third. Past three the count chip keeps the skull. Pure, so
 * the sequence is testable without the DOM; the image lives at
 * `public/bust-3.png` and is served as a static asset.
 */
export type BustBadgeGlyph =
  | { readonly kind: 'emoji'; readonly text: string }
  | { readonly kind: 'image'; readonly src: string };

export const BUST_BADGE_IMAGE_SRC = '/bust-3.png';

export function bustBadgeGlyph(index: number): BustBadgeGlyph {
  if (index <= 0) return { kind: 'emoji', text: '💀' };
  if (index === 1) return { kind: 'emoji', text: '🍤' };
  return { kind: 'image', src: BUST_BADGE_IMAGE_SRC };
}

export function bustBadgeTitle(count: number): string {
  if (count <= 0) return '';
  const times = count === 1 ? 'once' : count === 2 ? 'twice' : `${String(count)} times`;
  return `Busted ${times} — ran out of money (under a $1 stake) and the house refilled it`;
}

/** CSS modifier suffix for win/loss/push colouring. */
export const GRADE_TONE: Readonly<Record<LegGrade, string>> = {
  win: 'win',
  loss: 'loss',
  push: 'push',
  void: 'push',
  pending: 'pending',
};

export const STATUS_TONE: Readonly<Record<BetStatus, string>> = {
  pending: 'pending',
  won: 'win',
  lost: 'loss',
  push: 'push',
  void: 'push',
  cancelled: 'pending',
};

/**
 * The short pick label for one market/side, e.g. "MIA -3.5", "o 47.5", "NE ML".
 * `formatLineTenths` (shared) is the only thing allowed to render a line.
 */
export function pickLabel(
  market: Market,
  side: Side,
  lineTenths: LineTenths | null,
  homeAbbr: string,
  awayAbbr: string,
): string {
  const team = side === 'home' ? homeAbbr : awayAbbr;
  if (market === 'moneyline') return `${team} ML`;
  if (market === 'spread') {
    return lineTenths === null ? `${team} spread` : `${team} ${formatLineTenths(lineTenths, true)}`;
  }
  const ou = side === 'over' ? 'O' : 'U';
  return lineTenths === null ? `${ou} total` : `${ou} ${formatLineTenths(lineTenths, false)}`;
}

/**
 * How a league's live game reads its clock. Football has quarters and a game
 * clock; baseball has innings and no clock at all — ESPN still sends
 * `displayClock: "0:00"` for an MLB game, which is how the board came to say
 * "Q7 · 0:00" in the seventh inning. A total `Record` so a fourth league has to
 * choose (PLAN.md §23.12). The NBA plays quarters like football; college
 * basketball plays two HALVES, and ESPN's `period` counts them (2 at a
 * regulation final, 3 for one overtime, 4 for two — PLAN.md §24.2).
 */
const CLOCK_STYLE: Readonly<Record<League, 'quarters' | 'innings' | 'halves'>> = {
  nfl: 'quarters',
  ncaaf: 'quarters',
  mlb: 'innings',
  ncaab: 'halves',
  nba: 'quarters',
};

/**
 * A college-basketball period as the board names it: 1 → "1st", 2 → "2nd",
 * 3 → "OT", 4 → "2OT", n → "(n-2)OT" (PLAN.md §24.14).
 */
function halfLabel(period: number): string {
  if (period <= 1) return '1st';
  if (period === 2) return '2nd';
  return period === 3 ? 'OT' : `${String(period - 2)}OT`;
}

/**
 * The status line on a game card or bet leg.
 *
 * Football: "Q3 · 4:12" from period + clock while live, else the server's status
 * detail — unchanged since M8, and pinned byte-for-byte in `labels.spec.ts`.
 *
 * MLB: ESPN's own `statusDetail` ("Top 7th", "Bottom 1st", "Final/12",
 * "Postponed", "Scheduled"), falling back to "Inning N" for a live game with no
 * detail. Never a quarter, never a clock.
 *
 * College basketball (`'halves'`): "1st · 12:34", "2nd · 4:12", "OT · 1:05",
 * "2OT · 0:44" while the clock is running; halftime, the end of a period
 * (clock "0:00") and finals read ESPN's `statusDetail` ("Halftime", "Final/OT").
 */
export function gameClockLabel(
  league: League,
  status: GameStatus,
  statusDetail: string | null,
  period: number | null,
  displayClock: string | null,
): string {
  if (CLOCK_STYLE[league] === 'innings') {
    if (statusDetail !== null) return statusDetail;
    if (status === 'in_progress' && period !== null) return `Inning ${String(period)}`;
    return GAME_STATUS_LABEL[status];
  }
  if (CLOCK_STYLE[league] === 'halves') {
    if (
      status === 'in_progress' &&
      period !== null &&
      period > 0 &&
      displayClock !== null &&
      displayClock !== '0:00'
    ) {
      return `${halfLabel(period)} · ${displayClock}`;
    }
    return statusDetail ?? GAME_STATUS_LABEL[status];
  }
  if (status === 'in_progress' && period !== null && displayClock !== null) {
    return `Q${String(period)} · ${displayClock}`;
  }
  return statusDetail ?? GAME_STATUS_LABEL[status];
}

/**
 * What the ROI figure means, as a hover title on every ROI label. ROI is net
 * profit per dollar WAGERED on decided bets (PLAN.md §11.5), not the change in
 * the $1,000 bankroll — a player can be down 80% of their money at -24% ROI
 * because the same dollars were bet, won back and bet again. Written down once
 * because the question was asked.
 */
export const ROI_HELP =
  'Return on investment: net profit divided by the total amount wagered on bets that won or lost. ' +
  'Pushes, voids and open bets are left out. It is per dollar bet, not the change in your balance — ' +
  'the same money can be wagered many times.';

/**
 * The visible short form under the ROI stat on the account and player pages,
 * for touch screens and screen readers that never see an <abbr title>.
 */
export const ROI_HINT = 'profit per $1 wagered';

/** ROI as a signed percentage, or "—" when there is no settled action. */
export function formatRoi(roi: number | null): string {
  if (roi === null) return '—';
  const pct = roi * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}
