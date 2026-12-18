/**
 * The 12-month owner pass (managed-clubs.md「パスの API」, §9「期間の数え方」): settings, limits,
 * identities, the proof bodies and the refund arithmetic. Pure and synchronous, so the ledger's
 * blocks can call it inside one SQLite transaction on either runtime.
 */
import { createHash, createHmac } from 'node:crypto';
import type { JsonObject } from '../http/body.js';
import { ApiError, invalidRequest } from '../http/errors.js';
import type { ManagedConfig } from './api.js';

export type PassPlatform = 'ios' | 'android';
export const WEEK_PASS = 'club_pass_7d';
export const SHORT_PASS = 'club_pass_30d';
export const ANNUAL_PASS = 'club_pass_12m';
export const DAY_MS = 86_400_000;
export const passProducts = (annual: string) =>
  annual === ANNUAL_PASS ? [annual, SHORT_PASS, WEEK_PASS] : [annual];

export type PassEnvironment = 'production' | 'test';
/** The four call kinds of the verification service; each has its own budget there. */
export type PassKind = 'activate' | 'preconsume' | 'recheck' | 'recover';
/** The kinds that have an unpaid share; nothing unpaid ever starts a re-check. */
export type UnpaidPassKind = Exclude<PassKind, 'recheck'>;

/** The app id the verification service hashes into every pass id. */
export const PASS_APP_ID = 'com.pixapps.simplegames';
/** Pass route bodies; the verification service refuses anything larger, so nothing larger is worth reading. */
export const PASS_BODY_BYTES = 34_000;
/** A verifier answer; the largest real one (an 8,192-character token) is far below this. */
export const PASS_ANSWER_BYTES = 16_384;
export const PASS_TIMEOUT_MS = 25_000;

/**
 * Club day caps per kind at 100 %. Staging calls the production verifier and shares its budgets,
 * so twice the sum of both deployments' caps must stay within the verifier's (unit-tested).
 */
export const DEFAULT_CAPS: Readonly<Record<PassKind, number>> = {
  activate: 450,
  preconsume: 225,
  recheck: 450,
  recover: 90,
};
/** The part of each day cap contracts without an applied production pass may use. */
export const UNPAID_CAPS: Readonly<Record<UnpaidPassKind, number>> = {
  activate: 300,
  preconsume: 75,
  recover: 30,
};
/** Verifier-reaching `activate` + `preconsume` per contract per clock hour; not scaled. */
export const ACTIVATE_PER_HOUR = 6;
/** The same per contract per UTC day; not scaled by the cap percent either. */
export const ACTIVATE_PER_DAY = 24;
/** Below 3 % the `recover` sub-cap would equal its cap and reserve nothing for paying owners. */
export const CAP_PERCENT_MIN = 3;
export const UNPAID_ADDRESS_PER_HOUR = 12;
export const RECOVER_CALLS_PER_DAY = 10;
export const RECOVER_REISSUES_PER_DAY = 3;
/** Re-check points, in days after a pass was applied; fixed, so an idle contract does one check, not a burst. */
export const RECHECK_POINTS: readonly number[] = [3, 17, 31, 45, 59, 73, 87, 90];
/** Consecutive failed re-checks after which a pass is left to the operator (`recheck_gave_up`). */
export const RECHECK_GIVE_UP = 7;
/** At most this many re-checks start from one request, so no request fans out further. */
export const RECHECKS_PER_REQUEST = 2;
/** A started re-check holds its row this long, so a second request does not ask again meanwhile. */
export const RECHECK_LEASE_MS = 3_600_000;
/** A failed or unanswered re-check is tried again this long after the request that started it. */
export const RECHECK_RETRY_MS = 86_400_000;
/**
 * The latest instant an expiry can name. `toISOString` prints later years as `+0YYYYY-…`,
 * which would sort before every four-digit year in the string comparisons the ledger relies on.
 */
export const LAST_ISO = '9999-12-31T23:59:59.999Z';

