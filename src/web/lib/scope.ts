/**
 * The All / NFL / NCAAF / MLB / … / Mixed switch shared by My Bets, a player's
 * page and the leaderboard ("stats by sport", 2026-10-11; Mixed 2026-12-30).
 *
 * `'all'` is every bet. A league narrows BOTH the bet list and the statistics
 * (record, ROI, profit, settled count) to bets whose `bets.league` is exactly
 * that league, which is the one rule the server has (PLAN.md §11.5): a
 * cross-sport parlay is `'mixed'`, in no single sport's figures, and has its
 * own Mixed tab — so the tabs partition All and their profits add up to it.
 * The money — balance, exposure, equity, net — is the whole account under
 * every scope, because there is no such thing as an NFL balance.
 *
 * Pure and DOM-free (tests/web/scope.spec.ts).
 */
import { BET_LEAGUE_LABEL } from './labels.js';
import type { BetLeague, League } from '../../shared/types.js';

export type Scope = BetLeague | 'all';

export interface ScopeOption {
  readonly value: Scope;
  readonly label: string;
}

/**
 * All first, then the leagues in the order `/api/config` lists them, then
 * Mixed — last, because it is the remainder. With fewer than two leagues
 * nothing can be mixed, so it is not offered.
 */
export function scopeOptions(leagues: readonly League[]): readonly ScopeOption[] {
  const options: ScopeOption[] = [
    { value: 'all', label: 'All' },
    ...leagues.map((league) => ({ value: league, label: BET_LEAGUE_LABEL[league] })),
  ];
  if (leagues.length > 1) options.push({ value: 'mixed', label: BET_LEAGUE_LABEL.mixed });
  return options;
}

/** The `?league=` value for a scope: absent for `'all'`. */
export function scopeLeague(scope: Scope): BetLeague | undefined {
  return scope === 'all' ? undefined : scope;
}

/** How a scope reads mid-sentence before "bets": "NFL", "mixed-league". */
function scopeAdjective(scope: BetLeague): string {
  return scope === 'mixed' ? 'mixed-league' : BET_LEAGUE_LABEL[scope];
}

/** The noun for headings: "all sports", the league's label, or "mixed-league bets". */
export function scopeLabel(scope: Scope): string {
  if (scope === 'all') return 'all sports';
  return scope === 'mixed' ? 'mixed-league bets' : BET_LEAGUE_LABEL[scope];
}

/**
 * The empty-state title for a bet list. `who` is the player's display name on
 * another player's page, or null on My Bets.
 */
export function betsEmptyTitle(
  filter: 'open' | 'settled',
  scope: Scope,
  who: string | null,
): string {
  const sport = scope === 'all' ? '' : `${scopeAdjective(scope)} `;
  if (filter === 'open') {
    return who === null ? `No open ${sport}bets.` : `${who} has no open ${sport}bets.`;
  }
  if (scope === 'all') {
    return who === null ? 'Nothing settled yet.' : `${who} has nothing settled yet.`;
  }
  return who === null ? `No settled ${sport}bets yet.` : `${who} has no settled ${sport}bets yet.`;
}
