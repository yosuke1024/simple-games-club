/**
 * The pass routes (managed-clubs.md「パスの API」, §9) and their synchronous blocks. Each block
 * expects to run inside one `atomic` call opened by its route, contains no `await`, and returns a
 * result value instead of throwing: a throw would roll back the whole block, including a revoke
 * that must stay. The route maps the result to its answer only after `atomic` has returned.
 */
import { hashToken, MEMBER_TOKEN_BYTES, randomToken } from '../auth/tokens.js';
import type { ApiRequest, ApiResponse } from '../http/api.js';
import type { JsonObject } from '../http/body.js';
import { ApiError, forbidden, invalidRequest, notFound, rateLimited } from '../http/errors.js';
import type { ManagedConfig } from './api.js';
import { active, graceUntil } from './floor.js';
import {
  ACTIVATE_PER_DAY,
  ACTIVATE_PER_HOUR,
  addUtcMonths,
  DAY_MS,
  SHORT_PASS,
  WEEK_PASS,
  ANNUAL_PASS,
  passProducts,
  addressKey,
  candidateId,
  dayOf,
  firstCheck,
  hourOf,
  isPurchaseToken,
  orderKey,
  PASS_BODY_BYTES,
  parseProof,
  passBinding,
  nextCheckAfter,
  nextDayOf,
  nextHourOf,
  previousDayOf,
  previousHourOf,
  RECHECK_GIVE_UP,
  RECHECK_LEASE_MS,
  RECHECK_RETRY_MS,
  RECHECKS_PER_REQUEST,
  RECOVER_CALLS_PER_DAY,
  RECOVER_REISSUES_PER_DAY,
  refundPlan,
  type EnabledPassSettings,
  type PassCaps,
  type PassPlatform,
  type PassProof,
  type PassSettings,
} from './pass.js';
import {
  passRecord,
  type Atomic,
  type CounterTake,
  type PassLedger,
  type PassRow,
  type PassStats,
} from './passLedger.js';
import type { ManagedPlanId } from './plans.js';
import {
  callVerifier,
  openReference,
  sealReference,
  type PassAnswer,
  type PassFetch,
  type PassVerifierRequest,
  type VerifierExpectation,
  type VerifierOutcome,
} from './passVerifier.js';
import type { ManagedOwner, ManagedStore } from './store.js';
import type { ManagedTransport } from './tenant.js';

export interface PassBlockDeps {
  store: ManagedStore;
  ledger: PassLedger;
}

export type ApplyResult =
  | { kind: 'applied' }
  | { kind: 'already-applied' }
  | { kind: 'revoked' }
  | { kind: 'bound-elsewhere'; appliedElsewhere: boolean }
  | { kind: 'unbound' }
  /** The contract row was deleted while the request waited. */
  | { kind: 'gone' };

/**
 * A verified `purchased` answer on this contract. Every return before the already-applied update
 * writes nothing. Active top-ups and renewals during grace extend the previous expiry.
 * A shorter purchase must never be entirely spent before it is verified.
 */
export function applyBody(
  deps: PassBlockDeps,
  ownerId: string,
  v: PassAnswer,
  sealed: string,
  orderKey: string | null,
  now: Date,
): ApplyResult {
  const { store, ledger } = deps;
  const owner = store.owner(ownerId);
  if (owner === null) return { kind: 'gone' };
  const row = ledger.pass(v.id);
  if (row?.state === 'revoked') return { kind: 'revoked' };
  const mine = ledger.bindingOf(owner.id);
  if (v.binding === null) return { kind: 'unbound' };
  if (mine === null || v.binding !== mine) {
    return { kind: 'bound-elsewhere', appliedElsewhere: row !== null && row.ownerId !== owner.id };
  }
  const at = now.toISOString();
  if (row !== null) {
    if (row.ownerId !== owner.id) return { kind: 'bound-elsewhere', appliedElsewhere: true };
    ledger.touchApplied(row.id, v.acknowledged, at);
    return { kind: 'already-applied' };
  }
  const endFrom = (start: string) =>
    v.productId === SHORT_PASS || v.productId === WEEK_PASS
      ? new Date(Date.parse(start) + (v.productId === WEEK_PASS ? 7 : 30) * DAY_MS).toISOString()
      : addUtcMonths(start, 12);
  // A weekly purchase on day seven or later of annual grace must grant time.
  // Do not backdate a fully elapsed term, including the exact cutoff.
  const extend =
    owner.plan === 'basic' &&
    owner.validUntil !== null &&
    (owner.validUntil > at ||
      ((graceUntil(owner, ledger) ?? '') > at && endFrom(owner.validUntil) > at));
  const startsAt = extend ? owner.validUntil! : at;
  const endsAt = endFrom(startsAt);
  ledger.insertApplied({
    id: v.id,
    ownerId: owner.id,
    platform: v.platform,
    environment: v.environment,
    productId: v.productId,
    referenceSealed: sealed,
    orderKey,
    purchasedAt: v.purchasedAt,
    appliedAt: at,
    startsAt,
    endsAt,
    acknowledged: v.acknowledged,
    verifiedAt: at,
    nextCheck: firstCheck(at, v.platform, v.acknowledged),
  });
  store.renewOwner(owner.id, endsAt, 'basic');
  return { kind: 'applied' };
}

/**
 * A refund (managed-clubs.md §9「返金」). `target` is the verifier's answer, or a pass id for a
 * row that exists. The unexpired part of the pass is subtracted, and later passes moved earlier,
 * only while the contract's expiry and intervals agree; otherwise the pass is revoked and marked
 * for the operator, and nobody's paid time is taken automatically.
 */
export function revokeBody(
  deps: PassBlockDeps,
  target: PassAnswer | string,
  orderKey: string | null,
  now: Date,
): { kind: 'revoked' } {
  const { store, ledger } = deps;
  const at = now.toISOString();
  const id = typeof target === 'string' ? target : target.id;
  const row = ledger.pass(id);
  if (row === null) {
    if (typeof target === 'string') throw new Error('no pass to revoke');
    ledger.insertOrphan({
      id: target.id,
      platform: target.platform,
      environment: target.environment,
      productId: target.productId,
      orderKey,
      purchasedAt: target.purchasedAt,
      verifiedAt: at,
    });
    return { kind: 'revoked' };
  }
  if (row.state === 'revoked') return { kind: 'revoked' };
  // A deleted contract's row has no expiry left to correct. The foreign key keeps an owner row
  // while any pass names it, so a missing owner is read the same way.
  const owner = row.ownerId === null ? null : store.owner(row.ownerId);
  if (owner === null) {
    ledger.markRevoked(id, at);
    return { kind: 'revoked' };
  }
  const plan = refundPlan(ledger.appliedPassesOf(owner.id), id, owner.validUntil, at);
  if (plan.review) {
    ledger.markRevoked(id, at);
    ledger.markPass('refund_review', id, at);
    return { kind: 'revoked' };
  }
  if (plan.validUntil !== owner.validUntil) store.renewOwner(owner.id, plan.validUntil);
  for (const shift of plan.shifts) ledger.shift(shift.id, shift.startsAt, shift.endsAt);
  ledger.markRevoked(id, at);
  return { kind: 'revoked' };
}

