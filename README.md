# 🌶️ Spicy Betting Simulator

### ▶ Play it now: **https://spicybetting.wardcrazy01894.workers.dev**

Real lines. Real odds. Fake money. A private sportsbook for a few friends who
want to find out who actually knows football, without anyone's rent riding on
it.

You sign up, get a fake **$1,000**, and bet it on this week's NFL and college
games at the prices the books are posting. Games go final, bets grade
themselves, the money moves, and a leaderboard settles the argument. There is
no top-up button, so bet like it's real: lose the lot and a "Run out of
money?" prompt will refill you $1,000, but the loss stays on the board and a
a badge goes beside your name — 💀 the first time, 🍤 the second, a photo the third.

---

## What's on the board

- **Every NFL game and every FBS college game**, pulled from ESPN's scoreboard
  with DraftKings' prices (or the top book ESPN carries when DK isn't there).
  A slate with a game live or kicking off within three hours refreshes every
  3 minutes (a little slower when several big slates are live at once); one a
  day or two out, hourly; a game that's still days away is re-checked every
  few hours. Finals are graded within a few minutes of ESPN calling them. The board runs through
  the Monday that closes the week: next week's college slate shows up Sunday
  morning, the NFL's on Sunday night after the late games, and both stay up
  through Monday night. When DraftKings is missing a spread, total or moneyline
  on an NFL game or a ranked college game, the board fills it from another book
  via The Odds API and says which book on that market.
- **MLB**, in time for the postseason: today's games only, with DraftKings'
  run line, total and moneyline, all bettable. A game called early by rain
  settles the way DraftKings does: after 5 innings the moneyline stands, the
  run line is void, and a total counts only if it was already decided; before
  5 innings everything is void. A rainout is voided the next morning and your
  stake comes back. MLB legs can't go in a teaser (PLAN.md §23).
- **College basketball and the NBA**, all bettable: every Division I men's game
  (today and the next two days) and every NBA game (today and tomorrow, when the lines are
  already up), with DraftKings' spread, total and moneyline. The college board opens on the
  **Top 25** (a Saturday is ~155 games); the **Show** menu switches to All games, one of the 32
  conferences, or Other. Both boards have a **Day** row — All, Today, Tomorrow and, on the college
  board, the day after by name (e.g. Monday) — that works alongside the Show menu. A final counts overtime on every market, a
  postponed game is voided the next morning, and basketball legs can't go in a teaser (PLAN.md §24).
- **Moneylines, spreads and totals** on each game.
- **Straight bets** on one thing, or **parlays** on 2 to 25 legs (as at
  DraftKings), and the legs can mix Saturday and Sunday. Teasers stop at 10
  legs, where the teaser card ends.
- **Same game parlays**: a game can carry one side pick (spread or moneyline)
  and one total in the same bet, priced leg by leg like any parlay. A spread
  and a moneyline on one team are the same question twice, so that pair is
  the one thing the slip will not build.
- **Teasers** from 3 to 14 points (plus 6.5). Every leg moves your way by that
  much, and you pay for it in the price. Spreads and totals only, since a
  moneyline has no line to move, and football only: MLB and basketball legs can't be teased. A push still reduces the bet instead of
  killing it, at every tier.
- **Tease the middle**: in a teaser you can take both sides of one spread, or
  the over and the under of one total. The two lines move apart, and the bet
  wins when the game lands between them. It pays the normal teaser card.
- **Alternate spreads**: move a football or basketball spread up to 5 points
  either way, in half points, and the price moves with it. Open "Alt spreads"
  on the game card and tap a line, or change it from the dropdown under the
  pick in your slip. These prices are ours, worked out
  from the book's own spread (`docs/alt-spreads.md`), not a book's listings.
  They parlay like any spread, and they can't go in a teaser.
- A **Top 25 / conference filter** on the college tab, because 80 games is a
  lot of games.

## How a Saturday goes

1. **Sign up** with the invite code — or tap the join link the admin copied
   from `/admin`, which fills it in. First account in becomes the admin.
2. **Tap a price** on the board and it lands in your slip. There is one slip
   for every league, so switching tabs never loses a pick.
3. **Pick the shape**: one leg is a straight, more is a parlay, or flip to
   teaser and choose your points. Tap a game's total next to its spread and
   you have a same game parlay. To tease the middle, tap both sides of one
   spread or total: with one pick in the slip that makes it a teaser by
   itself; with more, flip to teaser first.
4. **Stake and place.** The server prices the bet from its own current lines.
   If a line moved while you were thinking, you get a "line changed" nudge, not
   a silent fill.
5. **Change your mind** any time before the first leg locks, one minute before
   kickoff. Edits re-price against the current lines.
6. **Watch it grade.** Settlement runs a few minutes after each refresh. A
   parlay or teaser is marked lost as soon as any one leg loses; its other
   legs keep grading as their games finish, just for the record. Your
   account page has the full ledger, every cent of it, and the leaderboard
   ranks everyone by **net profit**: equity (balance plus whatever is still
   riding) minus what the house has put in. My Bets, the leaderboard and
   every player's page have an **All / NFL / NCAAF / MLB / NCAAB / NBA / Mixed** switch, so "how am
   I doing in just MLB" is one tap: the record, profit and ROI narrow to that
   sport, and so does the bet list under them. A parlay that mixes leagues
   counts under Mixed (and All), so the tabs' profits add up to All's; the
   money is the whole account either way.
   **Tap a name on the leaderboard** to see that player's bets: what's still
   open and how each leg is going, and everything that's settled, with what it
   won or lost. Everyone's history is open to everyone; it's a friend group,
   not a bank.
