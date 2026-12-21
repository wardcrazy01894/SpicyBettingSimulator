# Alternate spreads — the pricing model and its sources

PLAN.md §5.2e is the specification; this is the sourcing behind
`ALT_SPREAD_MODEL` in `src/shared/alt-lines.ts`, the way `docs/teaser-odds.md`
is for the teaser card. Every number in the tables is the output of
`node scripts/alt-spread-model.mjs`; nothing here was computed by hand.

## 1. Why the prices are synthetic

A sportsbook lists each alternate line with its own price. It is not a fixed
offset: in football a half point across 3 or 7 costs several times what a half
point across 5 does. We cannot read those listings for free:

- **ESPN's scoreboard** — the feed the app ingests — carries the main
  DraftKings spread, total and moneyline and nothing else.
- **The Odds API** has an alternate-spreads market, but (from its documentation
  as recalled when this was written, 2026-11-29 — not re-checked) serves it per
  event, at about a credit per game per fetch. The free tier is 500 credits a
  month and the secondary sweep already spends them (PLAN.md §21.5).

So the ladder is derived from the one real number we have: the book's main
spread and its two prices. That costs nothing to run — no API call, no D1
write, no cron.

## 2. The model

The final home margin `m` is a whole number of points with weight

    w(m) = exp(−(m − μ)² / 2σ²) × K(|m|)

- **μ** is the book's spread read as an expected home margin (home −3.5 → +3.5).
- **σ** is the standard deviation of the final margin about the closing spread.
- **K** is a per-margin multiplier that restores the football key numbers.

For a pick at an alternate line, sum the weights where it covers (W) and where
it loses (L); a push is in neither. Then:

1. **Calibrate.** Scale the model's odds `W/L` at the alternate line by the
   book's fair odds at its own line over the model's odds at that line. The
   ladder then passes exactly through the book's number, whatever the model
   thinks of it.
2. **Add the hold.** Multiply the fair probability by the main market's
   overround — the two implied probabilities summed, never under 1. Both sides
   of every rung carry the hold the main line does.
3. **Round against the bettor.** A favourite's price magnitude rounds up, an
   underdog's down.

The rung at the book's own line is the book's own price, untouched.

**The pick'em rung is the book's moneyline, not the model's.** A side at line 0
wins exactly when it wins the game, so it pays the book's moneyline price for
that side. In basketball a game cannot end level, so −0.5 and +0.5 are that
same bet and pay it too; in football only line 0 does. The moneyline then
bounds the model on either side, which keeps the ladder in order: a rung with
points in hand never costs less than the moneyline, a rung laying points never
costs more. With no moneyline posted, or one that contradicts the book's own
spread price, the ladder is the model's alone.

## 3. The inputs, and how good each one is

### σ

| League                   | σ (points) | Source                                                               |
| ------------------------ | ---------- | -------------------------------------------------------------------- |
| NFL                      | 13.5       | Stern (1991) 13.86; a 1978–2012 replication 13.45. Well established. |
| College football         | 15.8       | One blog figure, sample period not stated.                           |
| NBA                      | 13.5       | Measured on this app's own data, 2026-12-21 (below). Was 12.         |
| Men's college basketball | 12         | Measured on this app's own data, 2026-12-21 (below). Was 10.         |

Only the NFL value has a citable source. College football's is commonly quoted
and plausible, and the cap on how far a line may move (§5) is what keeps an
error in it small.