/**
 * The iOS replay of a pass already on this contract, after the stored reference was opened
 * outside the block. The row is read again: if a refund revoked it meanwhile, the route must go
 * on to the store instead of answering from a ledger that changed. `reference` is null when the
 * stored value could not be opened; then no mark is written.
 */
export function lightPathBody(
  deps: Pick<PassBlockDeps, 'ledger'>,
  ownerId: string,
  id: string,
  reference: string | null,
  transactionId: string,
  now: Date,
): { kind: 'changed' } | { kind: 'already-applied' } {
  const row = deps.ledger.pass(id);
  if (row === null || row.state !== 'applied' || row.ownerId !== ownerId) {
    return { kind: 'changed' };
  }
  // The pass does not renew, so one purchase has one transaction; another id is worth a look.
  if (reference !== null && reference !== transactionId) {
    deps.ledger.markPass('transaction_differs', id, now.toISOString());
  }
  return { kind: 'already-applied' };
}

/** What `allow` needs of the in-memory address limiter (`RateLimiter`). */
export interface AddressLimiter {
  allow(key: string, now: number): boolean;
}

export type CounterResult =
  { kind: 'taken' } | { kind: 'limited'; code: 'rate_limited' | 'pass_verification_unavailable' };

/**
 * Every unit an `activate` or `preconsume` that will reach the verifier costs, all or nothing.
 * The tables answer first — the contract's hour and day, then the club's day cap and the unpaid
 * share — and only an attempt they allow is shown to the address limiter, so a refused attempt
 * spends no address unit. A contract without an applied production pass is unpaid.
 */
export function takeActivateCounters(
  deps: { ledger: PassLedger; limits: PassCaps; unpaidAddressLimiter: AddressLimiter },
  ownerId: string,
  kind: 'activate' | 'preconsume',
  clientIp: string,
  now: Date,
): CounterResult {
  const { ledger, limits } = deps;
  const day = { period: dayOf(now), previous: previousDayOf(now), next: nextDayOf(now) };
  const unpaid = !ledger.hasPaidPass(ownerId);
  const hourKey: CounterTake = {
    bucket: 'activate-owner',
    subject: ownerId,
    period: hourOf(now),
    previous: previousHourOf(now),
    next: nextHourOf(now),
  };
  const dayKey: CounterTake = { bucket: 'activate-owner-day', subject: ownerId, ...day };
  const clubKey: CounterTake = { bucket: 'day', subject: kind, ...day };
  const unpaidKey: CounterTake = { bucket: 'day-unpaid', subject: kind, ...day };
  // A key whose bucket has moved two periods on may have lost its own period's rows; each key
  // asks its own bucket, since the buckets are counted by different sets of calls.
  const full = (key: CounterTake, limit: number): boolean =>
    ledger.overtaken(key) || ledger.count(key) >= limit;
  if (full(hourKey, ACTIVATE_PER_HOUR)) return { kind: 'limited', code: 'rate_limited' };
  if (full(dayKey, ACTIVATE_PER_DAY)) return { kind: 'limited', code: 'rate_limited' };
  if (full(clubKey, limits.caps[kind])) {
    return { kind: 'limited', code: 'pass_verification_unavailable' };
  }
  if (unpaid && full(unpaidKey, limits.unpaid[kind])) {
    return { kind: 'limited', code: 'pass_verification_unavailable' };
  }
  if (unpaid && !deps.unpaidAddressLimiter.allow(addressKey(clientIp), now.getTime())) {
    return { kind: 'limited', code: 'rate_limited' };
  }
  ledger.takeCounters(unpaid ? [hourKey, dayKey, clubKey, unpaidKey] : [hourKey, dayKey, clubKey]);
  return { kind: 'taken' };
}

/** A UTC-day cell, with its neighbours taken from the same instant. */
const dayTake = (bucket: CounterTake['bucket'], subject: string, now: Date): CounterTake => ({
  bucket,
  subject,
  period: dayOf(now),
  previous: previousDayOf(now),
  next: nextDayOf(now),
});

/** The cell of a contract's key reissues by recovery, in the UTC day of `now`. */
const reissueKey = (ownerId: string, now: Date): CounterTake =>
  dayTake('recover-reissues', ownerId, now);

/** A refused count (`overtaken`) or a used-up one: either way the limit answers. */
const usedUp = (ledger: PassLedger, key: CounterTake, limit: number): boolean =>
  ledger.overtaken(key) || ledger.count(key) >= limit;

export type RecoverCounterResult =
  | { kind: 'taken' }
  | {
      kind: 'limited';
      code: 'recover_limited' | 'rate_limited' | 'pass_verification_unavailable';
    };

/**
 * What a recovery that will reach the verifier costs, all or nothing, from the arrival time
 * `now`. A contract whose three reissues of the day are used up is answered before anything is
 * counted, so the owner hears "tomorrow" rather than spending verification calls. The reissue
 * itself is counted only where the key is replaced, never here.
 */
export function takeRecoverCounters(
  deps: { ledger: PassLedger; limits: PassCaps },
  ownerId: string,
  now: Date,
): RecoverCounterResult {
  const { ledger, limits } = deps;
  const unpaid = !ledger.hasPaidPass(ownerId);
  const callsKey = dayTake('recover-calls', ownerId, now);
  const clubKey = dayTake('day', 'recover', now);
  const unpaidKey = dayTake('day-unpaid', 'recover', now);
  if (usedUp(ledger, reissueKey(ownerId, now), RECOVER_REISSUES_PER_DAY)) {
    return { kind: 'limited', code: 'recover_limited' };
  }
  if (usedUp(ledger, callsKey, RECOVER_CALLS_PER_DAY))
    return { kind: 'limited', code: 'rate_limited' };
  if (usedUp(ledger, clubKey, limits.caps.recover)) {
    return { kind: 'limited', code: 'pass_verification_unavailable' };
  }
  if (unpaid && usedUp(ledger, unpaidKey, limits.unpaid.recover)) {
    return { kind: 'limited', code: 'pass_verification_unavailable' };
  }
  ledger.takeCounters(unpaid ? [callsKey, clubKey, unpaidKey] : [callsKey, clubKey]);
  return { kind: 'taken' };
}

