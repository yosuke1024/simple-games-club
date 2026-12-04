/**
 * What an expired Basic contract keeps: what Trial allows, on one club (plan §3.2, decision 2).
 * Trial, valid contracts, Public clubs and a self-hosted server never reach these rules.
 */
import { TRIAL_PLAN } from './plans.js';
import type { ManagedClub, ManagedOwner } from './store.js';

export const FLOOR_MEMBERS = TRIAL_PLAN.maxMembersPerClub;
export const FLOOR_CLUBS = TRIAL_PLAN.maxClubs;

export const active = (owner: Pick<ManagedOwner, 'validUntil'>, now: Date): boolean =>
  owner.validUntil === null || owner.validUntil > now.toISOString();

/** An operator-suspended Trial is not lapsed: it stays blocked as before. */
export const lapsed = (owner: Pick<ManagedOwner, 'plan' | 'validUntil'>, now: Date): boolean =>
  owner.plan === 'basic' && !active(owner, now);

/**
 * `clubs` in `seq` order. A ready club always wins, so a reservation that never finished
 * cannot displace it; with no ready club the oldest row is the floor and can be completed.
 */
export const floorClubId = (clubs: readonly ManagedClub[]): string | null =>
  (clubs.find((club) => club.status === 'ready') ?? clubs[0])?.id ?? null;

/**
 * A join-request id as the tenant makes it (`newId('jr')`: a prefix, `_`, base64url). Any
 * other path segment is refused unread, so the registry never guesses how the tenant's
 * router would decode it.
 */
export const isRequestId = (segment: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(segment);

/**
 * True only when `text` is the tenant's pending list (an array of objects with a string
 * `id`) and `id` is not among them. Anything else counts as possibly pending.
 */
export function absentFromPending(text: string | null, id: string): boolean {
  if (text === null) return false;
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    return false;
  }
  return (
    Array.isArray(list) &&
    list.every(
      (item: unknown) =>
        typeof item === 'object' &&
        item !== null &&
        !Array.isArray(item) &&
        'id' in item &&
        typeof item.id === 'string' &&
        item.id !== id,
    )
  );
}

/**
 * Adds `"stopped":true` as the last key of `club`. The tenant's text is `JSON.stringify`
 * output, so parsing and re-serialising it reproduces every other byte.
 */
export function markStopped(text: string): string {
  const answer: unknown = JSON.parse(text);
  if (typeof answer !== 'object' || answer === null || !('club' in answer)) return text;
  const club = answer.club;
  if (typeof club !== 'object' || club === null || Array.isArray(club)) return text;
  (club as Record<string, unknown>).stopped = true;
  return JSON.stringify(answer);
}