**Basketball was re-measured (2026-12-21, issue #129).** The first values, 12
and 10, were single blog and forum figures, and a player reported that the
basketball ladder moved too much per point. Two independent readings of the
live database's DraftKings rows agreed that it did:

| League | Residual SD of final margin about the stored spread | σ implied by DraftKings' moneyline, hold removed (median, spreads 2–12) |
| ------ | --------------------------------------------------- | ----------------------------------------------------------------------- |
| NBA    | 13.62 (286 finals)                                  | 13.60 (220 games)                                                       |
| NCAAB  | 11.96 (1,784 finals)                                | 12.13 (946 games)                                                       |

The second column is the useful one: the −0.5 rung is nearly a moneyline, and
the book prints its moneyline beside the spread. Medians over the 108 college
games that closed at 4.5: at σ = 10 the favourite's −0.5 rung was −228 where
DraftKings' moneyline was −198, and the underdog's +0.5 rung was +183 against
the book's +164 — too dear for the favourite and too generous to the underdog.
At σ = 12 the same rungs are −200 and +162. For the 35 NBA games at 4.5 they
went from −204 / +165 to −190 / +154, against the book's −190 / +159. Across
the main spreads that put ±0.5 inside the 5-point cap (1.5 to 5.5), every basketball rung is now within about a point
of implied probability of the book's moneyline, and the most an underdog rung
pays above it is a cent (+102 against +101 at an NBA 1.5, +103 against +102
at a college 1.5).

The moneyline column removes the book's hold first (each side's implied
probability over the two summed) and reads σ as spread / Φ⁻¹(p). These are six
weeks of one season — the standard error on the NBA figure is roughly 0.6 — and
the stored line is the last one ingested before tip, not a guaranteed close.

Football was left alone. The same two readings give NFL 12.08 (225 finals) and
11.23, college football 14.87 (740 finals) and 13.79: a partial season each,
and the NFL value has a published source.

### K — NFL (fitted)