const HOUR_MS = 3_600_000;
const PASS_DEFAULT_PROOF_HOURS = 24;
const PASS_MAX_PROOF_HOURS = 8_760;
/** With a service binding only the path and query reach the callee; the host is a placeholder. */
const BOUND_TARGET = 'https://pass-verifier.invalid';

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

/** The raw `CLUB_PASS_*` strings: `config.passEnv` on Node, the Worker `env` on Workers. */
export interface PassVars {
  CLUB_PASS_VERIFICATION_URL?: string;
  CLUB_PASS_VERIFICATION_SECRET?: string;
  CLUB_PASS_SEALING_SECRET?: string;
  CLUB_PASS_PRODUCT_IOS?: string;
  CLUB_PASS_PRODUCT_ANDROID?: string;
  CLUB_PASS_SALES?: string;
  CLUB_PASS_TEST_PURCHASES?: string;
  CLUB_PASS_RECOVER_PROOF_HOURS?: string;
  CLUB_PASS_CAP_PERCENT?: string;
}

export interface PassCaps {
  /** Club day caps per kind. */
  caps: Readonly<Record<PassKind, number>>;
  /** The unpaid share of each cap, within it. */
  unpaid: Readonly<Record<UnpaidPassKind, number>>;
}

export interface EnabledPassSettings {
  readonly enabled: true;
  /** The parsed `CLUB_PASS_VERIFICATION_URL` origin, or null. */
  readonly url: string | null;
  /** What the verifier request is addressed to: the binding's placeholder when bound, else `url`. */
  readonly target: string;
  /** The bearer key of the verification service. */
  readonly secret: string;
  readonly sealingSecret: string;
  readonly products: Readonly<Record<PassPlatform, string>>;
  readonly sales: 'open' | 'ended';
  readonly testPurchases: boolean;
  /** `recover`'s proof window in hours; 0 turns the rule off. */
  readonly proofHours: number;
  readonly capPercent: number;
  readonly limits: PassCaps;
}

export interface DisabledPassSettings {
  readonly enabled: false;
  readonly url: string | null;
}

/** Absence of configuration is the switch: anything missing or malformed disables, never throws. */
export type PassSettings = EnabledPassSettings | DisabledPassSettings;

const SECRET = /^[A-Za-z0-9_.-]{32,2048}$/;
const PRODUCT = /^[a-z0-9_.]{1,100}$/;
const CAP_PERCENT = /^(?:[3-9]|[1-9][0-9]|100)$/;

