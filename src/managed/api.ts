/** Managed contracts, tenancy, and public directory. Identical on Node and Workers. */
import {
  bearerToken,
  hashToken,
  MEMBER_TOKEN_BYTES,
  newId,
  randomToken,
  safeEqual,
} from '../auth/tokens.js';
import type { ApiRequest, ApiResponse } from '../http/api.js';
import { API_VERSION_HEADER, API_VERSION_VALUE } from '../http/api.js';
import { readBytes, readJsonObject, type JsonObject } from '../http/body.js';
import { corsHeaders } from '../http/cors.js';
import {
  ApiError,
  forbidden,
  invalidRequest,
  notFound,
  rateLimited,
  unauthorized,
} from '../http/errors.js';
import { RateLimiter } from '../http/rateLimit.js';
import { DEFAULT_LIMITS } from '../limits.js';
import * as v from '../validate.js';
import {
  active,
  FLOOR_CLUBS,
  FLOOR_MEMBERS,
  floorClubId,
  graceUntil,
  isRequestId,
  lapsed,
  markStopped,
} from './floor.js';
import {
  AD_REMOVAL_MEMBERS,
  MANAGED_CLUB_PATH,
  MANAGED_PLANS,
  MANAGED_PREFIX,
  planOf,
  type ManagedPlanId,
} from './plans.js';
import { UNPAID_ADDRESS_PER_HOUR, type PassSettings } from './pass.js';
import type { PassLedger } from './passLedger.js';
import {
  activatePass,
  adminPass,
  adminPassList,
  adminPassLookup,
  adminPassRevoke,
  forceRequired,
  getPasses,
  passStats,
  recoverPass,
  renewOwnerGuarded,
  scheduleRechecks,
  type Defer,
  type PassContext,
} from './passRoutes.js';
import type { PassFetch } from './passVerifier.js';
import { ManagedStore, type ManagedClub, type ManagedOwner } from './store.js';
import { managedMemberToken, type ManagedTransport } from './tenant.js';

export interface ManagedConfig {
  /** Separate, stable secret for directory token hashes and reconnect credentials. */
  secret: string;
  /** Operator credential, never included in a client build or response. */
  adminKey: string;
  corsOrigins: readonly string[];
}

export interface ManagedApi {
  handle(request: ApiRequest): Promise<ApiResponse>;
}

export const managedConfigFrom = (
  env: {
    CLUB_MANAGED_ENABLED?: string;
    CLUB_MANAGED_SECRET?: string;
    CLUB_MANAGED_ADMIN_KEY?: string;
  },
  corsOrigins: readonly string[],
): ManagedConfig | null => {
  if (env.CLUB_MANAGED_ENABLED !== '1') return null;
  const secret = env.CLUB_MANAGED_SECRET?.trim() ?? '';
  const adminKey = env.CLUB_MANAGED_ADMIN_KEY?.trim() ?? '';
  if (secret.length < 32 || adminKey.length < 32) {
    throw new Error('managed hosting requires separate 32+ character secrets');
  }
  if (secret === adminKey) throw new Error('managed secrets must be different');
  return { secret, adminKey, corsOrigins };
};

const ownerShape = (owner: ManagedOwner, now: Date) => ({
  id: owner.id,
  plan: owner.plan,
  validUntil: owner.validUntil,
  status: active(owner, now) ? ('active' as const) : ('expired' as const),
});

const clubShape = (club: ManagedClub, origin: string) => ({
  id: club.id,
  name: club.name,
  endpoint: `${origin}/clubs/${club.id}`,
  createdAt: club.createdAt,
  memberCount: club.memberCount,
  visibility: club.visibility,
  approvalRequired: club.approvalRequired,
  allowedGameIds: club.allowedGameIds,
  status: club.status,
});

const futurePlan = (): ApiError =>
  new ApiError(409, 'plan_unavailable', 'only Trial and Basic are available');
const inactive = (): ApiError =>
  new ApiError(403, 'subscription_inactive', 'the hosting entitlement has expired');

function validUntil(plan: ManagedPlanId, value: unknown): string | null {
  if (value === null && plan === 'trial') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    throw invalidRequest('validUntil must be an ISO date and time');
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()))
    throw invalidRequest('validUntil must be an ISO date and time');
  return date.toISOString();
}

