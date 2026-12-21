/**
 * The game card's ALTERNATE SPREAD section (PLAN.md §5.2e): a collapsed
 * "Alt spreads" toggle that opens two columns, one per team, with a tappable
 * line + price for every rung of the ladder — the way a sportsbook lists them.
 *
 * Each row is ONE number seen from both sides (away +4.5 beside home −4.5), so
 * the two columns read across. A tap adds that pick to the slip at that line,
 * moves a pick already there, or takes it back off; the slip's own dropdown
 * stays in step, because both write the same leg.
 *
 * The prices are `altSpreadLadder`'s — the function the server charges with —
 * and, like every price on the board, they are a display: the server re-prices
 * the rung at placement (CLAUDE.md rule 8).
 */
import { useState } from 'react';
import type { ReactElement } from 'react';

import { altSpreadLadder } from '../../shared/alt-lines.js';
import type { AltSpreadRung } from '../../shared/alt-lines.js';
import { formatAmerican } from '../../shared/odds.js';
import { formatLineTenths } from '../../shared/validate.js';
import { pickLabel } from '../lib/labels.js';
import { altBookFor } from '../lib/lines.js';
import { useBetSlip } from '../state/bet-slip.js';
import type { SlipLeg } from '../state/slip-reducer.js';
import type { GameCard } from '../../shared/api-types.js';

type SpreadSide = 'home' | 'away';

/** Shown on every rung while the slip is building a teaser. */
const UNTEASABLE = 'alternate lines cannot be teased';

/** The slip leg for `side` at the BOOK line, or null when there is no ladder. */
function bookLeg(game: GameCard, side: SpreadSide): SlipLeg | null {
  const altBook = altBookFor(game.league, game.lines, 'spread', side);
  if (altBook === null) return null;
  return {
    altBook,
    gameId: game.id,
    league: game.league,
    market: 'spread',
    side,
    lineTenths: altBook.lineTenths,
    americanPrice: altBook.americanPrice,
    label: pickLabel('spread', side, altBook.lineTenths, game.home.abbr, game.away.abbr),
    kickoffAt: game.kickoffAt,
    homeAbbr: game.home.abbr,
    awayAbbr: game.away.abbr,
  };
}

export function AltSpreadPanel(props: { readonly game: GameCard }): ReactElement {
  const { game } = props;
  const slip = useBetSlip();
  const spread = game.lines?.spread ?? null;
  const awayLeg = bookLeg(game, 'away');
  const homeLeg = bookLeg(game, 'home');
  // The rung to light for a side: the slip's line for that pick — but only
  // while the pick is anchored to the book line THIS card shows. A pick left
  // over from an older book line is not a rung of this ladder; the main
  // spread cell stays lit for it instead, and a tap here re-prices it.
  const picked = (side: SpreadSide, book: SlipLeg | null): number | null => {
    const held = slip.legs.find(
      (l) => l.gameId === game.id && l.market === 'spread' && l.side === side,
    );
    if (held === undefined || book === null) return null;
    return held.altBook?.lineTenths === book.lineTenths ? held.lineTenths : null;
  };
  const pickedAway = picked('away', awayLeg);
  const pickedHome = picked('home', homeLeg);
  // Open whenever the slip holds an alternate line here — so a reload (the slip
  // is rehydrated after the first render) or an edit does not hide the pick
  // behind a closed section — until the user says otherwise with the toggle.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const holdsAlt =
    (pickedAway !== null && pickedAway !== awayLeg?.lineTenths) ||
    (pickedHome !== null && pickedHome !== homeLeg?.lineTenths);
  const open = toggled ?? holdsAlt;

  if (spread === null || awayLeg === null || homeLeg === null) return <></>;
  // The same moneyline the legs carry in `altBook`: a pick'em rung pays it.
  const moneyline = game.lines?.moneyline ?? null;
  const homeRungs = altSpreadLadder(game.league, spread, 'home', moneyline?.homePrice ?? null);
  const awayByLine = new Map(
    altSpreadLadder(game.league, spread, 'away', moneyline?.awayPrice ?? null).map((rung) => [
      rung.lineTenths,
      rung,
    ]),
  );
  if (homeRungs.length <= 1) return <></>;

  const teasing = slip.mode === 'teaser';
  const panelId = `alt-spread-${game.id}`;

  const rungButton = (
    side: SpreadSide,
    leg: SlipLeg,
    rung: AltSpreadRung | undefined,
    selectedLine: number | null,
  ): ReactElement => {
    if (rung === undefined) return <span className="alt-btn alt-btn-empty" />;
    const abbr = side === 'home' ? game.home.abbr : game.away.abbr;
    const line = formatLineTenths(rung.lineTenths, true);
    const price = formatAmerican(rung.americanPrice);
    const name = `${abbr} ${line} at ${price}`;
    return (
      <button
        type="button"
        className="alt-btn"
        aria-pressed={selectedLine === rung.lineTenths}
        aria-label={teasing ? `${name} — ${UNTEASABLE}` : name}
        {...(teasing ? { title: UNTEASABLE } : {})}
        disabled={teasing}
        onClick={() => {
          slip.pickAltLine(leg, rung.lineTenths);
        }}
      >
        <span className="market-line">{line}</span>
        <span className="market-price">{price}</span>
      </button>
    );
  };

  return (
    <div className="alt-spread">
      <button
        type="button"
        className="btn btn-quiet alt-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setToggled(!open);
        }}
      >
        Alt spreads {open ? '▴' : '▾'}
      </button>
      {open && (
        <div className="alt-grid" id={panelId} role="group" aria-label="Alternate spreads">
          <span className="market-head">{game.away.abbr}</span>
          <span className="market-head">{game.home.abbr}</span>
          {homeRungs.map((homeRung) => (
            // One number from both sides: away +4.5 beside home −4.5.
            <div className="alt-row" key={homeRung.lineTenths}>
              {rungButton('away', awayLeg, awayByLine.get(-homeRung.lineTenths), pickedAway)}
              {rungButton('home', homeLeg, homeRung, pickedHome)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