The frequency of each absolute final margin, 1999–2025, 7,276 games
([DeucesCracked](https://www.deucescracked.com/blog/nfl-margin-of-victory-data-1999-2025)):

| margin | 0    | 1    | 2    | 3     | 4    | 5    | 6    | 7    | 8    | 9    | 10   |
| ------ | ---- | ---- | ---- | ----- | ---- | ---- | ---- | ---- | ---- | ---- | ---- |
| %      | 0.21 | 4.16 | 4.05 | 15.12 | 4.88 | 3.57 | 5.99 | 9.03 | 3.72 | 1.61 | 5.51 |

| margin | 11   | 12   | 13   | 14   | 15   | 16   | 17   | 18   | 19   | 20   | 21   |
| ------ | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- |
| %      | 2.35 | 1.65 | 2.76 | 4.88 | 1.50 | 2.12 | 3.57 | 2.32 | 1.18 | 2.14 | 2.65 |

Other published partial tables agree on the shape (3 at 14.4–15.3%, 7 at
9.0–9.9%). The table spans the 2015 extra-point change; a full table for 2015
onward was not found in text form.

`K` is fitted by iterating `K ← K × observed / modelled` until the model's
margin frequencies, averaged over a mix of closing spreads, reproduce that
table. The fitted values: `K(3) = 3.10`, `K(7) = 2.01`, `K(14) = 1.49`,
`K(10) = 1.37`, `K(6) = 1.30`, against `K(2) = 0.82`, `K(5) = 0.76`,
`K(9) = 0.38`. Margins past 21 keep `K = 1`.

**The spread mix is assumed**, not measured: a round-number sketch in which
most games close between 1 and 7. The script also fits against a flat mix and
prints both: every value rises, by 8% to 24%, and the local shape barely moves
(`K(3) / K(2)` is 3.774 under the assumed mix and 3.765 under the flat one).

**A check the fit did not use.** The same source reports that a 3-point spread
pushes 9.0% of the time and a 7-point spread 6.5%. The model gives 8.66% and
5.67%.

### K — college football (assumed)

No margin table for FBS was found. College football uses the NFL's `K` at half
strength, `K = 1 + (K_nfl − 1) / 2`: the same scoring makes the same numbers
matter, and wider talent gaps make them matter less. This is an assumption.

### K — basketball

No published margin table was found for the NBA or men's college basketball,
and basketball has no strong key numbers. `K = 1` everywhere except `K(0) = 0`:
a game cannot end level, so −0.5, pick'em and +0.5 price identically.

## 4. What the ladder looks like

Main line −110 each way; home side shown.

**NFL, home −3.5**

| line  | −8.5 | −7.5 | −6.5 | −5.5 | −4.5 | −3.5 | −3   | −2.5 | −1.5 | −0.5 | +1.5 |
| ----- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- |
| price | +186 | +167 | +130 | +112 | +102 | −110 | −133 | −159 | −176 | −195 | −218 |

**NFL, home −7**

| line  | −12  | −10.5 | −9.5 | −8.5 | −7.5 | −7   | −6.5 | −5.5 | −4.5 | −3.5 | −2.5 | −2   |
| ----- | ---- | ----- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- |
| price | +156 | +139  | +117 | +112 | +101 | −110 | −126 | −147 | −161 | −182 | −267 | −287 |

**College football, home −7**

| line  | −12  | −10.5 | −9.5 | −8.5 | −7.5 | −7   | −6.5 | −5.5 | −4.5 | −3.5 | −2.5 | −2   |
| ----- | ---- | ----- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- |
| price | +150 | +131  | +116 | +107 | −103 | −110 | −120 | −135 | −148 | −165 | −205 | −219 |

**NBA, home −4.5** and **men's college basketball, home −4.5**

| line  | −9.5 | −8.5 | −7.5 | −6.5 | −5.5 | −4.5 | −3.5 | −2.5 | −1.5 | −0.5 | +0.5 |
| ----- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- |
| NBA   | +170 | +150 | +132 | +117 | +103 | −110 | −126 | −143 | −163 | −187 | −187 |
| NCAAB | +185 | +160 | +139 | +121 | +104 | −110 | −128 | −148 | −172 | −200 | −200 |

**Against a real book.** No sourced quote for a specific alternate line was
found. The one published rule of thumb is that a half point off 3 costs about
25 cents and an ordinary half point about 10. The NFL −3 ladder agrees on the
first (−3 → −2.5 is −110 → −133); ordinary half points here come out at 5 to 10
cents (−5.5 → −5 is +112 → +107 above).

## 5. The limits

- **5 points either side** of the book's line (`ALT_SPREAD_MAX_SHIFT_TENTHS`),
  in half-point steps. This is the owner's limit (2026-11-29) and is also what
  bounds the model's error: close to the anchor the price is mostly the book's.
- **Not MLB.** A run line is ±1.5 by convention and its alternates are a
  different product.
- **Not in a teaser.** A teaser moves the book's line and pays off the card.
- **No totals.** An alternate total needs its own distribution; not built.
- **The ladder is anchored to the spread, and pinned to the moneyline at
  pick'em** (§2, since 2026-12-21). Between those two real numbers and beyond
  them the price is the model's. Two bets — a moneyline on one side and an
  alternate rung on the other — can still be combined across the model's
  error; the app never lets one bet hold both (one side pick per game), and
  the first review's search of every home rung against every away rung of the
  spread-only ladder found no pair that locks in a profit. A moneyline far too
  cheap for its spread (a 14-point favourite at −140) passes the contradiction
  check and pulls the rungs laying points down to its own price; each such
  rung is a harder bet than the moneyline at the same price, so it gives
  nothing the moneyline cell is not already giving. On every DraftKings row
  in the live database (2026-12-21) the moneyline was usable, every ladder
  stayed in order, and no home-rung/away-rung pair locked in a profit.
- **It is a model.** A book would price some rungs differently, and a rung we
  price too generously is one a sharp player can lean on. It is play money; the
  5-point cap, the book's own hold on every rung and rounding against the
  bettor are the guard.

## 6. Regenerating

    node scripts/alt-spread-model.mjs          # the fit and sample ladders
    node scripts/alt-spread-model.mjs --json   # the ALT_SPREAD_MODEL tables

Paste the `--json` output over the body of `ALT_SPREAD_MODEL`.
`tests/unit/alt-lines.spec.ts` re-derives every `gauss` table from its σ and
pins ladder prices against the script's independent float implementation.
