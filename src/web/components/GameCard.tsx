/**
 * One game: both teams, the score/clock when live, and six market buttons.
 *
 * `lines === null` renders "line not posted yet" — a NORMAL state for CFB early
 * in the week, not an error. A stale line renders the market as unavailable
 * rather than silently omitting the button.
 *
 * BETTABILITY IS THE SERVER'S (CLAUDE.md §8). This component never compares a
 * clock to `lockAt` to decide anything; it reads `game.bettable` and only uses
 * `lockAt` for the cosmetic countdown.
 */
import { useState } from 'react';
import type { ReactElement } from 'react';

import { AdminVoidGame } from './AdminVoidGame.js';
import { AltSpreadPanel } from './AltSpreadPanel.js';
import { ErrorBanner } from './ErrorBanner.js';
import { MarketButton } from './MarketButton.js';
import { TeamRow } from './TeamRow.js';
import { formatCountdown, formatTime } from '../lib/datetime.js';
import { MARKET_HEAD_LABEL, gameClockLabel, pickLabel } from '../lib/labels.js';
import {
  MARKET_CELLS,
  altBookFor,
  moneylineNotOffered,
  quoteFor,
  unteasableReason,
} from '../lib/lines.js';
import { cardOffersVoid } from '../lib/void-game.js';
import { postAdminGameRefresh } from '../api/client.js';
import { invalidate } from '../hooks/useResource.js';
import { useBetSlip } from '../state/bet-slip.js';
import { isAltRungOf } from '../state/slip-reducer.js';
import { useSession } from '../state/session.js';
import type { GameCard as GameCardData } from '../../shared/api-types.js';

export interface GameCardProps {
  readonly game: GameCardData;
  /** Ticking wall clock from the page, so 300 cards share one timer. */
  readonly now: number;
}

/** A moneyline cell on a 30+ point spread: absent by book policy, not missing. */
const NO_ML_TEXT = 'No ML';
const NO_ML_HINT = 'no moneyline is offered at this spread';

/**
 * Admin-only: pull this game's slate from ESPN right now (PLAN.md §9.3). The
 * board refetches afterwards so the card shows what came back. Rendered inside
 * the card header only for admins; everyone else never sees the control.
 */