export type RecoverResult =
  | { kind: 'rotated'; applied: boolean; owner: ManagedOwner }
  | { kind: 'limited' }
  | { kind: 'revoked' }
  | { kind: 'not-found' };

/**
 * A verified purchase of this contract, turned into a new owner key: the pass is applied first
 * when it is an iOS purchase not yet on the ledger, then the key hash is replaced and the reissue
 * counted, all in the one block. The counter and the rotation commit together, so a reissue that
 * fails later, while the clubs are re-keyed, has still used one of the day's reissues. A pass
 * already on the contract records the store's fresh answer, as `activate` does. `now` is the
 * request's arrival time. Every return before the rotation writes nothing.
 */
export function recoverBody(
  deps: PassBlockDeps,
  ownerId: string,
  v: PassAnswer,
  sealed: string,
  order: string | null,
  tokenHash: string,
  now: Date,
): RecoverResult {
  const { store, ledger } = deps;
  if (store.owner(ownerId) === null) return { kind: 'not-found' };
  const reissues = reissueKey(ownerId, now);
  if (usedUp(ledger, reissues, RECOVER_REISSUES_PER_DAY)) return { kind: 'limited' };
  const row = ledger.pass(v.id);
  let applied: boolean;
  if (row !== null) {
    if (row.state === 'revoked') return { kind: 'revoked' };
    if (row.ownerId !== ownerId) return { kind: 'not-found' };
    // No return follows: the update commits with the rotation or not at all.
    ledger.touchApplied(row.id, v.acknowledged, now.toISOString());
    applied = false;
  } else if (v.platform === 'android') {
    // An Android contract is found only through a row it already holds.
    return { kind: 'not-found' };
  } else {
    const result = applyBody(deps, ownerId, v, sealed, order, now);
    if (result.kind === 'revoked') return { kind: 'revoked' };
    // Never names another contract: a binding that does not match is simply not found.
    if (result.kind !== 'applied') return { kind: 'not-found' };
    applied = true;
  }
  const owner = store.rotateOwnerToken(ownerId, tokenHash);
  ledger.takeCounters([reissues]);
  return { kind: 'rotated', applied, owner };
}

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

/** `GET /owner`'s `owner`. */
export interface OwnerShape {
  id: string;
  plan: ManagedOwner['plan'];
  validUntil: string | null;
  status: 'active' | 'expired';
}

/**
 * What a pass route is handed: the service's parts, and the request's own helpers from the
 * managed API (its authentication, its re-read of the owner key after an await, its body reader
 * and its answer). Built in `api.ts`, so the routes never grow a check of their own beside them.
 */
export interface PassContext {
  store: ManagedStore;
  ledger: PassLedger;
  settings: PassSettings;
  verifier: PassFetch | null;
  config: ManagedConfig;
  transport: ManagedTransport;
  withClubMutation: <T>(clubId: string, action: () => Promise<T>) => Promise<T>;
  atomic: Atomic;
  unpaidAddressLimiter: AddressLimiter;
  /** `recover`'s per-sender limiter, asked before anything else on every recovery. */
  recoverLimiter: AddressLimiter;
  /**
   * The operator rotation's reissue (`api.ts`). `rotate` names the new key and returns the
   * rotated owner row; it replaces the key hash only for a caller that has not already done so.
   */
  reissueOwnerKey(
    ownerId: string,
    rotate: () => { owner: ManagedOwner; tokenHash: string; ownerToken: string },
  ): Promise<{ owner: ManagedOwner; replaced: boolean; ownerToken: string }>;
  request: ApiRequest;
  json(status: number, body: unknown): ApiResponse;
  ownerAuth(): ManagedOwner;
  ownerAfterAwait(id: string): ManagedOwner;
  ownerSpace(id: string): Promise<Record<string, unknown>>;
  ownerShape(owner: ManagedOwner): OwnerShape;
  adminAuth(): void;
  /** Marks the body as read (so it is not drained again) and reads it as one JSON object. */
  readBody(limit: number): Promise<JsonObject>;
  /** Starts work the answer does not wait for (re-checks); null where the host gave none. */
  defer: Defer | null;
}

const passesDisabled = (): ApiError =>
  new ApiError(404, 'passes_disabled', 'this service does not verify passes');
const purchaseInvalid = (): ApiError =>
  new ApiError(400, 'purchase_invalid', 'the proof is not a purchase of the pass');
const passRevoked = (): ApiError =>
  new ApiError(409, 'pass_revoked', 'the purchase was refunded or revoked');
const passUnbound = (): ApiError =>
  new ApiError(409, 'pass_unbound', 'the purchase carries no binding value');
const boundElsewhere = (appliedElsewhere: boolean): ApiError =>
  new ApiError(409, 'pass_bound_elsewhere', 'the purchase belongs to another contract', {
    appliedElsewhere,
  });
const verificationUnavailable = (): ApiError =>
  new ApiError(503, 'pass_verification_unavailable', 'the purchase cannot be verified now');
const attemptsLimited = (): ApiError =>
  new ApiError(429, 'rate_limited', 'too many verification attempts; try again later');

/**
 * Passes are on only with valid settings and a way to reach the verification service. Both owner
 * routes ask this one question, so `GET /passes` never offers a purchase `activate` would refuse.
 */
function passesOn(ctx: Pick<PassContext, 'settings' | 'verifier'>): {
  settings: EnabledPassSettings;
  verifier: PassFetch;
} | null {
  const { settings, verifier } = ctx;
  return settings.enabled && verifier !== null ? { settings, verifier } : null;
}

/** Only the passes' own fields: never the sealed reference, the order key, marks or checks. */
const passItem = (row: PassRow) => ({
  id: row.id,
  platform: row.platform,
  environment: row.environment,
  productId: row.productId,
  state: row.state,
  purchasedAt: row.purchasedAt,
  appliedAt: row.appliedAt,
  startsAt: row.startsAt,
  endsAt: row.endsAt,
});

/**
 * `GET /passes`. The binding is derived from the owner id and stored the first time it is asked
 * for, so the value the app hands the store and the value the apply block compares are one.
 */
