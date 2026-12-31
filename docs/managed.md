# Managed Club Houses — implementation preview

The product contract is
[simple-games `docs/architecture/managed-clubs.md`](https://github.com/yosuke1024/simple-games/blob/main/docs/architecture/managed-clubs.md),
with the 2026-10-23 amendment in `docs/PRODUCT_PRINCIPLES.md`. This document explains
how to operate this implementation. It is not a launch announcement. The matching
client changes are required to expose the managed flows.

## Available scope

| Plan  | Active members per club, including the owner | Clubs per owner | Provisionable              |
| ----- | -------------------------------------------- | --------------- | -------------------------- |
| Trial | 10                                           | 1               | Yes; free self-service     |
| Basic | 50                                           | 3               | Yes                        |
| Plus  | 100                                          | 5               | No; future definition only |
| MAX   | Unlimited                                    | 100             | No; future definition only |

Members join without buying a plan. The owner controls discovery, admission
approval and enabled games. Public discovery returns club metadata, not member
records or albums. A private club needs an invite, and approval can independently
be required in either mode. New managed clubs start private.

Owner record summaries use one currently retained best record per active member;
they are not a full activity history, total-play counter or retention metric.
Daily comparisons require the same board identity. Owners can create at most
24 albums, each referencing at most 50 selected records. Removing a source record
or its member removes that source from subsequent album reads; the album does not
retain a separate copy of the score.

Trial is free with no automatic time limit. Trial owners can upgrade to Basic
without replacing their clubs, member identities, credentials or records.

Owners with **at least 50 current active memberships across their ready clubs**
receive ad removal on the owner devices where their access key is connected, while
their hosting entitlement is active. Each club's holder counts; pending, revoked
and provisioning memberships do not. These are club memberships, not deduplicated
people. The client owner screen shows the current count and benefit status. This
does not grant every member ad removal or create a permanent store purchase.

**No price, checkout or payment-provider integration is in this repository.**
Operators issue or change time-limited Basic entitlements through an authenticated
API. Where the 12-month pass is configured (see [12-month pass](#12-month-pass)), a
store purchase that this service has verified through remote-signaling also extends
a contract's Basic period; it does not renew, and there is no subscription. Without
a verified purchase the owner key cannot extend paid capacity or duration.

## Configuration and isolation

Cloudflare serves managed hosting from the existing deployment in `wrangler.toml`, on the
Public Club House's origin `https://club.pixapps.ai` (decision 2026-10-24: one Club House
service, not two addresses). Managed requests are `/api/v1/managed/*` and `/clubs/*`; the
Public club keeps `/api/*` and its own Durable Object. The managed classes are added as
migration `v2`; `v1` is never edited. `wrangler.staging.toml` is the same Worker on its
workers.dev address with its own objects and secrets, for walking a release through before
club.pixapps.ai changes. The one secret it shares with production is the pass verification
secret (see the pass settings below).

Before deploying `wrangler.toml` with managed hosting, put both managed secrets on the
`simple-games-club` Worker. Without them the managed routes answer 500; the Public club
is unaffected.

| Setting                                              | Purpose                                                                                                                                                                                                        |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLUB_MANAGED_ENABLED=1`                             | Explicitly enables the managed API                                                                                                                                                                             |
| `CLUB_MANAGED_SECRET`                                | Stable 32+ character secret for registry token hashes and derived holder credentials                                                                                                                           |
| `CLUB_MANAGED_ADMIN_KEY`                             | Separate 32+ character operator credential; must differ from the secret                                                                                                                                        |
| `CLUB_PUBLIC_ORIGIN`                                 | Public service origin for generated endpoints and invite links: `https://club.pixapps.ai`                                                                                                                      |
| `CLUB_CORS_ORIGINS`                                  | Allowed client origins; the managed example allows `https://pixapps.ai`                                                                                                                                        |
| Client `MANAGED_CLUBS_ENABLED`                       | Code constant in simple-games `ui/clubFeatures.ts`; the origin is the Public Club House's                                                                                                                      |
| `PASS_VERIFIER`                                      | Workers service binding to remote-signaling (`simple-games-remote-beta`); the pass verifier's target on Workers                                                                                                |
| `CLUB_PASS_VERIFICATION_URL`                         | remote-signaling's origin: `https:` on any host, or `http:` only on `localhost`/`127.0.0.1`; no credentials, path `/`, no query or fragment. The only target on Node; on Workers used only without the binding |
| `CLUB_PASS_VERIFICATION_SECRET`                      | Secret: remote-signaling's `PASS_VERIFICATION_SECRET`, 32–2,048 characters of `A-Za-z0-9_.-`; must differ from both managed secrets                                                                            |
| `CLUB_PASS_SEALING_SECRET`                           | Secret: 32+ characters, this deployment's own; must differ from both managed secrets and the verification secret, and stay stable                                                                              |
| `CLUB_PASS_PRODUCT_IOS`, `CLUB_PASS_PRODUCT_ANDROID` | The store product ids, `^[a-z0-9_.]{1,100}$`; both files set `club_pass_12m`                                                                                                                                   |
| `CLUB_PASS_CAP_PERCENT`                              | Absent → 100; an integer 3–100 scales the day caps and unpaid shares (`max(1, floor(default × p / 100))`); any other value disables the pass                                                                   |
| `CLUB_PASS_SALES`                                    | Absent or `open` → open; `ended` → ended; any other value → ended and one log line                                                                                                                             |
| `CLUB_PASS_TEST_PURCHASES`                           | `accept` accepts store test purchases; anything else, absent included, refuses them; both files set `accept`; a test pass's effect: [What a paying owner can keep](#what-a-paying-owner-can-keep), item 4      |
| `CLUB_PASS_RECOVER_PROOF_HOURS`                      | `recover`'s iOS proof window: absent → 24; an integer 0–8,760, `0` turning the rule off; any other value → 24 and one log line                                                                                 |

The pass settings are optional. Without all of them the pass routes answer
`enabled: false` or 404 `passes_disabled` and nothing else changes. Keep
`CLUB_PASS_SEALING_SECRET` stable: changing it makes stored references unreadable
(their re-checks then end with the `recheck_gave_up` mark) and stored order keys
unmatched. `wrangler.toml` and `wrangler.staging.toml` set the binding, both
products and `CLUB_PASS_TEST_PURCHASES = "accept"`; the two secrets are put on each
deployment:

```sh
wrangler secret put CLUB_PASS_VERIFICATION_SECRET
wrangler secret put CLUB_PASS_SEALING_SECRET
# staging: the same two lines with --config wrangler.staging.toml
```

The verification secret is the value remote-signaling holds as
`PASS_VERIFICATION_SECRET`; there is one remote-signaling, so production and staging
carry the same value for that one name. The sealing secret is each deployment's own.
Staging also sets `CLUB_PASS_CAP_PERCENT = "10"`: it calls the same remote-signaling,
whose daily budgets both deployments share.

Deploy order: remote-signaling with the ten-key pass answer (the version that
returns `orderId`, simple-games PR #345) must be deployed before this service is
configured for the pass; against the older nine-key answer every verification fails
the strict parse, purchases answer 503 and re-checks of live passes end with the
`recheck_gave_up` mark. The bound Worker must exist in the account before a file
that binds it is deployed.

Do not put either server secret in a client build. The client generates its own
Trial owner key, or receives an operator-issued key, then obtains separate member credentials scoped to each club. The directory
stores hashes rather than recoverable owner keys. The invite key that owners need
to share follows the existing club invite-storage contract.

The Worker routes managed requests through `ManagedDirectoryObject`, which checks
the registry and entitlement before opening `ManagedClubObject` for a known club.
Each club has its own SQLite database. Arbitrary club IDs do not allocate new clubs.
Discovery reads indexed registry metadata and does not fan out to every club.
Owner settings and membership changes synchronise that metadata. Visibility
changes hide the listing before the remote mutation; an uncertain acknowledgement
keeps it hidden until a successful retry, rather than showing stale public data.
Explicit owner reads refresh the bounded set of ready clubs before returning the
benefit count: at most one tenant read for Trial and three for Basic. They share
the membership-mutation locks. A failed refresh returns an error instead of a new
trusted stale count; ordinary gameplay requests do not add this fan-out.
Pass refund re-checks are the one exception: a due pass is re-checked after the
response of a request to its contract or clubs, never on a schedule (see
[Refund re-checks](#refund-re-checks)).

Node uses the same controller and tenant API, with a registry and per-club SQLite
files under `CLUB_DATA_DIR/managed`. The same contract tests exercise Node and
Cloudflare's workerd runtime. The registry is a shared control point in this first
implementation; its throughput has not been established for future MAX usage.

## Free Trial bootstrap

The iOS and Android apps start a free owner account and create clubs. Browser users can join via an invitation or the directory and open existing clubs. Existing owner keys still work. The web build omits signup, creation and purchase operations. For previously distributed web bundles, managed hosting rejects these routes for its own browser origin and configured web origins. This is a UI restriction, not client authentication.

`POST /api/v1/managed/trial` accepts an empty JSON object and
`Authorization: Bearer <new owner key>`. Generate 32 cryptographically random bytes
on the client and encode them as **64 lowercase hexadecimal characters**. Persist
the key with `pendingTrial: true` before the request; after a validated response,
clear that flag and save the returned owner benefit. The endpoint stores only the
hash and never echoes the key. Keys must not appear in URLs or logs.

The endpoint returns **201** for a new owner and **200** when the same key is
retried, both using the same `OwnerSpace` as `GET /owner`. This makes a lost reply
recoverable without creating an inaccessible owner or spending another club slot.
A rotated bootstrap key remains revoked: retrying it returns 401 instead of
creating a new Trial. The client provides explicit show/copy controls for private
key recovery; normal game backups exclude the key and the benefit cache.

New registrations are limited to **10 per IP per minute**; idempotent retries use
the existing owner request limit. The in-memory limiter is not a unique-person
check and resets when its process/object is recreated. One owner key receives one
Trial, but a person can generate multiple keys. This preview does not add e-mail,
accounts, fingerprinting or an identity-verification service. Assess abuse and
resource budgets before opening unrestricted production registration.

## Operator entitlement API

All paths in this section begin with `/api/v1/managed` and require
`Authorization: Bearer <CLUB_MANAGED_ADMIN_KEY>`. Use the request body for values;
never place credentials in URLs or logs. `reference` is an opaque billing/customer
reference containing only letters, digits, `_` and `-` (1–128 characters), not an
email address or other customer profile.

| Method and path                       | Input                                           | Result                                                                       |
| ------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------- |
| `POST /admin/owners`                  | `{reference, plan, validUntil}`; Trial or Basic | `{owner, ownerToken}`; the key is returned once                              |
| `GET /admin/owners?reference=...`     | Opaque reference                                | `{owner}`; 404 if unknown; never returns a key                               |
| `GET /admin/owners/:id`               | Owner ID                                        | `{owner}`; never returns a key                                               |
| `PATCH /admin/owners/:id`             | `{plan?, validUntil, force?}`                   | Renews, suspends or upgrades Trial to Basic; see [`force`](#operator-routes) |
| `POST /admin/owners/:id/rotate-token` | Empty object                                    | `{owner, ownerToken}` with a replacement key                                 |

`owner` includes `id`, `plan`, `validUntil` and current `status`. Provisioning the
same reference again returns `owner_exists` instead of creating another contract.
If the first response was lost, look up the reference and rotate the key. Hand the
key to the intended owner through an appropriate private channel. This repository
does not implement that delivery or a billing webhook. No store notification is
received; refunds are found by re-checks.

Trial uses `validUntil: null` for no expiration; operators may set a timestamp to
suspend it. Basic requires an ISO timestamp. Upgrade an existing Trial with
`{plan: "basic", validUntil: <ISO timestamp>}`. Registry-supplied capacity changes
existing clubs from ten to 50 members without rotating their credentials.
Capacity persists across tenant restarts and cannot be overridden by public
headers or rolled back by an older in-flight Trial request. Basic-to-Trial
downgrades return 409 `plan_unavailable`; Plus/MAX remain unavailable.

The registry migration replaces the former Basic-only constraints while preserving
owner IDs, hashes, references, credential versions, club rows and sequence order.
Interrupted rename/copy/drop stages are replayed safely on the next initialization.

Owners authenticate with their individual key at `GET /owner`, `POST /clubs` and
`POST /clubs/:id/connect`. Creating a club requires a `clientId` idempotency key;
retrying it uses the reserved slot instead of spending another club. Connect also
recovers a reserved club if provisioning was interrupted. Owner reconnect does not
add another member or discard existing member records.

### Operations statistics

`GET /admin/stats` answers how many owners and clubs exist, how many members each
club has and which clubs have reached their plan's member limit:

```sh
curl -sS -H "Authorization: Bearer $CLUB_MANAGED_ADMIN_KEY" https://club.pixapps.ai/api/v1/managed/admin/stats
```

The response is
`{generatedAt, owners: {total, trial, basic, active, expired}, clubs: {total, ready, provisioning, public, private, atCapacity}, passes: {applied, revoked, refundedBeforeApplied, test}, perClub}`.
Each `perClub` entry (oldest first) carries `id`, `name`, the holder's `plan` and
`ownerActive`, `createdAt`, `memberCount`, `maxMembers`, `atCapacity`, `visibility`,
`approvalRequired` and `status`. A club is at capacity when it is ready and
`memberCount >= maxMembers`. References and key hashes are never included, nor
pass references or order keys.

The four `passes` counts are: production passes applied to a
contract and not revoked; production passes revoked after they were applied;
production purchases refunded before they were applied; and test purchases in any
state. Rows are classified by whether they were ever applied, not by their contract,
so the rows of a deleted contract keep counting.

The endpoint is read-only and reads only the registry: it writes nothing and wakes
no club. `memberCount` is therefore the registry's cached value, refreshed when the
owner screen loads (`GET /owner` or a Trial retry) and on operations that sync the
directory (joins, approvals, member removal, settings and club edits). It can lag a
club whose last change did not reach the registry.

### Lost or compromised owner key

Rotate with the operator API, then deliver the new owner key and reconnect each
club from the client. Rotation invalidates the old global owner key and every
contract-holder member key. Holder member IDs and records remain unchanged;
ordinary members and separately delegated owners keep their own credentials.
An owner can also obtain a new key with a store purchase of the pass
(`POST /passes/recover`, see
[Owner key recovery with a purchase](#owner-key-recovery-with-a-purchase)); it runs
the same reissue as the operator rotation.

Credential versions only advance. Every managed club request carries the current
trusted credential version from the registry, so a partially failed rotation is
also applied before the next request is authorised. If the rotation response is
lost or returns an error, the operator can rotate again; do not assume the prior
key still works. Do not replace `CLUB_MANAGED_SECRET` as a substitute for this
procedure: it is also needed to authenticate existing stored hashes.

### Expiry and data access

Expiry hides clubs from the managed directory and blocks new clubs, joining,
invite issuance, approvals, challenges, result submissions and album creation with
403 `subscription_inactive`, except for the floor of an expired Basic contract below.
Existing members can still read and remove their records; owners can still inspect
clubs, adjust settings, reject requests and remove members or albums. The contract
holder cannot be removed by a delegated owner. Renewing re-enables usage without
creating a new club. The client retains a bounded outbox while hosting is
inactive rather than spending all retry attempts.

A verified `club_pass_7d` grants seven days and keeps existing play open for 24 hours after expiry. A verified `club_pass_30d` keeps existing games and record submission open for seven days after expiry. A verified `club_pass_12m` does so for 30 days. While paid time is continuous, each purchase adds time and retains the longest grace (1, 7 or 30 days). A purchase verified at or after expiry resets grace to the new product. Backdating during grace never consumes an entire purchase: a week bought seven or more days into annual grace starts on verification. Revoked periods never grant grace. The advertising benefit expires on time. New invitations, joins and club creation are subject to the free limits from expiry. After grace, members and history remain readable.

An expired Basic contract keeps what Trial allows on one club, its floor club: the
holder's oldest ready club, or its oldest reserved club when none is ready. While the
floor club has no more members than Trial's per-club limit, it keeps challenges, result
submissions, album creation and its directory listing; below that limit it also accepts
joins, invite issuance and approvals. Joins and approvals are judged by the club's own
member count, read just before the club is asked; the other checks use the directory's
cached count. At the limit, the directory asks the club, without changing anything, whether
an owner's approval would add a member. One that would not (the request is already approved,
rejected, expired or unknown, or its member was already written by an approval that was
interrupted) is passed through and gets the club's own answer: a retried or interrupted
approval is answered as approved, and any other gets the club's refusal. One that would add
a member is refused 403 `subscription_inactive`. The directory itself applies the club's
per-address join limit to joins at the
floor club before it asks the club, so the eleventh attempt in a minute from one address is
answered 429 by the directory. An approval at the floor club is checked against the club's
owners before anything else, so what is said above about approvals applies only to an
owner's; anyone else, or a request with no valid token, is answered 403
`subscription_inactive` by the directory and the club is not asked; an owner's approvals
there are counted by the directory at the club's per-member rate, so one over it in a
minute is answered 429 by the directory. A
holder with no club may create one, and a retry with its `clientId`
resumes it; only the floor club may finish provisioning. Every other club of the
holder, and the floor club above the limit, is blocked as described above; removing
members down to the limit restores the floor club's records and listing. A Trial has
no floor: a suspended Trial stays blocked.

Online membership is answered whatever the contract's state. For a club that an
expired Basic contract can no longer use (any club but the floor club, or the floor
club whose cached member count is above the limit; like the record checks, the mark can
lag until the next directory sync), a 200 answer of
`POST /api/v1/online-membership/status` adds `"stopped": true` as the last key of its
`club` object; the members are listed as before. No other answer is marked, including
`GET /api/v1/online-membership`. A remote-signaling version that reads this mark
refuses new matches in that club; until that version is deployed, the mark does not
change play, and the two have not been run together (see Validation and deployment
boundary).

Expiry does not erase club data. Whole-contract deletion, retention after
cancellation and the customer-facing cancellation flow are not implemented in this
preview and must be decided and implemented before paid launch; what happens to a
deleted contract's passes is decided (see
[Whole-contract deletion](#whole-contract-deletion)). Existing member record
deletion continues to work.

### Owner benefit response

`GET /owner` and `POST /trial` return the owner, dynamic plan limits, clubs and:

```ts
benefits: {
  adRemoval: {
    requiredMembers: 50;
    memberCount: number;
    active: boolean;
    validUntil: string | null;
  }
}
```

The count equals the sum of ready-club `memberCount` values in that response.
`active` requires both current active hosting and at least 50 memberships;
`validUntil` equals the owner's hosting expiration. Dropping below 50 or suspending
hosting disables the benefit when the client next checks the owner screen. Trial
cannot reach 50 within its capacity. The client keeps the last verified answer
until hosting expiry when offline, never writes it into the IAP purchase record,
and clears it on invalid credentials, key replacement/forgetting or local reset.
No background owner polling is added. Existing bought ad removal remains independent.

## 12-month pass

The same verifier and ledger support non-renewing 7-day and 30-day passes. With the standard annual product settings and `Accept: application/json; sg=2`, the service returns `products` (annual), `shortProducts` (30-day) and `weekProducts` (7-day). All three grant the same Basic capacity. Only store-verified product IDs set the period. Older clients still receive a 5-seat legacy Free card with its count capped for their strict parser. Membership and actual free capacity are ten including the owner.

`wrangler.toml` and `wrangler.staging.toml` bind `PASS_VERIFIER` to remote-signaling
and set the non-secret pass variables; the pass is enabled on a deployment only once
both secrets are put on it. No real store purchase has been verified by this code;
tests use a stubbed remote-signaling, and the service-binding call has not been made
from a deployed Worker.

The contract is simple-games `managed-clubs.md`「パスの API」 and §9. Paths begin
with `/api/v1/managed`. Errors have the usual `{error: {code, message}}` shape;
`pass_bound_elsewhere` adds the boolean `appliedElsewhere` inside `error`. Every
answer is `Cache-Control: no-store`. Request bodies must be `application/json` and at
most 34,000 bytes (413 `too_large`). This version has `GET /passes`,
`POST /passes/activate`, `POST /passes/recover` and the operator routes below.

A purchase proof is exactly `{platform: "ios", signedTransaction}` (the StoreKit 2
JWS: three base64url parts, at most 32,768 characters) or
`{platform: "android", purchaseToken}` (1–8,192 characters, no whitespace). On
`activate` an Android proof may add `"preconsume": true`, sent just before the app
consumes a purchase; `recover` takes no `preconsume`. Any other key or value is 400
`invalid_request`. An iOS proof
whose payload cannot be read, or lacks numeric transaction ids or a
`Production`/`Sandbox` environment, is 400 `purchase_invalid` before anything is
counted. The payload is read only to find the ledger row and to check that
remote-signaling's answer is about the same transaction; remote-signaling checks the
signature.

### `GET /passes` (owner key)

200 `{v: 1, enabled, sales, purchasable, products, binding, passes, owner}`:

| Key           | Configured                                                                                                                              | Not configured                |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `enabled`     | `true`                                                                                                                                  | `false`                       |
| `sales`       | `"open"` or `"ended"`                                                                                                                   | `null`                        |
| `purchasable` | `true` only while sales are open and the contract is Trial, expired, or ends within 12 UTC calendar months of now                       | `false`                       |
| `products`    | `{ios, android}` store product ids                                                                                                      | `null`                        |
| `binding`     | The contract's binding value, an upper-case UUID                                                                                        | `null`; none derived or saved |
| `passes`      | This contract's passes, earliest start first: `{id, platform, environment, productId, state, purchasedAt, appliedAt, startsAt, endsAt}` | The same                      |
| `owner`       | As in `GET /owner`                                                                                                                      | The same                      |

A pass item never carries the store reference, the order key, marks or re-check
bookkeeping. Errors: 401 `unauthorized`, 429 `rate_limited`. `purchasable` only
steers the app: a verified payment is never refused because of the time left, and
ended sales do not stop activation.

**The binding.** The binding value is derived from `CLUB_MANAGED_SECRET` and the
owner id, saved the first time a configured service answers `GET /passes`, and read
from the ledger afterwards; rotating the owner key does not change it. The app hands
it to the store (Apple `appAccountToken`, Google Play `obfuscatedAccountId`). A
purchase is applied only to the contract whose saved binding equals the one
remote-signaling reports for it: a purchase without one is 409 `pass_unbound`; any
other value, or a contract that has no saved binding yet, is 409
`pass_bound_elsewhere`.

### `POST /passes/activate` (owner key)

| Status | Body or code                                                | When                                                                                                                                                                                                                                              |
| ------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200    | `{v: 1, result: "applied", owner, limits, clubs, benefits}` | Applied by this request; the last four keys are those of `GET /owner`                                                                                                                                                                             |
| 200    | `{v: 1, result: "already-applied", …}`                      | Already applied to this contract                                                                                                                                                                                                                  |
| 202    | `{v: 1, result: "pending"}`                                 | The Android payment is not complete; nothing is stored, the attempt stays counted                                                                                                                                                                 |
| 400    | `invalid_request`                                           | Body shape or content type (413 `too_large` above 34,000 bytes)                                                                                                                                                                                   |
| 400    | `purchase_invalid`                                          | Unreadable iOS payload; remote-signaling answers the purchase is invalid or not found; a test purchase on a deployment set to refuse test purchases (`CLUB_PASS_TEST_PURCHASES`; nothing written)                                                 |
| 401    | `unauthorized`                                              | Bad key, or the key was replaced during the request                                                                                                                                                                                               |
| 404    | `passes_disabled`                                           | Not configured                                                                                                                                                                                                                                    |
| 409    | `pass_bound_elsewhere` + `appliedElsewhere`                 | The purchase's binding is not this contract's; `appliedElsewhere` says whether it was applied to another contract                                                                                                                                 |
| 409    | `pass_unbound`                                              | The purchase carries no binding                                                                                                                                                                                                                   |
| 409    | `pass_revoked`                                              | Refunded or revoked; never says on which contract                                                                                                                                                                                                 |
| 429    | `rate_limited`                                              | See [Limits](#limits)                                                                                                                                                                                                                             |
| 500    | `internal_error`                                            | Unexpected failure; the purchase may already be applied (the 200 answer is read from each club after the write). The app neither acknowledges nor consumes and offers to try again; if it was applied, sending it again answers `already-applied` |
| 503    | `pass_verification_unavailable`                             | A deployment day cap or unpaid share is used up; remote-signaling failed, timed out (25 s), answered malformed or about another product; see the log lines below                                                                                  |

A renewal starts at the current expiry while active or in grace. Otherwise the new pass starts at verification. The short pass covers exactly 30 days and the annual pass covers 12 calendar months in UTC (a start on 29 February ends on 28 February). The
contract becomes Basic with that expiry; clubs, members and keys are unchanged. One
purchase extends one contract once.

Some answers come from the ledger without asking remote-signaling and without
counting an attempt: an Android purchase already applied to this contract
(`already-applied`), applied to another contract or kept from a deleted one
(`pass_bound_elsewhere`, `appliedElsewhere: true`), or revoked (`pass_revoked`). An
iOS purchase is answered from the ledger only when its row is this contract's own
(`already-applied` or `pass_revoked`). When an iOS proof of a pass applied to this
contract carries another transaction id than the one stored, the pass is marked
`transaction_differs` once, whether the proof was answered from the ledger or the
row appeared while it was being verified. `preconsume` always asks remote-signaling,
except for a revoked purchase. A refund reported by remote-signaling is applied (see
[The refund rule](#the-refund-rule)) and answered 409 `pass_revoked` before any
binding is compared, whoever sent it.

### Owner key recovery with a purchase

`POST /passes/recover` takes no key: its body is a purchase proof without
`preconsume`, and the contract the purchase belongs to gets a new owner key.

| Status | Body or code                                              | When                                                                                                                                                                                                                                 |
| ------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 200    | `{v: 1, result: "recovered", applied, ownerToken, owner}` | A new owner key was issued; `ownerToken` is that key, shown only here; `applied` says whether this request also applied the purchase; `owner` is as in `GET /owner`                                                                  |
| 400    | `invalid_request`                                         | Body shape or content type (413 `too_large` above 34,000 bytes)                                                                                                                                                                      |
| 400    | `purchase_invalid`                                        | Unreadable iOS payload, or one without a numeric `signedDate`; remote-signaling answers the purchase is invalid; a test purchase on a deployment set to refuse test purchases (nothing written)                                      |
| 404    | `passes_disabled`                                         | Not configured                                                                                                                                                                                                                       |
| 404    | `pass_not_found`                                          | No contract is found for this proof; remote-signaling does not know the purchase, or its payment is not complete; the purchase's binding is missing or is not that contract's; the contract was just deleted                         |
| 409    | `pass_revoked`                                            | Refunded or revoked                                                                                                                                                                                                                  |
| 409    | `pass_proof_stale`                                        | The iOS proof was signed longer ago than the proof window (24 hours by default)                                                                                                                                                      |
| 429    | `rate_limited`                                            | Ten recoveries a minute from one sender, or the contract's ten verification calls of the UTC day; see [Limits](#limits)                                                                                                              |
| 429    | `recover_limited`                                         | Only: the contract's three key reissues of the UTC day are used up; the owner tries again after 00:00 UTC                                                                                                                            |
| 500    | `internal_error`                                          | Unexpected failure, for example a club that could not be re-keyed (below)                                                                                                                                                            |
| 503    | `pass_verification_unavailable`                           | The deployment's `recover` day cap or its unpaid share is used up; remote-signaling failed, timed out, answered malformed or about another product; another rotation replaced the new key before the answer, or reached a club first |

`recover` never answers 401: the caller has no key, and the app must not treat any
answer here as its stored key being refused.

The contract is found before anything is counted. An iOS proof is looked up by the
binding its payload carries (`appAccountToken`, compared without regard to case);
the pass ledger is not consulted for an iOS purchase until remote-signaling has
verified it, so a forged payload learns nothing about another contract's purchases.
A proof whose binding matches no contract is answered 404 without asking
remote-signaling. An Android contract is found only through a purchase already
applied to it: a revoked one is answered 409 `pass_revoked`, and an unknown one, or
one kept from a deleted contract, 404, both without asking remote-signaling. An iOS
purchase not yet applied is applied to the contract by the recovery (`applied:
true`) before the new key is issued.

The order that matters to an operator:

1. The sender limiter (10 a minute per client address), on every request.
2. The configuration (404 `passes_disabled`), then the body.
3. For iOS, the payload's `signedDate`: missing or not a number is 400
   `purchase_invalid`; older than the proof window is 409 `pass_proof_stale`.
   Neither is counted in the registry.
4. The contract, as above.
5. The registry counts, in one transaction, in this order: the contract's reissues of
   the UTC day (429 `recover_limited`), its verification calls of the UTC day (429
   `rate_limited`), the deployment's `recover` day cap, then, for an unpaid
   contract, the unpaid share (503 `pass_verification_unavailable`). An allowed
   request counts one verification call for the contract, one unit of the day cap
   and, when the contract is unpaid, one of the unpaid share. It does not count a
   reissue.
6. remote-signaling. A refund it reports is applied (see
   [The refund rule](#the-refund-rule)) and answered 409 `pass_revoked`. A pending
   purchase is 404 and nothing is stored. The purchase's binding must equal the
   contract's, otherwise 404.
7. One transaction: the contract is read again (404 if it is gone), the reissues of
   the day are checked again, the purchase is applied when needed (a purchase
   already applied records remote-signaling's answer, whether the store reports it
   acknowledged and the time it was verified, as `activate` does), the registry's
   owner key hash is replaced and one reissue is counted. The reissue counter is
   committed together with the key rotation, so a re-key that fails afterwards has
   still used one of the three daily reissues.
8. Each ready club is re-keyed at once, as the operator rotation does. A club that
   already holds a newer credential version, because another rotation won, refuses
   the one issued here; the answer is then 503.
9. When an iOS proof was already applied to the contract and carries another
   transaction id than the one stored, the pass is marked `transaction_differs` once.
   This does not change the answer. A recovery that stopped at step 8 writes no
   mark; the next recovery or `activate` with that proof does.
10. The contract is read last. If it is gone, or another rotation replaced the key
    meanwhile, the answer is 503 and the key issued here is never shown; otherwise 200.

Only step 7 counts a reissue: a 400, 404, 409 or 503 answer before it leaves the
three reissues of the day as they were. The old owner key stops working at step 7,
and the holder's member key in each club when that club is re-keyed.

Every successful recovery replaces the key, as two operator rotations in a row do.
When two recoveries of one contract are in flight, the one whose rotation commits
last holds the contract's key, and the other's 200 carried a key that has since been
replaced; the app does not send proofs in parallel.

A stop in the middle: when a club cannot be re-keyed in step 8, the new key and its
reissue are already committed, some clubs are re-keyed, the answer is 500
`internal_error` (503 when another rotation has replaced the key by then), and the
new key is never shown. The old owner key is already dead.
In a club not yet re-keyed, the holder's old member key dies at that club's next
forwarded request, because every forward carries the registry's current credential
version. The app offers to try again and, on the owner's action, sends the same proof
again; that is a second reissue. Three such failures in one UTC day leave the owner
with `recover_limited` until 00:00 UTC; the backup and the operator rotation remain.

The new key appears only in the 200 body: it is not logged and no error carries it.
The fixed log lines are those of `activate` below.

No pass answer is logged with request data. Besides lines naming a malformed pass
setting, the pass code writes only these fixed error lines:
`pass verifier answered another product` (a 503: the two services disagree on the
product ids), `pass verification refused: <code>` (a 503: one of remote-signaling's
fixed refusal codes other than its budget, invalid, not-found or unavailable ones) and
`pass reference could not be opened` (a stored reference could not be unsealed: on
`activate`, an iOS purchase is still answered from the ledger, without the
transaction id comparison; on a re-check, it counts as a failure). Re-checks add
`pass verification refused: budget` (remote-signaling's daily budget is used up; the
re-check waits a day), `pass recheck failed` (a deferred re-check threw; it is
counted as a failure) and `pass recheck scheduling failed` (the step that picks due
passes threw; the request is answered as usual).

### Limits

| Limit                                                                                | Value                                                                | Over it                                |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------- | -------------------------------------- |
| Owner routes, `GET /passes` and `activate` included                                  | 60 a minute per contract (memory)                                    | 429 `rate_limited`                     |
| `activate` attempts that reach remote-signaling, `preconsume` included, per contract | 6 per UTC clock hour and 24 per UTC day (registry)                   | 429 `rate_limited`                     |
| The deployment's day caps (UTC day, registry): one budget for all its contracts      | `activate` 450, `preconsume` 225 (defaults)                          | 503 `pass_verification_unavailable`    |
| The unpaid shares of those caps (registry)                                           | `activate` 300, `preconsume` 75 (defaults)                           | 503 `pass_verification_unavailable`    |
| Attempts of unpaid contracts per client address (memory, sliding)                    | 12 an hour; IPv6 counted by its /64, an IPv4-mapped address as IPv4  | 429 `rate_limited`                     |
| `recover` requests per client address (memory, sliding), every request               | 10 a minute; IPv6 counted by its /64, an IPv4-mapped address as IPv4 | 429 `rate_limited`                     |
| `recover` requests that reach remote-signaling, per contract                         | 10 per UTC day (registry)                                            | 429 `rate_limited`                     |
| Owner keys reissued by `recover`, per contract                                       | 3 per UTC day (registry)                                             | 429 `recover_limited`                  |
| The deployment's `recover` day cap (UTC day, registry)                               | 90 (default)                                                         | 503 `pass_verification_unavailable`    |
| Its unpaid share (registry)                                                          | 30 (default)                                                         | 503 `pass_verification_unavailable`    |
| The deployment's re-check day cap (UTC day, registry); no unpaid share               | 450 (default)                                                        | The re-check waits for a later request |
| Re-checks started by one request                                                     | 2                                                                    | The rest wait for a later request      |

A contract is unpaid when it has no applied production pass: every Trial, an
operator-granted Basic that never bought, one whose only production pass was
revoked, and one whose applied passes are all test purchases. The day caps and their
shares are defaults that `CLUB_PASS_CAP_PERCENT` scales (staging's 10 gives
`activate` 45, `preconsume` 22, re-checks 45, `recover` 9, and unpaid shares 30, 7
and 3); the per-contract counts are fixed. Refusals of `activate` come in this order: the contract's hour,
its day, the deployment's day cap, the unpaid share, then the address limiter, which
is consulted only for an attempt the registry counts allow, so a refused attempt
spends no address unit. `recover`'s order is given in
[Owner key recovery with a purchase](#owner-key-recovery-with-a-purchase); its
sender limiter answers every request first, whatever it names. A counted attempt is
never returned, whatever the answer, `pending` included.

**What the per-address limits are worth.** The per-address limiters (the unpaid one,
`recover`'s and the Trial registration limiter) live in the memory of the directory
object (Workers) or the process (Node) and are emptied by an eviction or a restart.
The guarantees are the registry counts (the day caps, the unpaid shares, the
per-contract hourly and daily counts and `recover`'s per-contract counts), which
survive both; an address limiter only raises the cost of an attack while it stays in
memory. Its client address is `CF-Connecting-IP` on Workers (`X-Forwarded-For` only
with `CLUB_TRUST_PROXY=1`); on Node it is the first `X-Forwarded-For` hop unless
`CLUB_TRUST_PROXY=0`, so behind a proxy that appends to that header, or with no proxy
at all, a caller chooses its own key: it can spread attempts over invented addresses
or spend someone else's allowance.

An attempt is counted in the UTC clock hour and day it arrived in. One that arrives
in an hour two or more before the latest hour any contract was counted in is answered
429 `rate_limited` and counts nothing, because the rows of its own hour may already
be gone; the day counts follow the same rule with days, `recover`'s included, each
with its own answer (429 `recover_limited` for the reissues, 429 `rate_limited` for
the verification calls, 503 `pass_verification_unavailable` for the day cap and the
unpaid share). With a correct clock only a
request held open for more than an hour meets this. On the Node server, a host clock
that ran ahead and was set back answers every contract's attempts that would reach
remote-signaling this way until its clock hour is within one of the latest hour
counted in.

### Free Trial keys, paid contracts and the daily caps

1. The Trial registration limiter is keyed by the full address: one IPv4 address
   gets 10 new Trial keys a minute, and a party that controls an IPv6 /64 is not
   limited by it at all. Like every per-address limiter it lives in memory, and on
   Node the address is the caller's choice unless a proxy overwrites
   `X-Forwarded-For` (above).
2. A forged iOS proof costs remote-signaling nothing (it refuses it before any store
   read and does not charge it to its budget), but this service counts it before the
   call. So the deployment's own caps, not the store budget, are what such a party
   can use up.
3. What using up the unpaid shares does: first purchases share them (300 `activate`
   and 75 `preconsume` at 100 %), and when they are used up a first purchase answers
   503 until 00:00 UTC. An unacknowledged Google Play purchase is refunded by Play
   after three days, so a party that keeps the unpaid share used up for three UTC days
   in a row turns first Android purchases of those days into automatic refunds. It
   takes 13 free Trial contracts at 24 attempts each to use up the `activate` share
   over a day, 16 for `activate` and `preconsume` together (50 and 63 within a single
   hour, at 6 each); one IPv4 address mints them in two minutes. The unpaid address
   limiter allows one address at most 12 × 24 = 288 attempts a day, so a day needs at
   least two addresses while the object stays in memory; after an eviction or a
   restart, or on Node with invented addresses, the shares are the only bound.
4. Owners of unpaid contracts who share one IPv4 address (carrier-grade NAT) share
   its 12 attempts an hour.
5. The part of each cap left beyond the unpaid share (150 `activate` and 150
   `preconsume` units at 100 %) can be used up only by contracts that hold an applied
   production pass themselves, each bounded by 24 attempts a UTC day. Nothing counts
   that part separately, so using it up means filling the whole day cap: for
   `activate`, 7 purchases together with 13 free Trial keys, or 19 purchases alone;
   for `preconsume`, 7 purchases with 4 Trial keys, or 10 alone; for both, 13
   purchases with 16 Trial keys, or 29 alone; for `recover` (10 calls a UTC day per
   contract), 6 purchases with 3 Trial bindings, or 9 alone. While those passes stay
   applied the same contracts can repeat this every day; a refund removes the paid
   status only once a re-check or a `preconsume` of the same purchase finds it, and
   an applied production pass keeps its contract paid after its 12 months too, until
   it is revoked. These purchases and the free Trial keys are the whole cost.

### What a paying owner can keep

These are accepted limits; nothing here tries to close them.

1. **The time between a refund and the re-check that finds it is kept.** The refund
   arithmetic cuts at the moment the refund is found, so the days between the refund
   and its detection are never subtracted. A re-check runs only when a request
   reaches the contract or its clubs.
2. **A refund made after a pass's last re-check is never found automatically**; the
   contract keeps the rest of that pass's 12 months unless the operator acts. The
   last re-check is the first one answered 90 days or more after applying: at day 90
   on a contract in use, and at the next request, however late, on a contract nobody
   reached around then. That late re-check finds a refund whenever it was made.
3. **Buying, refunding and buying again keeps the detection delay on every cycle.**
   With the refund made at once: about 3 days for an acknowledged Android or an iOS
   pass (found at the first re-check), about 3 days 6 hours for an Android pass the
   app never acknowledges (Play returns the payment by itself). A refund made just
   after a later re-check is found up to 14 days later (3 days after day 87). Each
   cycle needs a store payment; the per-contract limits do not bound it.
4. **A test pass counts as applied**: it extends the contract by 12 months like a
   production pass until a re-check finds it refunded (a license tester's
   unacknowledged purchase is refunded by Play and found at 3 days 6 hours) or the
   operator revokes it with `POST /admin/passes/:id/revoke`. It does not make the
   contract paid for the limits above. Test purchases are made by App Review and by
   the people the publisher lets in: TestFlight testers, Play license testers and the
   publisher's own sandbox accounts.

### The refund rule

A refund is found by a re-check (see [Refund re-checks](#refund-re-checks)), or
earlier when that purchase is sent again to `POST /passes/activate` (normally the
app's `preconsume` send on Android) or to `POST /passes/recover`. A test pass can
also be revoked by the operator. A refund made in a store console, or one Apple
reports, changes nothing here until one of these finds it.

When remote-signaling reports a refund of a pass applied to a live contract, the
pass is revoked and its sealed reference cleared. Whether time is taken back depends
on whether the contract's ledger is **consistent**: its applied passes do not
overlap, and the expiry is at or after the last applied pass's end.

- Consistent: the unexpired part of the refunded pass (from the later of its start
  and now, to its end) is subtracted from the expiry, and every later pass moves
  earlier by the same length (in milliseconds, not calendar months). The expiry never
  moves before the moment the refund was found.
- Not consistent: nothing is subtracted or moved, and the pass is marked
  `refund_review`. Every refund on that contract goes to review until the ledger is
  consistent again.

A lowering that cuts into a pass's interval makes the ledger inconsistent, whether it
was forced, raced an activation, or was made by older code. A refund of a purchase
that was never applied is kept as a revoked row with no contract. A revoked pass
never becomes applied again.

**Settling a `refund_review`.** The pass was revoked without changing the expiry. Set
the expiry from the contract as it is now: the end of the last remaining applied
pass (or the present moment when none remains), plus any time you mean to grant,
with `force: true` when that lowers the current expiry. Never subtract the reviewed
pass's stored interval: after other refunds on the contract it no longer says how
much is left. No operator route lists one contract's passes: take `ownerId` from
`GET /admin/passes/:id`, then read the passes from the owner's own `GET /passes`
answer or, on Node, from `managed_passes` in the registry (rows with that
`owner_id`, `state = 'applied'` and `applied_at` set).

### Refund re-checks

Each applied pass is asked about again, through remote-signaling's look-up of the
stored reference, at fixed points after it was applied: 3, 17, 31, 45, 59, 73, 87
and 90 days. The first point of an Android pass the store did not report
acknowledged is 3 days 6 hours, after Play's automatic refund. The points are fixed
from the time of applying, so a contract nobody reached for weeks does one re-check
at its next request, not a burst; an overdue re-check is done late, never dropped.
The first re-check answered 90 days or more after applying is the last: after it a
pass is not asked about again.

Nothing runs on a schedule. A due pass is re-checked only when a request reaches its
contract or its clubs: `GET /owner`, `POST /trial` with an existing key,
`POST /clubs`, `POST /clubs/:id/connect`, `GET /passes`, `POST /passes/activate`,
and every request forwarded to one of the contract's clubs (before the club's own
checks, so a request the club refuses still counts). `recover`, the operator routes
and the directory do not start one. A request reads the due passes without a write
transaction; when one is due it takes, in one transaction and at most 2 per
request, a unit of the deployment's re-check day cap (450 by default, no unpaid
share) and a one-hour lease on the pass. The re-check starts with the request, and
the answer does not wait for it; the times it records are the request's arrival
time. A re-check never delays or fails its request: when picking due passes fails,
the request is answered as usual and the line `pass recheck scheduling failed` is
logged.

When remote-signaling answers, the pass is read again, and nothing is written unless
it is still applied to the same contract. A result is written only by the re-check
that still holds the pass's lease, except a refund, which always applies. Then:

| remote-signaling answers                                                            | Effect                                                                                |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Purchased                                                                           | Verified now; acknowledgement recorded; failures reset; the next point                |
| Refunded                                                                            | The refund rule above: revoked, with the unexpired part subtracted or `refund_review` |
| Not found                                                                           | Mark `store_not_found`; not asked again; not a refund                                 |
| Invalid                                                                             | Mark `store_invalid`; not asked again                                                 |
| Another product, its budget used up, or one of its configuration refusals           | Asked again a day later, not a failure; one of the fixed log lines above              |
| Pending, unavailable, a timeout, a malformed answer, or a reference that won't open | One failure; asked again a day later                                                  |

At the 7th failure in a row the pass gets the mark `recheck_gave_up` and is not asked
again. A re-check that throws is logged as `pass recheck failed` and counted as a
failure while the pass still carries its lease. On Workers a re-check runs under
`waitUntil`; one that is cut off leaves its lease, and a request after the lease
expires picks the pass again. On Node the server waits for running re-checks before
it closes the database, for at most the five seconds its shutdown allows; one cut
off there keeps its lease until it expires, as on Workers. Ended sales do not stop
re-checks, and existing test passes are re-checked on a deployment that refuses new
test purchases.

What to do about each mark:

- `recheck_gave_up`: remote-signaling could not answer for this pass seven times in a
  row (or its stored reference no longer opens). Check the configuration and
  remote-signaling, then look the purchase up in the store console. Nothing restarts
  re-checks for that pass; a refund is settled by hand as a `refund_review` is.
- `store_not_found`: remote-signaling reports the store does not know the purchase.
  Look it up in the store console; settle a refund as a `refund_review`.
- `store_invalid`: the store, through remote-signaling, reports the purchase invalid.
  Look it up in Google Play Console or with Apple's tools; settle a refund as a
  `refund_review`.

### Operator routes

All need `Authorization: Bearer <CLUB_MANAGED_ADMIN_KEY>` (401 `unauthorized`
otherwise).

| Method and path                                    | Input                               | Result                                                                                                                                        |
| -------------------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/passes/:id`                            | —                                   | `{pass, marks: [{kind, createdAt}]}`, the pass's own marks oldest first; 404 `not_found` for an unknown id                                    |
| `GET /admin/passes?filter=test\|marked&after=<id>` | —                                   | `{passes, nextCursor}`, 50 a page by id; `nextCursor` is the page's last id when another page follows, else `null`                            |
| `POST /admin/passes/lookup`                        | Exactly one store reference (below) | `{passes}`, empty when nothing matches                                                                                                        |
| `POST /admin/passes/:id/revoke`                    | — (any body is ignored)             | Test purchases only: `{pass}` after the refund rule; again the same answer; 403 `forbidden` for production; 404 `not_found` for an unknown id |
| `PATCH /admin/owners/:id`                          | `{plan?, validUntil, force?}`       | As before, with the `force` rule below                                                                                                        |

`filter` is required: `test` lists test purchases, `marked` passes with at least one
mark. Any other value, or a cursor that is not a pass id, is 400 `invalid_request`.
A path whose id is not 32 lower-case hex characters is not a route (404
`not_found`). The two `GET` routes and `revoke` answer whether or not the pass
settings are present, because rows outlive the configuration. `revoke` applies the
refund rule to a test pass as a found refund would (time subtracted and later passes
moved, or `refund_review`); a pass already revoked is answered as it is. A production
pass is revoked only by a refund that remote-signaling reports. `lookup` needs the
complete pass configuration and answers 404 `passes_disabled` without it. Its body
is exactly one of `{platform: "android", orderId}` (the Google Play order id as the
store prints it), `{platform: "android", purchaseToken}` or
`{platform: "ios", originalTransactionId}` (digits); anything else is 400
`invalid_request`. Both test and production are searched. The reference goes in the
body, never the URL, and is neither echoed nor logged. Turn an Apple order number
into its original transaction id with Apple's own tools first.

The operator's pass is
`{id, ownerId, platform, environment, productId, state, purchasedAt, appliedAt, startsAt, endsAt, acknowledged, verifiedAt, nextCheck, checkFailures}`,
never the sealed reference or the order key; `ownerId` is `null` for a purchase
refunded before it was applied and for a deleted contract's rows.
`GET /admin/passes/:id` and `POST /admin/passes/:id/revoke` carry the pass id (a
hash, not a store reference) in their path, so the Node request log prints it.

**`force`.** `force` must be absent or a boolean on every deployment (400
`invalid_request` otherwise). Lowering the expiry of a contract that has at least
one applied pass (any environment, past intervals included) below its current value
answers 409 `force_required` and writes nothing, unless `force: true`. The rule
holds whether or not the pass settings are present: a ledger with rows is enough.
Raising the expiry or setting the same value needs no force. A forced lowering
writes the expiry and the contract's `force_lowered` mark in one transaction; the
mark keeps the time of the latest forced lowering. No route shows `force_lowered`:
`GET /admin/passes/:id` returns a pass's own marks only, so the mark stays in the
registry and cannot be read through the API.

| Mark                  | On       | Written when                                                                              |
| --------------------- | -------- | ----------------------------------------------------------------------------------------- |
| `transaction_differs` | Pass     | An iOS proof of an applied pass carries another transaction id than the one stored        |
| `refund_review`       | Pass     | A refund was found while the contract's ledger was not consistent; nothing was subtracted |
| `force_lowered`       | Contract | `PATCH … force: true` lowered the expiry of a contract with an applied pass               |
| `recheck_gave_up`     | Pass     | The 7th re-check failure in a row                                                         |
| `store_not_found`     | Pass     | A re-check was answered that the store does not know the purchase                         |
| `store_invalid`       | Pass     | A re-check was answered that the purchase is invalid                                      |

Marks are history; no route clears them.

### What the ledger keeps

Per purchase: its id (a hash of platform, environment, app, product and the store
reference — the Apple original transaction id or the Play purchase token), the
contract, platform, test or production, product, the store's purchase time, when it
was applied, its interval, whether the store reports it acknowledged, its state, when
the last verified answer was acted on, re-check bookkeeping (the next re-check and
the failures in a row),
the store reference sealed with AES-GCM (the applied proof's Apple transaction id or
the Play token), and, when remote-signaling returned a Google order id, a keyed hash
of it. Per contract: the binding value. Counters: bucket, contract id or call kind,
hour or day and count; a count keeps its bucket's current and previous period and
deletes older ones, so a request that arrived just before the hour or the UTC day
turned is still charged against its own period. Marks: kind, pass or contract, time.

Never stored and never logged: the signed transaction; a purchase token, transaction
id or order id in clear; the payload's `appAccountToken` (only the club's own
binding is kept); store account or device ids; IP addresses in the registry (the
address limiter keeps its keys, an IPv4 address in clear and an IPv6 address as its
/64, in memory until the process or directory object restarts or is evicted, or
until it drops stale keys after holding 10,000); request bodies; remote-signaling's
answers; anything about a pending purchase. The pass code logs only fixed lines.

**Rollback.** An older version ignores the four pass tables and starts normally.
Contracts already extended keep their expiry. The older code ignores `force` and
writes no mark, so while rolled back, do not lower the expiry of a contract with an
applied pass: a lowering then that cuts into a pass sends that contract's refunds to
review.

### Whole-contract deletion

Decided (simple-games `managed-clubs.md` §9, `club.md` §14 decision 59): a deleted
contract's pass rows are kept, without their contract. There is no route. This is a
Node runbook for the pass part of a deletion; run it with the server stopped,
against `CLUB_DATA_DIR/managed/directory.sqlite`, in one transaction, before
anything else of the contract is removed. In the `sqlite3` shell, bind the owner id
first with `.parameter set :owner '<owner id>'`. This repository has no means to run
it on Workers: the directory object exposes only its routes, and a route for
deletion would be a later change.

```sql
BEGIN IMMEDIATE;
UPDATE managed_passes
   SET owner_id = NULL, reference_sealed = NULL, order_key = NULL, next_check = NULL
 WHERE owner_id = :owner;
DELETE FROM managed_pass_marks WHERE owner_id = :owner;
DELETE FROM managed_pass_bindings WHERE owner_id = :owner;
COMMIT;
```

Removing the contract itself (its owner row, its clubs' registry rows and each
club's own database, `CLUB_DATA_DIR/managed/<club id>.sqlite`) is not described
here: whole-contract deletion is not implemented (see
[Expiry and data access](#expiry-and-data-access)).

A kept row keeps its id, platform, environment, product, state, times, interval,
acknowledgement, re-check failures and its pass marks; it loses its contract, sealed
reference, order-key hash and next re-check. The contract's binding and its
`force_lowered` mark are deleted, so nothing in a kept row says whose it was.
Counter rows that name the contract are left until a count in their bucket two
periods later (a count keeps the current and the previous period). The statistics
keep counting the rows. A refund found later on a kept row only changes its state
and the time it was last verified; no expiry moves.

When another contract sends such a purchase again, an Android purchase is answered
from the ledger with 409 `pass_bound_elsewhere`, `appliedElsewhere: true`; an iOS
purchase gets the same answer after remote-signaling has verified it; a revoked one
gets 409 `pass_revoked`. No answer separates "applied to another live contract" from
"applied to a deleted contract". `POST /passes/recover` finds no contract for such a
purchase: an Android one is answered 404 `pass_not_found` without asking
remote-signaling, and an iOS proof carries a binding that no longer exists, which is
answered the same way.

## Validation and deployment boundary

`pnpm test` runs the shared API contract against both Node and Workers, including
Trial bootstrap/idempotency, quota races, upgrades with preserved records and keys,
admission, private discovery, cross-club credential isolation, 49/50-member benefit
transitions, expiry, the floor after Basic expiry and the stopped membership mark,
reconnect, credential rotation and deletion propagation, and the pass ledger,
activation, owner key recovery, the operator's `force` and test-pass revoke, and
refund re-checks (their triggers, points, lease, day cap and every answer) against a
stubbed remote-signaling. Store-level
crash and concurrency tests run on Node, as do the pass ledger's own tests: the
transaction blocks and their rollback, the refund rule's worked examples and the
whole-contract deletion statements, and the recovery's reissue block and its
re-key loop (a club that fails midway, a rotation that wins meanwhile, a request held
across 00:00 UTC), and re-checks whose blocks or deferral fail, that race an
`activate` of the same refund, and the Node server waiting for them before it closes.
On Workers the tests wait for a re-check by polling, since `waitUntil` gives them
nothing to wait on. remote-signaling's reading of the stopped mark is
tested only on its side, against a stubbed club; the two services have not been run
together, neither for that mark nor for the pass, no real store has answered the
pass code, and the service binding has not been called from a deployed Worker. On Workers no test observes the `force_lowered` mark or the rollback of a
forced lowering's block (those registry-level tests run on Node), and no test covers
the Workers transaction wrapper's refusal of asynchronous or nested blocks.
`pnpm typecheck`, `pnpm lint` and
`pnpm format:check` cover the source. `pnpm build:worker` and `pnpm build:staging`
are dry runs and do not deploy; they print the `PASS_VERIFIER` binding and the pass
variables of each file. CI performs both Worker builds.

No production deployment, secret configuration, customer entitlement or charge is
created by this change. Keep managed UI opt-in until the matching server is ready.
The client includes new translated admission/consent text; its required human
review approvals and real-device/production-origin checks remain release gates.

## Cost and release follow-up

The existing `/api/v1/public` feed now uses `Cache-Control: no-store` and bypasses
the former five-minute Worker Cache API path, so newly private clubs are not
exposed through a stale feed. This materially changes the public feed's read cost.
The historical measurements in [cloudflare.md](cloudflare.md) do not establish
the cost of this version. Managed traffic adds registry work and a second object
hop; record summaries read retained records rather than precomputed usage totals.

Before enabling a paid service, measure realistic request rates, SQLite reads and
writes, object duration and stored data for Basic clubs, including public-feed
traffic, free Trial creation/retention and the bounded owner-benefit refresh reads.
Choose pricing and billing rules from those measurements, complete the 12-month pass
and the cancellation and retention rules, and complete translation and device
review. Plus and MAX stay unavailable until their capacity and cost bounds have been
demonstrated. The code does not assert that any proposed price covers costs.