function AdminRefreshButton(props: { readonly gameId: string }): ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  return (
    <>
      <button
        type="button"
        className="btn btn-quiet game-refresh"
        disabled={busy}
        title="Admin: pull this game's slate from ESPN now"
        onClick={() => {
          setBusy(true);
          setError(null);
          void postAdminGameRefresh(props.gameId)
            .then(() => {
              invalidate('games:');
              invalidate('admin:jobs');
            })
            .catch((thrown: unknown) => {
              setError(thrown);
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      >
        {busy ? 'Refreshing…' : 'Refresh'}
      </button>
      {error !== null && <ErrorBanner error={error} />}
    </>
  );
}

export function GameCard(props: GameCardProps): ReactElement {
  const { game, now } = props;
  const slip = useBetSlip();
  const session = useSession();
  const isAdmin = session.user?.isAdmin === true;
  const teasing = slip.mode === 'teaser';

  const final = game.status === 'final';
  const started = game.status === 'in_progress' || final;
  const homeScore = game.home.score ?? 0;
  const awayScore = game.away.score ?? 0;
  const countdown = formatCountdown(game.lockAt - now);
  const stale = game.lines?.stale ?? false;
  const noMoneyline = moneylineNotOffered(game.lines);

  return (
    <article className="game-card">
      <header className="game-head">
        <span className="game-time">{formatTime(game.kickoffAt)}</span>
        {game.neutralSite && <span className="chip chip-quiet">Neutral</span>}
        <span className="game-status">
          {gameClockLabel(
            game.league,
            game.status,
            game.statusDetail,
            game.period,
            game.displayClock,
          )}
        </span>
        {game.bettable && countdown !== null && (
          <span className="game-countdown">locks in {countdown}</span>
        )}
        {!game.bettable && game.status === 'scheduled' && (
          <span className="chip chip-quiet">Locked</span>
        )}
        {isAdmin && <AdminRefreshButton gameId={game.id} />}
        {/* F1: ONLY a final short of regulation waits for an admin (PLAN.md §24.11). */}
        {cardOffersVoid(isAdmin, game.league, game.status, game.period) && (
          <AdminVoidGame gameId={game.id} label={`${game.away.abbr} @ ${game.home.abbr}`} />
        )}
      </header>

      <div className="game-teams">
        <TeamRow team={game.away} isWinner={final && awayScore > homeScore} showScore={started} />
        <TeamRow team={game.home} isWinner={final && homeScore > awayScore} showScore={started} />
      </div>

      {game.lines === null ? (
        <p className="game-noline">Line not posted yet.</p>
      ) : (
        <>
          {stale && <p className="game-noline">Line is stale — not accepting bets right now.</p>}
          <div className="market-grid" role="group" aria-label="Markets">
            {/* "Run line" over an MLB spread (PLAN.md §23.12). */}
            <span className="market-head">{MARKET_HEAD_LABEL[game.league].spread}</span>
            <span className="market-head">{MARKET_HEAD_LABEL[game.league].total}</span>
            <span className="market-head">{MARKET_HEAD_LABEL[game.league].moneyline}</span>
            {MARKET_CELLS.map((cell) => {
              const quote = quoteFor(game.lines, cell.market, cell.side);
              const lineTenths = quote?.lineTenths ?? null;
              const label = pickLabel(
                cell.market,
                cell.side,
                lineTenths,
                game.home.abbr,
                game.away.abbr,
              );
              // NO leg object when the cell is not tappable. The old code built
              // one eagerly with `americanPrice: cell.price ?? 0` — a price of
              // ZERO, which is not a legal American price at all — for all six
              // cells of every card on the board.
              //
              // A teaser MOVES A LINE, so a moneyline has nothing to move: the
              // cell is greyed out while the slip is in teaser mode rather than
              // accepting a tap the server would then refuse. Teasers are also
              // football only, so EVERY cell of an MLB card greys out the same
              // way (PLAN.md §23.8) — `isTeasableLeague`, shared with the server.
              const unteasableHint = teasing ? unteasableReason(game.league, cell.market) : null;
              const unteasable = unteasableHint !== null;
              const notOffered = noMoneyline && cell.market === 'moneyline';
              const disabled = !game.bettable || stale || quote === null || unteasable;
              // "Not offered" is the more useful reason when both apply: there
              // is no moneyline to tease in the first place.
              const hint = notOffered ? NO_ML_HINT : (unteasableHint ?? undefined);
              // The spread cell shows the BOOK line, so it is lit only while
              // the slip's pick is on that line. A pick moved to an alternate
              // rung (§5.2e) is lit in the panel below instead.
              const held = slip.legs.find(
                (l) => l.gameId === game.id && l.market === cell.market && l.side === cell.side,
              );
              // ONLY a rung of the ladder this card is showing counts: a pick
              // whose line differs because the board moved under the slip is
              // a stale ordinary pick and keeps the old behaviour (lit; a tap
              // takes it off). Never in a teaser, which holds no such rung —
              // and only while the panel is on the card to light the rung:
              // on a locked or stale card the cell is the one place left to
              // show that the pick is in the slip.
              const onAltRung =
                held !== undefined &&
                cell.market === 'spread' &&
                !teasing &&
                game.bettable &&
                !stale &&
                isAltRungOf(held, lineTenths);
              return (
                <MarketButton
                  key={`${cell.market}:${cell.side}`}
                  gameId={game.id}
                  market={cell.market}
                  side={cell.side}
                  lineTenths={lineTenths}
                  price={quote?.americanPrice ?? null}
                  disabled={disabled}
                  selected={held !== undefined && !onAltRung}
                  ariaLabel={label}
                  {...(hint === undefined ? {} : { disabledReason: hint })}
                  {...(notOffered ? { unavailableText: NO_ML_TEXT } : {})}
                  onToggle={() => {
                    if (quote === null) return;
                    // A spread with a ladder carries the book's numbers so the
                    // slip can offer its alternate lines (PLAN.md §5.2e).
                    const altBook = altBookFor(game.league, game.lines, cell.market, cell.side);
                    const leg = {
                      ...(altBook === null ? {} : { altBook }),
                      gameId: game.id,
                      league: game.league,
                      market: cell.market,
                      side: cell.side,
                      lineTenths: cell.market === 'moneyline' ? null : quote.lineTenths,
                      americanPrice: quote.americanPrice,
                      label,
                      kickoffAt: game.kickoffAt,
                      homeAbbr: game.home.abbr,
                      awayAbbr: game.away.abbr,
                    };
                    // A tap on the book line while the pick sits on an
                    // alternate rung moves it back here; it does not drop it.
                    // The BOARD's leg is sent, so the pick lands on the price
                    // this cell shows.
                    if (onAltRung && quote.lineTenths !== null) {
                      slip.pickAltLine(leg, quote.lineTenths);
                      return;
                    }
                    slip.toggleLeg(leg);
                  }}
                />
              );
            })}
          </div>
          {/* Every alternate spread, a column per team (PLAN.md §5.2e). Only
              on a card that is taking bets; the panel hides itself for a
              league or a line with no ladder. */}
          {game.bettable && !stale && <AltSpreadPanel game={game} />}
        </>
      )}
    </article>
  );
}