export function getPasses(ctx: PassContext): ApiResponse {
  const { ledger, request } = ctx;
  const owner = ctx.ownerAuth();
  scheduleRechecks(ctx, owner.id, request.now);
  const passes = (): ReturnType<typeof passItem>[] => ledger.passesOf(owner.id).map(passItem);
  const on = passesOn(ctx);
  if (on === null) {
    return ctx.json(200, {
      v: 1,
      enabled: false,
      sales: null,
      purchasable: false,
      products: null,
      binding: null,
      passes: passes(),
      owner: ctx.ownerShape(owner),
    });
  }
  const { settings } = on;
  let binding = ledger.bindingOf(owner.id);
  if (binding === null) {
    const derived = passBinding(ctx.config.secret, owner.id);
    ctx.atomic(() => ledger.saveBinding(derived, owner.id));
    binding = ledger.bindingOf(owner.id);
  }
  // Only steers the app: a verified payment is never refused for the time left.
  const purchasable =
    settings.sales === 'open' &&
    (owner.plan === 'trial' ||
      !active(owner, request.now) ||
      (owner.validUntil !== null &&
        owner.validUntil <= addUtcMonths(request.now.toISOString(), 12)));
  return ctx.json(200, {
    v: 1,
    enabled: true,
    sales: settings.sales,
    purchasable,
    products: { ios: settings.products.ios, android: settings.products.android },
    ...(ctx.request.header('accept')?.includes('sg=2') &&
    settings.products.ios === ANNUAL_PASS &&
    settings.products.android === ANNUAL_PASS
      ? {
          shortProducts: { ios: SHORT_PASS, android: SHORT_PASS },
          weekProducts: { ios: WEEK_PASS, android: WEEK_PASS },
        }
      : {}),
    binding,
    passes: passes(),
    owner: ctx.ownerShape(owner),
  });
}

/** The verification service's failures, as the app reads them (managed-clubs.md「パスの API」). */
function failure(outcome: Exclude<VerifierOutcome, { kind: 'answer' }>): ApiError {
  if (outcome.kind === 'product') {
    // A configuration mismatch between the two services, not a bad purchase.
    console.error('pass verifier answered another product');
    return verificationUnavailable();
  }
  if (outcome.kind === 'transport') return verificationUnavailable();
  switch (outcome.code) {
    case 'purchase-invalid':
    case 'purchase-not-found':
      return purchaseInvalid();
    case 'budget':
    case 'purchase-unavailable':
      return verificationUnavailable();
    default:
      // One of the service's fixed codes, never text from its answer.
      console.error(`pass verification refused: ${outcome.code}`);
      return verificationUnavailable();
  }
}

/**
 * The ledger's answer to a proof, before anything is counted or asked: a purchase already on this
 * contract, a refunded one, and an Android purchase on another contract are answered from the
 * rows. An iOS row is used only when it is this contract's own, so a forged payload naming
 * another contract's transaction learns nothing the store would not tell it.
 */
async function lightPath(
  ctx: PassContext,
  owner: ManagedOwner,
  proof: PassProof,
  sealingSecret: string,
  products: Readonly<Record<'ios' | 'android', string>>,
): Promise<'already-applied' | null> {
  const { ledger } = ctx;
  if (proof.platform === 'android') {
    const rows = (['production', 'test'] as const)
      .flatMap((environment) =>
        passProducts(products.android).map((product) =>
          ledger.pass(candidateId('android', environment, product, proof.purchaseToken)),
        ),
      )
      .filter((row): row is PassRow => row !== null);
    if (rows.some((row) => row.state === 'revoked')) throw passRevoked();
    // The check before a consume always asks the store: what it answers decides the consume.
    if (proof.preconsume) return null;
    if (rows.some((row) => row.ownerId === owner.id)) return 'already-applied';
    if (rows.length > 0) throw boundElsewhere(true);
    return null;
  }
  const row = passProducts(products.ios)
    .map((product) =>
      ledger.pass(
        candidateId('ios', proof.apple.environment, product, proof.apple.originalTransactionId),
      ),
    )
    .find((item) => item !== null && item.ownerId === owner.id);
  if (!row) return null;
  if (row.state === 'revoked') throw passRevoked();
  const result = await compareTransaction(
    ctx,
    owner.id,
    row,
    proof.apple.transactionId,
    sealingSecret,
  );
  if (result === 'changed') return null;
  ctx.ownerAfterAwait(owner.id);
  return 'already-applied';
}

/**
 * Compares an iOS proof's transaction with the one stored for its pass, which is opened outside
 * the block (sealing is asynchronous), and marks another id. Used both when the row was there on
 * arrival and when it appeared while the request was being verified, so whether the operator
 * hears of a second transaction does not depend on which of two requests came first.
 */
async function compareTransaction(
  ctx: PassContext,
  ownerId: string,
  row: PassRow,
  transactionId: string,
  sealingSecret: string,
): Promise<'changed' | 'already-applied'> {
  let reference: string | null = null;
  try {
    if (row.referenceSealed === null) throw new Error('no sealed reference');
    reference = await openReference(row.referenceSealed, row.id, sealingSecret);
  } catch {
    console.error('pass reference could not be opened');
  }
  return ctx.atomic(() =>
    lightPathBody(ctx, ownerId, row.id, reference, transactionId, ctx.request.now),
  ).kind;
}

/** One call to the verification service about a proof, and what its answer must agree with. */
function verify(
  verifier: PassFetch,
  settings: EnabledPassSettings,
  kind: 'activate' | 'preconsume' | 'recover',
  proof: PassProof,
): Promise<VerifierOutcome> {
  // Sent again from the parsed fields, so nothing the service does not know (preconsume) travels.
  const call: PassVerifierRequest =
    proof.platform === 'ios'
      ? {
          v: 1,
          kind,
          proof: { platform: 'ios', signedTransaction: proof.signedTransaction },
        }
      : { v: 1, kind, proof: { platform: 'android', purchaseToken: proof.purchaseToken } };
  const expected: VerifierExpectation =
    proof.platform === 'ios'
      ? {
          platform: 'ios',
          productId: settings.products.ios,
          reference: proof.apple.transactionId,
          idReference: proof.apple.originalTransactionId,
        }
      : {
          platform: 'android',
          productId: settings.products.android,
          reference: proof.purchaseToken,
          idReference: proof.purchaseToken,
        };
  return callVerifier(
    verifier,
    { target: settings.target, secret: settings.secret },
    call,
    expected,
  );
}

/**
 * `POST /passes/activate`: a store purchase applied to this contract. Every unit an attempt costs
 * is taken before the verification service is asked and is never handed back, whatever it
 * answers. The owner key is read again once the body has arrived, and again before anything is
 * applied or any contract data is returned, so a key replaced meanwhile applies nothing.
 */
