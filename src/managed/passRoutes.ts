/**
 * The pass routes' synchronous blocks (managed-clubs.md「パスの API」, §9). Each body expects to
 * run inside one `atomic` call opened by its route, contains no `await`, and returns a result
 * value instead of throwing: a throw would roll back the whole block, including a revoke that
 * must stay. The route maps the result to its answer only after `atomic` has returned.
 */
import {
  ACTIVATE_PER_DAY,
  ACTIVATE_PER_HOUR,
  addUtcMonths,
  addressKey,
  dayOf,
  firstCheck,
  hourOf,
  refundPlan,
  type PassCaps,
} from './pass.js';
import type { CounterKey, PassLedger } from './passLedger.js';
import type { PassAnswer } from './passVerifier.js';
import type { ManagedStore } from './store.js';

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
 * writes nothing. A new pass starts now for a Trial, and at the later of now and the current
 * expiry for Basic, so a top-up never overlaps the time already bought.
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
  const startsAt =
    owner.plan === 'basic' && owner.validUntil !== null && owner.validUntil > at
      ? owner.validUntil
      : at;
  const endsAt = addUtcMonths(startsAt, 12);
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
  const day = dayOf(now);
  const unpaid = !ledger.hasPaidPass(ownerId);
  const hourKey: CounterKey = { bucket: 'activate-owner', subject: ownerId, period: hourOf(now) };
  const dayKey: CounterKey = { bucket: 'activate-owner-day', subject: ownerId, period: day };
  const clubKey: CounterKey = { bucket: 'day', subject: kind, period: day };
  const unpaidKey: CounterKey = { bucket: 'day-unpaid', subject: kind, period: day };
  if (ledger.count(hourKey) >= ACTIVATE_PER_HOUR) return { kind: 'limited', code: 'rate_limited' };
  if (ledger.count(dayKey) >= ACTIVATE_PER_DAY) return { kind: 'limited', code: 'rate_limited' };
  if (ledger.count(clubKey) >= limits.caps[kind]) {
    return { kind: 'limited', code: 'pass_verification_unavailable' };
  }
  if (unpaid && ledger.count(unpaidKey) >= limits.unpaid[kind]) {
    return { kind: 'limited', code: 'pass_verification_unavailable' };
  }
  if (unpaid && !deps.unpaidAddressLimiter.allow(addressKey(clientIp), now.getTime())) {
    return { kind: 'limited', code: 'rate_limited' };
  }
  ledger.takeCounters(unpaid ? [hourKey, dayKey, clubKey, unpaidKey] : [hourKey, dayKey, clubKey]);
  return { kind: 'taken' };
}