7. **Bust out, buy back in.** Lose the lot — $0 with nothing open — and a
   "Run out of money?" prompt appears on every page with one button: a $1,000
   refill (an admin can do it for you too). But
   the refill joins what you've bought in, so your net profit still shows the
   $1,000 you lost, and a bust badge sits beside your name on the leaderboard. Get
   back above $1,000 and your account page offers to remove a badge for
   exactly $1,000, after telling you what it will deduct. That pays the
   refill back to the house, so your net profit doesn't move — only your
   balance does — and the bust stays on your player page as history: "1
   bust, 1 bought off", with the dates.

8. **Something look wrong?** "Report a bug" is in the header on every page
   once you're signed in. It files an issue in
   [this repo](https://github.com/wardcrazy01894/SpicyBettingSimulator/issues)
   with your username, the page you were on, the app version, your browser and
   a log of recent errors and requests attached. The form shows you the
   diagnostics it attaches before you send. (The button only appears when the admin has set
   the `GITHUB_TOKEN` secret; it is set on the live site.)

## Under the hood

One Cloudflare Worker (Hono API, cron jobs, static assets), one D1 SQLite
database, one React SPA. It runs entirely on Cloudflare's free tier. Money is
integer cents with the invariants living in the database schema itself, so a
balance can only ever change through the ledger.

If you want the real story: [`PLAN.md`](./PLAN.md) is the architecture of
record, [`CLAUDE.md`](./CLAUDE.md) holds the conventions, and
[`docs/OPERATIONS.md`](./docs/OPERATIONS.md) is the runbook for the live site.

## Run it locally

Needs Node 24+. Everything runs against a local, in-process copy of D1, so
you don't need a Cloudflare account until you deploy your own copy.

```bash
git clone https://github.com/wardcrazy01894/SpicyBettingSimulator.git
cd SpicyBettingSimulator
npm install

npm run db:migrate:local              # apply the schema to the local D1
cp .dev.vars.example .dev.vars        # local secrets + the fixture-server override
npm run dev                           # fixture ESPN server + Worker + Vite
```

(Deploying your own copy also needs `npx wrangler d1 create spicybetting` and
its id in `wrangler.jsonc`; don't commit that change, the committed id is the
live database.)

Open <http://localhost:5173>. Vite proxies `/api` to `wrangler dev` on `:8787`,
and `ESPN_BASE_URL` points at a local fixture server replaying the captured
payloads in `docs/samples/`, so local development never touches the real ESPN
API. Sign up (you'll be admin), then trigger a refresh from the admin page to
seed the board.

## Contributing

Run the whole gate before opening a PR, and get it green:

```bash
npm run typecheck && npm run lint && npm run format:check && npm test && npm run build
```

`npm test` includes `tests/unit/docs.spec.ts`, which fails when `PLAN.md`,
`CLAUDE.md` or this file disagrees with the code on a mechanical fact: a
constant, an error code, a route, a table, the teaser card, the migration list.
Docs ship in the same PR as the behaviour change. Every PR also gets an
adversarial review before merge; the checklist is
`.github/pull_request_template.md`.

### Icons

`public/favicon.svg` is the site icon (a gold "$" coin with a flame) and the
only file you edit. The PNG and ICO copies next to it are generated from it and
committed, so after changing the SVG run `npm run icons`. Keep the SVG free of
`<text>`: the "$" is a stroked path so the rasters don't depend on the fonts of
whichever machine regenerates them.

### Share image

`public/og-image.png` (1200×630) is the picture X, iMessage, Slack and Discord
show when someone posts a link to the app. X shows no card at all for a page
without one, and here a missing file would not even be a 404: the assets
binding answers any unknown path with `index.html`. `tests/unit/social-card.spec.ts`
fails if the image, its tags in `index.html` or `summary_large_image` go
missing.

Its source is `scripts/og-image/index.html`; after a branding change run
`npm run og-image` (a headless Chrome screenshot; `CHROME=` overrides the
binary) and commit the PNG. The card carries the app's own name, coin and
colours only: no league, team or sportsbook marks. The image URLs in
`index.html` are absolute, so they change with the app's address.

## Deploy

Merging to `main` deploys: the workflow applies any pending migrations and then
ships the Worker to https://spicybetting.wardcrazy01894.workers.dev. The
secrets are set once by hand:

```bash
npx wrangler secret put INVITE_CODE
npx wrangler secret put IP_HASH_SALT
npx wrangler secret put GITHUB_TOKEN   # optional: turns on in-app bug reports and ops alerts
```

When something breaks in the background (a refresh killed for CPU, a stuck
bet, ESPN refusing requests) the app opens an `[alert]` GitHub issue labelled
`ops-alert` that @mentions the `ALERT_MENTION_LOGIN` account — deduplicated,
throttled, and closed on its own once the problem has been quiet for 6 hours.
An external uptime monitor polls `/api/health/ingest`, which answers 503 with
its reasons when refresh is stale or a slate is parked.

Everything else, from the schema-change policy to what the logs mean, is in
`docs/OPERATIONS.md`.
