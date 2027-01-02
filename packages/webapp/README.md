# Open StarTer Village Web App

Open StarTer Village Web App is the online version of the Open StarTer Village
board game. It supports 2-4 players, approximately 60 minutes per session, and
Traditional Chinese / English content.

Rulebook: [Rulebook of Open StarTer Village](https://drive.google.com/file/d/1gBGKhavLdDQ-J1elxQNN6E7Sdz0ZBTeO/view?usp=drive_link)

## Runtime

- Next.js client: `http://localhost:3000`
- Game server: `http://localhost:3001`
- Node.js: `>=24`
- Package manager: repository pnpm `11.15.1`

## Commands

Run these from the repository root:

```bash
pnpm webapp dev        # Start the Next.js client and game server
pnpm webapp build      # Build Next.js and compile the game server
pnpm webapp start      # Start the built app and game server
pnpm webapp test       # Run Jest tests
pnpm webapp lint       # Run ESLint
```

Run all pnpm workspaces from the repository root:

```bash
pnpm all:dev
pnpm all:build
pnpm all:lint
```

The aggregate development command runs the homepage on port `3100` so it does
not conflict with the webapp on ports `3000` and `3001`.

Run a single Jest test file from this package:

```bash
pnpm webapp test --testPathPattern=game.test
```

## Deployment

The web app has two runtime processes:

1. **Next.js client** - the browser UI and Next.js app.
2. **Game server** - a long-running Node.js boardgame.io server with
   Socket.IO/WebSocket transport.

Do not deploy the game server as a serverless function that cannot hold
Socket.IO/WebSocket connections.

### Deploy to Fly.io

Fly.io is the alpha deployment target for online multiplayer because it can run
the Next.js client and long-lived boardgame.io SocketIO server in one Node
container close to Taiwan players.

Rejected alternatives:

- Vercel: good fit for the Next.js client, poor fit for the long-lived in-memory
  SocketIO game server.
- Render: workable, but the free/low-cost sleep behavior is a bad fit for live
  matches.
- Railway: workable, but Fly.io gives more explicit region and VM control for
  this alpha.

### Per-PR Staging

Maintainers can add the `staging` label to a pull request to deploy it to a
throwaway `osv-pr-<number>` Fly app in a separate staging org, with `/dev`
enabled. See [docs/pr-staging.md](docs/pr-staging.md) for usage, the required
`FLY_STAGING_API_TOKEN` secret and `FLY_STAGING_ORG` variable, and the
`pull_request_target` security model.

### Deploy Your Own Village

Prerequisites:

- A Fly.io account.
- The `flyctl` CLI.
- Node.js 24+ and the repository pnpm 11.15.1 for local verification.

Create an app from the repository root:

```bash
cp fly.toml.example fly.toml
# Edit fly.toml and replace your-village-app with your Fly app name.
fly launch --copy-config
```

The included `fly.toml` is the Open StarTer Village alpha deployment config and
is safe to publish because it contains app routing, region, and build-time
public URLs only. It does not contain Fly API tokens, CORS secrets, webhooks, or
private credentials. For your own deployment, start from `fly.toml.example` and
replace the app name and public URLs.

Both Fly configs use one Fly app and one container. The Next.js client listens
on port `3000`, and the boardgame.io server listens on port `3001`.

Required configuration:

- `NEXT_PUBLIC_GAME_SERVER_URL`: public URL for the game server. This is inlined
  by Next.js at build time, so set it as a Docker build argument before
  `next build`; changing a runtime env var later will not update the browser
  bundle.
- `NEXT_PUBLIC_GOOGLE_TAG_MANAGER_ID`: optional public GTM container ID. It is
  also inlined at build time. Production uses `GTM-N324PT4J`; omit it from local
  and preview builds so they do not send analytics data.
- `GAME_SERVER_ORIGINS`: comma-separated allowed browser origins for the game
  server CORS policy. Set this as a Fly secret.

Example:

```bash
fly secrets set GAME_SERVER_ORIGINS=https://open-star-ter-village.fly.dev
fly deploy --build-arg NEXT_PUBLIC_GAME_SERVER_URL=https://open-star-ter-village.fly.dev:3001
```

### Google Analytics

The homepage and webapp share one GTM container and GA4 web stream. GA4 Admin
must configure `openstartervillage.ocf.tw` and
`open-star-ter-village.fly.dev` for cross-domain measurement.

The webapp emits business events through `dataLayer`:

- `game_intent` when `/lobby` is reached.
- `project_catalog_interest` when the header or game-over catalog link is
  selected. Its `link_placement` is `header` or `game_over`.
- `link_click` for every anchor activation. It records a `link_id`, a
  privacy-safe destination without query parameters, placement, locale, and
  viewport bucket. Only links carrying `data-analytics-id` (or an `id`) get
  their own stable `link_id`; untagged ones fall back to `internal:untagged` or
  `external:<hostname>` so GA4 does not collapse the whole high-cardinality
  dimension into `(other)` and take the tagged ids with it. Add
  `data-analytics-id` and `data-analytics-placement` to any link worth reporting
  on its own; the full path of an untagged link is still in `link_url`. This
  supports link-popularity reports only (by `link_id` for tagged links, by
  `link_url` otherwise); it does not collect pointer coordinates or produce a
  visual heatmap.

The first two events are GA4 key events. GTM must publish GA4 event tags for them, while
the homepage promotion flow uses the recommended `view_promotion` and
`select_promotion` events.

For a custom domain, add the certificate in Fly and include that origin in
`GAME_SERVER_ORIGINS`:

```bash
fly certs add village.example.org
fly secrets set GAME_SERVER_ORIGINS=https://village.example.org
fly deploy --build-arg NEXT_PUBLIC_GAME_SERVER_URL=https://village.example.org:3001
```

The alpha runs on `shared-cpu-1x` with 256 MB memory and keeps one machine warm.
Expect roughly USD $2-5/month depending on region, transfer, and Fly pricing
changes.

Match persistence (#445, Phase 1) is off unless `DATABASE_URL` is set; see
[Match persistence](#match-persistence). With it off, restarts lose active
matches.

Run the [`webapp-deploy-smoke-test` agent skill](skills/webapp-deploy-smoke-test/SKILL.md)
after every deploy.

### UptimeRobot Monitoring

Fork maintainers can mirror the alpha uptime checks with a free UptimeRobot
account. Use the free 5-minute monitoring interval and create three HTTP(s)
monitors:

1. **Frontend**
   - Monitor Type: `HTTP(s)`
   - Friendly Name: `<app> frontend`
   - URL to monitor: `https://<app>/`
   - Monitoring Interval: `5 minutes`
   - HTTP Method: `GET`
2. **Game server health**
   - Monitor Type: `HTTP(s)`
   - Friendly Name: `<app> game server health`
   - URL to monitor: `https://<app>:3001/health`
   - Monitoring Interval: `5 minutes`
   - HTTP Method: `GET`
3. **Game server lobby REST**
   - Monitor Type: `HTTP(s)`
   - Friendly Name: `<app> game server lobby REST`
   - URL to monitor: `https://<app>:3001/games/OpenStarTerVillage`
   - Monitoring Interval: `5 minutes`
   - HTTP Method: `GET`

To send alerts to Discord, use the same ops channel webhook that receives
deployment notifications. In UptimeRobot, add an alert contact using the
Discord webhook URL, then attach that contact to every monitor. Keep the webhook
URL private; do not commit it to this repository or store it in `fly.toml`.

### Sentry Error Monitoring

The web app can report runtime errors from both the Next.js process and the
boardgame.io game server. Sentry is optional: if `SENTRY_DSN` is not set, the
SDKs do not initialize.

For the Fly.io alpha, create the Fly Sentry extension:

```bash
flyctl ext sentry create --app open-star-ter-village
```

This creates a Sentry project and sets `SENTRY_DSN` as a Fly secret. To include
browser-side Sentry initialization in production bundles, also add the DSN as a
GitHub Actions secret named `SENTRY_DSN`. The DSN is intentionally inlined into
the browser bundle at build time so the Next.js client can report errors; Sentry
DSNs identify the project but are not authentication secrets.

For release tracking and source-map upload during GitHub Actions deploys, add
these GitHub Actions secrets:

- `SENTRY_AUTH_TOKEN`
- `SENTRY_ORG`
- `SENTRY_PROJECT`

The deploy workflow uses the Webapp CI commit SHA as `SENTRY_RELEASE` and passes
it to both the Docker build and Fly runtime environment. Source-map upload is
enabled only when all four GitHub Actions secrets are present:
`SENTRY_DSN`, `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, and `SENTRY_PROJECT`. Without
the full set, runtime error reporting still works when `SENTRY_DSN` is present,
but the build skips Sentry source-map upload.

Performance tracing is intentionally deferred for the Fly.io alpha. Do not set
`tracesSampleRate` or `tracesSampler` for the 256 MB shared CPU deployment
without re-running production smoke checks and monitoring port `3001` health.
The boardgame.io server uses explicit Sentry error capture only, with default
Node auto-instrumentation disabled to avoid OpenTelemetry overhead on the game
server.

To route errors to Discord:

1. Open the Sentry project:

   ```bash
   flyctl apps errors
   ```

2. In Sentry, go to **Settings** → **Integrations** → **Discord** and connect
   the Discord server.
3. Create a project issue alert rule for `open-star-ter-village`.
4. Trigger notifications only for:
   - newly created issues
   - regressions, where a resolved issue becomes unresolved again
5. Add a Discord notification action and route it to the `#errors` channel.

Do not send every event to Discord; use Sentry issue-level notifications to
avoid alert noise.

## Online Multiplayer Configuration

The web app uses a two-process architecture for online multiplayer:

- **Next.js client:** runs on port `3000` locally.
- **Game server:** runs on port `3001` locally using boardgame.io and Socket.IO.

Important implementation decisions archived in
[Online Multiplayer Support RFC (#430)](https://github.com/ocftw/open-star-ter-village/issues/430):

- Use `3001` for the game server port.
- Set `NEXT_PUBLIC_GAME_SERVER_URL=http://localhost:3001` for local development.
- Use `GAME_SERVER_ORIGINS` on the game server to configure allowed client
  origins in production.
- Import `LobbyClient` from `boardgame.io/client` for boardgame.io `0.50.2`.
- Do not pass `numPlayers` to `Client()`; the server enforces player count per
  match.
- Keep `StoreProvider` in `layout.tsx`, not `page.tsx`, so all routes share the
  Redux store.
- Lobby and game room pages are client components, so direct `localStorage`
  access is acceptable there.

## Development Game Harness

The non-production `/dev` route renders the same game view used by active
multiplayer rooms, with a collapsed developer-controls widget layered over it.
The route returns 404 in production builds unless the image is built with
`ENABLE_DEV_ROUTE=true`, which only per-PR staging sets.

Supported query parameters:

- `user=player1|player2|player3|observer` selects the initial perspective and
  defaults to `player1`.
- `mode=offline|online` selects Local or SocketIO transport and defaults to
  `offline`.
- `seed=<value>` fixes boardgame.io randomness in Offline mode.
- `demo=four-freedoms` forces the existing four-freedoms demo setup in Offline
  mode.

The widget updates `user` and `mode` in the URL without reloading. Changing
perspective preserves the active match; changing transport or reloading starts
a fresh three-player match. Online mode creates an unlisted development match
and does not join the public lobby. Reloading or toggling transport leaves the
previous auto-created Online match in the in-memory game server until restart.

## Architecture

The web app has two runtime processes:

1. **Next.js client** (`packages/webapp`, port `3000` locally) - React 18,
   MUI 5, Redux Toolkit, and boardgame.io React client.
2. **Game server** (`packages/webapp/src/server.ts`, port `3001` locally) -
   boardgame.io server with Socket.IO transport, compiled to
   `packages/webapp/dist/` by `tsconfig.server.json`.

Both processes are started by `pnpm webapp dev`.

### Game State

The web app has two state systems:

- **boardgame.io `GameState`** (`src/game/store/store.ts`) is the authoritative,
  server-synchronized game state for decks, table state, players, and rules.
- **Redux store** (`src/lib/store.ts`, `src/lib/reducers/`) is client-side UI
  state. Selectors live in `src/lib/selector.ts`; hooks live in
  `src/lib/hooks.ts`.

Game moves and mutators operate on boardgame.io state. UI-only concerns belong
in Redux.

## Source Layout

- `src/app/` - Next.js app routes.
- `src/components/` - React UI components.
- `src/components/BoardGame.tsx` - root boardgame.io React client component.
- `src/components/Table/` - shared game board UI.
- `src/components/ActionBoard/` - current-player action controls.
- `src/components/Players/` - player hand and status UI.
- `src/game/` - boardgame.io game definition, moves, state, and card data.
- `src/game/game.ts` - boardgame.io game entrypoint.
- `src/game/moves/` - one file per player action.
- `src/game/store/slice/` - pure state mutators and selectors by domain.
- `src/game/data/card/` - project, job, force, and event card data.
- `src/lib/` - client utilities, Redux store, lobby client, and hooks.
- `src/server.ts` - boardgame.io game server entrypoint.
- `e2e/` - Playwright end-to-end tests.

## Configuration

- `NEXT_PUBLIC_GAME_SERVER_URL` sets the client-visible game server URL.
- `GAME_SERVER_ORIGINS` sets the comma-separated list of allowed client origins
  for the game server in production.
- `PORT` overrides the game server port; it defaults to `3001`.
- `ENABLE_DEV_ROUTE=true` serves `/dev` in a production build (Docker build
  arg, default `false`; set only by per-PR staging).
- `@/*` maps to `packages/webapp/src/*`.
- `MATCH_PERSISTENCE` is `member` or `off`. It defaults to `member` when
  `DATABASE_URL` is set and `off` otherwise; `off` opens no database
  connection.
- `DATABASE_URL` is the shared PostgreSQL connection string for the web app's
  member accounts and the game server's match state. Never commit or print it.
- `MATCH_RESUME_WINDOW_HOURS` (default `24`) is how long an idle member match
  can be restored; older unfinished matches are marked abandoned (rows kept).
- `GAME_SERVER_AUTH_SECRET` signs and verifies member host tokens (HS256). Give
  Next.js and the game server the same secret of at least 32 UTF-8 bytes. The
  game server refuses to start with a shorter configured secret. Without the
  secret, all matches are guest-hosted.

### Match persistence

Phase 1 runs one game server with PostgreSQL as the source of truth for
member-hosted matches (`src/server/persistence/`):

- `MemberPostgresStore` wraps bgio-postgres (`StorageAPI.Async`) and stores
  the `matches` table. Guest-hosted matches write no row and live only in
  memory. Every write is a `_stateID` conditional update: older states are
  rejected, skipped versions are accepted. Migrations are compiled into the
  server and run on start; running them again is a no-op.
- `PersistentMaster` (a `Master` subclass, no library patch) attempts the
  write before broadcasting. A transient failure still publishes the move and
  the next update writes the latest state; a hard `_stateID` reject is never
  published and the moving client gets an authoritative sync. A gameplay move
  waits for its write for at most 300 ms (a sleeping database must not stall
  the table); if a write still pending then is later rejected as stale, every
  client of the match is resynced to the state in PostgreSQL (retried with
  backoff and on the match's next move until it succeeds; seats with open
  sockets stay connected). While that resync waits for a waking database, a
  move of the match is refused at most 300 ms after it arrives (moves queued
  together share that window) instead of queueing behind
  the reload. Updates queued behind a failed write get their
  own attempt; an unchanged failed snapshot waits for the next update. Lobby
  routes (join, leave, update player, play again) always wait for the write.
- Game history is restored after a restart: the boardgame.io `log` is stored
  in `matches.log`, in the same write as `state` (only the latest version is
  written, skipped versions are not back-filled). Rows from before migration
  `0005` start with an empty log and fill in from their next step. Replay and a
  step-by-step history page are not built. The log is sent in syncs through the
  same per-viewer filter as before, so hidden information stays hidden. The
  socket rejects an action holding `\u0000` or an unpaired surrogate (PostgreSQL
  `jsonb` cannot store them), so one such string cannot make a match unsaveable.
- Seat credentials are stored as `sha256:<hex>` in `matches.metadata`
  (`players[*].credentials`, `osvRematch.joins[*].credential`), never in
  plaintext; `<hex>` is the `match_seats.credential_hash` value. The browser
  keeps its plaintext credential, and the server hashes what a client sends
  before comparing, so sending the stored hash is refused. After a restart a
  member's join replay or `recoverSeat` is answered with a newly issued
  credential (the same join request stays valid if that response is lost). The
  game server answers a wrong credential with a fixed message instead of
  echoing it.
  **Rollback note:** migration `0005` converts existing rows in place. An older
  build cannot read hashed credentials (seats would need to be re-joined), and
  rows written by the new build keep hashes after a rollback; the added `log`
  column is harmless to an older build. Deploy the new build first, and do not
  roll back to a build that predates it once matches are running.
- If a member match's final state still fails after the end-game write and
  its retry, `GET /games/:name/:matchID/persistence` returns
  `{ "endGameUnsaved": true }` until a background retry lands; the 遊戲結束
  dialog polls it and shows the warning. It is not part of `G`.
- Finished matches (#419). When a member match ends, the server stores a result
  summary once in `matches.result`:
  `{ version: 1, endedAt, winners, players: [{ playerID, nickname, score, rank }] }`.
  Scores and winners come from the scoreboard (never from `ctx.gameover`, which a
  browser can set), ties share a rank and the next rank is skipped. Retries,
  repeated end events, leaving and renaming never change it.
  - **Grace period:** for `MATCH_RESUME_WINDOW_HOURS` (24 by default) after
    `endedAt` the URL shows the final board, whoever is connected or seated. Later
    writes do not extend it, and a restart counts from the same moment. A row
    without a summary counts from its `updated_at` as read on first load, which is
    then stored with the next write. A stored `result` equal to the same row's
    `state.ctx.gameover` is an old row, not a summary.
  - **Retention:** a result is never deleted. The hourly sweep only removes
    finished, saved matches past the grace period from memory (and disconnects
    their sockets), so it can run up to an hour late.
  - Everyone leaving a finished match no longer marks it abandoned; the cleared
    seats are written first (a failed write answers 503 and keeps retrying), and a
    final state not yet saved stays in memory until it is. A finished room with
    nobody seated is watch-only.
  - A finished game accepts no new join (409), members' or guests', and `sync`
    never opens a match that is not there.
  - `GET /games/:name/:matchID/result` returns `{ endedAt, winners, players }` for a
    finished member match, from memory or the row and regardless of age; 404 for an
    unknown, unfinished or guest-hosted match, 503 when the database cannot be
    read. Only nicknames, scores and ranks are returned. The room page shows it as
    a read-only card once the match is gone.
  - **Rollback note:** an older server rewrites `matches.result` to `{ winners }` on
    every metadata write. Back up `matches.result` before rolling back; rows
    written during the rollback only have the old-row result. Assumes one game
    server writes at a time.
- `/health` reports `persistence`: `on`, `off`, or `degraded` (database
  unreachable or writes failing while play continues from memory).
- SIGTERM finishes queued moves and in-flight and pending writes, then exits;
  `scripts/start-production.sh` forwards signals to both processes. The
  shutdown deadline is 4 s, so if a deploy stops the server while the
  database sleeps (a connect can take up to 30 s), moves not yet written are
  lost; the server logs "Shutdown finished with unsaved match state".
- The Next.js member pool waits at most 3 s for a connection. While the
  database wakes, member pages show their unavailable notice and work again
  on the next request; the connect started meanwhile finishes in the
  background.
- When a signed-in member with a nickname creates a room, the lobby requests a
  five-minute token from `/api/game-token` and sends it in `Authorization: Bearer`.
  The game server verifies it before storing the match. If the browser cannot
  get a token, it can still create a guest-hosted match.

Integration tests against a real database run when `TEST_DATABASE_URL` points
at a disposable PostgreSQL server. Set `E2E_REQUIRE_DB=1` to make Playwright
fail if the database URL is missing. The Playwright member flow also requires
`AUTH_TEST_LOGIN=1` and throwaway `AUTH_SECRET` and `GAME_SERVER_AUTH_SECRET`
values. The host-token secret must be at least 32 UTF-8 bytes.

### Member sign-in

Next.js uses Auth.js on the Node runtime with 30-day PostgreSQL sessions.
Each provider account has its own member record. A signed-in browser cannot add
a second provider: its callback returns to `/sign-in`, which offers to continue
or sign out. First sign-in asks the player
for a nickname and records their contact-list choice with the consent version
and timestamp. The database keeps the provider's contact email in
`users.contact_email` and leaves `users.email`, `name`, and `image` empty.

- `AUTH_SECRET` protects Auth.js. Set a long random secret in Next.js.
- `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET` enable Google sign-in when both
  values are set. Register `/api/auth/callback/google` on your web app's origin.
- `AUTH_GITHUB_ID` and `AUTH_GITHUB_SECRET` enable GitHub sign-in when both
  values are set. Register `/api/auth/callback/github` on your web app's origin.
- `AUTH_URL` sets the canonical web app origin, such as `https://game.example.org`.
  If you omit it behind a trusted proxy, set `AUTH_TRUST_HOST=true` and configure
  the proxy to supply the correct host and protocol.
- `AUTH_TEST_LOGIN=1` enables the test sign-in form and its POST endpoint in
  development. Production builds return 404 at the endpoint regardless of
  the flag. The route creates an Auth.js-compatible database session.
- `CONTACT_OPT_IN_DEFAULT=true` starts the contact-list box checked. The
  shipped default leaves it unchecked.
- `PRIVACY_NOTICE_URL` is an optional public HTTP(S) URL for the onboarding
  privacy notice. If it is unset, onboarding shows “Privacy notice pending”.

### Match history (`/me/matches`)

The member menu's 「對戰紀錄」 lists the member's saved matches from `match_seats`. Migration
`0006_keep_finished_match_seats` changes the `sync_match_seats` trigger so a finished match
keeps the links of members who leave afterwards; leaving mid-game still deletes the link.
Both the last player leaving an unfinished match and the first write of a finished match delete
the links of everyone who left before the end, in the same transaction, so a leave that could
not be saved at the time is still applied. Links deleted or left behind before this release are not repaired; those
matches show as 「未完成」.

Rollout order:

1. The "no join after the game ended" check must already be deployed on every game server
   before this migration runs, or a new player can hit a link left on a finished match.
2. Do not roll back to a build from before that check while the 0006 trigger is installed.
   First add a new migration that restores the 0005 `sync_match_seats` body.
3. Redeploying this feature afterwards needs yet another new migration that installs the 0006
   body again: the recorded `0006` id never runs twice.

### Member seat links

A verified member joining a stored match gets a `match_seats` row. The join
writes the game seat and account link in one transaction. On the game page, a
guest can sign in and link the seat using its existing browser credential.
Guest-hosted matches stay in memory. If a member's join response is lost, the
browser replays the same join request. The server returns the seat credential
only when the link row belongs to that member, records that join request, and
holds the hash of the seat's current credential (`0004`; the credential itself
is never stored there). The replay therefore also works after a game-server
restart. A link made before `0004` is refused with 409; the player can recover
it from the game page with the saved browser credential (seat link).
The game page's "Recover seat" button (also shown once the game has started)
and a retried "Play Again" send the pending request to
`POST /games/:name/:id/recoverSeat`. That route only ever returns the seat the
member's link proves, which can differ from the seat the request asked for (a
rematch seats the next joiner in the host seat after a host decline). It never
takes a new seat, because the lost request may never have committed (a network
error or a 503). With no link it answers 404 `{"code":"NO_JOIN_TO_RECOVER"}`,
the only answer that makes the browser drop the request; a link that does not
match answers 409 `{"code":"MEMBER_SEATED"}`. A game server without the route
(during a deploy) answers a bare 404, which the browser treats as "recovery
unavailable" and keeps the request.
The game page reads host storage status
from the game server and warns when a signed-in player has created a
memory-only room.

#### Moving a seat to another device

A signed-in member can take their seat over from another browser. The lobby
lists their own seats in unfinished, resumable matches (`listOngoingSeats`),
and the game page offers the move. The game server adds three routes, all
`Cache-Control: no-store`, all run through the same serialized queue as seat
joins:

- `GET /games/:name/:id/seats/mine` (member token): `{ playerID, playerName,
  connected, seatVersion }`, or 404 `{"code":"NO_SEAT"}`.
- `POST /games/:name/:id/seats/:playerID/move` (member token): body `{ confirm,
  expectedSeatVersion }`. A different version answers 409 `SEAT_CHANGED`; a seat
  with a live socket and no `confirm: true` answers 409 `SEAT_CONNECTED`. Both
  change nothing. Success returns a new `playerCredentials` and the bumped
  `seatVersion`.
- `POST /games/:name/:id/seats/:playerID/check` (no token): `{ credentials }`
  answers `{ current, seatVersion }`, so a browser can tell that its credential
  was replaced.

The rules:

- Only the member's own link counts: the `match_seats` row must hold the hash
  of the seat's current credential. Guest-hosted rooms, other members' seats,
  vacated seats and links made before migration `0004` (null
  `credential_hash`) answer `NO_SEAT`. No token is 401; members off or an
  unreadable database is 503.
- "Connected" means a socket holds the seat's current credential, not
  `isConnected`: two tabs share one credential, so closing one writes
  `isConnected: false` while the other is still online.
- A move writes the new credential, `seatVersion + 1` (on the player, not in
  `data`, which starting the room overwrites) and the re-pointed link in one
  transaction. It runs behind the serialized queue and then the match's socket
  queue, so `/update`, `/rename`, connection changes and moves cannot write an
  older credential back. Old sockets of the seat are disconnected and a `sync`
  that was already being validated is disconnected before it is registered.
  A waiting room keeps its absent `isConnected`, and a rematch's recorded joins
  follow the new credential.
- Each route is limited per minute: 30 per IP, and for the member routes 10 per
  member. Logs carry outcomes only, never credentials, tokens or member IDs.
- On the browser, a seat found gone is remembered in `localStorage`
  (`seat-moved.<matchID>`, shared by every tab). Nothing takes a seat back on
  its own after that, not even a reload. Opening the match from the lobby list,
  or pressing 回到座位 · Return to seat, clears it.

**Deployment limit.** The store has no cross-process ownership check (see
`MemberPostgresStore`; Phase 2). If an old game-server process writes a match's
older metadata after a move, the `sync_match_seats` trigger deletes the seat
link and the member can no longer find the seat. So exactly one game server may
write at a time. Production runs one machine and `fly.toml` sets no `strategy`,
so deploys and rollbacks are in place and the old process finishes SIGTERM
first. Do not use the `bluegreen` or `canary` strategies, and do not run more
than one game-server machine, until that check exists.

The compiled `0003_match_seats` migration adds `matches_host_user_fk` with
`NOT VALID`. PostgreSQL checks new or changed host IDs. The migration only
validates older rows when every host ID has a matching user. To list legacy
orphans, run this on the game database:

```sql
select match_id, host_user_id from matches m
where not exists (select 1 from users u where u.id = m.host_user_id);
```

Review ownership of each orphan and preserve its snapshot. Once the query
returns no rows, run `alter table matches validate constraint matches_host_user_fk;`.

The game server applies migrations at startup. Next.js also applies them when
it first connects. Both processes use the same transaction-scoped PostgreSQL
advisory lock. With `MATCH_PERSISTENCE=off` or no `DATABASE_URL`, the lobby shows
an availability notice, the Auth.js routes and `/api/game-token` return 503,
and guests can still create and join rooms.

Run `pnpm --filter @open-star-ter-village/webapp export-contacts` with
`DATABASE_URL` set after migrations have run. It writes one CSV column,
`contact_email`, with opted-in addresses to stdout. A cell that starts with
`=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'` so spreadsheets
keep it as text; still import the `contact_email` column as text.

## Coding Constraints

- TypeScript strict mode is enabled; all new code must be strictly typed.
- Use the `@/*` path alias for webapp imports instead of relative paths across
  feature boundaries.
- Game moves should validate preconditions before mutating state.
- Do not use `console.log` in game logic; use structured error handling.
- Use functional React components with hooks.
- Keep pure state mutators in `src/game/store/slice/`.
- Tests currently focus on game core logic; component test coverage is not yet
  broad.

## Assets

If you would like to contribute assets, please create an issue to discuss your
ideas with the team. They may invite you for further discussions. Afterward, you
can create a pull request to upload your contributions.