/** An origin only: `https:` anywhere, `http:` only on the loopback, nothing after the host. */
function verifierOrigin(raw: string | undefined): string | null {
  if (raw === undefined || /[?#\s]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
  if (url.username !== '' || url.password !== '' || url.pathname !== '/') return null;
  return url.origin;
}

export function capsFor(percent: number): PassCaps {
  const scale = (cap: number) => Math.max(1, Math.floor((cap * percent) / 100));
  return {
    caps: {
      activate: scale(DEFAULT_CAPS.activate),
      preconsume: scale(DEFAULT_CAPS.preconsume),
      recheck: scale(DEFAULT_CAPS.recheck),
      recover: scale(DEFAULT_CAPS.recover),
    },
    unpaid: {
      activate: scale(UNPAID_CAPS.activate),
      preconsume: scale(UNPAID_CAPS.preconsume),
      recover: scale(UNPAID_CAPS.recover),
    },
  };
}

export function passSettingsFrom(
  vars: PassVars,
  managed: Pick<ManagedConfig, 'secret' | 'adminKey'>,
  hasBinding: boolean,
): PassSettings {
  const url = verifierOrigin(vars.CLUB_PASS_VERIFICATION_URL);
  const target = hasBinding ? BOUND_TARGET : url;
  const secret = vars.CLUB_PASS_VERIFICATION_SECRET ?? '';
  // Trimmed once and kept trimmed: the sealing and order keys derive from it, so a stray newline
  // added or dropped later must not change them. The managed keys are read trimmed as well.
  const sealingSecret = (vars.CLUB_PASS_SEALING_SECRET ?? '').trim();
  const ios = vars.CLUB_PASS_PRODUCT_IOS ?? '';
  const android = vars.CLUB_PASS_PRODUCT_ANDROID ?? '';
  const percentText = vars.CLUB_PASS_CAP_PERCENT;
  const percentValid = percentText === undefined || CAP_PERCENT.test(percentText);
  // The verification secret is sent to another service on every call.
  const secretShared =
    SECRET.test(secret) && (secret === managed.secret || secret === managed.adminKey);
  if (secretShared) {
    console.error(
      'pass setting CLUB_PASS_VERIFICATION_SECRET repeats a managed key; passes disabled',
    );
  }
  const enabled =
    target !== null &&
    SECRET.test(secret) &&
    !secretShared &&
    sealingSecret.length >= 32 &&
    // A shared value would let one leaked secret open what the other protects.
    sealingSecret !== managed.secret &&
    sealingSecret !== managed.adminKey &&
    sealingSecret !== secret &&
    PRODUCT.test(ios) &&
    PRODUCT.test(android) &&
    percentValid;
  if (!enabled) return { enabled: false, url };

  const salesText = vars.CLUB_PASS_SALES;
  const salesKnown = salesText === undefined || salesText === 'open' || salesText === 'ended';
  // A typo must not open sales the operator meant to end.
  if (!salesKnown) console.error('pass setting CLUB_PASS_SALES is not open or ended; sales ended');
  const sales = salesText === undefined || salesText === 'open' ? 'open' : 'ended';

  const hoursText = vars.CLUB_PASS_RECOVER_PROOF_HOURS;
  let proofHours = PASS_DEFAULT_PROOF_HOURS;
  if (hoursText !== undefined) {
    const hours = /^\d{1,4}$/.test(hoursText) ? Number(hoursText) : -1;
    if (hours >= 0 && hours <= PASS_MAX_PROOF_HOURS) proofHours = hours;
    else console.error('pass setting CLUB_PASS_RECOVER_PROOF_HOURS is malformed; 24 is used');
  }

  const capPercent = percentText === undefined ? 100 : Number(percentText);
  return {
    enabled: true,
    url,
    target,
    secret,
    sealingSecret,
    products: { ios, android },
    sales,
    testPurchases: vars.CLUB_PASS_TEST_PURCHASES === 'accept',
    proofHours,
    capPercent,
    limits: capsFor(capPercent),
  };
}

// ---------------------------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------------------------

/**
 * `n` calendar months later in UTC; the day is clamped to the target month's last day, so a pass
 * started on 29 February ends on 28 February. Clamped at `LAST_ISO`.
 */
export function addUtcMonths(iso: string, n: number): string {
  const from = new Date(iso);
  const months = from.getUTCMonth() + n;
  const year = from.getUTCFullYear() + Math.floor(months / 12);
  const month = ((months % 12) + 12) % 12;
  if (year > 9999) return LAST_ISO;
  const date = new Date(0);
  // setUTCFullYear, not Date.UTC: Date.UTC reads the years 0-99 as 1900-1999.
  date.setUTCFullYear(year, month + 1, 0);
  const lastDay = date.getUTCDate();
  date.setUTCFullYear(year, month, Math.min(from.getUTCDate(), lastDay));
  date.setUTCHours(
    from.getUTCHours(),
    from.getUTCMinutes(),
    from.getUTCSeconds(),
    from.getUTCMilliseconds(),
  );
  const result = date.toISOString();
  return result > LAST_ISO ? LAST_ISO : result;
}

/** The UTC day of the counters (`YYYY-MM-DD`). */
export const dayOf = (now: Date): string => now.toISOString().slice(0, 10);
/** The UTC clock hour of the counters (`YYYY-MM-DDTHH`). */
export const hourOf = (now: Date): string => now.toISOString().slice(0, 13);
/** The UTC day before `dayOf(now)`, by date arithmetic so month and year ends roll over. */
export function previousDayOf(now: Date): string {
  const date = new Date(now.getTime());
  date.setUTCDate(date.getUTCDate() - 1);
  return dayOf(date);
}
/** The UTC clock hour before `hourOf(now)`. */
export const previousHourOf = (now: Date): string => hourOf(new Date(now.getTime() - 3_600_000));
/** The UTC day after `dayOf(now)`. */
export function nextDayOf(now: Date): string {
  const date = new Date(now.getTime());
  date.setUTCDate(date.getUTCDate() + 1);
  return dayOf(date);
}
/** The UTC clock hour after `hourOf(now)`. */
export const nextHourOf = (now: Date): string => hourOf(new Date(now.getTime() + 3_600_000));

const later = (iso: string, ms: number): string => new Date(Date.parse(iso) + ms).toISOString();

/**
 * The first re-check. An Android purchase the store has not acknowledged yet is looked at a few
 * hours later, so the app's own acknowledgement has had time to arrive.
 */
export function firstCheck(
  appliedAt: string,
  platform: PassPlatform,
  acknowledged: boolean,
): string {
  const extra = platform === 'android' && !acknowledged ? 6 * HOUR_MS : 0;
  return later(appliedAt, (RECHECK_POINTS[0] ?? 3) * DAY_MS + extra);
}

/** The first fixed point later than `now`, or null after the last one. */
export function nextCheckAfter(appliedAt: string, now: string): string | null {
  for (const days of RECHECK_POINTS) {
    const point = later(appliedAt, days * DAY_MS);
    if (point > now) return point;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------------------------

function ipv4Octets(text: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (match === null) return null;
  const octets = match.slice(1).map(Number);
  return octets.every((octet) => octet <= 255) ? octets : null;
}

function ipv6Groups(text: string): number[] | null {
  let source = text;
  const embedded = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(source);
  if (embedded !== null) {
    const octets = ipv4Octets(embedded[2] ?? '');
    if (octets === null) return null;
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    source = `${embedded[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = source.split('::');
  if (halves.length > 2) return null;
  const groupsOf = (part: string): number[] | null => {
    if (part === '') return [];
    const groups = part.split(':');
    if (!groups.every((group) => /^[0-9A-Fa-f]{1,4}$/.test(group))) return null;
    return groups.map((group) => parseInt(group, 16));
  };
  const left = groupsOf(halves[0] ?? '');
  if (left === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = groupsOf(halves[1] ?? '');
  if (right === null || left.length + right.length > 7) return null;
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * What the per-address limiters count: an IPv4 address itself (also when it arrives IPv4-mapped
 * from a dual-stack socket), an IPv6 address by its /64, since one subscriber usually holds a
 * whole /64. Anything else is counted as the raw string.
 */
export function addressKey(ip: string): string {
  if (ipv4Octets(ip) !== null) return ip;
  const groups = ipv6Groups(ip);
  if (groups === null) return ip;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const high = groups[6] ?? 0;
    const low = groups[7] ?? 0;
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16).padStart(4, '0'))
    .join(':')}::/64`;
}

// ---------------------------------------------------------------------------------------------
// Identities
// ---------------------------------------------------------------------------------------------

/**
 * The verification service's pass id (`sg-purchase-v1`), recomputed here so the ledger key and
 * the service's key are one value. `reference` is the Apple `originalTransactionId` or the Play
 * purchase token.
 */
export const candidateId = (
  platform: PassPlatform,
  environment: PassEnvironment,
  productId: string,
  reference: string,
): string =>
  createHash('sha256')
    .update(`sg-purchase-v1|${platform}|${environment}|${PASS_APP_ID}|${productId}|${reference}`)
    .digest('hex')
    .slice(0, 32);

/**
 * The contract's binding value (managed-clubs.md §9「期間の数え方」): a version-4-shaped UUID,
 * upper-case, derived from the owner id, so reissuing the owner key keeps it.
 */
export function passBinding(managedSecret: string, ownerId: string): string {
  const bytes = createHmac('sha256', managedSecret)
    .update(`pass-binding-v1|${ownerId}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  // Spelled out: the Workers types read `subarray` as a plain Uint8Array without Buffer's encodings.
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A keyed hash of a Play order id, so an operator can find a purchase from the number a buyer quotes. */
export function orderKey(sealingSecret: string, orderId: string): string {
  const key = createHash('sha256').update(`sg-club-pass-order-v1|${sealingSecret}`).digest();
  return createHmac('sha256', key).update(orderId).digest('hex');
}

// ---------------------------------------------------------------------------------------------
// Proofs
// ---------------------------------------------------------------------------------------------

/** The unverified payload of a StoreKit 2 proof; the verification service checks the signature. */
export interface AppleProof {
  originalTransactionId: string;
  transactionId: string;
  environment: PassEnvironment;
  /** Milliseconds, when the payload carries a number. */
  signedDate: number | null;
  /** Upper-cased: the binding comparison and the index ignore case. */
  appAccountToken: string | null;
}

export type PassProof =
  | { platform: 'ios'; signedTransaction: string; apple: AppleProof }
  | { platform: 'android'; purchaseToken: string; preconsume: boolean };

const TRANSACTION = /^\d{1,32}$/;
const SIGNED_TRANSACTION = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** The verification service's token rule; "." and ".." would change the store URL's path there. */
export const isPurchaseToken = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length >= 1 &&
  value.length <= 8192 &&
  !/\s/.test(value) &&
  value !== '.' &&
  value !== '..';

function fromBase64url(text: string): Uint8Array {
  const padded =
    text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

/** The payload of a `header.payload.signature` proof, or null when it cannot be read. */
export function decodeAppleProof(jws: string): AppleProof | null {
  const parts = jws.split('.');
  if (parts.length !== 3) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
        fromBase64url(parts[1] ?? ''),
      ),
    );
  } catch {
    return null;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const fields = payload as Record<string, unknown>;
  const { originalTransactionId, transactionId, environment, signedDate, appAccountToken } = fields;
  if (typeof originalTransactionId !== 'string' || !TRANSACTION.test(originalTransactionId)) {
    return null;
  }
  if (typeof transactionId !== 'string' || !TRANSACTION.test(transactionId)) return null;
  if (environment !== 'Production' && environment !== 'Sandbox') return null;
  return {
    originalTransactionId,
    transactionId,
    environment: environment === 'Production' ? 'production' : 'test',
    signedDate: typeof signedDate === 'number' && Number.isFinite(signedDate) ? signedDate : null,
    appAccountToken: typeof appAccountToken === 'string' ? appAccountToken.toUpperCase() : null,
  };
}

const sameKeys = (body: JsonObject, keys: readonly string[]): boolean => {
  const present = Object.keys(body);
  return present.length === keys.length && keys.every((key) => present.includes(key));
};

/**
 * A proof body of `activate` or `recover`. The shape is the verification service's own, so a body
 * it would refuse is refused here before any counter is taken. `preconsume` exists only on
 * `activate`, only for Android, and only as `true`.
 */
export function parseProof(body: JsonObject, options: { allowPreconsume: boolean }): PassProof {
  if (body.platform === 'ios') {
    if (!sameKeys(body, ['platform', 'signedTransaction'])) {
      throw invalidRequest('an iOS proof is exactly platform and signedTransaction');
    }
    const signed = body.signedTransaction;
    if (typeof signed !== 'string' || signed.length > 32_768 || !SIGNED_TRANSACTION.test(signed)) {
      throw invalidRequest('signedTransaction must be three base64url parts');
    }
    const apple = decodeAppleProof(signed);
    if (apple === null) {
      throw new ApiError(400, 'purchase_invalid', 'the proof is not a purchase of the pass');
    }
    return { platform: 'ios', signedTransaction: signed, apple };
  }
  if (body.platform === 'android') {
    const preconsume = 'preconsume' in body;
    const keys = preconsume
      ? ['platform', 'purchaseToken', 'preconsume']
      : ['platform', 'purchaseToken'];
    if (
      !sameKeys(body, keys) ||
      (preconsume && (!options.allowPreconsume || body.preconsume !== true))
    ) {
      throw invalidRequest(
        'an Android proof is platform and purchaseToken, and on activate preconsume: true',
      );
    }
    if (!isPurchaseToken(body.purchaseToken)) {
      throw invalidRequest('purchaseToken must be 1-8192 characters without whitespace');
    }
    return { platform: 'android', purchaseToken: body.purchaseToken, preconsume };
  }
  throw invalidRequest('platform must be ios or android');
}

// ---------------------------------------------------------------------------------------------
// Refunds
// ---------------------------------------------------------------------------------------------

/** The columns of an applied pass the refund arithmetic reads. */
export type AppliedPassRow = { id: string; starts_at: string; ends_at: string };
export type RefundPlan =
  | { review: true }
  | {
      review: false;
      validUntil: string;
      shifts: { id: string; startsAt: string; endsAt: string }[];
    };

const byInterval = (a: AppliedPassRow, b: AppliedPassRow): number =>
  // ends_at before id: a zero-length pass at the 9999 clamp must sort before a longer pass that
  // starts at the same moment, or it would read as an overlap.
  a.starts_at < b.starts_at
    ? -1
    : a.starts_at > b.starts_at
      ? 1
      : a.ends_at < b.ends_at
        ? -1
        : a.ends_at > b.ends_at
          ? 1
          : a.id < b.id
            ? -1
            : a.id > b.id
              ? 1
              : 0;

/**
 * What a refund of `revokedId` does to the contract (managed-clubs.md §9「返金」). Only while the
 * contract's expiry and its passes' intervals agree — no overlap, and the expiry at or after the
 * last end — is the refunded pass's unexpired part subtracted and the later passes moved earlier
 * by it. Otherwise some lowering, by whatever code and in whatever order, has cut into a paid
 * interval, and no arithmetic can tell whose time is whose: the refund goes to the operator.
 */
export function refundPlan(
  passes: readonly AppliedPassRow[],
  revokedId: string,
  validUntil: string | null,
  now: string,
): RefundPlan {
  const ordered = [...passes].sort(byInterval);
  const refunded = ordered.find((pass) => pass.id === revokedId);
  if (refunded === undefined)
    throw new Error('the refunded pass is not an applied pass of the contract');
  for (let i = 1; i < ordered.length; i += 1) {
    const before = ordered[i - 1];
    const after = ordered[i];
    if (before !== undefined && after !== undefined && after.starts_at < before.ends_at) {
      return { review: true };
    }
  }
  const last = ordered[ordered.length - 1];
  if (validUntil === null || last === undefined || validUntil < last.ends_at)
    return { review: true };

  const cut = refunded.starts_at > now ? refunded.starts_at : now;
  const length = Math.max(0, Date.parse(refunded.ends_at) - Date.parse(cut));
  // Nothing of the refunded pass is left to take, so nothing later moves.
  if (length === 0) return { review: false, validUntil, shifts: [] };
  const earlier = (iso: string) => new Date(Date.parse(iso) - length).toISOString();
  return {
    review: false,
    validUntil: earlier(validUntil),
    shifts: ordered
      .filter((pass) => pass.id !== refunded.id && pass.starts_at >= refunded.ends_at)
      .map((pass) => ({
        id: pass.id,
        startsAt: earlier(pass.starts_at),
        endsAt: earlier(pass.ends_at),
      })),
  };
}
