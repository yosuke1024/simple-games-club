# The Cloudflare deployment — architecture and cost drivers

> **2026-10-23 implementation amendment:** this document records the original
> single-public-club spike and its dated measurements. Managed multi-club hosting
> runs in this same deployment (`wrangler.toml`, migration `v2`) with its own registry
> and club objects; see [managed.md](managed.md).
> The current implementation returns `/api/v1/public` with `Cache-Control: no-store`
> so a club made private is not served from the former five-minute cache. Therefore
> cached-public-feed measurements below are historical, not a cost estimate for
> the updated code. Admission policy adds database reads, and each managed request
> passes through the registry before reaching its club object. Measure both paths
> with the deployed version before enabling managed hosting or relying on the
> former free-plan traffic estimate.

> **2026-12-04 amendment — the hosting plan:** the product owner reports that the
> Cloudflare account holding this deployment is on the Workers Paid plan. Nobody read
> the dashboard for this note, and when the plan changed is not recorded. This document
> was written for a free-plan deployment, which club.pixapps.ai was when it was measured
> on 2026-10-02 (§7). Read the sections below with that in mind:
>
> - **What no longer describes club.pixapps.ai:** the two Free columns of §2, all of §4,
>   the places in §3 and §5 that reckon against the free plan's daily quotas, and "the
>   free plan's ceiling is a stop, not a bill" in §8. On the paid plan those daily quotas
>   do not apply: use past the included monthly amounts is billed instead of refused
>   (§2's "Workers Paid" column, as read on 2026-10-01; its Workers Logs row has since
>   changed), unless a spending limit is set on the account. Cloudflare has one for
>   Workers and one for Durable Objects, and reaching it blocks that product's operations
>   for the whole account until the next billing period or until the limit is changed
>   (its spend-management page, read 2026-12-05). Whether a spending limit or an alert
>   (Cloudflare's per-product email alert, or its budget alert) is set is not recorded
>   here.
> - **What §5 asked for, and what the repository shows:** §5 asked for an edge limit
>   "before ever moving off the free plan". This repository configures none (neither
>   `wrangler.toml` nor `wrangler.staging.toml` has a Rate Limiting binding), and it
>   cannot show whether the zone has a rule. The limits that exist are the ones counted
>   inside the object (§5, `src/limits.ts`); a request they refuse has already been
>   counted as one Worker request and one object request (§3). Whether to add an edge
>   limit, an alert or a spending limit, where none is in place, is an open decision of
>   the product owner's.
> - **What still stands:** the architecture (§1); the rows, CPU times and round trips
>   measured in §3 and §7, which measure the code and not the plan, and keep their
>   dates; and the Free columns and §4's arithmetic for a deployment of this server on
>   a free plan, except the Workers Logs row (§2), which Cloudflare has since replaced.
> - **The product rule this document cites has moved:** simple-games
>   `docs/PRODUCT_PRINCIPLES.md`「費用の上限」is now「Club House のサーバー」, and the
>   condition §4 quotes (from that document's「維持費の原則」, where it read
>   「無料枠を超えたら機能を削るかデプロイを畳む」) was withdrawn on 2026-12-04
>   (simple-games `docs/architecture/club.md` §14 判断 58).

Spike for the plan's PR B (simple-games `docs/plans/2026-09-30-public-club-house.md`,
issue simple-games-club#1). The question it answers is the one that decides whether a
Public Club House exists at all: **can one deployment of this server run on Cloudflare's
free plan, with the same club.md §5 contract as the Node server?** The contract part is
answered here by tests. The cost part is answered here only as far as a local runtime
can: every number below is either quoted from Cloudflare's documentation with its date,
or measured — in workerd on a laptop (§3), and since 2026-10-02 against the real
deployment at `club.pixapps.ai` (§7). **No amount of money is written in this document** —
simple-games `docs/PRODUCT_PRINCIPLES.md`「費用の上限」forbade writing a figure before it was
measured (that section's wording until 2026-12-04, when it became「Club House のサーバー」),
and the dashboard's figures go into §7 as they are read.

## 1. What runs where

```text
client ──HTTPS──▶ Worker (src/worker/index.ts)
                    │  names the client (CF-Connecting-IP), builds the origin,
                    │  forwards /api/* ; serves the web build from the assets binding
                    ▼
                  Durable Object `ClubObject` — one per deployment, named "club"
                    │  createApi(...)          the same src/http/api.ts as Node
                    │  Store(sqlDriver(...))   the same src/db/store.ts as Node
                    ▼
                  the object's own SQLite (ctx.storage.sql), persisted by Cloudflare
```

- **One deployment is one club** (club.md §1), so one object. Its name is the shard
  key and nothing else knows it: a deployment that one day needs more than one object
  changes how the Worker derives the name, not the contract. This is what the issue
  asked for — "one public room, but not necessarily one permanent singleton internally".
- **What is shared with the Node server**: every route, check, status code and SQL
  statement (`src/api/*`, `src/http/api.ts`, `src/http/{router,errors,cors,body,
rateLimit}.ts`, `src/validate.ts`, `src/limits.ts`, `src/contracts/games.ts`,
  `src/auth/tokens.ts`, `src/db/{schema,store,driver}.ts`). **What is not**: how a
  request reaches that code (`src/app.ts` on Node, `src/worker/index.ts` here) and how
  SQL reaches the engine (`src/db/database.ts`, `src/worker/driver.ts`). The proof of
  sameness is not this list but the tests: `pnpm test` runs the contract tests against
  both deployments (`vitest.config.ts`), and both pass all of them.
- **Address**: `https://club.pixapps.ai`, a custom domain on the pixapps.ai zone
  (`wrangler.toml` `routes`); the workers.dev address is off so invite links and CORS
  have one origin. The Durable Object was created by the first request and lives where
  that request arrived; a deployment whose players are mostly elsewhere can pass a
  `locationHint` when the Worker names the object (not done; a PR C decision).
- **Static files**: the web build goes in `web/`; hashed assets are served by the assets
  binding before the Worker runs, at no charge. Only `/api/*` and the entry pages
  (`/`, `/index.html`, `/join`, `/join/`) reach the Worker (`wrangler.toml`).
- **Secrets**: `CLUB_SETUP_KEY` and (optionally) `CLUB_SECRET` are Worker secrets.
  Without `CLUB_SECRET` the object generates one into its own storage on first use —
  the Node server does the same on its volume.
- **Rate limits** are counted inside the object, in memory, with the Node server's
  code (`src/http/rateLimit.ts`): the object is one process for its club, so the count
  is exact while it is alive; an eviction forgets at most the last minute.
- **Logs**: the object writes one `console.error` per 500 and nothing per request.
  Workers Logs is enabled for the dashboard's sake (`[observability]`).

## 2. The free plan, from the primary sources

Read on 2026-10-01 from developers.cloudflare.com. Quote marks are the documentation's
words; what happens past a limit is quoted too, because that is the cost ceiling.

_2026-12-04: club.pixapps.ai is reported to be on the paid plan (the amendment at the top),
so the column that applies to it is "Workers Paid"; the two Free columns are what a
free-plan deployment gets._

_2026-12-05: the Worker, Durable Object and SQLite rows were compared with Cloudflare's
pricing and limits pages and read the same. The Workers Logs row does not: from 2026-12-01
Workers Logs follows Cloudflare Observability pricing, which meters the data ingested and
stored and not the number of events (developers.cloudflare.com/observability/pricing/). The
row is left as the record of 2026-10-01. The static assets and egress rows, and the facts
listed under the table, were not checked again._

| Resource                | Workers Free                                 | Past the limit (Free)                                                       | Workers Paid (US$5/month)                                               | Source                                            |
| ----------------------- | -------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------- |
| Worker requests         | "100,000 per day"                            | "Error 1027" (fail closed), "resetting at midnight UTC"                     | "10 million included per month", "+$0.30 per additional million"        | workers/platform/pricing, workers/platform/limits |
| Worker CPU time         | "10 milliseconds of CPU time per invocation" | the request fails                                                           | "30 million CPU milliseconds included", "+$0.02 per additional million" | workers/platform/pricing                          |
| Durable Object requests | "100,000 / day"                              | "further operations of that type will fail with an error"                   | "1 million / month, + $0.15/million"                                    | durable-objects/platform/pricing                  |
| Durable Object duration | "13,000 GB-s / day"                          | same                                                                        | "400,000 GB-s / month, + $12.50/million GB-s"                           | durable-objects/platform/pricing                  |
| SQLite rows read        | "5 million / day"                            | same                                                                        | "First 25 billion / month included + $0.001 / million rows"             | durable-objects/platform/pricing                  |
| SQLite rows written     | "100,000 / day"                              | same                                                                        | "First 50 million / month included + $1.00 / million rows"              | durable-objects/platform/pricing                  |
| SQLite stored data      | "5 GB (total)"                               | same                                                                        | "5 GB-month, + $0.20/ GB-month"                                         | durable-objects/platform/pricing                  |
| Static asset requests   | "free and unlimited"                         | — (paths in `run_worker_first` are Worker requests and get a 429 past that) | same                                                                    | workers/static-assets/billing-and-limitations     |
| Egress                  | "no additional charges for data transfer"    | —                                                                           | same                                                                    | workers/platform/pricing                          |
| Workers Logs            | "200,000 per day", "3 Days" retention        | logs are dropped                                                            | "20 million included per month", "$0.60 per additional million"         | workers/observability/logs/workers-logs           |

Other facts the design rests on, same date:

- "Workers Free plan can only create and access SQLite-backed Durable Objects" — which is
  the backend this server wants anyway (`new_sqlite_classes`). "Storage type is
  immutable once a namespace exists."
- SQLite storage billing on Durable Objects "will be enabled in January 2026"; it is in
  force at the time of writing, so the rows-read/written quotas above are live limits.
- "An individual Object has a soft limit of 1,000 requests per second." Storage per
  object: 10 GB. SQL statement: 100 KB. Row: 2 MB.
- Duration is billed "while actively running or … idle in memory but unable to
  hibernate", at "128 MB of memory" per object. One object awake for a whole day is
  24 × 3600 × 0.125 = **10,800 GB-s**, under the day's 13,000 — a one-object deployment
  cannot run out of duration, however busy; a many-object one adds them up.
- `node:crypto` is "fully supported" under `nodejs_compat`, which the token code uses
  for `createHash` and `timingSafeEqual`.
- The Rate Limiting binding exists (`ratelimits`, period 10 or 60 s) but is "permissive,
  eventually consistent" and per location, and its page states no price. The spike does
  not use it; see §5.

## 3. What one request costs, in units

Every `/api/*` request is **one Worker request + one Durable Object request**, plus the
rows it reads and writes, plus the object's time. The rows are what the storage quota
counts, so they were measured — in workerd (Miniflare), running the bundle wrangler
builds, with the object reporting `rowsRead` / `rowsWritten` from each statement's
cursor (`pnpm measure:rows`, `scripts/measure-rows.mjs`; the same script runs against a
real deployment with `CLUB_URL` and `CLUB_SETUP_KEY`, recording round-trip times instead
of rows). Index entries count as rows written, which is why a claim writes 13.

Measured 2026-10-01, workerd compatibility date 2026-09-01:

### `GET /public` (the landing page's view)

_Measured 2026-10-01; this subsection was rewritten on 2026-10-02 for schema 5 (auto-sync) and its read costs are the ones in the 2026-10-02 section below._

`GET /api/v1/public` (club.md §18) reads the day's `daily` challenges through the
`challenges_daily` index and, for each, the best three results off the `results_rank`
index; the eight most-entered tables off the `ranking_tables_popular` index (so the cost
is eight summary rows, not the number of tables) and, for each, its best three entries off
the `(game_id, params_key, value, seq)` index; and the member count. Since the auto-sync
change (schema 5) none of that scans a challenge's results or the table list — see the
measurements after "Fixed in plan PR C" below, which also name what still grows with the
club. The Worker answers from `caches.default` for five minutes (`Cache-Control: public,
max-age=300`), and a cache hit never reaches the object. One cached copy per date (and per
allowed origin), however many pages ask, is at most one object request each five minutes.

### One club, request by request

| Step                      | Request                               | Status | Rows read | Rows written | Response bytes |
| ------------------------- | ------------------------------------- | -----: | --------: | -----------: | -------------: |
| health, unclaimed         | `GET /api/v1/health`                  |    200 |         1 |            0 |             35 |
| claim                     | `POST /api/v1/claim`                  |    201 |         5 |           13 |            254 |
| health, claimed           | `GET /api/v1/health`                  |    200 |         1 |            0 |             34 |
| read invite               | `GET /api/v1/invite`                  |    200 |         2 |            0 |            100 |
| join                      | `POST /api/v1/join`                   |    201 |         6 |            5 |            255 |
| club (2 members)          | `GET /api/v1/club`                    |    200 |         4 |            0 |            392 |
| create challenge + result | `POST /api/v1/challenges`             |    201 |        11 |            7 |            288 |
| list challenges (1)       | `GET /api/v1/challenges`              |    200 |         4 |            0 |            291 |
| one challenge             | `GET /api/v1/challenges/:id`          |    200 |         4 |            0 |            289 |
| submit result             | `POST /api/v1/challenges/:id/results` |    201 |         9 |            4 |            163 |
| results (2)               | `GET /api/v1/challenges/:id/results`  |    200 |        10 |            0 |            329 |
| records (1 challenge)     | `GET /api/v1/records`                 |    200 |         5 |            0 |            171 |
| hosting                   | `GET /api/v1/hosting`                 |    200 |         2 |            0 |             97 |
| 401 (bad token)           | `GET /api/v1/club`                    |    401 |         0 |            0 |             78 |
| 409 (bad invite)          | `POST /api/v1/join`                   |    409 |         1 |            0 |             77 |
| 409 (second result)       | `POST /api/v1/challenges/:id/results` |    409 |         7 |            0 |             86 |

### The same reads with 20 members, 10 challenges, 191 results

| Step                                 | Request                              | Status | Rows read | Rows written | Response bytes |
| ------------------------------------ | ------------------------------------ | -----: | --------: | -----------: | -------------: |
| club (20 members)                    | `GET /api/v1/club`                   |    200 |        22 |            0 |           2094 |
| list challenges (10)                 | `GET /api/v1/challenges`             |    200 |       240 |            0 |           2740 |
| results (20)                         | `GET /api/v1/challenges/:id/results` |    200 |        66 |            0 |           3273 |
| records (10 challenges, 191 results) | `GET /api/v1/records`                |    200 |       401 |            0 |            171 |

Seeding that club took 216 requests, 3,985 rows read, 909 rows written (236 requests in all, none failed).

Two reads grow with the club and are the first thing a Public deployment must bound
(plan PR C): **`GET /challenges`** counts every challenge's results on the way out
(≈ 24 rows per listed challenge here), and **`GET /records`** derives the records by
reading every completed result (≈ 2 rows per result; 401 for 191). For a club of friends this is
nothing; for one room with the world in it, it is the cost driver. Both are
implementation choices inside the contract (club.md §0「決めないこと」), fixable by
keeping counts and records as rows instead of recomputing them.

**Fixed in plan PR C (2026-10-02).** `challenges.result_count` is kept on every result and
`records` is a table kept on every completed result (schema v2; a v1 database is upgraded
when the server opens it). The same local run (`scripts/measure-rows.mjs` in Miniflare)
before and after:

| Step                                        | Rows read before | Rows read after |
| ------------------------------------------- | ---------------: | --------------: |
| `GET /challenges`, 10 challenges            |              240 |              31 |
| `GET /records`, 10 challenges / 191 results |              401 |               2 |
| `GET /challenges/:id/results`, 20 results   |               66 |              45 |

Writes rise by the bookkeeping: `POST /challenges` 7 → 11 rows written, `POST
/challenges/:id/results` 4 → 5. The list now costs about three rows per listed challenge
(the row, the creator's name, the viewer's own-result probe) and the records read two rows
whatever the club's size. §7's production numbers predate this change; measuring it in
production is plan PR F's.

**Auto-sync: ordered results and the public top (2026-10-02, schema 5).** Every result a
member finishes is now sent to the club on its own, so a daily challenge can hold as many
results as the club has members (10,000 on the Public deployment, `wrangler.toml`), and
two reads that scanned a challenge's results had to stop doing so: `GET
/challenges/:id/results` (the first 200 by arrival, which is not the best 200 once there
are more) and the top three per daily in `GET /public`. `results` gained `rank_class` and
`rank_key` — where a result sorts, written with the result from the game's contract
(`resultRank`, src/contracts/games.ts) — and the index `results_rank (challenge_id,
rank_class, rank_key)`; `ranking_tables` gained `ranking_tables_popular (entry_count DESC,
game_id, params_key)`. The figures below came from a one-off test of the Workers harness
(workerd, one club of 60 members, 31 ranking tables, a 60-result daily), run once against
the bundle of `origin/claude/rankings-to-main` (before) and once against this change
(after), reading the object's per-request `X-Club-Rows` header — the cursors' `rowsRead` /
`rowsWritten`. That test is not checked in, and `pnpm measure:rows`
(`scripts/measure-rows.mjs`, 20 members, none of these steps) does not reproduce the table.
To repeat it, send the same requests through `startServer()` of `test/helpers.js` on a
Workers project and read the header; the bounds themselves are pinned by checked-in tests
(`test/results-order.test.ts`, `test/public.test.ts`, Workers only). Rows as reported:

| Step                                                        | Rows read before | Rows read after | Rows written before | Rows written after |
| ----------------------------------------------------------- | ---------------: | --------------: | ------------------: | -----------------: |
| `POST /challenges`, a daily's first result                  |               11 |              11 |                  10 |                 11 |
| `POST /challenges/:id/results`                              |                9 |               9 |                   5 |                  6 |
| `GET /challenges/:id/results`, 10 results (page 200)        |               26 |              15 |                   0 |                  0 |
| `GET /challenges/:id/results`, 60 results (page 200)        |              126 |              65 |                   0 |                  0 |
| `POST /rankings/results`, first entry of a table            |                4 |               4 |                   8 |                  9 |
| `POST /rankings/results`, a new entry, not the leader       |                9 |               9 |                   6 |                  7 |
| `POST /rankings/results`, a member improves their own entry |               10 |               9 |                   5 |                  4 |
| `GET /public`, 31 tables, a daily of 60 results, 60 members |              249 |              97 |                   0 |                  0 |
| `GET /public`, the same on a day with no daily              |              126 |              93 |                   0 |                  0 |

What the table says, and what it does not:

- **A result costs one more row written** (the `results_rank` entry): 5 → 6 for a member's
  result, so the day's 100,000 written rows hold about 16,000 results instead of 20,000
  (the 25,000 of §4 predates PR C's bookkeeping). A new ranking entry costs one more too
  (a table's count is in `ranking_tables_popular`); an improvement of one's own entry costs
  one less, because it no longer rewrites the summary row's count.
- **The best-N read is bounded by the page, not the challenge**: `limit` rows off the index
  plus, when the asker ranks below them, one lookup of their own row by the unique
  `(challenge_id, member_id)` index. Measured with a page of 5 and 10 or 60 answers
  (`test/results-order.test.ts`, Workers only): 10 rows read either way. The 60-result
  figure above has the default page of 200, so it still returns every result; the saving
  shows at club sizes past 200.
- **The public rankings are bounded by eight tables and three entries each**: with 12 or
  72 tables the object reads the same (`test/public.test.ts`, Workers only). A
  higher-is-better table (scores) is read in three bounded steps — the value at the third
  place, the entries above it, the earliest of those tied at it (`rankingTop`) — because a
  single ordered read would walk the whole group tied at the cut, and a capped score ties in
  hundreds. The same test pins that 3 or 22 entries tied at the third place read the same rows.
- **One thing still grows with the club, and was not changed here: the member count.**
  `GET /public`'s `memberCount` is `COUNT(*)` over the active members — a full scan, 61 of
  the 97 rows above (an empty club's `GET /public` reads 3 rows; one with 61 members, 63) —
  so up to 10,000 rows per uncached call at the Public member cap, and the same count runs
  on every `POST /join`. One uncached call per five minutes would be 2.9 million rows read a
  day of the free plan's 5 million, but that is a floor, not a forecast: `caches.default` is
  per data centre, and the cache key varies by `?date=` and by origin, so the real number of
  misses is a multiple of it. **This is a blocker for raising the member cap toward 10,000**:
  keep a member counter row, as `challenges.result_count` is kept, before then.
- **The upgrade is one way, and not repeatable by redeploy.** The object migrates itself to
  schema 5 on its first request after the deploy (`upgradeToV5`: two columns, every existing
  result's rank computed by `rerankResults` — the same `resultRank` a new result goes through
  — and two indexes; rows written proportional to the results stored). A server older than
  this refuses a schema it does not know (`database schema 5 is newer than this server`), so
  rolling the Worker back after the first request needs a restore, not a redeploy. The upgrade
  was run once in workerd on a database persisted by the bundle of
  `origin/claude/rankings-to-main` (schema 4, results in arrival order, a boolean axis, a
  played result): the first request after the reopen listed the results best first and
  `/public` the right top three, a new member could submit, and a second reopen changed
  nothing. That check is a one-off script, not a checked-in test (the Workers harness always
  starts from an empty object); the same upgrade is tested on node:sqlite in
  `test/migrate.test.ts`.
- **A change to the game contracts is a schema change.** A result's rank is written when it
  arrives, from `GAME_CONTRACTS` (src/contracts/games.ts). Adding a game, or changing an
  axis or a direction there, leaves the results already stored with the old rank (their
  best-N order goes stale, and a result without `rank_class` 0 is missing from `/public`'s
  daily top three). Ship such a change with a schema bump whose upgrade calls
  `rerankResults(db)` (src/db/driver.ts), which rewrites only the rows whose rank changed.

### 2026-10-10 (schema 6, one row per result)

A ranking table now holds every finished game as its own row (simple-games club.md §16-1):
`ranking_entries` is keyed by `seq`, `ranking_tables` names its leader by row (`leader_seq`),
`ranking_entries_member` became `(member_id, game_id, params_key, value)`, and a member holds
at most `rankingRowsPerMember` (50) rows per table — past it their worst row goes. A result
may carry a `clientId` (club.md §16-1), stored as `ranking_entries.client_id` and held unique
per member by the partial index `ranking_entries_client`; a resend of it is answered from
that index without a write (the figures follow the table). Measured 2026-10-10 in workerd
(compatibility date 2026-09-01) through the Workers harness, reading `X-Club-Rows` from a
one-off test that is not checked in (the `clientId` rows below were measured the same way, in
the same harness, after the key was added); "others" are other members with two rows each in
the same table. The first five rows are results sent without a `clientId`:

| Step                                                                                  | Rows read | Rows written |
| ------------------------------------------------------------------------------------- | --------: | -----------: |
| `POST /rankings/results`, the first row of a new table                                |         5 |            9 |
| `POST /rankings/results`, a member's first row in a table of 6 rows                   |        11 |            7 |
| `POST /rankings/results`, the member's 10th row there                                 |        20 |            7 |
| `POST /rankings/results`, the 51st row, better: kept, their worst goes                |        65 |           10 |
| `POST /rankings/results`, the 52nd row, worse than all: stored and gone               |        65 |           10 |
| …with a `clientId`: the first row of a new table (the database's first ranking write) |         5 |           10 |
| …with a `clientId`: a member's first row in a table of 6 rows                         |        11 |            8 |
| …with a `clientId`: the member's 10th row there                                       |        20 |            8 |
| …with a `clientId`: the 51st row, better: kept, their worst goes                      |        65 |           11 |
| …with a `clientId`: the 52nd row, worse than all: stored and gone                     |        65 |           11 |
| …a `clientId` sent again, the row is stored (200), table of 1 / 80 rows               |     4 / 4 |        0 / 0 |
| …a `clientId` sent again, its result was dropped by the cap (201)                     |        65 |           11 |
| `GET /rankings/:g/:p?top=1`, the viewer leads, 3 others                               |         8 |            0 |
| `GET /rankings/:g/:p?top=1`, the viewer leads, 40 others                              |         8 |            0 |
| `GET /rankings/:g/:p` (top 50), the viewer leads, 3 / 40 others                       |   15 / 57 |            0 |
| `GET /rankings/:g/:p?top=1`, the viewer below the others, 3 / 40 others               |   15 / 90 |            0 |
| `GET /rankings/mine`, 1 table, the viewer leads, 3 / 40 others                        |   11 / 11 |            0 |
| `GET /rankings/mine`, 1 table, the viewer below the others, 3 / 40                    |   17 / 58 |            0 |
| `GET /rankings/mine`, a member with 2 rows in 1 table                                 |        13 |            0 |
| `GET /rankings/mine`, a member with 2 rows in each of 5 tables                        |        42 |            0 |
| `DELETE /rankings/:g/:p/entries/:id`, a row that does not lead                        |         5 |            3 |
| `DELETE /rankings/:g/:p/entries/:id`, the leading row                                 |         7 |            3 |
| `DELETE /rankings/:g/:p/entries/:id`, already gone (404)                              |         2 |            0 |
| `DELETE /rankings/:g/:p/me`, 5 rows of the caller's                                   |        20 |            7 |

- **A `clientId` costs one row written per keyed insert and nothing to read.** The key's
  entry in `ranking_entries_client` is one more index row (7 → 8, 10 → 11 above; 9 → 10 for
  the first row of a table), and the lookup that runs first reads nothing when it finds no
  row: the five results sent without a key were measured again with the column and the index
  in place and did not move (11 / 7, 20 / 7, 65 / 10, 65 / 10; a first row of a new table
  read 5 / 9 as the database's first ranking write and 8 / 8 otherwise). Rows without a key are not
  in the partial index, so v5 rows and legacy clients pay nothing. **A resent `clientId` whose
  row is stored writes nothing** — not the row, the counter, the summary, the cap's count nor
  the activity stamp — and reads 4 rows with 1 or with 80 other rows in the table (one run read
  3 for one of them; the split between the member lookup, the key's index entry and row, and
  the table's count was not measured). `test/rankings.test.ts` pins it on Workers: written 0
  and the read not growing with the table. A resend of a result the cap had dropped on
  arrival is not remembered (nothing was stored), so it goes the whole way again and is
  dropped again: the 65 / 11 above. Deleting a keyed row (the key's index entry goes with
  it) was not measured; the delete figures above are of rows without a key.
- **Every insert counts the member's own rows in the table**, stopping at 51
  (`LIMIT rankingRowsPerMember + 1`), so a submission reads more as the member's rows there
  grow — 11, 20, 65 above — and never more than that, whatever the table or the club. The
  per-member cap is also what bounds storage: without it, one member at the limiter's 60
  requests a minute could add 86,400 rows a day to one table.
- **What does not grow with the table** is the viewer's own part of a read: their best row,
  the rank count when nothing is above them, the next value (one index row) and the summary —
  8 rows with 3 or 40 others. The checked-in Workers test (`test/rankings.test.ts`) pins it for
  the table read and for `/rankings/mine`, and fails when the rank is counted with the former
  single `value < ? OR (value = ? AND seq < ?)`: 14 → 90 rows, because the planner then walks
  the whole table (`EXPLAIN QUERY PLAN` in `test/migrate.test.ts` pins the two ranges).
- **What does grow, bounded**: the listed rows (`?top`, at most 100), and the rank count when
  rows are above the viewer — up to `rankingRankScan` (1,000) on the table's screen and
  `rankingMineScan` (50) per table in `/rankings/mine`, past which the rank is `null`.
  `/rankings/mine` also walks the member's own rows once to find their tables, at most 50 per
  table.
- **`GET /members/:id` and `GET /members?before=<id>` were not measured; their reads follow
  from the queries.** `GET /members/:id` reads the member's row by its id and then what
  `GET /rankings/mine` reads for that member (the `/rankings/mine` rows above: the member's own
  rows, at most 50 per table, and a rank counted to `rankingMineScan`), so it does not grow
  with the club or with the tables. `GET /members?before=<id>` reads the cursor's member row by
  its id, then `membersPage` (50) active members off the primary key below the cursor's `seq`
  (off the partial index `members_active`, which holds the active members alone, so a removed
  member inside the range costs nothing; it is the walk of `GET /club`'s first page, started
  lower), and `memberCount`, the same `COUNT(*)` over the active members that
  `GET /club` and `GET /public` run, which still grows with the club (see "One thing still grows
  with the club" above).
- **The upgrade is one way, like schema 5's.** The object rebuilds both ranking tables on its
  first request after the deploy (`upgradeToV6`: the v5 table renamed aside, every row copied
  with its `seq`, the summaries rebuilt from the rows; rows written proportional to the rows
  stored), and a server older than this refuses the database it leaves
  (`database schema 6 is newer than this server`). Run once in workerd on a database persisted
  by the schema-5 bundle (`claude/ranking-rows` before this change), with the bundles swapped
  on one Miniflare like a redeploy: the first request listed the same three leaders with their
  row ids, a member's improved v5 row kept its `seq`, the next result became that member's
  second row with the next id, a row delete answered 204, `/public` listed the same tables, and
  a second swap changed nothing. That check is a one-off script, not a checked-in test; the same
  upgrade, and a run that stopped half-way, are tested on node:sqlite in `test/migrate.test.ts`.

### 2026-11-15 (schema 8, fourteen more games ranked)

The app's club.md §14 decision 57 gave fourteen games a contract in `GAME_CONTRACTS`
(src/contracts/games.ts) — time, lower first: Unblock Puzzle, Loop Puzzle, Bridges, Pipe Link,
Make the Target, Tangram; moves, lower first: Light Grid, Color Flood, Chain Territory; score,
higher first: Snake, Gem Swap, Bounce Up, Formation Fire (`invaders`), Scopa — and keeps 31
other games out on purpose. A contract change is a schema change ("A change to the game
contracts is a schema change", above), so this is schema 8:

- **No table or index changes.** `upgradeToV8` (src/db/driver.ts) calls `rerankResults` and
  sets `schema_version` to 8. It reads every stored result once, with its challenge's
  `game_id`, and rewrites `rank_class` / `rank_key` only on the rows whose rank changed: a
  completed result of one of the fourteen games that carries its axis, which a schema-7 server
  stored as class 1 (completed, no axis), becomes class 0 with its key. Every other row is read
  and left alone. So the rows read are proportional to the results stored, once; the rows
  written are those results of the fourteen games (each with its `results_rank` index entry),
  which is none on a club where no client could send them yet.
- **Rankings need nothing.** `POST /rankings/results` refuses a game without a contract
  (`no ranking for this game`), so no ranking row of the fourteen games exists to reorder;
  their tables start empty with schema 8.
- **The upgrade is one way, like schema 5's and 6's.** A club's object runs it on its first
  request after the deploy (on the managed deployment, each club object when it is first
  reached), and a server older than this refuses the database it leaves
  (`database schema 8 is newer than this server`), so rolling the Worker back afterwards needs
  a restore, not a redeploy. It is tested on node:sqlite in `test/migrate.test.ts` (a v7
  database's stored results of three of the games and of one kept out, then a second run that
  writes nothing); it was not run in workerd and not measured.
- **Deploy the server before the clients that send these games.** Until the object is at
  schema 8, a ranking result of one of them is refused with `400 invalid_request` and the
  client does not resend it.

### 2026-12-31 (schema 9, internal game preview)

The preview adds three record contracts (app `docs/architecture/club.md` §6-1).
Koi-Koi compares total points, higher first, with 3, 6 and 12 deals in separate
tables. Shisen-Sho compares elapsed seconds, lower first, by board size or
daily deal. Mini Golf compares strokes on the same daily hole, lower first.
Shogi and 9×9 Go participate through online matches only.

- Deploy the server before distributing the internal client. An older server
  rejects a ranking for an unknown game with `400 invalid_request`. The client
  will discard that submission.
- `upgradeToV9` changes no tables or indexes. On the first request to each
  club, SQLite selects only challenge results for the three IDs, with the
  existing game and challenge indexes available. The migration recalculates
  rank class and key and updates only changed rows. It preserves facts, time,
  sequence and member identity. Running it again produces the same order.
- Record a recovery point before rollout. A server expecting schema 8 will
  refuse a club that has upgraded to schema 9. Prefer a forward fix. Restoring
  a pre-upgrade backup to roll back may lose newer submissions.
- `test/migrate.test.ts` covers the v8 upgrade on Node, including missing
  facts, played results and unaffected games. A separate local workerd check
  started the previous Worker (d4fd174), stored ten results in five challenges
  and restarted against the same SQLite directory with the new bundle. Only
  the three new contracts changed order. A second restart preserved the rows
  and an idempotent retry kept one ranking entry.

## 4. Where the free plan's ceilings fall (arithmetic, not a forecast)

_2026-12-04: this section is the arithmetic of a free-plan deployment. club.pixapps.ai is
reported to be on the paid plan (the amendment at the top), where these daily ceilings do
not apply. Its Logs line rests on the Workers Logs row of §2, which Cloudflare has since
replaced._

These are counts, derived from §2 and §3. They say how much use fits in a day, not what
anything costs — on the free plan, nothing does.

- **Requests.** Both quotas are 100,000 a day, and every API request spends one of
  each, so the deployment answers at most **100,000 API requests a day** and then
  returns errors until midnight UTC. Static assets do not count.
- **Rows written** (100,000 a day) is the binding write limit: with 5 per join,
  7 per challenge and 4 per result, a day holds on the order of **14,000 challenges or
  25,000 results** — far above the request ceiling's share of writes in practice.
- **Rows read** (5,000,000 a day) gives an average budget of **50 rows per request** at
  the request ceiling. The small-club reads are 1–11 rows; the two growing reads above
  can exceed the budget on their own once a club is large, which is why they are PR C's.
- **Duration** cannot be exceeded with one object (§2: 10,800 < 13,000 GB-s).
- **Storage**: a result is a few hundred bytes with its index entries; 5 GB is not a
  near-term limit.
- **Logs**: a Worker and an object invocation are two events per API request, so the
  200,000-a-day quota is reached at the request ceiling; past it logs are dropped, nothing
  else happens.

**The free plan fails closed.** Past any quota the deployment stops answering until the
next day and no charge arises — which is, mechanically, the behaviour
`PRODUCT_PRINCIPLES.md`「費用の上限」asks for ("無料枠を超えたら、機能を削るかデプロイを
畳む"). The trade is availability for cost certainty: an abusive day is an outage, not a
bill. Moving to the paid plan would invert that trade (no outage, list prices per million
above), and is a product-owner decision this document does not pre-empt.

**2026-12-04.** The product owner reports that the account is on the paid plan. For
club.pixapps.ai the trade is therefore the inverted one, unless a spending limit is set on
the account (not recorded here): a quota no longer stops the deployment, and use past the
included amounts is billed. The condition quoted above was withdrawn from the product
documents the same day (simple-games `docs/architecture/club.md` §14 判断 58; the current
text is `docs/PRODUCT_PRINCIPLES.md`「Club House のサーバー」).

## 5. Abuse: how far can it balloon, and what holds it

What a stranger can do without a token, and what it costs in units:

| Path                        | Limit in the object               | Rows per attempt          | Spends                      |
| --------------------------- | --------------------------------- | ------------------------- | --------------------------- |
| `GET /health`               | none (the contract's healthcheck) | 1 read                    | 1 Worker + 1 object request |
| `POST /join`, `POST /claim` | 10 per minute per client address  | 1 read on a bad token     | 1 Worker + 1 object request |
| anything with a bad token   | none needed                       | 0 (hash lookup is 1 read) | 1 Worker + 1 object request |

- **A flood from many addresses** cannot write anything or read much, but it can spend
  the day's 100,000 requests. On the free plan that is the outage of §4 and nothing
  more. On the paid plan it would be per-request cost — a reason to add an edge limit
  (the Rate Limiting binding, or a zone rate-limiting rule) **before** ever moving off
  the free plan, not a reason to add it now.
  **2026-12-04:** the account is reported to be on the paid plan, and the repository does
  not contain that limit: `wrangler.toml` and `wrangler.staging.toml` have no Rate Limiting
  binding, and whether the zone has a rule is not recorded. For club.pixapps.ai a flood is
  now requests billed past the included amount rather than an outage, unless a spending
  limit is set on the account (not recorded here); reaching the Workers or the Durable
  Objects limit blocks that product's operations for the whole account. Whether to add the
  edge limit, an alert or a spending limit, where none is in place, is open (simple-games
  `docs/plans/2026-12-03-managed-club-pass.md` §8, judgement 18).
- **Members** are limited to 60 requests a minute each, 16 KB a body, 1 KB of `params`
  and of `facts`, and a club to 100 members (owners included). For a Public deployment
  the member cap is the lever that bounds everything else; what it should be is a
  PR C question.
- **A member's own levers read only their own rows.** `PATCH /me` (rename) and the owner's
  removal with the work look rows up by `member_id`, and neither `results` (its unique key
  leads with `challenge_id`) nor `ranking_entries` (keyed by `seq` since schema 6; by
  `game_id, params_key` before) has a key that starts there, so `results_member` and
  `ranking_entries_member` (src/db/schema.ts; `(member_id, game_id, params_key, value)` since
  schema 6, which also serves the per-member cap, the member's best and `/rankings/mine`)
  exist for them. Without those two indexes a rename read every row of
  both tables — a member could spend the free plan's 5 million rows a day by looping on it at
  the 60 requests a minute the limiter allows. The per-record deletes read by key:
  `DELETE /rankings/:gameId/:paramsKey/entries/:id` reads the row by `seq` (the compatible
  `…/me` finds the caller's rows in that table through `ranking_entries_member`) and, only
  when the leading row goes, finds the next one with two one-row walks of
  `ranking_entries_table` (the best value, then the earliest `seq` at it), and
  `DELETE /challenges/:id/results/me` uses the `(challenge_id, member_id)` key (schema-6
  figures in §3, "2026-10-10"). Measured in
  workerd (`X-Club-Rows`, test/members.test.ts): a rename, a delete of the leading row of a
  lower-is-better table and of a higher-is-better table, and a delete of a result each read
  7 rows, the same with 3 or 40 other members' rows in the club (the test also fails when the
  leader lookup is made to scan: 12 → 86 rows). The price of the indexes is **one more row
  written** per result (6 → 7 for a member's) and per new ranking entry (7 → 8, measured; one
  more again for a result that carries a `clientId`, §3 "2026-10-10");
  improving one's own entry should write no index row, since `member_id` does not change
  (not measured). The indexes are created with `IF NOT EXISTS` on every start like the other
  index sets, so no schema version carries them; the first start after an upgrade builds them
  from the existing rows (one read and one write per row, once).
- **A deleted result leaves a one-row mark.** `withdrawn_results (challenge_id, member_id)`
  is written by `DELETE /challenges/:id/results/me` (one row written, once per deleted
  result) and looked up by primary key only when a submission finds no result of the
  member's — one more primary-key lookup per first submission (not measured). The table
  is created with `IF NOT EXISTS`, so no schema version carries it; it grows by at most one
  row per member per challenge, and a member's own delete is the only writer.
- **The object's limiter is in memory.** An eviction (idle ~10 s, or a redeploy) forgets
  the current minute; the next minute is counted again. The contract's limits are
  "minimal" (club.md §5-1) and this is within that spirit.
- **Not verified, not relied on**: whether the zone's free plan includes a WAF rate
  limiting rule usable in front of the Worker. Worth checking before a Public launch.
- **A client cannot spoof the address.** Cloudflare answers any request that itself
  carries a `CF-Connecting-IP` header with its error 1000 ("DNS points to prohibited
  IP", an HTML 403) before the Worker runs — found the hard way when the measurement
  script sent the header it uses to vary addresses in workerd (§7).

## 6. Deploying and measuring — the product owner's part

The agent that wrote this never touched a Cloudflare account; these steps need one.
Steps 1–4 were done on 2026-10-02 (§7); step 5 is read the following day.

1. `pnpm install && pnpm build:worker` — bundles `src/worker/index.ts` exactly as
   `wrangler deploy` will (no account needed; CI runs this).
2. `pnpm exec wrangler login`, then `pnpm exec wrangler deploy`. The first deploy creates
   the `ClubObject` namespace with SQLite storage (immutable afterwards), the DNS record
   and the certificate for the custom domain in `wrangler.toml` (`club.pixapps.ai`).
3. `pnpm exec wrangler secret put CLUB_SETUP_KEY` with a long random string
   (for example `openssl rand -base64 32`). Optionally `CLUB_SECRET` the same way.
4. The round trip: `CLUB_URL=https://club.pixapps.ai CLUB_SETUP_KEY=… node
scripts/measure-rows.mjs` runs the same requests as §3 (claim → invite → join →
   challenge → result → records, then a 9-member club) and prints the round-trip times;
   the owner it creates is kept in `data/` so a rerun continues instead of claiming
   again. `pnpm exec wrangler tail --format json` alongside shows every invocation with
   its CPU time and any exception.
5. In the dashboard, the next day (metrics lag): **Workers & Pages → simple-games-club →
   Metrics** for Worker requests and CPU time; **Storage & Databases → Durable Objects**
   for object requests, duration (GB-s), rows read, rows written and stored bytes;
   **Billing** for the month's line items (which should read zero on the free plan).
6. Write what the dashboard says into §7, with the date and the number of requests sent.

## 7. Measured in production

Deployed 2026-10-02 to the account that holds pixapps.ai, on the Workers Free plan, at
`https://club.pixapps.ai`. Secrets set: `CLUB_SETUP_KEY` (twice — see below); no
`CLUB_SECRET`, so the object generated its own. (The free plan was the plan on that day;
the 2026-12-04 amendment at the top has what is reported since.)

### The round trip (2026-10-02, `scripts/measure-rows.mjs` against the deployment)

Resumed as the owner the claim had created; 114 requests, **0 server errors, 0 rate
limited**, every reply the contract's. The client sat behind a connection Cloudflare served
from Marseille (`cf-ray …-MRS`), so the object was created there too; the times below are
from that client, not from Japan.

| Step                      | Request                               | Status | Response bytes |  ms |
| ------------------------- | ------------------------------------- | -----: | -------------: | --: |
| health (first request)    | `GET /api/v1/health`                  |    200 |             34 | 576 |
| health                    | `GET /api/v1/health`                  |    200 |             34 | 518 |
| read invite               | `GET /api/v1/invite`                  |    200 |            101 | 167 |
| join                      | `POST /api/v1/join`                   |    201 |            255 | 184 |
| club (2 members)          | `GET /api/v1/club`                    |    200 |            486 | 167 |
| create challenge + result | `POST /api/v1/challenges`             |    201 |            285 | 187 |
| list challenges (1)       | `GET /api/v1/challenges`              |    200 |            288 | 165 |
| one challenge             | `GET /api/v1/challenges/:id`          |    200 |            286 | 161 |
| submit result             | `POST /api/v1/challenges/:id/results` |    201 |            163 | 181 |
| results (2)               | `GET /api/v1/challenges/:id/results`  |    200 |            329 | 168 |
| records (1 challenge)     | `GET /api/v1/records`                 |    200 |            171 | 161 |
| hosting                   | `GET /api/v1/hosting`                 |    200 |            105 | 158 |
| 401 (bad token)           | `GET /api/v1/club`                    |    401 |             78 | 159 |
| 409 (bad invite)          | `POST /api/v1/join`                   |    409 |             77 | 164 |
| 409 (second result)       | `POST /api/v1/challenges/:id/results` |    409 |             86 | 163 |

With 9 members, 10 challenges and 81 results: `GET /club` 163 ms, `GET /challenges`
183 ms, `GET /challenges/:id/results` 231 ms, `GET /records` 168 ms. Seeding took 95
requests in 18.4 s. Median over the run: **184 ms**; the two first requests carry the
connection setup and the object's cold start.

`wrangler tail` during the run (104 sampled invocations, 68 Worker and 36 object, all
`outcome: ok`, no exceptions, no error logs):

| Invocation            | CPU time p50 | CPU time p90 | CPU time max | Wall time p50 | Wall time p90 |
| --------------------- | -----------: | -----------: | -----------: | ------------: | ------------: |
| Worker (`stateless`)  |         0 ms |         0 ms |         1 ms |         37 ms |         41 ms |
| Object (`ClubObject`) |         0 ms |         1 ms |         1 ms |          2 ms |         24 ms |

The free plan's 10 ms of CPU per invocation is two orders of magnitude away. The
Worker's wall time is mostly waiting for the object.

### What went wrong on the way

- The first two runs died on the first authenticated `POST`: Cloudflare's error 1000,
  because the script sent a `CF-Connecting-IP` header of its own (§5). The second run's
  claim had already succeeded, so the deployment's first setup key was spent with no
  owner token saved; the key was re-set once (`wrangler secret put CLUB_SETUP_KEY`),
  the recovery club.md §8-3 describes, and the club now has two owners named "Yoh".
  The script now keeps the owner it creates and sends the header only to workerd.
- A `timeout` prefix is not available on macOS; `wrangler tail` ran without one.
- The new hostname was cached as non-existent by the local resolver for the zone's
  1,800 s negative TTL; the run used a resolver preload for that machine only.

### Dashboard figures

To be read the following day (metrics lag) and written here with the date.

_2026-12-04: no figure was ever written here; the row below is as it was left._

| Date       | Requests sent                                                | Worker requests (dashboard) | Object requests | Duration (GB-s) | Rows read | Rows written | Stored  | Billed  |
| ---------- | ------------------------------------------------------------ | --------------------------- | --------------- | --------------- | --------- | ------------ | ------- | ------- |
| 2026-10-02 | ≈ 140 (114 in the run, the rest probes and two aborted runs) | pending                     | pending         | pending         | pending   | pending      | pending | pending |

## 8. What this spike settles, and what it leaves open

Settled by the code and its tests:

- **A Durable Object satisfies club.md §5.** The 56 contract tests that run against the
  Node server run unchanged against the Worker in workerd and pass; the two files that
  do not are Node's static file server and Node's unit tests. The same round trip then
  ran against the real deployment with every reply as the contract says (§7).
- **One object per deployment is enough for the contract**, and the name is the only
  thing to change if it ever is not.
- **Limits are enforced from the first request** with the same code and numbers as
  Node (`src/limits.ts`), inside the object.
- **The free plan's ceiling is a stop, not a bill** (§4). That is settled for a free-plan
  deployment; club.pixapps.ai was reported on 2026-12-04 to be on the paid plan, where the
  free plan's daily quotas do not stop it and a spending limit would, if one is set (the
  amendment at the top).

Open, for PR C and for club.md §14 once §7 has numbers:

- The two growing reads (§3) need counts and records kept as rows before a Public room.
- Open joining for Public: how the first member token is issued (club.md §14-10 lists
  this; the Worker has every piece except the decision).
- Whether the daily puzzle is the Public leaderboard's axis.
- The Public member cap and display-name safeguards.
- The read-only, cached view for pixapps.ai (a Worker route with the Cache API; not
  started).
- Whether the Public deployment serves the web build at `/` at all, or only `/join`.
