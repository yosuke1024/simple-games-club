# simple-games-club

The server behind **Club House**, the optional layer of
[Simple Games by PixApps](https://github.com/yosuke1024/simple-games).
In self-hosted mode, one deployment is one club: people playing the same puzzles on their own
devices and bringing only the results together. It runs in two shapes from the
same source — a Node process with a SQLite file, or a Cloudflare Worker with a
Durable Object — and the same contract tests prove both.

Nothing about the games runs here. The app and the web version generate every
board on the device; this server holds a club's members, the challenges they
post (a game, a mode, a seed) and each member's result for a challenge — the
figures the result screen showed, and a nickname. There are no accounts,
passwords or e-mail addresses, no notifications, and nothing runs in the
background, with one exception: the managed service's pass refund re-check,
which starts only alongside an incoming request (no schedule, no timer).
Results are compared only within one challenge — the same board, the same
mode — and nothing accumulates across challenges.

In self-hosted mode, whoever creates a club hosts it, pays for it and can delete it. The product
decisions live in the simple-games repository: `docs/PRODUCT_PRINCIPLES.md`
「Club House」 draws the boundary, `docs/architecture/club.md` is the contract
this server implements.

**Status: pre-release.** The client side (`src/club/` in simple-games) is not
shipped yet. This server exists so it can be built against something real.

**Managed hosting implementation preview (2026-10-23):** the Cloudflare deployment
at club.pixapps.ai also hosts multiple owner-created clubs, beside the Public club on the
same origin (`/clubs/<id>`, decision 2026-10-24). Free, self-service Trial allows
one club of five members with no automatic expiration. Basic allows three clubs of
50 active members each, including the owner; future Plus and MAX definitions are
present but unavailable. The matching client and product contract live in
simple-games `docs/architecture/managed-clubs.md`. See [the managed runbook](docs/managed.md)
for configuration, Trial bootstrap, operator-issued Basic upgrades, the conditional
50-member owner ad-removal benefit, access-key recovery and release
gates. Pricing is not part of this repository. A 12-month pass ledger verified
through remote-signaling is being added (docs/managed.md); it is enabled on a
deployment only when its two secrets are set, and no purchase screen has shipped.
This does not deploy or alter the existing public service.

## Deploy

### Railway

A one-click template is planned. Until then, from this repository:

1. Create a service from this repository. `railway.toml` selects the
   Dockerfile, the healthcheck (`/api/v1/health`) and keeps app sleeping off.
2. Add a **volume** mounted at `/data`. The SQLite file and the generated
   secret live there; without it every redeploy is a new, empty club.
3. Set **`CLUB_SETUP_KEY`** to a long random string. The Simple Games app
   generates one for you in the "Create my Club" flow; for now, any 32+
   random characters will do. This key claims the club exactly once (below).
4. Deploy. The service's public domain is picked up from
   `RAILWAY_PUBLIC_DOMAIN` and used in invite links; the dashboard link shown
   to owners is derived from the Railway project variables.

### Cloudflare Workers

The same server as a Worker and one SQLite-backed Durable Object. It was written
to run on the Workers Free plan and was first deployed there (2026-10-02); on
2026-12-04 the product owner reported that the account holding the deployment at
club.pixapps.ai is on the Workers Paid plan. [docs/cloudflare.md](docs/cloudflare.md)
has the architecture, both plans' limits from Cloudflare's own documentation as
read on 2026-10-01, the measured cost drivers and, at its top, what that report
changes. From this repository, with a Cloudflare account:

```sh
pnpm install
pnpm exec wrangler login
pnpm exec wrangler deploy                      # creates the object namespace (SQLite, fixed)
pnpm exec wrangler secret put CLUB_SETUP_KEY   # claims the club once (below)
```

`wrangler.toml` carries the rest — among it `CLUB_OBJECT_NAME`, the name of the
Durable Object the deployment talks to. A new name is a new, empty club; the old
object stays where it is, unreferenced (club.md §17-4). After deploying a new name,
claim it with `node scripts/claim-public.mjs [nickname]`: it reads the setup key from
`data/cloudflare-spike.setup-key` (or `CLUB_SETUP_KEY`), claims `CLUB_URL` (default
`https://club.pixapps.ai`) as `PixApps Club`, prints the club and member ids (never the
token) and saves `{ url, claimedAt, owner }` to `data/public.session.json` (gitignored).
The web build goes in `web/` and is served
as static assets, free of request charges; only the API and the entry pages
run the Worker. `CLUB_SECRET` is optional here too — without it the object
generates one into its own storage.

### Docker, anywhere

```sh
docker build -t simple-games-club .
docker run -d --name club \
  -p 8080:8080 \
  -v club-data:/data \
  -e CLUB_SETUP_KEY='replace-with-32-random-characters' \
  -e CLUB_PUBLIC_ORIGIN='https://club.example.com' \
  simple-games-club
```

Put it behind HTTPS. The app refuses `http://` endpoints other than localhost.

The `-v` is not optional: the image declares no `VOLUME` of its own (Railway
rejects the instruction), so without a mount the club lives inside the
container and disappears with it.

### Claim the club

The first owner exchanges the setup key for a member token. The app does this
on the "Create my Club" screen; by hand:

```sh
curl -sS -X POST https://club.example.com/api/v1/claim \
  -H 'Content-Type: application/json' \
  -d '{"setupKey":"…","nickname":"Yoh","clubName":"Suzuki Family"}'
```

The response carries `memberToken` — this device's credential from now on —
and the club. The invite link for everyone else is one call away:

```sh
curl -sS https://club.example.com/api/v1/invite -H 'Authorization: Bearer <memberToken>'
```

It looks like `https://club.example.com/join#invite=<token>`. Whoever opens it
in a browser lands on the web build served by this same server (once it is
installed — next section), picks a nickname, and plays.

### Lost every owner device?

Set a **new** `CLUB_SETUP_KEY` on the service and redeploy. The server accepts
one more claim with the new key, adding an owner to the existing club; the old
key stays spent. Being able to change the variable is what proves you own the
server.

## Environment

Club House online play optionally uses `CLUB_ONLINE_VERIFICATION_SECRET` (32+ random
characters), shared only with the approved remote-signaling service. It authenticates the
bounded active-membership lookup, not members or owners. Without it, service lookups fail
closed. `GET /api/v1/online-membership` uses the existing member token; the corresponding
`POST /api/v1/online-membership/status` uses the service secret and accepts 1–50 explicit
member IDs. Both work at standalone and managed Club endpoints. For a managed club whose
expired Basic contract no longer covers it, the status answer adds `"stopped": true`
inside `club`; it never omits members because of expiry. Neither changes
record-sharing consent, grants ad exemptions, or stores the online match ledger here.

The same names on both deployments — environment variables for the Node
server, `[vars]` and secrets for the Worker. Rows marked _Node_ have no
meaning on Workers (there is no port, no directory, no proxy in front).

| Variable                                                                 | Default               | Meaning                                                                                                                                                                        |
| ------------------------------------------------------------------------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PORT`                                                                   | `8080`                | _Node._ Listening port                                                                                                                                                         |
| `CLUB_DATA_DIR`                                                          | `./data` (`/data`)    | _Node._ The persistent directory: `club.sqlite` and `secret`                                                                                                                   |
| `CLUB_SETUP_KEY`                                                         | —                     | Claims the club once. Re-set it to allow one more claim. A secret on Workers                                                                                                   |
| `CLUB_SECRET`                                                            | generated             | Pepper for token hashes. Generated into `CLUB_DATA_DIR/secret` (Node) or the object's storage (Workers) when absent                                                            |
| `CLUB_PUBLIC_ORIGIN`                                                     | request host          | `https://…` used in invite links. Falls back to `RAILWAY_PUBLIC_DOMAIN`, then to the request                                                                                   |
| `CLUB_WEB_DIR`                                                           | `./web`               | _Node._ Where the Simple Games web build is served from (Workers: the `[assets]` directory)                                                                                    |
| `CLUB_CORS_ORIGINS`                                                      | —                     | Extra allowed origins, comma-separated (a local dev server). The app origins are always allowed                                                                                |
| `CLUB_HOSTING_PROVIDER`                                                  | `railway` if there    | A label for the owner's Hosting screen (`cloudflare` in `wrangler.toml`)                                                                                                       |
| `CLUB_HOSTING_MANAGE_URL`                                                | derived on Railway    | The provider dashboard, shown to owners only                                                                                                                                   |
| `CLUB_TRUST_PROXY`                                                       | `1` Node, `0` Workers | Read `X-Forwarded-*` instead of the connection (Node: every PaaS sets them; Workers: Cloudflare already names the client)                                                      |
| `CLUB_OPEN_JOIN`                                                         | —                     | `1` lets `POST /join` take a nickname alone (the Public deployment); unset, an invite token is required (a Private one)                                                        |
| `CLUB_OBJECT_NAME`                                                       | `club`                | _Workers._ The Durable Object's name (`idFromName`). A new name starts a fresh club; `wrangler.toml` sets `club-2026-10`                                                       |
| `CLUB_LIMITS`                                                            | —                     | _Workers._ A JSON object overriding entries of `src/limits.ts` for one deployment                                                                                              |
| `CLUB_ANDROID_PACKAGE` / `CLUB_ANDROID_CERT_SHA256` / `CLUB_IOS_APP_IDS` | —                     | The app that may open `/join` invite links when installed (`/.well-known/assetlinks.json`, `/.well-known/apple-app-site-association`; `src/http/appLinks.ts`). Unset: both 404 |
| `CLUB_LOG`                                                               | `1`                   | _Node._ `0` silences the one-line request log                                                                                                                                  |

`CLUB_TEST_MODE` also exists — for the test harness only, never set on a
deployment (`test/units.test.ts` checks `wrangler.toml`).

## Web build

The server answers `/` and `/join` with the Simple Games web build when one is
present in `CLUB_WEB_DIR` (`index.html` plus `assets/`). It is a release
artifact of the simple-games repository, not something built here. Copy a
`dist-web/` into `web/` before `docker build`, or mount a directory at runtime.

For the Cloudflare deployments, `pnpm build:web` builds it from a clean
simple-games checkout and replaces `web/` with it:

```sh
pnpm build:web ../simple-games                          # for club.pixapps.ai (wrangler.toml)
pnpm build:web ../simple-games https://simple-games-club-staging.<account>.workers.dev
pnpm deploy:production                                  # checks web/ was built for club.pixapps.ai, then deploys
pnpm exec wrangler deploy --config wrangler.staging.toml
```

The copy is built for the origin it is served from: managed invites to that
origin open in it even while the app's `MANAGED_CLUBS_ENABLED` is still false.
It carries no ads and no analytics (every `VITE_` ad and GA variable is set
empty). `web/.build-info.json` records the simple-games commit and the origin;
it is not uploaded (`web/.assetsignore`). `pnpm deploy:production` refuses a
copy built for another origin or from uncommitted changes.
The copy asks for pixapps.ai's `/global-header.js` and `.css`, which this origin
does not have; the app is built to do without them (two 404s, no header).

Without a build the server still works: `/` and `/join` show a one-line notice
and the API is fully usable. `/join/` (with a slash) redirects to `/join`,
because the build's relative asset paths would otherwise resolve one directory
too deep.

## API

`docs/architecture/club.md` §5 in simple-games is the contract; the tests
under `test/` send its example JSON verbatim. In one screen:

```text
GET    /api/v1/health                        no auth       { ok, api: 1, claimed, open }
POST   /api/v1/claim                         setup key     { setupKey, nickname, clubName? } → { club, member, memberToken }
POST   /api/v1/join                          invite token  { nickname, inviteToken? }       → { club, member, memberToken }
GET    /api/v1/club                          member        { club, me, memberCount, members[] } — members: the newest 50 (`membersPage`), newest first; memberCount: all active members
PATCH  /api/v1/club                          owner         { name }
GET    /api/v1/challenges[?after=<id>][&daily=YYYY-MM-DD]  member  Challenge[]  (newest first, 50)
POST   /api/v1/challenges                    member        challenge + the creator's result, daily? → Challenge (201; 200 with the existing one when a live challenge has the same gameId + seed + boardDigest)
GET    /api/v1/challenges/:id                member        Challenge
DELETE /api/v1/challenges/:id                creator/owner 204
GET    /api/v1/challenges/:id/results        member        Result[]  (best first by the game's axis, the best 200 (`resultsPage`) and the asker's own row after them when it ranks lower — see below)
POST   /api/v1/challenges/:id/results        member        one per member → Result (409 `already_submitted` when they already sent one, or deleted theirs)
DELETE /api/v1/challenges/:id/results/me     member        204; deletes the caller's own result (resultCount follows) and leaves a mark: they cannot send another to this challenge, on this route or by posting the same board to `POST /challenges` (409 `already_submitted`). 404 when they have no result there or the challenge is deleted. Their ranking rows, the challenge and the others' results stay
GET    /api/v1/records                       member        the rankings' leaders in the old shape ({ gameId, paramsKey, facts, memberId, nickname, challengeId: '' }[])
POST   /api/v1/rankings/results              member        { gameId, contractVersion, paramsKey, params, seed, boardDigest|null, outcome, facts, clientId? } → { gameId, paramsKey, improved, entry, entryCount } (201 for a completed result, which is always a new row — `entry` is null only when the member's cap of 50 rows per table dropped it, `improved` says it beats all their other rows there; 200 for a played one, which stores nothing and echoes their best row. `clientId` (optional, `^[A-Za-z0-9_-]{8,64}$`, else 400) is the client's idempotency key: the same member's same `clientId` a second time inserts nothing and answers 200 with the stored row, `improved: false`, so a result whose answer was lost can be sent again; without one, every send is a row)
GET    /api/v1/rankings                      member        [{ gameId, paramsKey, entryCount, leader }] — one per table; entryCount counts result rows
GET    /api/v1/rankings/mine                 member        [{ gameId, paramsKey, entryCount, leader, best: { rank, entry, nextValue } }] — the tables the caller has rows in; `rank` counted to `rankingMineScan` (50), else null
GET    /api/v1/rankings/:gameId/:paramsKey[?top=N]  member { gameId, paramsKey, entryCount, entries[], me: { rank, entry, nextValue } | null } (top 50, at most 100; `me.entry` is the viewer's best row, `me.rank` is `null` when the viewer is below the `rankingRankScan` ceiling, 1000 better rows, so the count stays bounded; `me.nextValue` is the nearest strictly better value, null when none)
DELETE /api/v1/rankings/:gameId/:paramsKey/entries/:id  member  204; deletes one of the caller's own rows (`entry.id`); the table's count and leader follow, its summary row goes when it empties. 404 when the row is not theirs, not in that table, gone, or the id is malformed. Their other rows stay
DELETE /api/v1/rankings/:gameId/:paramsKey/me  member     204; compatibility (v1.4.0 clients): deletes every row of the caller's in that table. 404 when they have none. The next finished game enters the table again as usual
GET    /api/v1/hosting                       member        { provider, manageUrl (owners), referralUrl, lastActivityAt }
PATCH  /api/v1/hosting                       owner         { referralUrl | null }
GET    /api/v1/invite                        owner         { token, url }
POST   /api/v1/invite                        owner         { role: 'member' } rotates · { role: 'owner' } one-use link, 24h
DELETE /api/v1/members/:id[?purge=1]         owner         204; never the last owner. purge=1 also deletes their results (challenge resultCount follows), ranking rows (table count and leader follow) and reports; without it their results stay under their name
PATCH  /api/v1/members/:id                   owner         { nickname } → Member; renames their results and ranking rows too and clears the reports against them
PATCH  /api/v1/me                            member        { nickname } → Member; renames the caller and the name on their results and ranking rows (same nickname rules as join). The reports against them stay (the owner's rename clears them; this does not)
POST   /api/v1/members/:id/report            member        204; one report per reporter, a second changes nothing; 400 on yourself, 404 on an unknown or removed member
GET    /api/v1/members/reported              owner         [{ member, reportCount }] — most reported first, then the oldest member
GET    /api/v1/members[?before=<id>]         member        { members[], memberCount } — the newest 50 (`membersPage`), newest first; `before` (a member id, a removed one too) pages on to the 50 who joined before that member; 400 on an id the club never issued; memberCount: all active members
GET    /api/v1/members/:id                   member        { member, rankings[] } — rankings: exactly what `GET /rankings/mine` gives that member (the tables they have rows in, same shape, same bounded reads); 404 on an unknown or removed member, `GET /members/reported` stays the owner's list
GET    /api/v1/public[?date=YYYY-MM-DD]      no auth       { club: { name }, memberCount, today: [{ gameId, daily, resultCount, top: [{ nickname, facts }] }], rankings: [{ gameId, paramsKey, entryCount, leader: { nickname, facts }, top: [{ nickname, facts }] }] } — rankings: the 8 most-entered tables, `top` their best 3; 404 unless CLUB_OPEN_JOIN; Cache-Control: public, max-age=300 (the Worker caches it 5 minutes)
```

Every response carries `X-Club-Api: 1`. Errors are
`{ "error": { "code", "message" } }`; the codes and statuses are §5-1's, plus
`internal_error` (500) for anything unexpected.

Points the implementation settles within the contract:

- `inviteToken` is optional on `POST /join` only when `CLUB_OPEN_JOIN=1`; an
  invite or owner link still works there as before.
- List endpoints return JSON arrays.
- The member invite token is stored as issued, so the owner can read it back;
  every other token — member tokens, owner links, the setup key — is stored as
  a SHA-256 hash peppered with `CLUB_SECRET`.
- `params` and `facts` are opaque, except in `src/contracts/games.ts`, which
  knows the comparison axis fact and its direction (`asc` or `desc`) for each
  supported game (club.md §6-1). The mode a ranking table is kept for is the
  client's `paramsKey`; the server checks only its shape. A game not listed
  there has challenges and results but no rankings until the server learns it.
  A ranking table holds one row per completed result (schema 6) — a member appears
  as often as they finished there, up to `rankingRowsPerMember` (50) rows per table,
  past which their worst row goes — and records are those tables' leaders. A row's
  `id` is its arrival counter, which also orders equal values.
- A `nickname` (claim, join, rename) is NFC-normalized, trimmed, runs of whitespace
  collapsed, must hold at least one letter or number and no control, format,
  private-use, surrogate or unassigned code point, and is 1..24 code points (club.md §17-1).
- `GET /challenges/:id/results` is ordered, not in arrival order: completed results
  with the game's axis first, by that axis (best first, per `src/contracts/games.ts`),
  then the other completed results, then the played ones, and an earlier submission
  first on every tie (a game the server has no axis for is in arrival order within
  completed and played). It returns the best `resultsPage` (200) rows — a challenge
  of thousands is not read in full — and always the asker's own row: when it ranks
  below the page it is appended after the page's rows (so up to 201 rows). The order is
  kept in `results.rank_class` / `rank_key` (schema 5) and an index over them; a change
  to `src/contracts/games.ts` needs a schema bump that calls `rerankResults`.
  Schema 9 adds Koi-Koi, Shisen-Sho and daily Mini Golf. Upgrade before
  distributing the internal app. See [the rollout and recovery notes](docs/cloudflare.md#2026-12-31-schema-9-internal-game-preview).
- `GET /public` is the landing page's excerpt (club.md §18): the top three completed
  results of each challenge tagged with that `daily`, ordered by the game's axis from
  `src/contracts/games.ts` (a game it does not know lists no `top`), and the eight
  most-entered ranking tables (ties by game, then mode), each with its best three
  (`top`, ties by arrival) and `entryCount`, `leader` being `top[0]` — names and facts,
  no member ids. `date` defaults to the request clock's UTC
  day. It is the only route that sends `Cache-Control: public`; every other response is `no-store`.
- Limits: 5 owners and 100 members per club, 10 join/claim attempts per IP per
  minute, 60 requests per member per minute, `GET /club` lists the newest 50 members (`membersPage`), 16KB per request, 1KB per
  `params` and per `facts`, rankings top 50 (at most 100), rank scan ceiling `rankingRankScan` 1000
  (`rankingMineScan` 50 in `GET /rankings/mine`), 50 ranking rows per member per table
  (`rankingRowsPerMember`).

## What is stored, what is logged

Stored: the club name, members' nicknames and roles, token hashes, challenges
(game id, mode parameters, seed, board digest, title), results (outcome and
the figures the result screen showed), the owner's referral link if they set
one, and the time of the last write. Nothing about a device, an OS, a
location, or a game's progress.

Managed hosting also keeps, per pass purchase, a purchase hash, the contract
it extended, platform, test or production, product, times, interval, whether
the store reports it acknowledged, state, re-check bookkeeping, a sealed
store reference and a keyed hash of a Google order id; per contract, one
binding value, its attempt counts by UTC hour and day, and its counts of key
recoveries and key reissues by UTC day; and operator marks
on passes and contracts. Never a receipt, a purchase token or order id in
clear, an e-mail address or a device id.

Logged: one line per request — method, path, status, milliseconds — plus
fixed error lines without request data (see docs/managed.md). No bodies, no
tokens; the invite token travels in the URL fragment and never reaches the
server at all.

## Development

```sh
pnpm install
pnpm test          # the contract tests, twice: against the Node server and against the Worker in workerd
pnpm test:node     # one of the two
pnpm test:workers
pnpm dev           # build, then run the Node server on :8080 with ./data
pnpm dev:worker    # the Worker locally (wrangler dev)
pnpm build:worker  # bundle the Worker as a deploy would, without an account
pnpm measure:rows  # rows read / written per request in workerd (docs/cloudflare.md §3)
pnpm lint && pnpm typecheck && pnpm format:check
```

The tests start a real server per test and talk HTTP to it; `test/helpers.ts`
starts whichever deployment `CLUB_IMPL` names, and `vitest.config.ts` runs the
same files for both. "The same experience" on both deployments means the same
tests, not shared code (simple-games `docs/PRODUCT_PRINCIPLES.md`「Club House」)
— though most of the code is shared as well: `src/app.ts` and `src/worker/`
are the only files that know what carries a request.

The Node server has zero runtime dependencies. Its database is Node's
built-in `node:sqlite` (Node ≥ 22.13), so the image has nothing native to
compile and nothing to keep patched; the `ExperimentalWarning` it prints is
silenced in the start script. The Worker is bundled by wrangler from the same
sources and needs nothing at runtime either.

## License

Apache-2.0, like Simple Games itself. The "Simple Games" and "PixApps" names
and marks are not granted by the license — a fork that ships needs its own
name (see simple-games' `TRADEMARKS.md`).