export async function activatePass(ctx: PassContext): Promise<ApiResponse> {
  const { ledger, request } = ctx;
  const owner = ctx.ownerAuth();
  scheduleRechecks(ctx, owner.id, request.now);
  const on = passesOn(ctx);
  if (on === null) throw passesDisabled();
  const { settings, verifier } = on;
  const input = await ctx.readBody(PASS_BODY_BYTES);
  const proof = parseProof(input, { allowPreconsume: true });
  ctx.ownerAfterAwait(owner.id);
  const now = request.now;
  const answer = async (result: 'applied' | 'already-applied'): Promise<ApiResponse> =>
    ctx.json(200, { v: 1, result, ...(await ctx.ownerSpace(owner.id)) });

  if ((await lightPath(ctx, owner, proof, settings.sealingSecret, settings.products)) !== null) {
    return answer('already-applied');
  }

  const kind = proof.platform === 'android' && proof.preconsume ? 'preconsume' : 'activate';
  const counted = ctx.atomic(() =>
    takeActivateCounters(
      { ledger, limits: settings.limits, unpaidAddressLimiter: ctx.unpaidAddressLimiter },
      owner.id,
      kind,
      request.clientIp,
      now,
    ),
  );
  if (counted.kind === 'limited') {
    throw counted.code === 'rate_limited' ? attemptsLimited() : verificationUnavailable();
  }

  const outcome = await verify(verifier, settings, kind, proof);
  if (outcome.kind !== 'answer') throw failure(outcome);
  const v = outcome.v;
  // Before the state: a refused test purchase writes nothing, not even a refund.
  if (v.environment === 'test' && !settings.testPurchases) throw purchaseInvalid();
  const order = v.orderId === null ? null : orderKey(settings.sealingSecret, v.orderId);
  if (v.state === 'refunded') {
    // Before any binding check: a refund is a fact about the purchase, whoever sent it.
    ctx.atomic(() => revokeBody(ctx, v, order, now));
    throw passRevoked();
  }
  // Nothing about a pending purchase is kept; the attempt stays counted.
  if (v.state === 'pending') return ctx.json(202, { v: 1, result: 'pending' });

  const sealed = await sealReference(v.reference, v.id, settings.sealingSecret);
  ctx.ownerAfterAwait(owner.id);
  const applied = ctx.atomic(() => applyBody(ctx, owner.id, v, sealed, order, now));
  if (applied.kind === 'already-applied' && proof.platform === 'ios') {
    // Another request applied this purchase while this one was being verified. What the light
    // path would have compared is compared now; its result does not change the answer, since the
    // store and the apply block have both spoken.
    const row = ledger.pass(v.id);
    // Always there: 'already-applied' was read from this row in the same synchronous step.
    if (row !== null) {
      await compareTransaction(
        ctx,
        owner.id,
        row,
        proof.apple.transactionId,
        settings.sealingSecret,
      );
      ctx.ownerAfterAwait(owner.id);
    }
  }
  switch (applied.kind) {
    case 'applied':
    case 'already-applied':
      return answer(applied.kind);
    case 'revoked':
      throw passRevoked();
    case 'unbound':
      throw passUnbound();
    case 'bound-elsewhere':
      throw boundElsewhere(applied.appliedElsewhere);
    case 'gone':
      // The same answer as a key that no longer authenticates: the contract is simply gone.
      throw new ApiError(401, 'unauthorized', 'a valid owner access key is required');
  }
}

const passNotFound = (): ApiError =>
  new ApiError(404, 'pass_not_found', 'no contract can be recovered with this purchase');
const proofStale = (): ApiError =>
  new ApiError(409, 'pass_proof_stale', 'the proof is older than this service accepts');
const recoverLimited = (): ApiError =>
  new ApiError(429, 'recover_limited', 'this contract has no key reissues left today');

const UPPER_UUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;

/**
 * The contract a proof names, read before anything is counted, or an answer instead. An iOS proof
 * is looked up by the binding it carries only: the pass ledger says nothing about an iOS purchase
 * until the store has verified it. An Android contract is the one an applied row names; a
 * refunded row is refused at once, since no store answer could make it recoverable.
 */
function recoverTarget(
  ledger: PassLedger,
  proof: PassProof,
  products: Readonly<Record<PassPlatform, string>>,
): string {
  if (proof.platform === 'ios') {
    const binding = proof.apple.appAccountToken;
    const ownerId =
      binding === null || !UPPER_UUID.test(binding) ? null : ledger.ownerByBinding(binding);
    if (ownerId === null) throw passNotFound();
    return ownerId;
  }
  const rows = (['production', 'test'] as const)
    .flatMap((environment) =>
      passProducts(products.android).map((product) =>
        ledger.pass(candidateId('android', environment, product, proof.purchaseToken)),
      ),
    )
    .filter((row): row is PassRow => row !== null);
  if (rows.some((row) => row.state === 'revoked')) throw passRevoked();
  // A detached row (its contract deleted) names nobody to recover.
  const owned = rows.find((row) => row.state === 'applied' && row.ownerId !== null);
  if (owned === undefined || owned.ownerId === null) throw passNotFound();
  return owned.ownerId;
}

/**
 * `POST /passes/recover` (managed-clubs.md「パスの API」, §9「鍵をなくしたとき」): no key, only a
 * store purchase proof, and the contract it belongs to gets a new owner key — the operator
 * rotation's reissue, so the old owner key and the holder's member keys in every club die.
 * Never 401: the caller has no key to be told about. The new key appears in the 200 body only.
 */
