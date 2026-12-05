import { createDecipheriv, createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/http/errors.js';
import {
  addressKey,
  addUtcMonths,
  candidateId,
  capsFor,
  CAP_PERCENT_MIN,
  dayOf,
  decodeAppleProof,
  DEFAULT_CAPS,
  firstCheck,
  hourOf,
  LAST_ISO,
  nextCheckAfter,
  nextDayOf,
  nextHourOf,
  orderKey,
  parseProof,
  passBinding,
  passSettingsFrom,
  previousDayOf,
  previousHourOf,
  refundPlan,
  UNPAID_CAPS,
  type AppliedPassRow,
  type PassKind,
  type PassVars,
  type RefundPlan,
  type UnpaidPassKind,
} from '../src/managed/pass.js';
import {
  callVerifier,
  openReference,
  sealReference,
  type PassFetch,
  type PassVerifierRequest,
  type VerifierExpectation,
} from '../src/managed/passVerifier.js';

// Every proof, token and id below is fabricated; none was ever a real purchase.
const TOKEN = 'fake-purchase-token-0001';
const OTID = '2000000000000001';
const TID = '2000000000000002';
const PRODUCT = 'club_pass_12m';

/*
 * Computed once, at implementation time, with the verification service's own formula
 * (remote-signaling `digestId` over
 * `sg-purchase-v1|<platform>|<environment>|com.pixapps.simplegames|club_pass_12m|<reference>`:
 * WebCrypto SHA-256, lower-case hex, first 32 characters) for the fabricated references above.
 */
const ID_ANDROID_PRODUCTION = 'd87914d89206f3e72b7f7e3b38472742';
const ID_ANDROID_TEST = '024e8bb449c396c6e4203574114d6e1e';
const ID_IOS_PRODUCTION = 'e149ca14d5e07454af966703ab9263c1';

const DAY = 86_400_000;
const iso = (text: string) => new Date(text).toISOString();
const pass = (id: string, start: string, end: string): AppliedPassRow => ({
  id,
  starts_at: iso(start),
  ends_at: iso(end),
});
const automatic = (plan: RefundPlan) => {
  if (plan.review) throw new Error('expected an automatic subtraction');
  return plan;
};

describe('addUtcMonths', () => {
  it('adds calendar months in UTC and clamps the day to the month', () => {
    expect(addUtcMonths('2026-01-31T10:00:00.000Z', 12)).toBe('2027-01-31T10:00:00.000Z');
    expect(addUtcMonths('2028-02-29T00:00:00.000Z', 12)).toBe('2029-02-28T00:00:00.000Z');
    expect(addUtcMonths('2026-03-31T23:59:59.999Z', 12)).toBe('2027-03-31T23:59:59.999Z');
    expect(addUtcMonths('2027-02-28T12:00:00.000Z', 12)).toBe('2028-02-28T12:00:00.000Z');
    expect(addUtcMonths('2026-01-31T00:00:00.000Z', 1)).toBe('2026-02-28T00:00:00.000Z');
  });

  it('clamps at the last representable expiry, and not before it', () => {
    expect(LAST_ISO).toBe('9999-12-31T23:59:59.999Z');
    expect(addUtcMonths('9999-03-01T00:00:00.000Z', 12)).toBe('9999-12-31T23:59:59.999Z');
    expect(addUtcMonths('9998-12-31T23:59:59.999Z', 12)).toBe('9999-12-31T23:59:59.999Z');
    expect(addUtcMonths('9998-12-31T23:59:59.998Z', 12)).toBe('9999-12-31T23:59:59.998Z');
  });

  it('names the counter periods', () => {
    const now = new Date('2026-03-01T07:08:09.010Z');
    expect(dayOf(now)).toBe('2026-03-01');
    expect(hourOf(now)).toBe('2026-03-01T07');
  });

  it('names the period before, across midnight, a month end, a leap day and a year end', () => {
    expect(previousHourOf(new Date('2026-03-01T07:08:09.010Z'))).toBe('2026-03-01T06');
    expect(previousHourOf(new Date('2026-03-01T00:00:00.000Z'))).toBe('2026-02-28T23');
    expect(previousHourOf(new Date('2026-03-01T00:59:59.999Z'))).toBe('2026-02-28T23');
    expect(previousHourOf(new Date('2027-01-01T00:30:00.000Z'))).toBe('2026-12-31T23');
    expect(previousDayOf(new Date('2026-03-31T23:59:59.999Z'))).toBe('2026-03-30');
    expect(previousDayOf(new Date('2026-05-01T00:00:00.000Z'))).toBe('2026-04-30');
    expect(previousDayOf(new Date('2026-03-01T12:00:00.000Z'))).toBe('2026-02-28');
    expect(previousDayOf(new Date('2028-03-01T00:00:00.000Z'))).toBe('2028-02-29');
    expect(previousDayOf(new Date('2028-02-29T23:59:59.999Z'))).toBe('2028-02-28');
    expect(previousDayOf(new Date('2027-01-01T00:00:00.000Z'))).toBe('2026-12-31');
  });

  it('names the period after, across midnight, a month end, a leap day and a year end', () => {
    expect(nextHourOf(new Date('2026-03-01T07:08:09.010Z'))).toBe('2026-03-01T08');
    expect(nextHourOf(new Date('2026-03-01T23:00:00.000Z'))).toBe('2026-03-02T00');
    expect(nextHourOf(new Date('2026-02-28T23:59:59.999Z'))).toBe('2026-03-01T00');
    expect(nextHourOf(new Date('2028-02-28T23:30:00.000Z'))).toBe('2028-02-29T00');
    expect(nextHourOf(new Date('2028-02-29T23:30:00.000Z'))).toBe('2028-03-01T00');
    expect(nextHourOf(new Date('2026-12-31T23:59:59.999Z'))).toBe('2027-01-01T00');
    expect(nextDayOf(new Date('2026-03-01T00:00:00.000Z'))).toBe('2026-03-02');
    expect(nextDayOf(new Date('2026-04-30T23:59:59.999Z'))).toBe('2026-05-01');
    expect(nextDayOf(new Date('2026-02-28T12:00:00.000Z'))).toBe('2026-03-01');
    expect(nextDayOf(new Date('2028-02-28T12:00:00.000Z'))).toBe('2028-02-29');
    expect(nextDayOf(new Date('2028-02-29T00:00:00.000Z'))).toBe('2028-03-01');
    expect(nextDayOf(new Date('2026-12-31T23:59:59.999Z'))).toBe('2027-01-01');
  });

  it('names the periods before and after in UTC whatever the host’s time zone', () => {
    const zone = process.env.TZ;
    process.env.TZ = 'Pacific/Kiritimati';
    try {
      // Set here, not trusted from the host: 23:30 UTC on 31 December is already 1 January there.
      const late = new Date('2026-12-31T23:30:00.000Z');
      expect(late.getDate()).toBe(1);
      expect(previousDayOf(late)).toBe('2026-12-30');
      expect(previousHourOf(late)).toBe('2026-12-31T22');
      expect(nextDayOf(late)).toBe('2027-01-01');
      expect(nextHourOf(late)).toBe('2027-01-01T00');
      // 00:30 UTC on 1 January is still 31 December west of UTC.
      process.env.TZ = 'Pacific/Pago_Pago';
      const early = new Date('2027-01-01T00:30:00.000Z');
      expect(early.getDate()).toBe(31);
      expect(nextDayOf(early)).toBe('2027-01-02');
      expect(nextHourOf(early)).toBe('2027-01-01T01');
      // A local day of 25 hours: adding a local day would land on 2 November in UTC.
      process.env.TZ = 'America/New_York';
      const fallBack = new Date('2026-10-31T23:30:00.000Z');
      expect(fallBack.getDate()).toBe(31);
      expect(nextDayOf(fallBack)).toBe('2026-11-01');
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

describe('refundPlan worked examples', () => {
  it('refundPlan E1', () => {
    const p1 = pass('p1', '2026-01-10', '2027-01-10');
    const p2 = pass('p2', '2027-01-10', '2028-01-10');
    const now = iso('2026-03-10');
    const plan = automatic(refundPlan([p2, p1], 'p1', iso('2028-01-10'), now));
    expect(plan).toEqual({
      review: false,
      validUntil: iso('2027-03-10'),
      shifts: [{ id: 'p2', startsAt: iso('2026-03-10'), endsAt: iso('2027-03-10') }],
    });
    // 306 days taken, and P2 keeps its whole length.
    expect(Date.parse(iso('2028-01-10')) - Date.parse(plan.validUntil)).toBe(306 * DAY);
    const cut = p1.starts_at > now ? p1.starts_at : now;
    expect(plan.validUntil >= cut && cut >= now).toBe(true);
  });

  it('refundPlan E2', () => {
    const p1 = pass('p1', '2026-01-10', '2027-01-10');
    expect(refundPlan([p1], 'p1', iso('2027-01-10'), iso('2027-02-01'))).toEqual({
      review: false,
      validUntil: iso('2027-01-10'),
      shifts: [],
    });
  });

  it('refundPlan E3', () => {
    const p = pass('p', '2026-06-01', '2027-06-01');
    const now = iso('2026-02-01');
    const plan = automatic(refundPlan([p], 'p', iso('2027-09-01'), now));
    expect(plan).toEqual({ review: false, validUntil: iso('2026-09-01'), shifts: [] });
    // cut = the pass's start; the result stays at or after it.
    expect(plan.validUntil >= p.starts_at && p.starts_at >= now).toBe(true);
  });

  it('refundPlan E4', () => {
    const p1 = pass('p1', '2026-01-10T00:00:05Z', '2027-01-10T00:00:05Z');
    const p2 = pass('p2', '2027-01-10T00:00:05Z', '2028-01-10T00:00:05Z');
    const lowered = iso('2026-07-01');
    expect(refundPlan([p1, p2], 'p1', lowered, iso('2026-05-01'))).toEqual({ review: true });
    // The alternative: P2 refunded at that moment instead.
    expect(refundPlan([p1, p2], 'p2', lowered, iso('2026-05-01'))).toEqual({ review: true });
  });

  it('refundPlan E4b', () => {
    const p = pass('p', '2026-01-10', '2027-01-10');
    const now = iso('2026-04-01');
    const plan = automatic(refundPlan([p], 'p', iso('2027-04-10'), now));
    expect(plan).toEqual({ review: false, validUntil: iso('2026-06-30'), shifts: [] });
    expect(Date.parse(iso('2027-04-10')) - Date.parse(plan.validUntil)).toBe(284 * DAY);
    const cut = p.starts_at > now ? p.starts_at : now;
    expect(plan.validUntil >= cut && cut >= now).toBe(true);
  });

  it('refundPlan E5', () => {
    const p1 = pass('p1', '2026-03-01T12:00:10Z', '2027-03-01T12:00:10Z');
    const p2 = pass('p2', '2026-06-01', '2027-06-01');
    const expiry = iso('2027-06-01');
    expect(refundPlan([p1, p2], 'p1', expiry, iso('2026-04-01'))).toEqual({ review: true });
    // The alternative: P2 refunded first, from the same state.
    expect(refundPlan([p1, p2], 'p2', expiry, iso('2026-04-01'))).toEqual({ review: true });
    // The sequel: after P1's review only P2 is applied, and the ledger agrees again.
    expect(refundPlan([p2], 'p2', expiry, iso('2026-04-15'))).toEqual({
      review: false,
      validUntil: iso('2026-06-01'),
      shifts: [],
    });
  });

  it('refundPlan E5b', () => {
    const p1 = pass('p1', '2026-01-10', '2027-01-10');
    const p2 = pass('p2', '2026-06-01', '2027-06-01');
    expect(refundPlan([p1, p2], 'p1', iso('2027-06-01'), iso('2026-04-01'))).toEqual({
      review: true,
    });
    // Without P2 the lowered expiry alone is below P1's end.
    expect(refundPlan([p1], 'p1', iso('2026-06-01'), iso('2026-04-01'))).toEqual({ review: true });
  });

  it('refundPlan E6', () => {
    const p2 = pass('p2', '2027-01-10T00:00:05Z', '2028-01-10T00:00:05Z');
    // Before the operator raises the expiry back.
    expect(refundPlan([p2], 'p2', iso('2026-07-01'), iso('2026-06-01'))).toEqual({ review: true });
    expect(refundPlan([p2], 'p2', iso('2028-01-10T00:00:05Z'), iso('2026-06-01'))).toEqual({
      review: false,
      validUntil: iso('2027-01-10T00:00:05Z'),
      shifts: [],
    });
  });

  it('refundPlan E7', () => {
    const p1 = pass('p1', '2026-03-01T12:00:10Z', '2027-03-01T12:00:10Z');
    const p2 = pass('p2', '2026-06-01', '2027-06-01');
    const p3 = pass('p3', '2027-06-01', '2028-06-01');
    expect(refundPlan([p1, p2, p3], 'p2', iso('2028-06-01'), iso('2026-04-01'))).toEqual({
      review: true,
    });
    const plan = automatic(refundPlan([p1, p3], 'p1', iso('2028-06-01'), iso('2026-04-15')));
    expect(plan).toEqual({
      review: false,
      validUntil: '2027-07-16T11:59:50.000Z',
      shifts: [
        { id: 'p3', startsAt: '2026-07-15T11:59:50.000Z', endsAt: '2027-07-16T11:59:50.000Z' },
      ],
    });
    // 320 d 12:00:10 taken; P3 keeps its 366 days.
    expect(Date.parse(iso('2028-06-01')) - Date.parse(plan.validUntil)).toBe(
      320 * DAY + 12 * 3_600_000 + 10_000,
    );
  });
});

describe('refundPlan consistency', () => {
  const start = '9999-12-31T00:00:00.000Z';

  it('sends two positive-length passes with one start to review', () => {
    const a = pass('a', '2026-01-10', '2027-01-10');
    const b = pass('b', '2026-01-10', '2027-01-10');
    expect(refundPlan([a, b], 'a', iso('2028-01-10'), iso('2026-02-01'))).toEqual({
      review: true,
    });
  });

  for (const [lId, zId] of [
    ['a1', 'b2'],
    ['b2', 'a1'],
  ] as const) {
    it(`never reviews a zero-length pass at a longer pass's start (L ${lId}, Z ${zId})`, () => {
      const l: AppliedPassRow = { id: lId, starts_at: start, ends_at: LAST_ISO };
      const z: AppliedPassRow = { id: zId, starts_at: start, ends_at: start };
      const now = iso('2026-01-01');
      expect(refundPlan([l, z], zId, LAST_ISO, now)).toEqual({
        review: false,
        validUntil: LAST_ISO,
        shifts: [],
      });
      expect(refundPlan([l, z], lId, LAST_ISO, now)).toEqual({
        review: false,
        validUntil: start,
        shifts: [],
      });
    });
  }

  it('reads two zero-length passes at the last instant as consistent', () => {
    const a: AppliedPassRow = { id: 'a', starts_at: LAST_ISO, ends_at: LAST_ISO };
    const b: AppliedPassRow = { id: 'b', starts_at: LAST_ISO, ends_at: LAST_ISO };
    expect(refundPlan([a, b], 'a', LAST_ISO, iso('2026-01-01')).review).toBe(false);
  });

  it('reviews a contract without an expiry', () => {
    const p = pass('p', '2026-01-10', '2027-01-10');
    expect(refundPlan([p], 'p', null, iso('2026-02-01'))).toEqual({ review: true });
  });

  it('accepts a pass that ends exactly where the next starts, and an expiry exactly at the last end', () => {
    const a = pass('a', '2026-01-10', '2027-01-10');
    const b = pass('b', '2027-01-10', '2028-01-10');
    expect(refundPlan([a, b], 'b', iso('2028-01-10'), iso('2026-02-01')).review).toBe(false);
    expect(refundPlan([a, b], 'b', iso('2028-01-10T00:00:00.001Z'), iso('2026-02-01')).review).toBe(
      false,
    );
    expect(refundPlan([a, b], 'b', iso('2028-01-09T23:59:59.999Z'), iso('2026-02-01'))).toEqual({
      review: true,
    });
  });

  it('throws for a pass that is not among the applied ones', () => {
    const p = pass('p', '2026-01-10', '2027-01-10');
    expect(() => refundPlan([p], 'q', iso('2027-01-10'), iso('2026-02-01'))).toThrow();
  });
});

describe('re-check schedule', () => {
  const applied = '2026-01-10T00:00:00.000Z';
  const at = (days: number, ms = 0) =>
    new Date(Date.parse(applied) + days * DAY + ms).toISOString();

  it('starts three days after the apply, and six hours later for an unacknowledged Android pass', () => {
    expect(firstCheck(applied, 'ios', true)).toBe(at(3));
    expect(firstCheck(applied, 'ios', false)).toBe(at(3));
    expect(firstCheck(applied, 'android', true)).toBe(at(3));
    expect(firstCheck(applied, 'android', false)).toBe(at(3, 6 * 3_600_000));
  });

  it('moves to the next fixed point and stops after day 90', () => {
    expect(nextCheckAfter(applied, applied)).toBe(at(3));
    expect(nextCheckAfter(applied, at(3))).toBe(at(17));
    const points = [3, 17, 31, 45, 59, 73, 87, 90];
    for (let i = 0; i + 1 < points.length; i += 1) {
      expect(nextCheckAfter(applied, at(points[i] ?? 0, 1))).toBe(at(points[i + 1] ?? 0));
    }
    expect(nextCheckAfter(applied, at(89))).toBe(at(90));
    expect(nextCheckAfter(applied, at(90))).toBeNull();
    expect(nextCheckAfter(applied, at(400))).toBeNull();
  });
});

describe('identities', () => {
  const secret = 'managed-secret-for-tests-0000000000000000';

  it('lays the binding out as an upper-case version-4 UUID, stable per owner', () => {
    const binding = passBinding(secret, 'o_AAAAAAAAAAAA');
    expect(binding).toMatch(
      /^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/,
    );
    expect(passBinding(secret, 'o_AAAAAAAAAAAA')).toBe(binding);
    expect(passBinding(secret, 'o_BBBBBBBBBBBB')).not.toBe(binding);
    expect(passBinding(`${secret}x`, 'o_AAAAAAAAAAAA')).not.toBe(binding);
  });

  it('derives the binding, which rows and receipts already carry, with a fixed construction', () => {
    // Computed once with Python's hmac and hashlib: HMAC-SHA256(secret, 'pass-binding-v1|' + ownerId),
    // first 16 bytes, version 4 and variant bits set, 8-4-4-4-12 upper-case hex.
    expect(passBinding(secret, 'o_AAAAAAAAAAAA')).toBe('3A62F0D8-EA4C-4B41-8775-C626C6AFA48A');
    // For this owner the raw bytes 6 and 8 are 0xD9 and 0x25, so both the version and the variant
    // bits have to be written for the value to come out; the first owner's byte 8 is already 0x87.
    expect(passBinding(secret, 'o_BBBBBBBBBBBB')).toBe('C033732A-88BE-4944-A5F7-103DE312ED24');
  });

  it("recomputes the verification service's pass id", () => {
    expect(candidateId('android', 'production', PRODUCT, TOKEN)).toBe(ID_ANDROID_PRODUCTION);
    expect(candidateId('android', 'test', PRODUCT, TOKEN)).toBe(ID_ANDROID_TEST);
    expect(candidateId('ios', 'production', PRODUCT, OTID)).toBe(ID_IOS_PRODUCTION);
  });

  it('keys an order id with the sealing secret', () => {
    const key = orderKey('sealing-secret-for-tests-000000000000000', 'GPA.0000-0000-0000-00001');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(orderKey('sealing-secret-for-tests-000000000000000', 'GPA.0000-0000-0000-00001')).toBe(
      key,
    );
    expect(
      orderKey('sealing-secret-for-tests-000000000000001', 'GPA.0000-0000-0000-00001'),
    ).not.toBe(key);
    expect(
      orderKey('sealing-secret-for-tests-000000000000000', 'GPA.0000-0000-0000-00002'),
    ).not.toBe(key);
    // Computed once with Python's hmac and hashlib:
    // HMAC-SHA256(SHA-256('sg-club-pass-order-v1|' + secret), orderId), hex.
    expect(key).toBe('29e72adaa52f4d7f95f4aaff78f18595145404c6d884f1efd43ac3448b4fa177');
  });

  it('seals under the stored key derivation, which an independent decryption opens', async () => {
    const secret = 'sealing-secret-for-tests-000000000000000';
    const sealed = await sealReference(TOKEN, ID_ANDROID_PRODUCTION, secret);
    const [iv = '', body = ''] = sealed.split('.');
    const bytes = Buffer.from(body, 'base64url');
    const key = createHash('sha256').update(`sg-club-pass-storage-v1|${secret}`).digest();
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(ID_ANDROID_PRODUCTION));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    const clear = Buffer.concat([
      decipher.update(bytes.subarray(0, bytes.length - 16)),
      decipher.final(),
    ]);
    expect(clear.toString('utf8')).toBe(TOKEN);
  });

  it('seals a reference that opens only with the same id and secret', async () => {
    const secret = 'sealing-secret-for-tests-000000000000000';
    const sealed = await sealReference(TOKEN, ID_ANDROID_PRODUCTION, secret);
    expect(sealed).toMatch(/^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain(TOKEN);
    expect(await openReference(sealed, ID_ANDROID_PRODUCTION, secret)).toBe(TOKEN);
    await expect(openReference(sealed, ID_ANDROID_TEST, secret)).rejects.toThrow();
    await expect(openReference(sealed, ID_ANDROID_PRODUCTION, `${secret}x`)).rejects.toThrow();
    await expect(openReference('garbage', ID_ANDROID_PRODUCTION, secret)).rejects.toThrow();
  });
});

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jws = (payload: unknown) => `${b64({ alg: 'ES256' })}.${b64(payload)}.fake-signature`;
const applePayload = {
  originalTransactionId: OTID,
  transactionId: TID,
  environment: 'Production',
  signedDate: 1_767_225_600_000,
  appAccountToken: '0f1e2d3c-4b5a-4987-8766-554433221100',
};

describe('proofs', () => {
  it('reads the unverified Apple payload and upper-cases appAccountToken', () => {
    expect(decodeAppleProof(jws(applePayload))).toEqual({
      originalTransactionId: OTID,
      transactionId: TID,
      environment: 'production',
      signedDate: 1_767_225_600_000,
      appAccountToken: '0F1E2D3C-4B5A-4987-8766-554433221100',
    });
    expect(
      decodeAppleProof(
        jws({
          ...applePayload,
          environment: 'Sandbox',
          signedDate: 'x',
          appAccountToken: undefined,
        }),
      ),
    ).toMatchObject({ environment: 'test', signedDate: null, appAccountToken: null });
  });

  it('refuses a malformed Apple payload without throwing', () => {
    for (const bad of [
      'one.two',
      'a.b.c.d',
      `${b64({})}.!!!.sig`,
      `${b64({})}.${Buffer.from('not json').toString('base64url')}.sig`,
      `${b64({})}.${Buffer.from([0xff, 0xfe]).toString('base64url')}.sig`,
      jws([1, 2]),
      jws(null),
      jws({ ...applePayload, originalTransactionId: undefined }),
      jws({ ...applePayload, originalTransactionId: 2000000000000001 }),
      jws({ ...applePayload, transactionId: '20000x' }),
      jws({ ...applePayload, transactionId: '1'.repeat(33) }),
      jws({ ...applePayload, environment: 'Xcode' }),
    ]) {
      expect(decodeAppleProof(bad)).toBeNull();
    }
  });

  const code = (fn: () => unknown): string | null => {
    try {
      fn();
      return null;
    } catch (error) {
      return error instanceof ApiError ? error.code : 'not-api-error';
    }
  };

  it('accepts exactly the two proof shapes, and preconsume only as true on activate', () => {
    expect(
      parseProof({ platform: 'android', purchaseToken: TOKEN }, { allowPreconsume: false }),
    ).toEqual({ platform: 'android', purchaseToken: TOKEN, preconsume: false });
    expect(
      parseProof(
        { platform: 'android', purchaseToken: TOKEN, preconsume: true },
        { allowPreconsume: true },
      ),
    ).toEqual({ platform: 'android', purchaseToken: TOKEN, preconsume: true });
    const ios = parseProof(
      { platform: 'ios', signedTransaction: jws(applePayload) },
      { allowPreconsume: true },
    );
    expect(ios.platform === 'ios' && ios.apple.originalTransactionId).toBe(OTID);
    const longest = jws(applePayload).replace(/\.[^.]*$/, '.');
    const atLimit = longest + 's'.repeat(32_768 - longest.length);
    expect(atLimit).toHaveLength(32_768);
    expect(
      parseProof({ platform: 'ios', signedTransaction: atLimit }, { allowPreconsume: true }),
    ).toMatchObject({ platform: 'ios', signedTransaction: atLimit });

    const invalid = [
      { platform: 'android', purchaseToken: TOKEN, preconsume: false },
      { platform: 'android', purchaseToken: TOKEN, preconsume: 'true' },
      { platform: 'android', purchaseToken: TOKEN, extra: 1 },
      { platform: 'android', purchaseToken: '' },
      { platform: 'android', purchaseToken: 'a b' },
      { platform: 'android', purchaseToken: '.' },
      { platform: 'android', purchaseToken: '..' },
      { platform: 'android', purchaseToken: 'x'.repeat(8193) },
      { platform: 'android', purchaseToken: 7 },
      { platform: 'ios', signedTransaction: jws(applePayload), preconsume: true },
      { platform: 'ios', signedTransaction: 'a.b' },
      { platform: 'ios', signedTransaction: `${'a'.repeat(32_765)}.b.c` },
      { platform: 'web', purchaseToken: TOKEN },
      {},
    ];
    for (const body of invalid) {
      expect(code(() => parseProof(body, { allowPreconsume: true }))).toBe('invalid_request');
    }
    expect(
      code(() =>
        parseProof(
          { platform: 'android', purchaseToken: TOKEN, preconsume: true },
          { allowPreconsume: false },
        ),
      ),
    ).toBe('invalid_request');
    expect(
      code(() =>
        parseProof(
          { platform: 'ios', signedTransaction: jws({ ...applePayload, environment: 'Xcode' }) },
          { allowPreconsume: true },
        ),
      ),
    ).toBe('purchase_invalid');
  });
});

// The verification service's ten-key answer, as remote-signaling PASS_API.md describes it.
const androidAnswer = (overrides: Record<string, unknown> = {}) => ({
  id: ID_ANDROID_PRODUCTION,
  platform: 'android',
  environment: 'production',
  productId: PRODUCT,
  reference: TOKEN,
  orderId: 'GPA.0000-0000-0000-00001',
  binding: '0F1E2D3C-4B5A-4987-8766-554433221100',
  purchasedAt: '2026-01-10T00:00:00.000Z',
  acknowledged: false,
  state: 'purchased',
  ...overrides,
});
const iosAnswer = (overrides: Record<string, unknown> = {}) =>
  androidAnswer({
    id: ID_IOS_PRODUCTION,
    platform: 'ios',
    reference: TID,
    orderId: null,
    acknowledged: true,
    ...overrides,
  });

const stream = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
const answering = (status: number, body: unknown) => {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const calls: { url: string; init: Parameters<PassFetch>[1] }[] = [];
  const fetch: PassFetch = async (url, init) => {
    calls.push({ url, init });
    return { status, body: stream(new TextEncoder().encode(text)) };
  };
  return { fetch, calls };
};

const service = { target: 'http://127.0.0.1:9', secret: 'verification-secret-for-tests-00000000' };
const androidRequest: PassVerifierRequest = {
  v: 1,
  kind: 'activate',
  proof: { platform: 'android', purchaseToken: TOKEN },
};
const androidExpected: VerifierExpectation = {
  platform: 'android',
  productId: PRODUCT,
  reference: TOKEN,
  idReference: TOKEN,
};
const iosRequest: PassVerifierRequest = {
  v: 1,
  kind: 'activate',
  proof: { platform: 'ios', signedTransaction: jws(applePayload) },
};
const iosExpected: VerifierExpectation = {
  platform: 'ios',
  productId: PRODUCT,
  reference: TID,
  idReference: OTID,
};
const outcome = (
  status: number,
  body: unknown,
  request: PassVerifierRequest = androidRequest,
  expected: VerifierExpectation = androidExpected,
) => callVerifier(answering(status, body).fetch, service, request, expected);

describe('callVerifier', () => {
  it('posts the request to the service with the bearer key and no origin', async () => {
    const { fetch, calls } = answering(200, androidAnswer());
    await callVerifier(fetch, service, androidRequest, androidExpected);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe('http://127.0.0.1:9/v1/store/pass-verifications');
    expect(call?.init.method).toBe('POST');
    expect(call?.init.redirect).toBe('manual');
    expect(call?.init.headers).toEqual({
      authorization: `Bearer ${service.secret}`,
      'content-type': 'application/json',
    });
    // The exact text: the service reads at most 34,000 bytes, padding included.
    expect(call?.init.body).toBe(JSON.stringify(androidRequest));
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends the largest proofs the club accepts within the service’s 34,000 bytes', async () => {
    const largest: PassVerifierRequest[] = [
      { v: 1, kind: 'activate', proof: { platform: 'android', purchaseToken: 'x'.repeat(8192) } },
      {
        v: 1,
        kind: 'activate',
        proof: { platform: 'ios', signedTransaction: `${'a'.repeat(32_766 - 2)}.b.c` },
      },
    ];
    for (const request of largest) {
      const { fetch, calls } = answering(503, { error: 'purchase-unavailable' });
      await callVerifier(fetch, service, request, androidExpected);
      expect(new TextEncoder().encode(calls[0]?.init.body).byteLength).toBeLessThanOrEqual(34_000);
    }
  });

  it('gives the service 25 seconds', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const { fetch, calls } = answering(200, androidAnswer());
      await callVerifier(fetch, service, androidRequest, androidExpected);
      expect(timeout).toHaveBeenCalledTimes(1);
      expect(timeout).toHaveBeenCalledWith(25_000);
      expect(calls[0]?.init.signal).toBe(timeout.mock.results[0]?.value);
    } finally {
      timeout.mockRestore();
    }
  });

  it('accepts exactly the ten keys', async () => {
    expect(await outcome(200, androidAnswer())).toEqual({ kind: 'answer', v: androidAnswer() });
    expect(await outcome(200, iosAnswer(), iosRequest, iosExpected)).toEqual({
      kind: 'answer',
      v: iosAnswer(),
    });
    for (const key of Object.keys(androidAnswer())) {
      const nine: Record<string, unknown> = androidAnswer();
      delete nine[key];
      expect(await outcome(200, nine)).toEqual({ kind: 'transport' });
    }
    expect(await outcome(200, androidAnswer({ extra: null }))).toEqual({ kind: 'transport' });
  });

  it('checks every field', async () => {
    const refused: Record<string, unknown>[] = [
      { id: ID_ANDROID_PRODUCTION.toUpperCase() },
      { id: 'f'.repeat(32) },
      { id: ID_ANDROID_TEST }, // the test id with a production environment
      { platform: 'ios' },
      { environment: 'Production' },
      { reference: 'fake-purchase-token-0002' },
      { reference: 7 },
      { orderId: 'GPA 0000' },
      { orderId: '.' },
      { orderId: '..' },
      { orderId: 'x'.repeat(257) },
      { orderId: 7 },
      { binding: '0f1e2d3c-4b5a-4987-8766-554433221100' },
      { binding: 'not-a-uuid' },
      { binding: 7 },
      { purchasedAt: '2026-01-10T00:00:00Z' },
      { purchasedAt: 1_767_225_600_000 },
      { acknowledged: 'true' },
      { acknowledged: null },
      { state: 'applied' },
      { state: null },
    ];
    for (const overrides of refused) {
      expect(await outcome(200, androidAnswer(overrides))).toEqual({ kind: 'transport' });
    }
    // The other environment's id is accepted together with that environment.
    expect(await outcome(200, androidAnswer({ environment: 'test', id: ID_ANDROID_TEST }))).toEqual(
      {
        kind: 'answer',
        v: androidAnswer({ environment: 'test', id: ID_ANDROID_TEST }),
      },
    );
    for (const overrides of [
      { orderId: null },
      { binding: null },
      { purchasedAt: null },
      { state: 'refunded' },
      { state: 'pending' },
    ]) {
      expect((await outcome(200, androidAnswer(overrides))).kind).toBe('answer');
    }
    // iOS: no order id, never pending.
    for (const overrides of [{ orderId: 'GPA.0000-0000-0000-00001' }, { state: 'pending' }]) {
      expect(await outcome(200, iosAnswer(overrides), iosRequest, iosExpected)).toEqual({
        kind: 'transport',
      });
    }
  });

  it('refuses an iOS reference other than the proof transaction', async () => {
    expect(
      await outcome(200, iosAnswer({ reference: '2000000000000003' }), iosRequest, iosExpected),
    ).toEqual({ kind: 'transport' });
    expect(await outcome(200, iosAnswer({ reference: OTID }), iosRequest, iosExpected)).toEqual({
      kind: 'transport',
    });
  });

  it('refuses an id the club does not compute itself', async () => {
    expect(await outcome(200, androidAnswer({ id: '0'.repeat(32) }))).toEqual({
      kind: 'transport',
    });
  });

  it('checks a re-check answer against the row', async () => {
    const recheck: PassVerifierRequest = {
      v: 1,
      kind: 'recheck',
      lookup: { platform: 'android', environment: 'production', reference: TOKEN },
    };
    const expected: VerifierExpectation = {
      platform: 'android',
      productId: PRODUCT,
      reference: TOKEN,
      id: ID_ANDROID_PRODUCTION,
      environment: 'production',
    };
    expect((await outcome(200, androidAnswer(), recheck, expected)).kind).toBe('answer');
    expect(
      await outcome(
        200,
        androidAnswer({ environment: 'test', id: ID_ANDROID_TEST }),
        recheck,
        expected,
      ),
    ).toEqual({ kind: 'transport' });
  });

  it('reports another product as such, although its id would not match either', async () => {
    const other = androidAnswer({ productId: 'other_product', id: '0'.repeat(32) });
    expect(await outcome(200, other)).toEqual({ kind: 'product' });
  });

  it('turns an invalid purchasedAt into transport without throwing', async () => {
    await expect(
      outcome(200, androidAnswer({ purchasedAt: '2026-13-45T00:00:00.000Z' })),
    ).resolves.toEqual({
      kind: 'transport',
    });
  });

  it('accepts an answer with an 8,192-character token, and refuses one over 16 KiB', async () => {
    const token = 't'.repeat(8192);
    const long = androidAnswer({
      reference: token,
      id: candidateId('android', 'production', PRODUCT, token),
    });
    expect(JSON.stringify(long).length).toBeLessThan(16_384);
    const expected = { ...androidExpected, reference: token, idReference: token };
    const request: PassVerifierRequest = {
      v: 1,
      kind: 'activate',
      proof: { platform: 'android', purchaseToken: token },
    };
    expect((await outcome(200, long, request, expected)).kind).toBe('answer');
    const padded = JSON.stringify(androidAnswer()).replace('{', `{${' '.repeat(16_384)}`);
    expect(await outcome(200, padded)).toEqual({ kind: 'transport' });
  });

  it("maps the service's error codes only with the status it pairs them with", async () => {
    const pairs: [number, string][] = [
      [503, 'disabled'],
      [403, 'origin'],
      [405, 'method'],
      [400, 'query'],
      [401, 'credential'],
      [400, 'body'],
      [400, 'purchase-invalid'],
      [404, 'purchase-not-found'],
      [429, 'budget'],
      [503, 'purchase-unavailable'],
    ];
    for (const [status, code] of pairs) {
      expect(await outcome(status, { error: code })).toEqual({ kind: 'error', code });
    }
    expect(await outcome(503, { error: 'budget' })).toEqual({ kind: 'transport' });
    expect(await outcome(404, { error: 'route' })).toEqual({ kind: 'transport' });
    expect(await outcome(400, { error: 'body', detail: 'x' })).toEqual({ kind: 'transport' });
    expect(await outcome(400, { error: 'toString' })).toEqual({ kind: 'transport' });
    expect(await outcome(302, '')).toEqual({ kind: 'transport' });
    expect(await outcome(502, '<html>bad gateway</html>')).toEqual({ kind: 'transport' });
    expect(await outcome(201, androidAnswer())).toEqual({ kind: 'transport' });
  });

  it('turns a network failure, an empty body and a non-object into transport', async () => {
    const failing: PassFetch = async () => {
      throw new TypeError('fetch failed');
    };
    expect(await callVerifier(failing, service, androidRequest, androidExpected)).toEqual({
      kind: 'transport',
    });
    const empty: PassFetch = async () => ({ status: 200, body: null });
    expect(await callVerifier(empty, service, androidRequest, androidExpected)).toEqual({
      kind: 'transport',
    });
    expect(await outcome(200, '[1]')).toEqual({ kind: 'transport' });
    // Not UTF-8: read leniently, this would be another product rather than a broken answer.
    const text = JSON.stringify(androidAnswer({ productId: 'club_pass_12m#' }));
    const bytes = new TextEncoder().encode(text);
    bytes[bytes.indexOf(0x23)] = 0xff;
    const invalid: PassFetch = async () => ({ status: 200, body: stream(bytes) });
    expect(await callVerifier(invalid, service, androidRequest, androidExpected)).toEqual({
      kind: 'transport',
    });
    expect(await outcome(200, 'null')).toEqual({ kind: 'transport' });
  });

  it('logs nothing of the answer', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await outcome(200, androidAnswer({ productId: 'other_product' }));
      await outcome(200, androidAnswer({ purchasedAt: 'bad' }));
      expect(log).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });
});

const MANAGED = {
  secret: 'managed-secret-for-tests-0000000000000000',
  adminKey: 'managed-admin-key-for-tests-00000000000000',
};
const VARS: PassVars = {
  CLUB_PASS_VERIFICATION_URL: 'https://verifier.example',
  CLUB_PASS_VERIFICATION_SECRET: 'verification-secret-for-tests-00000000',
  CLUB_PASS_SEALING_SECRET: 'sealing-secret-for-tests-000000000000000',
  CLUB_PASS_PRODUCT_IOS: PRODUCT,
  CLUB_PASS_PRODUCT_ANDROID: PRODUCT,
};
const settings = (overrides: Record<string, string | undefined>, hasBinding = false) =>
  passSettingsFrom({ ...VARS, ...overrides }, MANAGED, hasBinding);
const enabledSettings = (overrides: Record<string, string | undefined> = {}) => {
  const result = settings(overrides);
  if (!result.enabled) throw new Error('expected enabled settings');
  return result;
};

describe('settings', () => {
  it('enables with every name valid, with the defaults of the optional ones', () => {
    expect(enabledSettings()).toEqual({
      enabled: true,
      url: 'https://verifier.example',
      target: 'https://verifier.example',
      secret: VARS.CLUB_PASS_VERIFICATION_SECRET,
      sealingSecret: VARS.CLUB_PASS_SEALING_SECRET,
      products: { ios: PRODUCT, android: PRODUCT },
      sales: 'open',
      testPurchases: false,
      proofHours: 24,
      capPercent: 100,
      limits: { caps: DEFAULT_CAPS, unpaid: UNPAID_CAPS },
    });
    expect(enabledSettings({ CLUB_PASS_VERIFICATION_URL: 'http://127.0.0.1:8787' }).target).toBe(
      'http://127.0.0.1:8787',
    );
    expect(enabledSettings({ CLUB_PASS_VERIFICATION_URL: 'http://localhost:8787/' }).target).toBe(
      'http://localhost:8787',
    );
  });

  it('prefers the service binding, which needs no URL', () => {
    const bound = settings({ CLUB_PASS_VERIFICATION_URL: undefined }, true);
    expect(bound).toMatchObject({
      enabled: true,
      url: null,
      target: 'https://pass-verifier.invalid',
    });
    expect(settings({}, true)).toMatchObject({ target: 'https://pass-verifier.invalid' });
  });

  it('disables, never throws, when a name is missing or malformed', () => {
    const disabling: Record<string, string | undefined>[] = [
      { CLUB_PASS_VERIFICATION_URL: undefined },
      { CLUB_PASS_VERIFICATION_URL: 'not a url' },
      { CLUB_PASS_VERIFICATION_URL: 'http://verifier.example' },
      { CLUB_PASS_VERIFICATION_URL: 'https://verifier.example/path' },
      { CLUB_PASS_VERIFICATION_URL: 'https://verifier.example/?q=1' },
      { CLUB_PASS_VERIFICATION_URL: 'https://verifier.example/#f' },
      { CLUB_PASS_VERIFICATION_URL: 'https://user:pw@verifier.example' },
      { CLUB_PASS_VERIFICATION_URL: 'ftp://verifier.example' },
      { CLUB_PASS_VERIFICATION_SECRET: undefined },
      { CLUB_PASS_VERIFICATION_SECRET: 'short' },
      { CLUB_PASS_VERIFICATION_SECRET: 'verification secret with spaces 00000' },
      { CLUB_PASS_SEALING_SECRET: undefined },
      { CLUB_PASS_SEALING_SECRET: 's'.repeat(31) },
      { CLUB_PASS_SEALING_SECRET: MANAGED.secret },
      { CLUB_PASS_SEALING_SECRET: MANAGED.adminKey },
      { CLUB_PASS_SEALING_SECRET: VARS.CLUB_PASS_VERIFICATION_SECRET },
      { CLUB_PASS_SEALING_SECRET: `${MANAGED.secret}\n` },
      { CLUB_PASS_SEALING_SECRET: ` ${MANAGED.adminKey}` },
      { CLUB_PASS_SEALING_SECRET: `${VARS.CLUB_PASS_VERIFICATION_SECRET}\n` },
      { CLUB_PASS_PRODUCT_IOS: undefined },
      { CLUB_PASS_PRODUCT_IOS: 'Club_Pass' },
      { CLUB_PASS_PRODUCT_ANDROID: undefined },
      { CLUB_PASS_PRODUCT_ANDROID: 'x'.repeat(101) },
      { CLUB_PASS_CAP_PERCENT: '0' },
      { CLUB_PASS_CAP_PERCENT: '1' },
      { CLUB_PASS_CAP_PERCENT: '2' },
      { CLUB_PASS_CAP_PERCENT: '101' },
      { CLUB_PASS_CAP_PERCENT: 'x' },
      { CLUB_PASS_CAP_PERCENT: '10.5' },
    ];
    for (const overrides of disabling) {
      expect(settings(overrides).enabled).toBe(false);
    }
    expect(passSettingsFrom({}, MANAGED, false)).toEqual({ enabled: false, url: null });
  });

  it('keeps the sealing secret trimmed, so whitespace around it changes no key', async () => {
    const core = VARS.CLUB_PASS_SEALING_SECRET ?? '';
    const plain = enabledSettings().sealingSecret;
    const padded = enabledSettings({ CLUB_PASS_SEALING_SECRET: ` ${core}\n` }).sealingSecret;
    expect(padded).toBe(core);
    expect(plain).toBe(core);
    const order = 'GPA.0000-0000-0000-00001';
    expect(orderKey(padded, order)).toBe(orderKey(plain, order));
    const sealed = await sealReference(TOKEN, ID_ANDROID_PRODUCTION, padded);
    expect(await openReference(sealed, ID_ANDROID_PRODUCTION, plain)).toBe(TOKEN);
    const sealedPlain = await sealReference(TOKEN, ID_ANDROID_PRODUCTION, plain);
    expect(await openReference(sealedPlain, ID_ANDROID_PRODUCTION, padded)).toBe(TOKEN);
    // Long enough only with its whitespace.
    expect(settings({ CLUB_PASS_SEALING_SECRET: `${'s'.repeat(31)}\n` }).enabled).toBe(false);
    expect(settings({ CLUB_PASS_SEALING_SECRET: `  ${'s'.repeat(30)}  ` }).enabled).toBe(false);
  });

  it('refuses a verification secret that repeats a managed key, with one log line', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(settings({ CLUB_PASS_VERIFICATION_SECRET: MANAGED.adminKey }).enabled).toBe(false);
      expect(settings({ CLUB_PASS_VERIFICATION_SECRET: MANAGED.secret }).enabled).toBe(false);
      expect(log).toHaveBeenCalledTimes(2);
      const lines = log.mock.calls.map((call) => call.map(String).join(' '));
      for (const line of lines) {
        expect(line).toContain('CLUB_PASS_VERIFICATION_SECRET');
        expect(line).not.toContain(MANAGED.adminKey);
        expect(line).not.toContain(MANAGED.secret);
      }
      log.mockClear();
      expect(enabledSettings().enabled).toBe(true);
      expect(settings({ CLUB_PASS_VERIFICATION_SECRET: undefined }).enabled).toBe(false);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('ends sales on a typo, with one log line', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(enabledSettings({ CLUB_PASS_SALES: 'ended' }).sales).toBe('ended');
      expect(enabledSettings({ CLUB_PASS_SALES: 'open' }).sales).toBe('open');
      expect(log).not.toHaveBeenCalled();
      expect(enabledSettings({ CLUB_PASS_SALES: 'opne' }).sales).toBe('ended');
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });

  it('reads the test purchases and the proof window', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(enabledSettings({ CLUB_PASS_TEST_PURCHASES: 'accept' }).testPurchases).toBe(true);
      expect(enabledSettings({ CLUB_PASS_TEST_PURCHASES: 'yes' }).testPurchases).toBe(false);
      expect(enabledSettings({ CLUB_PASS_RECOVER_PROOF_HOURS: '0' }).proofHours).toBe(0);
      expect(enabledSettings({ CLUB_PASS_RECOVER_PROOF_HOURS: '8760' }).proofHours).toBe(8760);
      expect(log).not.toHaveBeenCalled();
      expect(enabledSettings({ CLUB_PASS_RECOVER_PROOF_HOURS: '8761' }).proofHours).toBe(24);
      expect(enabledSettings({ CLUB_PASS_RECOVER_PROOF_HOURS: '-1' }).proofHours).toBe(24);
      expect(log).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
    }
  });

  it('scales the caps at 3 % and at the staging 10 %', () => {
    expect(enabledSettings({ CLUB_PASS_CAP_PERCENT: '3' }).limits).toEqual({
      caps: { activate: 13, preconsume: 6, recheck: 13, recover: 2 },
      unpaid: { activate: 9, preconsume: 2, recover: 1 },
    });
    expect(enabledSettings({ CLUB_PASS_CAP_PERCENT: '10' }).limits).toEqual({
      caps: { activate: 45, preconsume: 22, recheck: 45, recover: 9 },
      unpaid: { activate: 30, preconsume: 7, recover: 3 },
    });
  });

  it('keeps every sub-cap at least 1 and below its cap from 3 % to 100 %', () => {
    const kinds: UnpaidPassKind[] = ['activate', 'preconsume', 'recover'];
    for (let percent = CAP_PERCENT_MIN; percent <= 100; percent += 1) {
      const { caps, unpaid } = capsFor(percent);
      for (const kind of kinds) {
        expect(unpaid[kind]).toBeGreaterThanOrEqual(1);
        expect(unpaid[kind]).toBeLessThan(caps[kind]);
      }
    }
    expect(CAP_PERCENT_MIN).toBe(3);
  });

  it("stays within the verification service's budgets with staging on the same service", () => {
    // remote-signaling PASS_API.md "Budget": store reads per UTC day and kind. A consumed Android
    // purchase costs two reads, and staging shares these budgets with production at 10 %.
    const VERIFIER_BUDGETS: Record<PassKind, number> = {
      activate: 1000,
      preconsume: 500,
      recheck: 1000,
      recover: 200,
    };
    const full = capsFor(100).caps;
    const staging = capsFor(10).caps;
    const used: Record<PassKind, number> = {
      activate: 0,
      preconsume: 0,
      recheck: 0,
      recover: 0,
    };
    for (const kind of Object.keys(VERIFIER_BUDGETS) as PassKind[]) {
      used[kind] = 2 * (full[kind] + staging[kind]);
      expect(used[kind]).toBeLessThanOrEqual(VERIFIER_BUDGETS[kind]);
    }
    expect(used).toEqual({ activate: 990, preconsume: 494, recheck: 990, recover: 198 });
  });
});

describe('addressKey', () => {
  it('keeps IPv4, unmaps IPv4-mapped IPv6 and keys other IPv6 by its /64', () => {
    expect(addressKey('203.0.113.7')).toBe('203.0.113.7');
    expect(addressKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(addressKey('2001:DB8::1')).toBe('2001:0db8:0000:0000::/64');
    expect(addressKey('2001:db8:1:2:3:4:5:6')).toBe('2001:0db8:0001:0002::/64');
    expect(addressKey('2001:db8::2')).toBe(addressKey('2001:db8::1'));
    expect(addressKey('2001:db8:0:1::1')).not.toBe(addressKey('2001:db8::1'));
    expect(addressKey('::1')).toBe('0000:0000:0000:0000::/64');
  });

  it('leaves anything it cannot parse as it is', () => {
    for (const raw of [
      'fe80::1%eth0',
      '999.1.1.1',
      'unknown',
      '1:2:3:4:5:6:7:8:9',
      '1::2::3',
      '',
    ]) {
      expect(addressKey(raw)).toBe(raw);
    }
  });
});