/** Expiry stops new hosting usage, while keeping record access and deletion available. */
function entitledUse(method: string, path: string): 'admission' | 'invite' | 'record' | null {
  if (method !== 'POST') return null;
  if (path === '/api/v1/join' || /^\/api\/v1\/join-requests\/[^/]+\/approve$/.test(path))
    return 'admission';
  if (path === '/api/v1/invite') return 'invite';
  if (
    path === '/api/v1/challenges' ||
    path === '/api/v1/rankings/results' ||
    path === '/api/v1/albums' ||
    /^\/api\/v1\/challenges\/[^/]+\/results$/.test(path)
  )
    return 'record';
  return null;
}

/** Only membership and owner settings affect discovery; game submissions never fan out. */
function changesDirectory(method: string, path: string): boolean {
  return (
    (method === 'PATCH' && (path === '/api/v1/settings' || path === '/api/v1/club')) ||
    (method === 'POST' &&
      (path === '/api/v1/join' || /^\/api\/v1\/join-requests\/[^/]+\/approve$/.test(path))) ||
    (method === 'DELETE' && /^\/api\/v1\/members\/[^/]+$/.test(path))
  );
}

export function createManagedApi(options: {
  store: ManagedStore;
  config: ManagedConfig;
  transport: ManagedTransport;
  /** The pass ledger, its settings and the verifier transport; absent where nothing built them. */
  passes?: { ledger: PassLedger; settings: PassSettings; verifier: PassFetch | null } | null;
  /**
   * Starts work alongside a request that the answer does not wait for: the pass refund re-checks,
   * the one thing this service does beyond answering. Without it nothing is re-checked.
   */
  defer?: Defer;
}): ManagedApi {
  const { store, config, transport } = options;
  const defer = options.defer ?? null;
  // Without a ledger the service has no pass routes at all: 404 `not_found`.
  const passes = options.passes ?? null;
  const ownerLimiter = new RateLimiter(60, 60_000);
  const publicLimiter = new RateLimiter(60, 60_000);
  const trialLimiter = new RateLimiter(10, 60_000);
  // Owner key recovery needs no key, so its sender is all there is to count in front of the
  // tables; keyed by `addressKey`, so one IPv6 subscriber's /64 is one sender.
  const recoverLimiter = new RateLimiter(10, 60_000);
  // Contracts without a paid pass: verification attempts per client address, beside the tables'
  // own counts. Memory only, so the tables, not this, are what survives a restart.
  const unpaidAddressLimiter = new RateLimiter(UNPAID_ADDRESS_PER_HOUR, 3_600_000);
  // A floor join asks the club before it is forwarded, and the club's own join limit sits
  // behind that forward. This applies the same number in front of the question, per club
  // and client address (the club's own join limit is per club, so one club's count must
  // not block another's).
  const floorJoinLimiter = new RateLimiter(DEFAULT_LIMITS.ipPerMinute, 60_000);
  // A floor approval the directory refuses never reaches the club's own per-member limit.
  // This counts an owner's floor approvals at the same rate, per club and token (a token
  // is one member's); only after the owner check, so no unverified token is ever a key.
  const floorApprovalLimiter = new RateLimiter(DEFAULT_LIMITS.memberPerMinute, 60_000);
  const clubMutations = new Map<string, Promise<void>>();

  // The directory and a tenant are different databases. Keep each metadata mutation and
  // its acknowledgement together, so a delayed public snapshot cannot republish a club
  // after another request made it private. Ordinary tenant reads and result submissions
  // never take this lock; the explicit owner-benefit refresh shares it with mutations.
  const withClubMutation = async <T>(clubId: string, action: () => Promise<T>): Promise<T> => {
    const previous = clubMutations.get(clubId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    clubMutations.set(clubId, current);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (clubMutations.get(clubId) === current) clubMutations.delete(clubId);
    }
  };

  /**
   * A new owner key, shared by the operator's rotation and a recovery with a purchase. `rotate`
   * names the new key and returns the rotated owner row; it replaces the registry's key hash (the
   * old owner key dies there and then) only for a caller that has not already done so. Each
   * ready club then learns the new credential version, so the holder's old member key dies too.
   * A club the loop does not reach applies the version at its next forwarded request.
   * `replaced` is true when another rotation won while the clubs were being re-keyed: the key
   * issued here no longer works and must not be shown.
   */
  const reissueOwnerKey = async (
    ownerId: string,
    rotate: () => { owner: ManagedOwner; tokenHash: string; ownerToken: string },
  ): Promise<{ owner: ManagedOwner; replaced: boolean; ownerToken: string }> => {
    const { owner: rotated, tokenHash, ownerToken } = rotate();
    for (const club of store.clubs(ownerId)) {
      if (club.status !== 'ready') continue;
      await withClubMutation(club.id, () =>
        transport.rekeyOwner(club.id, {
          memberToken: managedMemberToken(
            config.secret,
            ownerId,
            club.id,
            rotated.credentialVersion,
          ),
          version: rotated.credentialVersion,
          maxMembers: planOf(rotated.plan).maxMembersPerClub,
        }),
      );
    }
    const current = store.owner(ownerId)!;
    return { owner: current, replaced: current.tokenHash !== tokenHash, ownerToken };
  };

  return {
    async handle(request): Promise<ApiResponse> {
      const origin = new URL(request.origin).origin;
      const headers = {
        [API_VERSION_HEADER]: API_VERSION_VALUE,
        'Cache-Control': 'no-store',
        ...corsHeaders(request.header('origin'), origin, config.corsOrigins),
      };
      const json = (status: number, body: unknown): ApiResponse => ({
        status,
        headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
        body: body === undefined ? null : JSON.stringify(body),
      });
      let bodyRead = false;
      let forwarded = false;
      const body = async (): Promise<JsonObject> => {
        bodyRead = true;
        return readJsonObject(request.body, DEFAULT_LIMITS.bodyBytes);
      };
      const ownerAuth = (): ManagedOwner => {
        const token = bearerToken(request.header('authorization'));
        const owner = token === null ? null : store.ownerByToken(hashToken(config.secret, token));
        if (owner === null) throw unauthorized('a valid owner access key is required');
        if (!ownerLimiter.allow(owner.id, request.now.getTime())) throw rateLimited();
        return owner;
      };
      // An operator may rotate a key while this request awaits a body or another object.
      // Re-read the presented key before handing out any freshly derived member key.
      const ownerAfterAwait = (id: string): ManagedOwner => {
        const token = bearerToken(request.header('authorization'));
        const owner = token === null ? null : store.ownerByToken(hashToken(config.secret, token));
        if (owner === null || owner.id !== id)
          throw unauthorized('the owner access key has been replaced');
        return owner;
      };
      // Old WebViews validate a 1×5 owner card strictly. The limit is only projected
      // on that card. Membership, credentials and the actual admission checks never shrink.
      const modern = request.header('accept')?.includes('sg=2') === true;
      const ownerWithGrace = (owner: ManagedOwner) => {
        const end = graceUntil(owner, passes?.ledger);
        return { ...ownerShape(owner, request.now), ...(end ? { graceUntil: end } : {}) };
      };
      const ownerSpace = async (id: string) => {
        // Directory acknowledgements can be lost after the tenant committed a join or
        // removal. Refresh the bounded set of ready clubs before deciding the benefit,
        // using the same lock as metadata mutations so stale snapshots cannot win.
        for (const club of store.clubs(id)) {
          if (club.status !== 'ready') continue;
          await withClubMutation(club.id, async () => {
            store.syncClub(club.id, await transport.describe(club.id));
          });
          ownerAfterAwait(id);
        }
        const owner = ownerAfterAwait(id);
        const legacy = owner.plan === 'trial' && !modern;
        const clubs = store
          .clubs(id)
          .map((c) => (legacy && c.memberCount > 5 ? { ...c, memberCount: 5 } : c));
        const memberCount = clubs.reduce(
          (sum, club) => sum + (club.status === 'ready' ? club.memberCount : 0),
          0,
        );
        const plan = planOf(owner.plan);
        return {
          owner: ownerWithGrace(owner),
          limits: {
            maxClubs: plan.maxClubs,
            maxMembersPerClub: legacy ? 5 : plan.maxMembersPerClub,
          },
          clubs: clubs.map((club) => clubShape(club, origin)),
          benefits: {
            adRemoval: {
              requiredMembers: AD_REMOVAL_MEMBERS,
              memberCount,
              active: active(owner, request.now) && memberCount >= AD_REMOVAL_MEMBERS,
              validUntil: owner.validUntil,
            },
          },
        };
      };
      const adminAuth = (): void => {
        const token = bearerToken(request.header('authorization'));
        if (
          token === null ||
          !safeEqual(hashToken(config.secret, token), hashToken(config.secret, config.adminKey))
        ) {
          throw unauthorized('operator authentication is required');
        }
        if (!ownerLimiter.allow('operator', request.now.getTime())) throw rateLimited();
      };
      // After a Basic contract ends, its holder may still make the one club Trial allows
      // and finish provisioning it; a retry with that club's clientId resumes it.
      const requireCanCreate = (owner: ManagedOwner, retry: ManagedClub | null): void => {
        if (active(owner, request.now)) return;
        const clubs = store.clubs(owner.id);
        if (
          !lapsed(owner, request.now) ||
          (retry === null ? clubs.length >= FLOOR_CLUBS : floorClubId(clubs) !== retry.id)
        )
          throw inactive();
      };
      // Synchronous and never throwing: a due re-check starts with this request, and the answer
      // does not wait for it.
      const recheck = (ownerId: string): void => {
        if (passes === null) return;
        scheduleRechecks({ store, ...passes, defer }, ownerId, request.now);
      };
      const requireFloor = (owner: ManagedOwner, clubId: string): void => {
        if (active(owner, request.now)) return;
        if (!lapsed(owner, request.now) || floorClubId(store.clubs(owner.id)) !== clubId)
          throw inactive();
      };

      try {
        if (request.method === 'OPTIONS') return { status: 204, headers, body: null };
        const path = request.url.pathname;
        const method = request.method;

        // Older deployed browsers still have the owner forms. Restrict only the
        // hosted web origins, never Capacitor, the directory, joins or existing keys.
        // Origin distinguishes browser surfaces here, it is not proof of identity.
        const source = request.header('origin');
        const web = source && (source === origin || config.corsOrigins.includes(source));
        if (
          web &&
          ((method === 'POST' &&
            (path === `${MANAGED_PREFIX}/trial` || path === `${MANAGED_PREFIX}/clubs`)) ||
            path === `${MANAGED_PREFIX}/passes` ||
            path.startsWith(`${MANAGED_PREFIX}/passes/`))
        ) {
          throw forbidden('Use the app to create a club or manage a pass');
        }

        // Validate against the registry before ever opening a tenant database. An arbitrary
        // URL cannot allocate a Durable Object or make a SQLite file.
        const tenantPath = MANAGED_CLUB_PATH.exec(path);
        if (tenantPath !== null) {
          const club = store.club(tenantPath[1]!);
          if (club === null || club.status !== 'ready') throw notFound('no such club');
          const holder = store.owner(club.ownerId);
          if (holder === null) throw notFound('no such club');
          // A member's request re-checks the holder's passes too, refused below or not.
          recheck(holder.id);
          const apiPath = '/' + tenantPath[2]!.split('/').filter(Boolean).join('/');
          if (apiPath === '/api/v1/claim')
            throw forbidden('managed clubs are created by their contract holder');
          const use = entitledUse(method, apiPath);
          const floor = lapsed(holder, request.now) ? floorClubId(store.clubs(holder.id)) : null;
          const inGrace =
            floor !== null &&
            (graceUntil(holder, passes?.ledger) ?? '') > request.now.toISOString();
          // Invites, records and the mark judge the directory's cached count; admissions
          // re-read the club's own count inside its mutation lock, just before the tenant.
          if (use !== null && !active(holder, request.now) && !(inGrace && use === 'record')) {
            const within =
              floor === club.id &&
              (use === 'admission' ||
                (use === 'invite'
                  ? club.memberCount < FLOOR_MEMBERS
                  : club.memberCount <= FLOOR_MEMBERS));
            if (!within) throw inactive();
          }
          const credential = {
            memberToken: managedMemberToken(
              config.secret,
              holder.id,
              club.id,
              holder.credentialVersion,
            ),
            version: holder.credentialVersion,
            maxMembers: planOf(holder.plan).maxMembersPerClub,
          };
          const admitAtFloor = use === 'admission' && floor === club.id;
          // Before the body, the lock and any other tenant call: an unauthenticated join must
          // not buy a tenant read per attempt, and only an owner's approval is asked about.
          // An owner's approvals are counted here at the club's per-member rate; anyone else
          // costs one token lookup and is refused here, never counted and never forwarded
          // (they could become an owner before the forward, and would then pass the floor
          // unchecked).
          if (admitAtFloor) {
            if (apiPath === '/api/v1/join') {
              if (!floorJoinLimiter.allow(`${club.id} ${request.clientIp}`, request.now.getTime()))
                throw rateLimited();
            } else {
              const token = bearerToken(request.header('authorization'));
              if (token === null || !(await transport.authorizeOwner(club.id, token, credential)))
                throw inactive();
              const key = `${club.id} ${hashToken(config.secret, token)}`;
              if (!floorApprovalLimiter.allow(key, request.now.getTime())) throw rateLimited();
            }
          }
          const stopped =
            floor !== null && !inGrace && !(floor === club.id && club.memberCount <= FLOOR_MEMBERS);
          const sync = changesDirectory(method, apiPath);
          const changesVisibility = method === 'PATCH' && apiPath === '/api/v1/settings';
          // A change waits behind the club's other changes. Read the client's body first,
          // so a slow or unfinished upload (an unauthenticated join, say) cannot hold
          // that queue while the tenant waits for it.
          let body = request.body;
          if (sync && method !== 'GET' && method !== 'HEAD') {
            // Set first: a 413 for a declared oversize must not then drain the upload.
            bodyRead = true;
            const bytes = await readBytes(request.body, DEFAULT_LIMITS.bodyBytes);
            body = {
              contentLength: String(bytes.byteLength),
              contentType: request.body.contentType,
              async *chunks() {
                if (bytes.byteLength > 0) yield bytes;
              },
            };
          }
          // At the limit an approval may be the retry of one that already made its member
          // (its answer was lost, or the club stopped between writing the member and marking
          // the request approved): the club then answers without adding anyone. The club
          // says, reading only, whether approving would add a member now. Inside this lock
          // nothing turns its "no" into a "yes" before the forward: a new pending request
          // comes from a join, which takes the same lock; a decided request never returns to
          // pending; a member row is revoked, never deleted. A thrown transport error
          // propagates, as one from describe() does: a 500 creates nothing.
          const approval = /^\/api\/v1\/join-requests\/([^/]+)\/approve$/.exec(apiPath)?.[1];
          const forward = async (): Promise<ApiResponse> => {
            if (
              admitAtFloor &&
              (await transport.describe(club.id)).memberCount >= FLOOR_MEMBERS &&
              (approval === undefined ||
                !isRequestId(approval) ||
                (await transport.admits(club.id, approval, request.now)))
            )
              throw inactive();
            let hidden = false;
            // Validate before hiding: an unauthenticated PATCH cannot remove a listing.
            // Hide before the remote mutation, so a lost acknowledgement cannot leave a
            // newly private club visible. Retry of the same settings repairs a failed sync.
            if (changesVisibility) {
              const token = bearerToken(request.header('authorization'));
              if (token !== null && (await transport.authorizeOwner(club.id, token, credential))) {
                store.hideClub(club.id);
                hidden = true;
              }
            }
            const url = new URL(request.url);
            url.pathname = apiPath;
            forwarded = true;
            const response = await transport.request(
              club.id,
              {
                ...request,
                url,
                body,
                origin: `${origin}/clubs/${club.id}`,
              },
              credential,
            );
            const successful = response.status >= 200 && response.status < 300;
            if (sync && (successful || hidden)) {
              try {
                // A rejected owner edit must restore the unchanged public listing. If the
                // tenant is unreachable, keeping it hidden is the safe retryable outcome.
                store.syncClub(club.id, await transport.describe(club.id));
              } catch {
                // The tenant has committed: a join's member token exists only in this
                // response (stored hashed), so it is never traded for a 500. The listing
                // stays as it was until the next change or owner refresh syncs it.
                if (successful) console.error('managed directory sync failed');
              }
            }
            // The tenant's names arrive lowercased (Fetch Headers); ours are not. Merged
            // as they are, both spellings survive and become `X-Club-Api: 1, 1` and a
            // doubled Access-Control-Allow-Origin, which the client and browsers reject.
            const merged: Record<string, string> = {};
            for (const source of [response.headers, headers]) {
              for (const [name, value] of Object.entries(source))
                merged[name.toLowerCase()] = value;
            }
            // remote-signaling refuses new matches of a stopped club from this mark, and
            // still needs its members: the answer is never withheld because of expiry.
            if (
              stopped &&
              method === 'POST' &&
              apiPath === '/api/v1/online-membership/status' &&
              response.status === 200 &&
              response.body !== null
            ) {
              delete merged['content-length'];
              return { ...response, headers: merged, body: markStopped(response.body) };
            }
            return { ...response, headers: merged };
          };
          return sync ? await withClubMutation(club.id, forward) : await forward();
        }

        if (method === 'GET' && path === `${MANAGED_PREFIX}/plans`) {
          return json(200, { plans: MANAGED_PLANS });
        }
        if (method === 'GET' && path === `${MANAGED_PREFIX}/directory`) {
          if (!publicLimiter.allow(request.clientIp, request.now.getTime())) throw rateLimited();
          const after = request.url.searchParams.get('after');
          if (after !== null && !/^c_[A-Za-z0-9_-]{12}$/.test(after))
            throw invalidRequest('invalid directory cursor');
          const page = store.directory(after, request.now.toISOString());
          return json(200, {
            clubs: page.clubs.map((club) => clubShape(club, origin)),
            nextCursor: page.nextCursor,
          });
        }
        if (method === 'POST' && path === `${MANAGED_PREFIX}/trial`) {
          const token = bearerToken(request.header('authorization'));
          if (token === null || !/^[a-f0-9]{64}$/.test(token)) {
            throw unauthorized('a newly generated 32-byte hexadecimal owner key is required');
          }
          const input = await body();
          if (Object.keys(input).length > 0) throw invalidRequest('the trial body must be empty');
          const tokenHash = hashToken(config.secret, token);
          const existing = store.ownerByToken(tokenHash);
          if (existing !== null) {
            if (!ownerLimiter.allow(existing.id, request.now.getTime())) throw rateLimited();
            recheck(existing.id);
            return json(200, await ownerSpace(existing.id));
          }
          // Keep an opaque bootstrap reference after rotation. Replaying a revoked key
          // must not recreate a new entitlement or appear to recover the lost clubs.
          const reference = `trial_${tokenHash}`;
          if (store.ownerByReference(reference) !== null)
            throw unauthorized('the owner access key has been replaced');
          if (!trialLimiter.allow(request.clientIp, request.now.getTime())) throw rateLimited();
          const owner: ManagedOwner = {
            id: newId('o'),
            reference,
            plan: 'trial',
            validUntil: null,
            tokenHash,
            createdAt: request.now.toISOString(),
            credentialVersion: 1,
          };
          store.addOwner(owner);
          return json(201, await ownerSpace(owner.id));
        }
        if (method === 'GET' && path === `${MANAGED_PREFIX}/admin/owners`) {
          adminAuth();
          const reference = request.url.searchParams.get('reference');
          if (reference === null || !/^[A-Za-z0-9_-]{1,128}$/.test(reference)) {
            throw invalidRequest('reference must be an opaque billing reference');
          }
          const owner = store.ownerByReference(reference);
          if (owner === null) throw notFound('no such owner');
          return json(200, { owner: ownerShape(owner, request.now) });
        }
        if (method === 'POST' && path === `${MANAGED_PREFIX}/admin/owners`) {
          adminAuth();
          const input = await body();
          if (input.plan !== 'basic' && input.plan !== 'trial') throw futurePlan();
          if (
            typeof input.reference !== 'string' ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(input.reference)
          ) {
            throw invalidRequest('reference must be an opaque billing reference');
          }
          const until = validUntil(input.plan, input.validUntil);
          if (store.ownerByReference(input.reference) !== null) {
            throw new ApiError(409, 'owner_exists', 'this reference already has an owner');
          }
          const ownerToken = randomToken(MEMBER_TOKEN_BYTES);
          const owner: ManagedOwner = {
            id: newId('o'),
            reference: input.reference,
            plan: input.plan,
            validUntil: until,
            tokenHash: hashToken(config.secret, ownerToken),
            createdAt: request.now.toISOString(),
            credentialVersion: 1,
          };
          store.addOwner(owner);
          return json(201, { owner: ownerShape(owner, request.now), ownerToken });
        }
        if (method === 'GET' && path === `${MANAGED_PREFIX}/admin/stats`) {
          // Read-only and registry-only: no tenant object is woken, so memberCount is the
          // directory's cached value from the last owner refresh or directory sync.
          adminAuth();
          const owners = store.ownerEntitlements();
          const activeOwners = owners.filter((owner) => active(owner, request.now)).length;
          const perClub = store.clubsWithOwners().map((club) => {
            const maxMembers = planOf(club.ownerPlan).maxMembersPerClub;
            return {
              id: club.id,
              name: club.name,
              plan: club.ownerPlan,
              ownerActive: active({ validUntil: club.ownerValidUntil }, request.now),
              createdAt: club.createdAt,
              memberCount: club.memberCount,
              maxMembers,
              atCapacity: club.status === 'ready' && club.memberCount >= maxMembers,
              visibility: club.visibility,
              approvalRequired: club.approvalRequired,
              status: club.status,
            };
          });
          return json(200, {
            generatedAt: request.now.toISOString(),
            owners: {
              total: owners.length,
              trial: owners.filter((owner) => owner.plan === 'trial').length,
              basic: owners.filter((owner) => owner.plan === 'basic').length,
              active: activeOwners,
              expired: owners.length - activeOwners,
            },
            clubs: {
              total: perClub.length,
              ready: perClub.filter((club) => club.status === 'ready').length,
              provisioning: perClub.filter((club) => club.status === 'provisioning').length,
              public: perClub.filter((club) => club.visibility === 'public').length,
              private: perClub.filter((club) => club.visibility === 'private').length,
              atCapacity: perClub.filter((club) => club.atCapacity).length,
            },
            passes: passStats(passes?.ledger ?? null),
            perClub,
          });
        }
        const adminOwner = new RegExp(
          `^${MANAGED_PREFIX}/admin/owners/(o_[A-Za-z0-9_-]{12})(/rotate-token)?$`,
        ).exec(path);
        if (adminOwner !== null) {
          adminAuth();
          let owner = store.owner(adminOwner[1]!);
          if (owner === null) throw notFound('no such owner');
          if (method === 'PATCH' && adminOwner[2] === undefined) {
            const input = await body();
            owner = store.owner(owner.id)!;
            const plan = input.plan ?? owner.plan;
            if (plan !== 'basic' && plan !== 'trial') throw futurePlan();
            if (owner.plan === 'basic' && plan === 'trial') {
              throw new ApiError(409, 'plan_unavailable', 'downgrading to Trial is not supported');
            }
            const until = validUntil(plan, input.validUntil);
            // The same operator API everywhere: checked whether or not a ledger exists.
            if (input.force !== undefined && typeof input.force !== 'boolean')
              throw invalidRequest('force must be a boolean');
            const renewed = renewOwnerGuarded(
              { store, ledger: passes?.ledger ?? null },
              owner,
              until,
              plan,
              input.force === true,
              request.now,
            );
            if (renewed.kind === 'force-required') throw forceRequired();
            return json(200, {
              owner: ownerShape({ ...owner, plan, validUntil: until }, request.now),
            });
          }
          if (method === 'POST' && adminOwner[2] !== undefined) {
            const id = owner.id;
            const reissued = await reissueOwnerKey(id, () => {
              const ownerToken = randomToken(MEMBER_TOKEN_BYTES);
              const tokenHash = hashToken(config.secret, ownerToken);
              return { owner: store.rotateOwnerToken(id, tokenHash), tokenHash, ownerToken };
            });
            if (reissued.replaced) {
              throw unauthorized('the generated access key has already been replaced');
            }
            return json(200, {
              owner: ownerShape(reissued.owner, request.now),
              ownerToken: reissued.ownerToken,
            });
          }
          if (method === 'GET' && adminOwner[2] === undefined) {
            return json(200, { owner: ownerShape(owner, request.now) });
          }
        }
        if (method === 'GET' && path === `${MANAGED_PREFIX}/owner`) {
          const owner = ownerAuth();
          recheck(owner.id);
          return json(200, await ownerSpace(owner.id));
        }
        const context =
          passes === null
            ? null
            : (): PassContext => ({
                store,
                ledger: passes.ledger,
                settings: passes.settings,
                verifier: passes.verifier,
                config,
                transport,
                withClubMutation,
                atomic: passes.ledger.atomic,
                unpaidAddressLimiter,
                recoverLimiter,
                reissueOwnerKey,
                request,
                json,
                ownerAuth,
                ownerAfterAwait,
                ownerSpace,
                ownerShape: ownerWithGrace,
                adminAuth,
                readBody: async (limit) => {
                  bodyRead = true;
                  return readJsonObject(request.body, limit);
                },
                defer,
              });
        if (context !== null && path.startsWith(`${MANAGED_PREFIX}/passes`)) {
          if (method === 'GET' && path === `${MANAGED_PREFIX}/passes`) return getPasses(context());
          if (method === 'POST' && path === `${MANAGED_PREFIX}/passes/activate`)
            return await activatePass(context());
          if (method === 'POST' && path === `${MANAGED_PREFIX}/passes/recover`)
            return await recoverPass(context());
        }
        if (context !== null && path.startsWith(`${MANAGED_PREFIX}/admin/passes`)) {
          if (method === 'GET' && path === `${MANAGED_PREFIX}/admin/passes`)
            return adminPassList(context());
          if (method === 'POST' && path === `${MANAGED_PREFIX}/admin/passes/lookup`)
            return await adminPassLookup(context());
          const one = new RegExp(`^${MANAGED_PREFIX}/admin/passes/([0-9a-f]{32})(/revoke)?$`).exec(
            path,
          );
          if (method === 'GET' && one !== null && one[2] === undefined)
            return adminPass(context(), one[1]!);
          if (method === 'POST' && one !== null && one[2] !== undefined)
            return adminPassRevoke(context(), one[1]!);
        }
        if (method === 'POST' && path === `${MANAGED_PREFIX}/clubs`) {
          let owner = ownerAuth();
          recheck(owner.id);
          if (!active(owner, request.now) && !lapsed(owner, request.now)) throw inactive();
          const input = await body();
          owner = ownerAfterAwait(owner.id);
          if (!active(owner, request.now) && !lapsed(owner, request.now)) throw inactive();
          const name = v.clubName(input.name);
          const nickname = v.nickname(input.nickname);
          if (typeof input.clientId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(input.clientId)) {
            throw invalidRequest('clientId must be an 8..64 character idempotency key');
          }
          let club = store.clubByClientId(owner.id, input.clientId);
          requireCanCreate(owner, club);
          const existing = club !== null;
          if (club === null) {
            if (store.clubs(owner.id).length >= planOf(owner.plan).maxClubs) {
              throw new ApiError(409, 'too_many_clubs', 'the plan club limit has been reached');
            }
            club = {
              id: newId('c'),
              ownerId: owner.id,
              clientId: input.clientId,
              name,
              nickname,
              createdAt: request.now.toISOString(),
              memberCount: 1,
              status: 'provisioning',
              visibility: 'private',
              approvalRequired: false,
              allowedGameIds: null,
            };
            store.reserveClub(club);
          }
          const reserved = club;
          return await withClubMutation(reserved.id, async () => {
            owner = ownerAfterAwait(owner.id);
            requireFloor(owner, reserved.id);
            const memberToken = managedMemberToken(
              config.secret,
              owner.id,
              reserved.id,
              owner.credentialVersion,
            );
            const session = await transport.initialize({
              club: reserved,
              memberToken,
              credentialVersion: owner.credentialVersion,
              maxMembers: planOf(owner.plan).maxMembersPerClub,
            });
            owner = ownerAfterAwait(owner.id);
            requireFloor(owner, reserved.id);
            const metadata = await transport.describe(reserved.id);
            owner = ownerAfterAwait(owner.id);
            requireFloor(owner, reserved.id);
            store.syncClub(reserved.id, metadata);
            return json(existing ? 200 : 201, {
              ...session,
              endpoint: `${origin}/clubs/${reserved.id}`,
            });
          });
        }
        const connect = new RegExp(`^${MANAGED_PREFIX}/clubs/(c_[A-Za-z0-9_-]{12})/connect$`).exec(
          path,
        );
        if (method === 'POST' && connect !== null) {
          let owner = ownerAuth();
          recheck(owner.id);
          const club = store.club(connect[1]!);
          if (club === null || club.ownerId !== owner.id) throw notFound('no such club');
          return await withClubMutation(club.id, async () => {
            owner = ownerAfterAwait(owner.id);
            const current = store.club(club.id)!;
            if (current.status !== 'ready') requireFloor(owner, club.id);
            const credential = {
              memberToken: managedMemberToken(
                config.secret,
                owner.id,
                club.id,
                owner.credentialVersion,
              ),
              version: owner.credentialVersion,
              maxMembers: planOf(owner.plan).maxMembersPerClub,
            };
            // The owner can recover a reserved slot even if the original creation's reply
            // was lost together with the local idempotency key.
            const session =
              current.status === 'ready'
                ? await transport.connect(club.id, credential)
                : await transport.initialize({
                    club: current,
                    memberToken: credential.memberToken,
                    credentialVersion: credential.version,
                    maxMembers: credential.maxMembers,
                  });
            owner = ownerAfterAwait(owner.id);
            if (current.status !== 'ready') {
              requireFloor(owner, club.id);
              const metadata = await transport.describe(club.id);
              owner = ownerAfterAwait(owner.id);
              requireFloor(owner, club.id);
              store.syncClub(club.id, metadata);
            }
            return json(200, { ...session, endpoint: `${origin}/clubs/${club.id}` });
          });
        }
        throw notFound('no such endpoint');
      } catch (error) {
        if (error instanceof ApiError)
          return json(error.status, {
            error: { code: error.code, message: error.message, ...error.details },
          });
        // Do not log bodies or headers: both operator and member credentials travel here.
        console.error('managed club request failed');
        return json(500, { error: { code: 'internal_error', message: 'internal error' } });
      } finally {
        if (!forwarded && !bodyRead && request.method !== 'GET' && request.method !== 'HEAD') {
          let size = 0;
          try {
            for await (const chunk of request.body.chunks()) {
              size += chunk.byteLength;
              if (size > DEFAULT_LIMITS.bodyBytes) break;
            }
          } catch {
            /* A closed connection must not change an already settled response. */
          }
        }
      }
    },
  };
}