export async function recoverPass(ctx: PassContext): Promise<ApiResponse> {
  const { ledger, request } = ctx;
  const now = request.now;
  if (!ctx.recoverLimiter.allow(addressKey(request.clientIp), now.getTime())) throw rateLimited();
  const on = passesOn(ctx);
  if (on === null) throw passesDisabled();
  const { settings, verifier } = on;
  const input = await ctx.readBody(PASS_BODY_BYTES);
  const proof = parseProof(input, { allowPreconsume: false });
  if (proof.platform === 'ios') {
    const signedDate = proof.apple.signedDate;
    if (signedDate === null) throw purchaseInvalid();
    if (settings.proofHours > 0 && signedDate < now.getTime() - settings.proofHours * 3_600_000) {
      throw proofStale();
    }
  }
  const ownerId = recoverTarget(ledger, proof, settings.products);

  const counted = ctx.atomic(() =>
    takeRecoverCounters({ ledger, limits: settings.limits }, ownerId, now),
  );
  if (counted.kind === 'limited') {
    if (counted.code === 'recover_limited') throw recoverLimited();
    throw counted.code === 'rate_limited' ? attemptsLimited() : verificationUnavailable();
  }

  const outcome = await verify(verifier, settings, 'recover', proof);
  if (outcome.kind !== 'answer') {
    // The store does not know the purchase, so nothing can be recovered with it.
    if (outcome.kind === 'error' && outcome.code === 'purchase-not-found') throw passNotFound();
    throw failure(outcome);
  }
  const v = outcome.v;
  if (v.environment === 'test' && !settings.testPurchases) throw purchaseInvalid();
  const order = v.orderId === null ? null : orderKey(settings.sealingSecret, v.orderId);
  if (v.state === 'refunded') {
    ctx.atomic(() => revokeBody(ctx, v, order, now));
    throw passRevoked();
  }
  // Nothing about a pending purchase is kept; the call stays counted.
  if (v.state === 'pending') throw passNotFound();
  // Only the verified binding decides, and a mismatch never says which contract holds it.
  if (v.binding === null || v.binding !== ledger.bindingOf(ownerId)) throw passNotFound();

  const sealed = await sealReference(v.reference, v.id, settings.sealingSecret);
  const ownerToken = randomToken(MEMBER_TOKEN_BYTES);
  const tokenHash = hashToken(ctx.config.secret, ownerToken);
  const result = ctx.atomic(() => recoverBody(ctx, ownerId, v, sealed, order, tokenHash, now));
  switch (result.kind) {
    case 'limited':
      throw recoverLimited();
    case 'revoked':
      throw passRevoked();
    case 'not-found':
      throw passNotFound();
    case 'rotated':
      break;
  }
  const rotated = result.owner;
  // Started with no await after the block, so no other rotation can come between the two. The
  // block has already replaced the key hash; `rotate` only names the new key to the loop.
  try {
    await ctx.reissueOwnerKey(ownerId, () => ({ owner: rotated, tokenHash, ownerToken }));
  } catch (error) {
    // A club already holding a newer credential version refuses this one: another rotation won,
    // which the registry shows on both runtimes (an error from a Durable Object loses its class).
    if (keyReplaced(ctx, ownerId, tokenHash)) throw verificationUnavailable();
    // The caller has no key, so a refusal must never read as one about a key.
    if (error instanceof ApiError && error.status === 401) {
      throw new Error('a club refused the reissued owner key', { cause: error });
    }
    throw error;
  }
  if (!result.applied && proof.platform === 'ios') {
    // The pass was already on the contract: compare its transaction, as the light path of
    // activate does, so the operator hears of a second one. The answer does not depend on it.
    const row = ledger.pass(v.id);
    if (row !== null) {
      await compareTransaction(
        ctx,
        ownerId,
        row,
        proof.apple.transactionId,
        settings.sealingSecret,
      );
    }
  }
  // Read last, with no await before the answer: a key another rotation replaced meanwhile, here
  // or at any await above, is never shown.
  const current = ctx.store.owner(ownerId);
  if (current === null || current.tokenHash !== tokenHash) throw verificationUnavailable();
  return ctx.json(200, {
    v: 1,
    result: 'recovered',
    applied: result.applied,
    ownerToken,
    owner: ctx.ownerShape(current),
  });
}

/** Whether the contract is still there and holds a key other than the one issued as `tokenHash`. */
function keyReplaced(ctx: PassContext, ownerId: string, tokenHash: string): boolean {
  const current = ctx.store.owner(ownerId);
  return current !== null && current.tokenHash !== tokenHash;
}

// ---------------------------------------------------------------------------------------------
// Refund re-checks (managed-clubs.md §9「返金」)
// ---------------------------------------------------------------------------------------------

/**
 * Starts a task alongside the request without the answer waiting for it: `waitUntil` on Workers,
 * a tracked promise on Node. The task never rejects; nothing on the request's path awaits it.
 */
export type Defer = (task: () => Promise<void>) => void;

/** What the scheduling step reads: the parts of a pass context, and the host's `defer`. */
export type RecheckDeps = Pick<PassContext, 'store' | 'ledger' | 'settings' | 'verifier' | 'defer'>;

/** What a started re-check needs: the service's parts while passes are on. */
export interface RecheckTaskDeps extends PassBlockDeps {
  settings: EnabledPassSettings;
  verifier: PassFetch;
}

/** What a re-check does to its row once the service has answered (or could not be asked). */
export type RecheckEffect =
  | { kind: 'verified'; acknowledged: boolean }
  | { kind: 'refunded'; answer: PassAnswer; orderKey: string | null }
  /** Counts toward the give-up: the store or the service may answer next time. */
  | { kind: 'failed' }
  /** A configuration answer: not the purchase's fault, so it does not count, and waits a day. */
  | { kind: 'later' }
  /** The store says the purchase is not one, or not there: the operator looks, nothing more runs. */
  | { kind: 'mark'; mark: 'store_invalid' | 'store_not_found' };

export type RecheckResult = { kind: RecheckEffect['kind'] } | { kind: 'changed' };

const isoAfter = (now: Date, ms: number): string => new Date(now.getTime() + ms).toISOString();

/**
 * One fixed line from a re-check path. A console that throws must neither fail the request that
 * started the re-check nor turn an answer that waits a day into a counted failure.
 */
const recheckLog = (line: string): void => {
  try {
    console.error(line);
  } catch {
    // Nothing else to do with a line that cannot be written.
  }
};

/**
 * The scheduling step, run synchronously by each trigger once the owner (or the club's holder) is
 * known. It never throws and adds no await: a re-check must not fail or delay the request that
 * started it. Nothing is due on almost every request, so the due rows are read outside any block
 * and a block is opened only when one is; the block reads each row again, takes the day's
 * `recheck` unit and leases the row for an hour, so a second request meanwhile asks nothing. Each
 * leased row's task starts at once, and the answer does not wait for it. Ended sales do not stop
 * re-checks, and test rows are re-checked whether or not new test purchases are accepted.
 */
export function scheduleRechecks(deps: RecheckDeps, ownerId: string, now: Date): void {
  const on = passesOn(deps);
  const defer = deps.defer;
  if (on === null || defer === null) return;
  try {
    const due = deps.ledger.duePasses(ownerId, now.toISOString(), RECHECKS_PER_REQUEST);
    if (due.length === 0) return;
    const leased = deps.ledger.atomic(() =>
      leaseRechecks(
        deps,
        ownerId,
        due.map((row) => row.id),
        on.settings.limits.caps.recheck,
        now,
      ),
    );
    const task: RecheckTaskDeps = { store: deps.store, ledger: deps.ledger, ...on };
    for (const row of leased) {
      defer(() => runRecheck(task, row, now).then(() => undefined, onRecheckError(task, row, now)));
    }
  } catch {
    // A rolled-back lease leaves the row due, and the next request tries again.
    recheckLog('pass recheck scheduling failed');
  }
}

/**
 * The lease block. Each row is read again under the same conditions, since another request may
 * have leased or revoked it since the plain read. The day's `recheck` unit is counted from the
 * request's own instant; when the cap is reached, or its bucket has moved two days on, the loop
 * stops and the rows left stay as they were. Returns the leased rows, `nextCheck` being the lease.
 */
export function leaseRechecks(
  deps: Pick<PassBlockDeps, 'ledger'>,
  ownerId: string,
  ids: readonly string[],
  cap: number,
  now: Date,
): PassRow[] {
  const { ledger } = deps;
  const at = now.toISOString();
  const key = dayTake('day', 'recheck', now);
  const lease = isoAfter(now, RECHECK_LEASE_MS);
  const leased: PassRow[] = [];
  for (const id of ids) {
    const row = ledger.pass(id);
    if (
      row === null ||
      row.state !== 'applied' ||
      row.ownerId !== ownerId ||
      row.nextCheck === null ||
      row.nextCheck > at
    ) {
      continue;
    }
    if (usedUp(ledger, key, cap)) break;
    ledger.takeCounters([key]);
    ledger.setNextCheck(id, lease);
    leased.push({ ...row, nextCheck: lease });
  }
  return leased;
}

/** Asks the service about one leased row and maps the answer (managed-clubs.md §9「返金」). */
async function recheckEffect(deps: RecheckTaskDeps, row: PassRow): Promise<RecheckEffect> {
  const { settings } = deps;
  let reference: string;
  try {
    if (row.referenceSealed === null) throw new Error('no sealed reference');
    reference = await openReference(row.referenceSealed, row.id, settings.sealingSecret);
  } catch {
    // Only a changed sealing secret or a damaged row gets here; asking again will not help,
    // so these count toward the give-up mark and the operator hears of it.
    recheckLog('pass reference could not be opened');
    return { kind: 'failed' };
  }
  const outcome = await callVerifier(
    deps.verifier,
    { target: settings.target, secret: settings.secret },
    {
      v: 1,
      kind: 'recheck',
      lookup: { platform: row.platform, environment: row.environment, reference },
    },
    {
      platform: row.platform,
      productId: row.productId,
      reference,
      id: row.id,
      environment: row.environment,
    },
  );
  if (outcome.kind === 'answer') {
    const v = outcome.v;
    if (v.state === 'purchased') return { kind: 'verified', acknowledged: v.acknowledged };
    if (v.state === 'refunded') {
      const order = v.orderId === null ? null : orderKey(settings.sealingSecret, v.orderId);
      return { kind: 'refunded', answer: v, orderKey: order };
    }
    return { kind: 'failed' };
  }
  if (outcome.kind === 'transport') return { kind: 'failed' };
  if (outcome.kind === 'product') {
    recheckLog('pass verifier answered another product');
    return { kind: 'later' };
  }
  switch (outcome.code) {
    case 'purchase-invalid':
      return { kind: 'mark', mark: 'store_invalid' };
    case 'purchase-not-found':
      return { kind: 'mark', mark: 'store_not_found' };
    case 'purchase-unavailable':
      return { kind: 'failed' };
    default:
      // The budget, or a configuration refusal: one of the service's fixed codes, never text
      // from its answer.
      recheckLog(`pass verification refused: ${outcome.code}`);
      return { kind: 'later' };
  }
}

/**
 * One failure more: a retry the next day, or, at the give-up count, no further re-check and the
 * operator's mark. Inside a block whose caller has read `row` in it.
 */
function failOnce(ledger: PassLedger, row: PassRow, now: Date): void {
  const failures = row.checkFailures + 1;
  if (failures >= RECHECK_GIVE_UP) {
    ledger.recordRecheckFailures(row.id, failures, null);
    ledger.markPass('recheck_gave_up', row.id, now.toISOString());
  } else {
    ledger.recordRecheckFailures(row.id, failures, isoAfter(now, RECHECK_RETRY_MS));
  }
}

/**
 * The result block. The row is read again: a refund found by `activate` or `recover`, or a
 * deleted contract, while this task waited on the service means there is nothing left to
 * write, and so does a lease another request has taken over (a refund excepted). `row` is the
 * leased row, its `nextCheck` the lease. Returns what it did; throws nothing by design.
 */
export function recheckBody(
  deps: PassBlockDeps,
  row: PassRow,
  effect: RecheckEffect,
  now: Date,
): RecheckResult {
  const { ledger } = deps;
  const current = ledger.pass(row.id);
  if (
    current === null ||
    current.state !== 'applied' ||
    current.ownerId === null ||
    current.ownerId !== row.ownerId
  ) {
    return { kind: 'changed' };
  }
  // Any other result belongs to the task still holding the row's lease: one whose lease ran out
  // and was taken by a later request must not overwrite what that request's task decided. A
  // refund does not un-happen, so it applies whoever holds the lease.
  if (effect.kind !== 'refunded' && current.nextCheck !== row.nextCheck) return { kind: 'changed' };
  const at = now.toISOString();
  switch (effect.kind) {
    case 'verified':
      ledger.recordRecheck(
        current.id,
        effect.acknowledged,
        at,
        // An applied row always has its applied_at (the table's CHECK).
        current.appliedAt === null ? null : nextCheckAfter(current.appliedAt, at),
      );
      break;
    case 'refunded':
      revokeBody(deps, effect.answer, effect.orderKey, now);
      break;
    case 'failed':
      failOnce(ledger, current, now);
      break;
    case 'later':
      ledger.setNextCheck(current.id, isoAfter(now, RECHECK_RETRY_MS));
      break;
    case 'mark':
      ledger.markPass(effect.mark, current.id, at);
      ledger.setNextCheck(current.id, null);
      break;
  }
  return { kind: effect.kind };
}

/**
 * One re-check of a leased row. `now` is the triggering request's instant: every time it writes
 * comes from there, never from a clock of its own.
 */
export async function runRecheck(
  deps: RecheckTaskDeps,
  row: PassRow,
  now: Date,
): Promise<RecheckResult> {
  const effect = await recheckEffect(deps, row);
  return deps.ledger.atomic(() => recheckBody(deps, row, effect, now));
}

/**
 * A failure of the task's own (a database error in its block, say), recorded best-effort in a
 * block of its own, and only while the row is still this task's: applied, the same contract, and
 * still holding the lease this task set. A task that fails the same way every time so reaches
 * the give-up mark instead of returning behind its lease every hour.
 */
export function recordRecheckFailure(
  deps: Pick<PassBlockDeps, 'ledger'>,
  leased: PassRow,
  now: Date,
): boolean {
  const current = deps.ledger.pass(leased.id);
  if (
    current === null ||
    current.state !== 'applied' ||
    current.ownerId === null ||
    current.ownerId !== leased.ownerId ||
    current.nextCheck !== leased.nextCheck
  ) {
    return false;
  }
  failOnce(deps.ledger, current, now);
  return true;
}

/**
 * The task's `catch`. It cannot throw: a rejected deferred promise would end the Node process.
 * One fixed line, then the failure block; if that fails too, the lease stands and the row is
 * picked again an hour later.
 */
export const onRecheckError =
  (deps: Pick<PassBlockDeps, 'ledger'>, leased: PassRow, now: Date) => (): void => {
    recheckLog('pass recheck failed');
    try {
      deps.ledger.atomic(() => recordRecheckFailure(deps, leased, now));
    } catch {
      // Swallowed on purpose: see above.
    }
  };

// ---------------------------------------------------------------------------------------------
// The operator's side
// ---------------------------------------------------------------------------------------------

export type RenewResult = { kind: 'renewed' } | { kind: 'force-required' };

/**
 * `PATCH /admin/owners/:id`'s write, once the request is valid (managed-clubs.md §9「期間の数え方」).
 * Lowering the expiry of a contract that holds a pass not revoked — any, a past interval
 * included — needs an explicit `force`, and the forced write carries the contract's
 * `force_lowered` mark in the same block. Without a ledger nothing can hold a pass. Synchronous,
 * so nothing applies a pass between the check and the write. Called only by the PATCH handler,
 * never from inside a block: the `atomic` here is that route's one block.
 */
export function renewOwnerGuarded(
  deps: { store: ManagedStore; ledger: PassLedger | null },
  owner: ManagedOwner,
  until: string | null,
  plan: ManagedPlanId,
  force: boolean,
  now: Date,
): RenewResult {
  const { store, ledger } = deps;
  // Rows outlive the configuration, so the rule holds whether or not passes are enabled.
  const lowers =
    ledger !== null &&
    ledger.hasAppliedPass(owner.id) &&
    until !== null &&
    owner.validUntil !== null &&
    until < owner.validUntil;
  if (!lowers) {
    store.renewOwner(owner.id, until, plan);
    return { kind: 'renewed' };
  }
  if (!force) return { kind: 'force-required' };
  ledger.atomic(() => {
    store.renewOwner(owner.id, until, plan);
    ledger.upsertContractMark('force_lowered', owner.id, now.toISOString());
  });
  return { kind: 'renewed' };
}

export const forceRequired = (): ApiError =>
  new ApiError(
    409,
    'force_required',
    'lowering the expiry of a contract with an applied pass needs force: true',
  );

/** `GET /admin/stats`'s `passes`; zeros where the service was built without a ledger. */
export const passStats = (ledger: PassLedger | null): PassStats =>
  ledger === null ? { applied: 0, revoked: 0, refundedBeforeApplied: 0, test: 0 } : ledger.stats();

const PASS_ID = /^[0-9a-f]{32}$/;
const TRANSACTION_ID = /^\d{1,32}$/;
/** The verification service's plain Play order id: what it returns is all a row was keyed by. */
const isOrderId = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[A-Za-z0-9._-]{1,256}$/.test(value) &&
  value !== '.' &&
  value !== '..';

/** `GET /admin/passes/:id`: the pass and its marks, oldest first. */
export function adminPass(ctx: PassContext, id: string): ApiResponse {
  ctx.adminAuth();
  const row = ctx.ledger.pass(id);
  if (row === null) throw notFound('no such pass');
  return ctx.json(200, { pass: passRecord(row), marks: ctx.ledger.marksOfPass(row.id) });
}

/**
 * `POST /admin/passes/:id/revoke`: the refund rule applied by the operator to a test purchase
 * (App Review's, or one by a tester or sandbox account the publisher let in), which would
 * otherwise stay applied until a re-check finds the store's refund. A production purchase is
 * revoked only by the store's own refund. The body is not read. Sent again, it answers the same
 * and changes nothing.
 */
export function adminPassRevoke(ctx: PassContext, id: string): ApiResponse {
  ctx.adminAuth();
  const { ledger, request } = ctx;
  const result = ctx.atomic(() => {
    const row = ledger.pass(id);
    if (row === null) return 'not-found' as const;
    if (row.environment !== 'test') return 'production' as const;
    revokeBody(ctx, id, null, request.now);
    return 'revoked' as const;
  });
  if (result === 'not-found') throw notFound('no such pass');
  if (result === 'production') throw forbidden('only a test purchase can be revoked here');
  const row = ledger.pass(id);
  if (row === null) throw notFound('no such pass');
  return ctx.json(200, { pass: passRecord(row) });
}

/** `GET /admin/passes?filter=test|marked&after=<id>`: one page by id. */
export function adminPassList(ctx: PassContext): ApiResponse {
  ctx.adminAuth();
  const query = ctx.request.url.searchParams;
  const filter = query.get('filter');
  if (filter !== 'test' && filter !== 'marked') {
    throw invalidRequest('filter must be test or marked');
  }
  const after = query.get('after');
  if (after !== null && !PASS_ID.test(after)) throw invalidRequest('invalid pass cursor');
  const page = ctx.ledger.list(filter, after);
  return ctx.json(200, { passes: page.passes.map(passRecord), nextCursor: page.nextCursor });
}

/**
 * `POST /admin/passes/lookup`: the passes one store reference names. The reference travels in
 * the body, never the URL, and is neither echoed nor logged; it is turned into the ledger's keys
 * here, with the products and the sealing secret, so the lookup needs the pass settings.
 */
export async function adminPassLookup(ctx: PassContext): Promise<ApiResponse> {
  ctx.adminAuth();
  const { ledger, settings } = ctx;
  if (!settings.enabled) throw passesDisabled();
  const input = await ctx.readBody(PASS_BODY_BYTES);
  const keys = Object.keys(input).sort().join(',');
  // Both environments: the operator asks about a purchase, not about where it was bought.
  const byReference = (platform: PassPlatform, reference: string): PassRow[] =>
    (['production', 'test'] as const)
      .flatMap((environment) =>
        passProducts(settings.products[platform]).map((product) =>
          ledger.pass(candidateId(platform, environment, product, reference)),
        ),
      )
      .filter((row): row is PassRow => row !== null);
  let rows: PassRow[];
  if (input.platform === 'android' && keys === 'orderId,platform' && isOrderId(input.orderId)) {
    rows = ledger.byOrderKey(orderKey(settings.sealingSecret, input.orderId));
  } else if (
    input.platform === 'android' &&
    keys === 'platform,purchaseToken' &&
    isPurchaseToken(input.purchaseToken)
  ) {
    rows = byReference('android', input.purchaseToken);
  } else if (
    input.platform === 'ios' &&
    keys === 'originalTransactionId,platform' &&
    typeof input.originalTransactionId === 'string' &&
    TRANSACTION_ID.test(input.originalTransactionId)
  ) {
    rows = byReference('ios', input.originalTransactionId);
  } else {
    throw invalidRequest('the body must name exactly one store reference');
  }
  return ctx.json(200, { passes: rows.map(passRecord) });
}
