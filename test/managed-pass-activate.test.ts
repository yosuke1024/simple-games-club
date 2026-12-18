/**
 * The owner's pass routes, `GET /passes` and `POST /passes/activate` (managed-clubs.md「パスの
 * API」, §9), on Node and on workerd alike, against a fake verification service. Every proof,
 * token, transaction id and order id here is fabricated; the fake answers what the test scripts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_ADMIN_KEY,
  startServer,
  type PassOptions,
  type Reply,
  type TestServer,
} from './helpers.js';
import {
  appleProof,
  ok,
  proofCalls,
  startPassStub,
  type AnswerFields,
  type PassStub,
  type StubAnswer,
  type StubCall,
} from './passStub.js';

const ROOT = '/api/v1/managed';
const PRODUCT = 'club_pass_12m';
const TOKEN = 'fake-purchase-token-0001';
const TOKEN_2 = 'fake-purchase-token-0002';
const TOKEN_3 = 'fake-purchase-token-0003';
const OTID = '2000000000000001';
const TID = '2000000000000002';
const TID_2 = '2000000000000003';
const ORDER = 'GPA.0000-0000-0000-00001';
const UUID = /^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/;
const onNode = process.env.CLUB_IMPL !== 'workers';

let server: TestServer;
let stub: PassStub;
let errors: ReturnType<typeof vi.spyOn>;

interface Owner {
  id: string;
  token: string;
}

beforeEach(async () => {
  stub = await startPassStub();
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  await server?.close();
  await stub.close();
  // The club sent nothing the real service would refuse (method, path, key, origin, query).
  expect(stub.problems).toEqual([]);
  vi.restoreAllMocks();
});

async function start(passes: Omit<PassOptions, 'stub'> | null = {}): Promise<void> {
  server = await startServer({
    managed: true,
    passes: passes === null ? null : { stub, ...passes },
  });
}

let references = 0;
async function owner(
  plan: 'trial' | 'basic' = 'trial',
  validUntil: string | null = null,
): Promise<Owner> {
  references += 1;
  const reply = await server.api(`${ROOT}/admin/owners`, {
    token: MANAGED_ADMIN_KEY,
    body: { reference: `pass_owner_${references}`, plan, validUntil },
  });
  expect(reply.status).toBe(201);
  return { id: reply.json.owner.id, token: reply.json.ownerToken };
}

const passes = (who: Owner): Promise<Reply> =>
  server.api(`${ROOT}/passes`, { token: who.token, headers: { Accept: 'application/json; sg=2' } });

async function bindingOf(who: Owner): Promise<string> {
  const reply = await passes(who);
  expect(reply.status).toBe(200);
  return reply.json.binding as string;
}

// Every attempt comes from an address of its own unless a test names one, so only the limit a
// test means to reach can answer.
let addresses = 0;
const freshAddress = (): string => {
  addresses += 1;
  return `198.51.${Math.floor(addresses / 250) % 250}.${(addresses % 250) + 1}`;
};

const android = (token: string, preconsume = false) =>
  preconsume
    ? { platform: 'android', purchaseToken: token, preconsume: true }
    : { platform: 'android', purchaseToken: token };
/** `binding` is the appAccountToken the app handed the store; the service answers it back. */
const ios = (
  otid: string,
  tid: string,
  options: { environment?: string; binding?: string } = {},
) => ({
  platform: 'ios',
  signedTransaction: appleProof({
    otid,
    tid,
    environment: options.environment,
    appAccountToken: options.binding,
  }),
});

const activate = (who: Owner, body: unknown, ip = freshAddress()): Promise<Reply> =>
  server.api(`${ROOT}/passes/activate`, {
    token: who.token,
    body,
    headers: { 'X-Forwarded-For': ip },
  });

/** The fake answers every proof call with these fields. */
const answer = (fields: AnswerFields): void => stub.respond((call) => ok(call, fields));
/** The fake answers with one fixed answer. */
const fixed = (reply: StubAnswer): void => stub.respond(() => reply);
const pending = (): void => answer({ state: 'pending' });

const at = (iso: string): void => {
  server.clock.now = new Date(iso);
};

async function ownerOf(who: Owner) {
  const reply = await server.api(`${ROOT}/owner`, { token: who.token });
  expect(reply.status).toBe(200);
  return reply.json.owner as { plan: string; validUntil: string | null; status: string };
}

/** A purchase applied to `who` through the route, the way the app sends it. */
async function buy(who: Owner, body: unknown, fields: AnswerFields = {}): Promise<Reply> {
  answer({ binding: await bindingOf(who), ...fields });
  const reply = await activate(who, body);
  expect(reply.status).toBe(200);
  expect(reply.json.result).toBe('applied');
  return reply;
}

/**
 * A body over 34,000 bytes. The answer comes before the upload is read, and workerd may close the
 * connection while the client is still writing (EPIPE / ECONNRESET at the client); that is the
 * transport, not the contract, so only such a failure is sent again, and nothing is sent after it
 * on the same server.
 */
async function oversized(who: Owner): Promise<Reply> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await server.api(`${ROOT}/passes/activate`, {
        token: who.token,
        raw: JSON.stringify({ platform: 'android', purchaseToken: 'x'.repeat(34_000) }),
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      const code = (error as { cause?: { code?: string } }).cause?.code;
      if (attempt >= 5 || (code !== 'EPIPE' && code !== 'ECONNRESET')) throw error;
    }
  }
}

function expectError(reply: Reply, status: number, code: string): void {
  expect(reply.status).toBe(status);
  expect(reply.json.error.code).toBe(code);
}

describe('GET /passes', () => {
  it('answers the disabled shape, and activate 404 passes_disabled, without settings', async () => {
    await start(null);
    const who = await owner();
    const reply = await passes(who);
    expect(reply.status).toBe(200);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(reply.json).toEqual({
      v: 1,
      enabled: false,
      sales: null,
      purchasable: false,
      products: null,
      binding: null,
      passes: [],
      owner: { id: who.id, plan: 'trial', validUntil: null, status: 'active' },
    });
    const refused = await activate(who, android(TOKEN));
    expectError(refused, 404, 'passes_disabled');
    expect(refused.headers.get('cache-control')).toBe('no-store');
    expect(stub.calls).toHaveLength(0);
    expectError(await server.api(`${ROOT}/passes`), 401, 'unauthorized');
  });

  it('answers the enabled shape with the stored binding and the contract passes', async () => {
    await start();
    const who = await owner();
    const first = await passes(who);
    expect(first.json).toEqual({
      v: 1,
      enabled: true,
      sales: 'open',
      purchasable: true,
      products: { ios: PRODUCT, android: PRODUCT },
      shortProducts: { ios: 'club_pass_30d', android: 'club_pass_30d' },
      weekProducts: { ios: 'club_pass_7d', android: 'club_pass_7d' },
      binding: expect.stringMatching(UUID),
      passes: [],
      owner: { id: who.id, plan: 'trial', validUntil: null, status: 'active' },
    });
    await buy(who, android(TOKEN), { orderId: ORDER, acknowledged: true });
    const after = await passes(who);
    const end = '2027-09-09T09:00:00.000Z';
    expect(after.json.passes).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{32}$/),
        platform: 'android',
        environment: 'production',
        productId: PRODUCT,
        state: 'applied',
        purchasedAt: '2026-09-09T08:00:00.000Z',
        appliedAt: '2026-09-09T09:00:00.000Z',
        startsAt: '2026-09-09T09:00:00.000Z',
        endsAt: end,
      },
    ]);
    // Never the reference, the order or the bookkeeping.
    expect(after.text).not.toContain(TOKEN);
    expect(after.text).not.toContain(ORDER);
    expect(after.json.owner).toEqual({
      id: who.id,
      plan: 'basic',
      validUntil: end,
      graceUntil: '2027-10-09T09:00:00.000Z',
      status: 'active',
    });
  });

  it('stores the binding once and keeps it when the owner key is reissued', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    expect(await bindingOf(who)).toBe(binding);
    const rotated = await server.api(`${ROOT}/admin/owners/${who.id}/rotate-token`, {
      method: 'POST',
      token: MANAGED_ADMIN_KEY,
    });
    expect(rotated.status).toBe(200);
    expectError(await passes(who), 401, 'unauthorized');
    expect(await bindingOf({ id: who.id, token: rotated.json.ownerToken })).toBe(binding);
    // Another contract has another binding.
    expect(await bindingOf(await owner())).not.toBe(binding);
  });

  it('is purchasable for Trial, an expired contract, and within 12 UTC months of expiry', async () => {
    await start();
    // The clock reads 2026-09-09T09:00:00.000Z: twelve UTC months on is 2027-09-09T09:00.
    const cases: Array<[string | null, 'trial' | 'basic', boolean, 'active' | 'expired']> = [
      [null, 'trial', true, 'active'],
      ['2027-09-09T09:00:00.000Z', 'basic', true, 'active'],
      ['2027-09-09T08:59:59.999Z', 'basic', true, 'active'],
      ['2027-09-09T09:00:00.001Z', 'basic', false, 'active'],
      ['2026-01-01T00:00:00.000Z', 'basic', true, 'expired'],
    ];
    for (const [validUntil, plan, purchasable, status] of cases) {
      const who = await owner(plan, validUntil);
      const reply = await passes(who);
      expect({ validUntil, purchasable: reply.json.purchasable, owner: reply.json.owner }).toEqual({
        validUntil,
        purchasable,
        owner: { id: who.id, plan, validUntil, status },
      });
    }
  });

  it('is not purchasable once sales ended, and a typo in the setting ends them', async () => {
    for (const sales of ['ended', 'clsoed']) {
      await start({ sales });
      const reply = await passes(await owner());
      expect(reply.json).toMatchObject({ enabled: true, sales: 'ended', purchasable: false });
      expect(reply.json.binding).toMatch(UUID);
      await server.close();
    }
    server = undefined as unknown as TestServer;
  });
});

describe('POST /passes/activate applies a purchase', () => {
  it('turns Trial into Basic for 12 UTC months, with 50 members on the next join', async () => {
    await start();
    const who = await owner();
    const created = await server.api(`${ROOT}/clubs`, {
      token: who.token,
      body: { name: 'Friends', nickname: 'Host', clientId: 'pass-club-1' },
    });
    expect(created.status).toBe(201);
    const club = { path: `/clubs/${created.json.club.id}/api/v1`, token: created.json.memberToken };
    expect(
      (
        await server.api(`${club.path}/settings`, {
          method: 'PATCH',
          token: club.token,
          body: { visibility: 'public', approvalRequired: false },
        })
      ).status,
    ).toBe(200);
    const join = (nickname: string) =>
      server.api(`${club.path}/join`, {
        body: { nickname },
        headers: { 'X-Forwarded-For': freshAddress() },
      });
    for (let i = 0; i < 9; i += 1) expect((await join(`Friend${i}`)).status).toBe(201);
    expectError(await join('Eleventh'), 409, 'too_many_members');

    const reply = await buy(who, android(TOKEN));
    expect(reply.json).toMatchObject({
      v: 1,
      result: 'applied',
      owner: {
        id: who.id,
        plan: 'basic',
        validUntil: '2027-09-09T09:00:00.000Z',
        status: 'active',
      },
      limits: { maxClubs: 3, maxMembersPerClub: 50 },
      benefits: { adRemoval: { requiredMembers: 50, memberCount: 10 } },
    });
    expect(reply.json.clubs).toHaveLength(1);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(stub.calls).toEqual([
      { v: 1, kind: 'activate', proof: { platform: 'android', purchaseToken: TOKEN } },
    ]);
    expect((await join('Eleventh')).status).toBe(201);
  });

  it.each([7, 10, 29])(
    'never applies an already expired week on day %i of annual grace',
    async (days) => {
      await start();
      const who = await owner();
      await buy(who, android(TOKEN));
      const when = Date.parse('2027-09-09T09:00:00.000Z') + days * 86400000;
      at(new Date(when).toISOString());
      await buy(who, android(TOKEN_2), { impossibleProductId: 'club_pass_7d' });
      const end = new Date(when + 7 * 86400000).toISOString();
      expect(await ownerOf(who)).toMatchObject({ status: 'active', validUntil: end });
      expect((await passes(who)).json.passes[1]).toMatchObject({
        startsAt: new Date(when).toISOString(),
        endsAt: end,
      });
    },
  );
  it.each([
    ['club_pass_30d', 'club_pass_7d'],
    ['club_pass_7d', 'club_pass_30d'],
  ])('adds 37 paid days and preserves seven grace days for %s then %s', async (first, second) => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN), { impossibleProductId: first });
    server.clock.advance(1000);
    await buy(who, android(TOKEN_2), { impossibleProductId: second });
    expect(await ownerOf(who)).toMatchObject({
      validUntil: '2026-10-16T09:00:00.000Z',
      graceUntil: '2026-10-23T09:00:00.000Z',
    });
    expect((await activate(who, android(TOKEN_2))).json.result).toBe('already-applied');
    expect((await passes(who)).json.owner).toMatchObject({
      validUntil: '2026-10-16T09:00:00.000Z',
      graceUntil: '2026-10-23T09:00:00.000Z',
    });
  });
  it('keeps thirty days of grace for an annual pass topped up by a week', async () => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN));
    await buy(who, android(TOKEN_2), { impossibleProductId: 'club_pass_7d' });
    expect(await ownerOf(who)).toMatchObject({
      validUntil: '2027-09-16T09:00:00.000Z',
      graceUntil: '2027-10-16T09:00:00.000Z',
    });
  });
  it('keeps the longest grace while topping up before expiry, even after the original term is spent', async () => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN));
    await buy(who, android(TOKEN_2), { impossibleProductId: 'club_pass_7d' });
    at('2027-09-10T09:00:00.000Z');
    await buy(who, android(TOKEN_3), { impossibleProductId: 'club_pass_7d' });
    expect(await ownerOf(who)).toMatchObject({
      validUntil: '2027-09-23T09:00:00.000Z',
      graceUntil: '2027-10-23T09:00:00.000Z',
    });
  });
  it.each([0, 1])(
    'resets grace for a pass bought %i days after the stacked expiry',
    async (days) => {
      await start();
      const who = await owner();
      await buy(who, android(TOKEN), { impossibleProductId: 'club_pass_30d' });
      await buy(who, android(TOKEN_2), { impossibleProductId: 'club_pass_7d' });
      at(new Date(Date.parse('2026-10-16T09:00:00.000Z') + days * 86400000).toISOString());
      await buy(who, android(TOKEN_3), { impossibleProductId: 'club_pass_7d' });
      expect(await ownerOf(who)).toMatchObject({
        validUntil: '2026-10-23T09:00:00.000Z',
        graceUntil: '2026-10-24T09:00:00.000Z',
      });
    },
  );
  it('grants seven days once and starts the next term from expiry during the one-day grace', async () => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN), { impossibleProductId: 'club_pass_7d' });
    expect(await ownerOf(who)).toMatchObject({
      validUntil: '2026-09-16T09:00:00.000Z',
      graceUntil: '2026-09-17T09:00:00.000Z',
    });
    expect((await activate(who, android(TOKEN))).json.result).toBe('already-applied');
    at('2026-09-17T08:59:59.999Z');
    await buy(who, android(TOKEN_2), { impossibleProductId: 'club_pass_30d' });
    expect(await ownerOf(who)).toMatchObject({
      validUntil: '2026-10-16T09:00:00.000Z',
      graceUntil: '2026-10-23T09:00:00.000Z',
    });
  });
  it('restarts at verification once the one-day grace ends', async () => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN), { impossibleProductId: 'club_pass_7d' });
    at('2026-09-17T09:00:00.000Z');
    await buy(who, android(TOKEN_2), { impossibleProductId: 'club_pass_7d' });
    expect(await ownerOf(who)).toMatchObject({
      validUntil: '2026-09-24T09:00:00.000Z',
      graceUntil: '2026-09-25T09:00:00.000Z',
    });
  });
  it('grants exactly 30 days, keeps existing games for seven days and stops the second club at the cutoff', async () => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN), { impossibleProductId: 'club_pass_30d' });
    expect(await ownerOf(who)).toMatchObject({
      validUntil: '2026-10-09T09:00:00.000Z',
      graceUntil: '2026-10-16T09:00:00.000Z',
    });
    const create = (n: number) =>
      server.api(`${ROOT}/clubs`, {
        token: who.token,
        body: { name: 'Friends' + n, nickname: 'Host', clientId: 'pass-club-' + n },
      });
    expect((await create(1)).status).toBe(201);
    const other = await create(2);
    const path = `/clubs/${other.json.club.id}/api/v1`;
    const token = other.json.memberToken;
    at('2026-10-16T08:59:59.999Z');
    const post = () =>
      server.api(path + '/rankings/results', {
        token,
        body: {
          gameId: 'sudoku',
          contractVersion: 1,
          paramsKey: 'easy',
          params: { difficulty: 'easy' },
          seed: 's1',
          boardDigest: 'sd1:9f3a1c07',
          outcome: 'completed',
          facts: { elapsedSeconds: 100 },
        },
      });
    expect((await post()).status).toBe(201);
    expect((await server.api(path + '/join', { body: { nickname: 'Extra' } })).status).toBe(403);
    expect((await create(3)).status).toBe(403);
    at('2026-10-16T09:00:00.000Z');
    expect((await post()).status).toBe(403);
    await buy(who, android(TOKEN_2), { impossibleProductId: 'club_pass_30d' });
    expect(await ownerOf(who)).toMatchObject({ validUntil: '2026-11-15T09:00:00.000Z' });
  });
  it('starts renewals in grace at expiry and uses the last term for the next grace', async () => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN), { impossibleProductId: 'club_pass_30d' });
    at('2026-10-15T09:00:00.000Z');
    await buy(who, android(TOKEN_2));
    expect(await ownerOf(who)).toMatchObject({
      validUntil: '2027-10-09T09:00:00.000Z',
      graceUntil: '2027-11-08T09:00:00.000Z',
    });
    at('2027-11-07T09:00:00.000Z');
    await buy(who, android(TOKEN_3), { impossibleProductId: 'club_pass_30d' });
    expect(await ownerOf(who)).toMatchObject({
      validUntil: '2027-11-08T09:00:00.000Z',
      graceUntil: '2027-11-15T09:00:00.000Z',
    });
  });

  it('stacks a second purchase after the first, and starts one after expiry from now', async () => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN));
    server.clock.advance(86_400_000);
    await buy(who, ios(OTID, TID, { binding: await bindingOf(who) }));
    expect(await ownerOf(who)).toMatchObject({
      plan: 'basic',
      validUntil: '2028-09-09T09:00:00.000Z',
    });
    expect((await passes(who)).json.passes.map((p: { startsAt: string }) => p.startsAt)).toEqual([
      '2026-09-09T09:00:00.000Z',
      '2027-09-09T09:00:00.000Z',
    ]);

    // Bought on 2026-09-10T09:00, long after this contract expired.
    const lapsed = await owner('basic', '2026-01-01T00:00:00.000Z');
    await buy(lapsed, android(TOKEN_2));
    expect(await ownerOf(lapsed)).toMatchObject({
      plan: 'basic',
      validUntil: '2027-09-10T09:00:00.000Z',
      status: 'active',
    });
  });

  it('starts from now for a Trial the operator suspended with a future date', async () => {
    await start();
    const who = await owner();
    const suspended = await server.api(`${ROOT}/admin/owners/${who.id}`, {
      method: 'PATCH',
      token: MANAGED_ADMIN_KEY,
      body: { plan: 'trial', validUntil: '2027-06-01T00:00:00.000Z' },
    });
    expect(suspended.status).toBe(200);
    await buy(who, android(TOKEN));
    expect(await ownerOf(who)).toMatchObject({
      plan: 'basic',
      validUntil: '2027-09-09T09:00:00.000Z',
    });
    expect((await passes(who)).json.passes[0].startsAt).toBe('2026-09-09T09:00:00.000Z');
  });

  it('answers a purchase already on this contract from the ledger, uncounted', async () => {
    await start();
    const who = await owner();
    const onIos = ios(OTID, TID, { binding: await bindingOf(who) });
    await buy(who, android(TOKEN));
    await buy(who, onIos);
    const until = (await ownerOf(who)).validUntil;
    // More replays than the hourly attempts: none reaches the service or uses an attempt.
    for (let i = 0; i < 4; i += 1) {
      for (const body of [android(TOKEN), onIos]) {
        const reply = await activate(who, body);
        expect(reply.status).toBe(200);
        expect(reply.json.result).toBe('already-applied');
        expect(reply.json.owner.validUntil).toBe(until);
      }
    }
    expect(stub.calls).toHaveLength(2);
    pending();
    for (let i = 0; i < 4; i += 1) expect((await activate(who, android(TOKEN_2))).status).toBe(202);
  });

  it('answers iOS with the same purchase and another transaction from the ledger', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    await buy(who, ios(OTID, TID, { binding }));
    const until = (await ownerOf(who)).validUntil;
    for (let i = 0; i < 2; i += 1) {
      const reply = await activate(who, ios(OTID, TID_2, { binding }));
      expect(reply.status).toBe(200);
      expect(reply.json.result).toBe('already-applied');
    }
    expect(stub.calls).toHaveLength(1);
    expect((await ownerOf(who)).validUntil).toBe(until);
    expect((await passes(who)).json.passes).toHaveLength(1);
  });

  it('marks another iOS transaction that arrived while the first was being verified', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    // The first call to reach the service waits until the second send has been applied.
    let resume = (): void => {};
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let seen = 0;
    stub.respond(async (call) => {
      seen += 1;
      if (seen === 1) await held;
      return ok(call, { binding });
    });
    const late = activate(who, ios(OTID, TID_2, { binding }));
    await stub.waitForCalls(1);
    const early = await activate(who, ios(OTID, TID, { binding }));
    expect(early.status).toBe(200);
    expect(early.json.result).toBe('applied');
    const until = (await ownerOf(who)).validUntil;
    resume();
    const reply = await late;
    expect(reply.status).toBe(200);
    expect(reply.json.result).toBe('already-applied');
    expect((await ownerOf(who)).validUntil).toBe(until);
    const [pass] = (await passes(who)).json.passes;
    const record = await server.api(`${ROOT}/admin/passes/${pass.id}`, {
      token: MANAGED_ADMIN_KEY,
    });
    expect(record.status).toBe(200);
    expect(record.json.marks.map((mark: { kind: string }) => mark.kind)).toEqual([
      'transaction_differs',
    ]);
  });

  it('answers an applied Android test purchase from the ledger, here and elsewhere', async () => {
    await start({ testPurchases: 'accept' });
    const x = await owner();
    const y = await owner();
    await buy(x, android(TOKEN), { environment: 'test' });
    const again = await activate(x, android(TOKEN));
    expect(again.status).toBe(200);
    expect(again.json.result).toBe('already-applied');
    const elsewhere = await activate(y, android(TOKEN));
    expectError(elsewhere, 409, 'pass_bound_elsewhere');
    expect(elsewhere.json.error.appliedElsewhere).toBe(true);
    expect(stub.calls).toHaveLength(1);
  });
});

describe('POST /passes/activate refuses', () => {
  it('an Android purchase applied to another contract, from the ledger', async () => {
    await start();
    const x = await owner();
    const y = await owner();
    await buy(x, android(TOKEN));
    const reply = await activate(y, android(TOKEN));
    expectError(reply, 409, 'pass_bound_elsewhere');
    expect(reply.json.error).toEqual({
      code: 'pass_bound_elsewhere',
      message: expect.any(String),
      appliedElsewhere: true,
    });
    expect(stub.calls).toHaveLength(1);
  });

  it('a binding of another contract, saying whether the purchase was applied there', async () => {
    await start();
    const x = await owner();
    const y = await owner();
    const xBinding = await bindingOf(x);
    await bindingOf(y);
    // Bought under x's binding, never applied: y learns only that it is not its purchase.
    answer({ binding: xBinding });
    const notApplied = await activate(y, android(TOKEN));
    expectError(notApplied, 409, 'pass_bound_elsewhere');
    expect(notApplied.json.error.appliedElsewhere).toBe(false);
    // Applied to x: an iOS proof is always verified first, then refused with the flag.
    const xPurchase = ios(OTID, TID, { binding: xBinding });
    await buy(x, xPurchase);
    const applied = await activate(y, xPurchase);
    expectError(applied, 409, 'pass_bound_elsewhere');
    expect(applied.json.error.appliedElsewhere).toBe(true);
    // Even under y's own binding, which the store would never answer for x's purchase, a
    // purchase applied to x extends nothing here.
    answer({ impossibleBinding: await bindingOf(y) });
    const mine = await activate(y, xPurchase);
    expectError(mine, 409, 'pass_bound_elsewhere');
    expect(mine.json.error.appliedElsewhere).toBe(true);
    expect(stub.calls).toHaveLength(4);
    expect((await passes(y)).json.passes).toEqual([]);
    expect((await ownerOf(y)).plan).toBe('trial');
  });

  it('a purchase without a binding value', async () => {
    await start();
    const who = await owner();
    await bindingOf(who);
    answer({ binding: null });
    expectError(await activate(who, android(TOKEN)), 409, 'pass_unbound');
    expect((await passes(who)).json.passes).toEqual([]);
  });

  it('a lower-case binding from the service, which it never sends, as unavailable', async () => {
    await start();
    const who = await owner();
    answer({ impossibleBinding: (await bindingOf(who)).toLowerCase() });
    expectError(await activate(who, android(TOKEN)), 503, 'pass_verification_unavailable');
    answer({ binding: await bindingOf(who) });
    expect((await activate(who, android(TOKEN))).json.result).toBe('applied');
  });

  it('a refunded purchase before any binding check, and keeps it refused without asking', async () => {
    await start();
    const who = await owner();
    await bindingOf(who);
    answer({ binding: null, state: 'refunded', orderId: ORDER });
    expectError(await activate(who, android(TOKEN)), 409, 'pass_revoked');
    expect(stub.calls).toHaveLength(1);
    expectError(await activate(who, android(TOKEN)), 409, 'pass_revoked');
    expectError(await activate(who, android(TOKEN, true)), 409, 'pass_revoked');
    expect(stub.calls).toHaveLength(1);
    expect((await passes(who)).json.passes).toEqual([]);
  });

  it('the same answer, one call each, for a forged payload naming a revoked or an unknown purchase', async () => {
    await start();
    const x = await owner();
    const y = await owner();
    const z = await owner();
    const xPurchase = ios(OTID, TID, { binding: await bindingOf(x) });
    await buy(x, xPurchase);
    // y sends x's purchase and the service reports the refund: it is revoked wherever it was.
    answer({ state: 'refunded' });
    expectError(await activate(y, xPurchase), 409, 'pass_revoked');
    expect((await passes(x)).json.passes[0].state).toBe('revoked');
    // A forged signature: the service cannot verify either payload.
    fixed({ status: 404, body: { error: 'purchase-not-found' } });
    const calls = stub.calls.length;
    const revoked = await activate(z, ios(OTID, TID));
    const unknown = await activate(z, ios('2000000000000099', TID));
    expect(stub.calls.length - calls).toBe(2);
    expectError(revoked, 400, 'purchase_invalid');
    expectError(unknown, 400, 'purchase_invalid');
    expect(revoked.json).toEqual(unknown.json);
  });

  it('this contract’s own refunded iOS purchase from the ledger, uncounted', async () => {
    await start();
    const who = await owner();
    const other = await owner();
    const binding = await bindingOf(who);
    await buy(who, ios(OTID, TID, { binding }));
    // The refund reaches the club through another contract's send: the service reports it.
    answer({ state: 'refunded' });
    expectError(await activate(other, ios(OTID, TID, { binding })), 409, 'pass_revoked');
    expect((await passes(who)).json.passes[0].state).toBe('revoked');
    expect(stub.calls).toHaveLength(2);
    // One attempt of this contract used this hour; the resends below use none of the five left.
    for (let i = 0; i < 4; i += 1) {
      expectError(
        await activate(who, ios(OTID, i % 2 === 0 ? TID : TID_2, { binding })),
        409,
        'pass_revoked',
      );
    }
    expect(stub.calls).toHaveLength(2);
    pending();
    for (let i = 0; i < 5; i += 1) expect((await activate(who, android(TOKEN_2))).status).toBe(202);
    expectError(await activate(who, android(TOKEN_2)), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(7);
  });

  it('this contract’s own refunded Android purchase from the ledger, uncounted', async () => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN));
    // The refund is found by the check before a consume, which always asks the service.
    answer({ binding: await bindingOf(who), state: 'refunded', orderId: ORDER });
    expectError(await activate(who, android(TOKEN, true)), 409, 'pass_revoked');
    expect((await passes(who)).json.passes[0].state).toBe('revoked');
    expect(stub.calls).toHaveLength(2);
    // Two attempts of this contract used this hour; the resends below use none of the four left.
    for (let i = 0; i < 6; i += 1) {
      expectError(await activate(who, android(TOKEN)), 409, 'pass_revoked');
    }
    expect(stub.calls).toHaveLength(2);
    pending();
    for (let i = 0; i < 4; i += 1) expect((await activate(who, android(TOKEN_2))).status).toBe(202);
    expectError(await activate(who, android(TOKEN_2)), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(6);
  });

  it('trusts the binding the service answers, not the one in the payload', async () => {
    await start();
    const x = await owner();
    const y = await owner();
    const xBinding = await bindingOf(x);
    // The app sent the binding in lower case: the service answers it upper-cased, as stored.
    stub.respond((call) => ok(call));
    expect(
      (await activate(x, ios(OTID, TID, { binding: xBinding.toLowerCase() }))).json.result,
    ).toBe('applied');
    // A payload naming x's binding while the service answers y's: the service decides.
    answer({ impossibleBinding: await bindingOf(y) });
    const reply = await activate(
      x,
      ios('2000000000000011', '2000000000000012', { binding: xBinding }),
    );
    expectError(reply, 409, 'pass_bound_elsewhere');
    expect(reply.json.error.appliedElsewhere).toBe(false);
    expect((await passes(x)).json.passes).toHaveLength(1);
  });

  it('an iOS proof from Xcode or local StoreKit testing, before anything is counted or asked', async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    const binding = await bindingOf(who);
    answer({ binding });
    for (const environment of ['Xcode', 'LocalTesting']) {
      expectError(
        await activate(who, ios(OTID, TID, { environment, binding })),
        400,
        'purchase_invalid',
      );
    }
    expect(stub.calls).toHaveLength(0);
    expect((await passes(who)).json.passes).toEqual([]);
    // The two refusals used none of this hour's six attempts.
    pending();
    for (let i = 0; i < 6; i += 1) expect((await activate(who, android(TOKEN))).status).toBe(202);
    expectError(await activate(who, android(TOKEN)), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(6);
  });

  it('a purchase the service does not know, as invalid, counting the attempt', async () => {
    await start();
    const who = await owner();
    // Nothing scripted: the fake answers as the service does for a purchase no store knows.
    const tokens = Array.from({ length: 5 }, (_, i) => `fake-purchase-token-01${i}`);
    for (const token of tokens) {
      expectError(await activate(who, android(token)), 400, 'purchase_invalid');
    }
    expectError(
      await activate(who, ios(OTID, TID, { binding: await bindingOf(who) })),
      400,
      'purchase_invalid',
    );
    expect(stub.calls).toHaveLength(6);
    expectError(await activate(who, android(TOKEN)), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(6);
  });

  it('test purchases unless the service accepts them, and writes nothing for a refused one', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    answer({ binding, environment: 'test' });
    expectError(await activate(who, android(TOKEN)), 400, 'purchase_invalid');
    expectError(await activate(who, android(TOKEN, true)), 400, 'purchase_invalid');
    expectError(
      await activate(who, ios(OTID, TID, { environment: 'Sandbox', binding })),
      400,
      'purchase_invalid',
    );
    // A refunded test purchase leaves no row: the next send asks the service again.
    answer({ binding, environment: 'test', state: 'refunded' });
    expectError(await activate(who, android(TOKEN_2)), 400, 'purchase_invalid');
    expectError(await activate(who, android(TOKEN_2, true)), 400, 'purchase_invalid');
    expect(stub.calls).toHaveLength(5);
    expect((await passes(who)).json.passes).toEqual([]);
    expect((await ownerOf(who)).plan).toBe('trial');
  });

  it('accepts test purchases with the setting accept', async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    await buy(who, ios(OTID, TID, { environment: 'Sandbox', binding: await bindingOf(who) }));
    expect((await passes(who)).json.passes[0]).toMatchObject({
      platform: 'ios',
      environment: 'test',
      state: 'applied',
    });
  });

  it('body shapes it cannot read, before anything is counted or asked', async () => {
    await start();
    const who = await owner();
    pending();
    const bad: unknown[] = [
      { platform: 'android' },
      { platform: 'android', purchaseToken: TOKEN, extra: 1 },
      { platform: 'android', purchaseToken: TOKEN, preconsume: false },
      { platform: 'android', purchaseToken: TOKEN, preconsume: 'true' },
      { platform: 'android', purchaseToken: 'two words' },
      {
        platform: 'ios',
        signedTransaction: appleProof({ otid: OTID, tid: TID }),
        preconsume: true,
      },
      { platform: 'ios', signedTransaction: 'not-a-jws' },
      { platform: 'web', purchaseToken: TOKEN },
      [],
    ];
    for (const body of bad) expectError(await activate(who, body), 400, 'invalid_request');
    // A readable shape whose payload is not a StoreKit transaction.
    const unreadable = {
      platform: 'ios',
      signedTransaction: `${Buffer.from('{}').toString('base64url')}.${Buffer.from(
        JSON.stringify({ originalTransactionId: 'x', transactionId: TID }),
      ).toString('base64url')}.sig`,
    };
    expectError(await activate(who, unreadable), 400, 'purchase_invalid');
    expect(stub.calls).toHaveLength(0);
    // None of them used an attempt: six still reach the service this hour.
    for (let i = 0; i < 6; i += 1) expect((await activate(who, android(TOKEN))).status).toBe(202);
    expectError(await activate(who, android(TOKEN)), 429, 'rate_limited');
    // Refused before its body is read: last, since workerd may then close the connection.
    const text = await server.api(`${ROOT}/passes/activate`, {
      token: who.token,
      raw: JSON.stringify(android(TOKEN)),
      headers: { 'Content-Type': 'text/plain' },
    });
    expectError(text, 400, 'invalid_request');
  });

  it('a body over 34,000 bytes, with 413 too_large and no call', async () => {
    await start();
    const who = await owner();
    expectError(await oversized(who), 413, 'too_large');
    // Last: workerd may have closed the connection the client would otherwise reuse.
    expect(stub.calls).toHaveLength(0);
  });

  it('a bad key, and a key replaced while the service answered, applying nothing', async () => {
    await start();
    const who = await owner();
    expectError(
      await activate({ id: who.id, token: 'not-a-key' }, android(TOKEN)),
      401,
      'unauthorized',
    );
    answer({ binding: await bindingOf(who) });
    stub.hold();
    const sending = activate(who, android(TOKEN));
    await stub.waitForCalls(1);
    const rotated = await server.api(`${ROOT}/admin/owners/${who.id}/rotate-token`, {
      method: 'POST',
      token: MANAGED_ADMIN_KEY,
    });
    expect(rotated.status).toBe(200);
    stub.release();
    expectError(await sending, 401, 'unauthorized');
    const fresh = { id: who.id, token: rotated.json.ownerToken as string };
    expect((await passes(fresh)).json.passes).toEqual([]);
    expect((await ownerOf(fresh)).plan).toBe('trial');
    // The purchase stays in the store; the next send with the new key applies it.
    expect((await activate(fresh, android(TOKEN))).json.result).toBe('applied');
  });
});

describe('POST /passes/activate before a consume (preconsume)', () => {
  it('asks the service for a purchase already on this contract, and counts it', async () => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN));
    for (let i = 0; i < 5; i += 1) {
      const reply = await activate(who, android(TOKEN, true));
      expect(reply.status).toBe(200);
      expect(reply.json.result).toBe('already-applied');
    }
    expect(stub.calls.map((call) => call.kind)).toEqual([
      'activate',
      'preconsume',
      'preconsume',
      'preconsume',
      'preconsume',
      'preconsume',
    ]);
    // The service is sent the proof alone.
    expect(stub.calls[1]).toEqual({
      v: 1,
      kind: 'preconsume',
      proof: { platform: 'android', purchaseToken: TOKEN },
    });
    expectError(await activate(who, android(TOKEN, true)), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(6);
  });

  it('applies a purchase the check finds first', async () => {
    await start();
    const who = await owner();
    answer({ binding: await bindingOf(who) });
    const reply = await activate(who, android(TOKEN, true));
    expect(reply.status).toBe(200);
    expect(reply.json.result).toBe('applied');
    expect(stub.calls[0]!.kind).toBe('preconsume');
  });

  it('E1: a refund of the first of two stacked passes subtracts its unexpired part', async () => {
    await start();
    at('2026-01-10T00:00:00.000Z');
    const who = await owner();
    await buy(who, android(TOKEN));
    at('2026-03-01T00:00:00.000Z');
    await buy(who, android(TOKEN_2));
    expect((await ownerOf(who)).validUntil).toBe('2028-01-10T00:00:00.000Z');
    at('2026-03-10T00:00:00.000Z');
    answer({ binding: await bindingOf(who), state: 'refunded' });
    expectError(await activate(who, android(TOKEN, true)), 409, 'pass_revoked');
    expect(await ownerOf(who)).toMatchObject({
      plan: 'basic',
      validUntil: '2027-03-10T00:00:00.000Z',
    });
    expect(
      (await passes(who)).json.passes.map((p: Record<string, string>) => [
        p.state,
        p.startsAt,
        p.endsAt,
      ]),
    ).toEqual([
      ['revoked', '2026-01-10T00:00:00.000Z', '2027-01-10T00:00:00.000Z'],
      ['applied', '2026-03-10T00:00:00.000Z', '2027-03-10T00:00:00.000Z'],
    ]);
    // Revoked in the ledger: refused again without asking. Both passes are past their first
    // re-check point, so the lookups those requests started may land meanwhile: count proofs.
    const calls = proofCalls(stub).length;
    expectError(await activate(who, android(TOKEN, true)), 409, 'pass_revoked');
    expect(proofCalls(stub)).toHaveLength(calls);
  });
});

describe('POST /passes/activate and the verification service', () => {
  const failures: Array<[string, StubAnswer, number, string, string | null]> = [
    [
      'another product',
      { status: 200, body: null },
      503,
      'pass_verification_unavailable',
      'pass verifier answered another product',
    ],
    [
      'purchase-invalid',
      { status: 400, body: { error: 'purchase-invalid' } },
      400,
      'purchase_invalid',
      null,
    ],
    [
      'purchase-not-found',
      { status: 404, body: { error: 'purchase-not-found' } },
      400,
      'purchase_invalid',
      null,
    ],
    [
      'budget',
      { status: 429, body: { error: 'budget' } },
      503,
      'pass_verification_unavailable',
      null,
    ],
    [
      'purchase-unavailable',
      { status: 503, body: { error: 'purchase-unavailable' } },
      503,
      'pass_verification_unavailable',
      null,
    ],
    ...(
      [
        ['disabled', 503],
        ['credential', 401],
        ['origin', 403],
        ['method', 405],
        ['query', 400],
        ['body', 400],
      ] as const
    ).map(([code, status]): [string, StubAnswer, number, string, string | null] => [
      code,
      { status, body: { error: code } },
      503,
      'pass_verification_unavailable',
      `pass verification refused: ${code}`,
    ]),
    ['nine keys', { status: 200, body: 'nine' }, 503, 'pass_verification_unavailable', null],
    ['eleven keys', { status: 200, body: 'eleven' }, 503, 'pass_verification_unavailable', null],
    ['a network failure', 'drop', 503, 'pass_verification_unavailable', null],
    [
      'an HTML page',
      { status: 200, body: '<html></html>' },
      503,
      'pass_verification_unavailable',
      null,
    ],
    ['a 500', { status: 500, body: 'oops' }, 503, 'pass_verification_unavailable', null],
    ['a redirect', { status: 302, body: '' }, 503, 'pass_verification_unavailable', null],
    [
      'a code with another status',
      { status: 400, body: { error: 'budget' } },
      503,
      'pass_verification_unavailable',
      null,
    ],
    [
      'an error with another key',
      { status: 404, body: { error: 'purchase-not-found', detail: 'x' } },
      503,
      'pass_verification_unavailable',
      null,
    ],
    [
      'an answer over 16 KiB',
      { status: 200, body: 'large' },
      503,
      'pass_verification_unavailable',
      null,
    ],
  ];

  for (const preconsume of [false, true]) {
    it(`maps every answer it cannot apply (${preconsume ? 'preconsume' : 'activate'})`, async () => {
      await start();
      const who = await owner();
      const binding = await bindingOf(who);
      const expected: string[] = [];
      for (const [name, scripted, status, code, log] of failures) {
        // A fresh hour for every answer, so the contract's six attempts never answer instead.
        server.clock.advance(3_600_000);
        stub.respond((call: StubCall): StubAnswer => {
          if (scripted === 'drop') return scripted;
          if (scripted.body === null)
            return ok(call, { binding, impossibleProductId: 'other_product' });
          if (scripted.body === 'nine') {
            const body = ok(call, { binding }).body as Record<string, unknown>;
            delete body.acknowledged;
            return { status: 200, body };
          }
          if (scripted.body === 'eleven') {
            return { status: 200, body: { ...(ok(call, { binding }).body as object), pad: 'x' } };
          }
          if (scripted.body === 'large') {
            // The ten keys and nothing else, past 16 KiB only by the whitespace JSON allows, so
            // the size limit alone can refuse it.
            const text = JSON.stringify(ok(call, { binding }).body);
            return { status: 200, json: `{${' '.repeat(17_000)}${text.slice(1)}` };
          }
          return scripted;
        });
        const before = stub.calls.length;
        const reply = await activate(who, android(TOKEN, preconsume));
        expect({ name, status: reply.status, code: reply.json?.error?.code }).toEqual({
          name,
          status,
          code,
        });
        expect(stub.calls.length - before).toBe(1);
        if (log !== null) expected.push(log);
        // On Node each answer's line is printed before the reply; workerd's reach this process
        // later, through its output, so there they are compared once, at the end.
        if (onNode) {
          const printed = errors.mock.calls.map((args: unknown[]) => String(args[0]));
          expect({ name, printed }).toEqual({ name, printed: log === null ? [] : [log] });
          errors.mockClear();
        }
      }
      if (!onNode) {
        const printed = async (): Promise<string[]> => {
          const until = Date.now() + 5_000;
          for (;;) {
            const lines = errors.mock.calls
              .map((args: unknown[]) => args.map(String).join(' '))
              .filter((line: string) => line.includes('pass veri'));
            if (lines.length >= expected.length || Date.now() > until) return lines;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        };
        const lines = await printed();
        expect(lines.map((line) => expected.find((text) => line.includes(text)) ?? line)).toEqual(
          expected,
        );
      }
      expect((await passes(who)).json.passes).toEqual([]);
      expect((await ownerOf(who)).plan).toBe('trial');
      // Above the five seconds the log lines may take to arrive from workerd.
    }, 30_000);
  }

  it('keeps nothing for a pending purchase that carries this contract’s binding', async () => {
    await start();
    const who = await owner();
    // The binding is stored first, so only the pending state can keep the purchase out.
    const binding = await bindingOf(who);
    answer({ binding, state: 'pending' });
    const reply = await activate(who, android(TOKEN));
    expect(reply.status).toBe(202);
    expect(reply.json).toEqual({ v: 1, result: 'pending' });
    expect((await passes(who)).json.passes).toEqual([]);
    expect(await ownerOf(who)).toMatchObject({ plan: 'trial', validUntil: null });
    // Paid later: the next send reaches the service again and applies it.
    answer({ binding });
    expect((await activate(who, android(TOKEN))).json.result).toBe('applied');
    expect(stub.calls).toHaveLength(2);
  });

  it('applies a purchase the store gives no completion time', async () => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN), { purchasedAt: null });
    const [pass] = (await passes(who)).json.passes;
    expect(pass).toMatchObject({ state: 'applied', purchasedAt: null });
    const record = await server.api(`${ROOT}/admin/passes/${pass.id}`, {
      token: MANAGED_ADMIN_KEY,
    });
    expect(record.status).toBe(200);
    expect(record.json.pass).toMatchObject({ purchasedAt: null, startsAt: pass.startsAt });
  });

  it('answers pending with 202, keeps nothing, and counts every pending send', async () => {
    await start();
    pending();
    for (const preconsume of [false, true]) {
      // Each series on its own unpaid contract and its own address: only the hour can answer.
      const who = await owner();
      const address = freshAddress();
      const before = stub.calls.length;
      for (let i = 0; i < 6; i += 1) {
        const reply = await activate(who, android(TOKEN, preconsume), address);
        expect(reply.status).toBe(202);
        expect(reply.json).toEqual({ v: 1, result: 'pending' });
      }
      expectError(await activate(who, android(TOKEN, preconsume), address), 429, 'rate_limited');
      expect(stub.calls.length - before).toBe(6);
      expect((await passes(who)).json.passes).toEqual([]);
    }
  });
});

describe('POST /passes/activate limits', () => {
  it('allows six verification attempts a clock hour per contract', async () => {
    await start();
    const who = await owner();
    fixed({ status: 404, body: { error: 'purchase-not-found' } });
    for (let i = 0; i < 6; i += 1) expect((await activate(who, android(TOKEN))).status).toBe(400);
    expectError(await activate(who, android(TOKEN)), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(6);
    server.clock.advance(3_600_000);
    expect((await activate(who, android(TOKEN))).status).toBe(400);
  });

  // A request is charged to the hour it arrived in, though its block runs only once its body
  // is in. On Workers the arrival clock travels in the request's own header, so the hold can
  // be made over HTTP; Node reads its clock when the request begins, which a test outside the
  // process cannot pin, so the store test holds it there in-process instead.
  it.skipIf(onNode)(
    'refuses a request from the hour its contract used up, held while the next hour counted',
    async () => {
      await start();
      const x = await owner();
      const y = await owner();
      pending();
      for (let minute = 50; minute < 56; minute += 1) {
        at(`2026-09-09T10:${minute}:00.000Z`);
        expect((await activate(x, android(TOKEN))).status).toBe(202);
      }
      const text = JSON.stringify(android(TOKEN_2));
      const half = text.length >> 1;
      let release = (): void => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const encoder = new TextEncoder();
      const held = fetch(`${server.url}${ROOT}/passes/activate`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${x.token}`,
          'Content-Type': 'application/json',
          'X-Forwarded-For': freshAddress(),
          'X-Club-Test-Now': '2026-09-09T10:59:59.000Z',
        },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(text.slice(0, half)));
          },
          async pull(controller) {
            await released;
            controller.enqueue(encoder.encode(text.slice(half)));
            controller.close();
          },
        }),
        // Node's fetch requires this for a streaming request body.
        duplex: 'half',
      } as RequestInit);
      at('2026-09-09T11:00:01.000Z');
      expect((await activate(y, android(TOKEN_3))).status).toBe(202);
      const calls = stub.calls.length;
      release();
      const reply = await held;
      expect(reply.status).toBe(429);
      expect(((await reply.json()) as { error: { code: string } }).error.code).toBe('rate_limited');
      expect(stub.calls).toHaveLength(calls);
    },
  );

  // The arrival clock is pinned per request on both runtimes, so no upload has to be held: a
  // request that names an hour two before the newest count is the one a long upload produces.
  it('refuses a request from two hours before the newest count without asking the service', async () => {
    await start();
    const x = await owner();
    const y = await owner();
    pending();
    at('2026-09-09T12:00:01.000Z');
    expect((await activate(y, android(TOKEN_2))).status).toBe(202);
    const calls = stub.calls.length;
    at('2026-09-09T10:59:59.000Z');
    expectError(await activate(x, android(TOKEN)), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(calls);
  });

  it('hands back no unit for a purchase the service calls invalid', async () => {
    // At 10 %: activate cap 45, of which contracts without a paid pass may use 30.
    await start({ capPercent: 10 });
    fixed({ status: 400, body: { error: 'purchase-invalid' } });
    at('2026-09-09T10:00:00.000Z');
    const a = await owner();
    for (let hour = 0; hour < 4; hour += 1) {
      for (let i = 0; i < 6; i += 1)
        expectError(await activate(a, android(TOKEN)), 400, 'purchase_invalid');
      server.clock.advance(3_600_000);
    }
    const b = await owner();
    for (let i = 0; i < 6; i += 1)
      expectError(await activate(b, android(TOKEN)), 400, 'purchase_invalid');
    const calls = stub.calls.length;
    expect(calls).toBe(30);
    // a's 24 of the day, and the unpaid share of 30, are both used up.
    expectError(await activate(a, android(TOKEN)), 429, 'rate_limited');
    expectError(
      await activate(await owner(), android(TOKEN)),
      503,
      'pass_verification_unavailable',
    );
    expect(stub.calls).toHaveLength(calls);
  });

  it('hands back no hourly unit of the contract for a purchase the service calls invalid', async () => {
    await start();
    const who = await owner();
    fixed({ status: 400, body: { error: 'purchase-invalid' } });
    for (let i = 0; i < 6; i += 1)
      expectError(await activate(who, android(TOKEN)), 400, 'purchase_invalid');
    expectError(await activate(who, android(TOKEN)), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(6);
  });

  it('allows 24 a UTC day per contract, paid or not, until 00:00 UTC', async () => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN));
    at('2026-09-10T10:00:00.000Z');
    pending();
    for (let hour = 0; hour < 4; hour += 1) {
      for (let i = 0; i < 6; i += 1)
        expect((await activate(who, android(TOKEN_2))).status).toBe(202);
      server.clock.advance(3_600_000);
    }
    const calls = stub.calls.length;
    expectError(await activate(who, android(TOKEN_2)), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(calls);
    at('2026-09-11T00:00:00.000Z');
    expect((await activate(who, android(TOKEN_2))).status).toBe(202);
    expect(stub.calls).toHaveLength(calls + 1);
  });

  it('answers 503 at the club day cap without asking the service', async () => {
    // At 10 %, 45 activate attempts a day; two paying contracts reach it in four hours.
    await start({ capPercent: 10 });
    // Applied the day before: the contract's 24 a day count the check before a consume too.
    at('2026-09-08T09:00:00.000Z');
    const p = await owner();
    const q = await owner();
    for (const who of [p, q]) {
      answer({ binding: await bindingOf(who) });
      expect((await activate(who, android(who === p ? TOKEN : TOKEN_2, true))).json.result).toBe(
        'applied',
      );
    }
    at('2026-09-09T09:00:00.000Z');
    pending();
    let sent = 0;
    while (sent < 45) {
      for (const who of [p, q]) {
        for (let i = 0; i < 6 && sent < 45; i += 1, sent += 1) {
          expect((await activate(who, android(TOKEN_3))).status).toBe(202);
        }
      }
      server.clock.advance(3_600_000);
    }
    server.clock.advance(-3_600_000);
    const calls = stub.calls.length;
    expectError(await activate(q, android(TOKEN_3)), 503, 'pass_verification_unavailable');
    expect(stub.calls).toHaveLength(calls);
  });

  it('answers 503 from the club day cap itself, never handing a unit back', async () => {
    // At 10 %, 45 activate attempts a day. Paying contracts only, so the unpaid share never
    // answers, and each has hours and days of its own left when the cap is reached.
    await start({ capPercent: 10 });
    at('2026-09-08T09:00:00.000Z');
    const p = await owner();
    const q = await owner();
    await buy(p, android(TOKEN));
    await buy(q, android(TOKEN_2));
    at('2026-09-09T09:00:00.000Z');
    fixed({ status: 400, body: { error: 'purchase-invalid' } });
    let sent = 0;
    // Three hours of six each, then p's six and q's first three: 45.
    for (let hour = 0; hour < 4; hour += 1) {
      for (const who of [p, q]) {
        for (let i = 0; i < 6 && sent < 45; i += 1, sent += 1)
          expectError(await activate(who, android(TOKEN_3)), 400, 'purchase_invalid');
      }
      if (hour < 3) server.clock.advance(3_600_000);
    }
    expect(stub.calls).toHaveLength(2 + 45);
    // q has used 3 of this hour and 21 of its day; only the club's day can answer.
    expectError(await activate(q, android(TOKEN_3)), 503, 'pass_verification_unavailable');
    server.clock.advance(1_800_000);
    expectError(await activate(q, android(TOKEN_3)), 503, 'pass_verification_unavailable');
    expect(stub.calls).toHaveLength(2 + 45);
    // The next UTC day it reaches the service again.
    at('2026-09-10T00:00:00.000Z');
    expectError(await activate(q, android(TOKEN_3)), 400, 'purchase_invalid');
    expect(stub.calls).toHaveLength(2 + 46);
  });

  it('keeps part of the day cap for paying contracts', async () => {
    // At 10 %: activate cap 45, of which contracts without a paid pass may use 30.
    await start({ capPercent: 10 });
    const paid = await owner();
    answer({ binding: await bindingOf(paid) });
    expect((await activate(paid, android(TOKEN, true))).json.result).toBe('applied');
    pending();
    const shared = ['192.0.2.1', '192.0.2.1', '192.0.2.2', '192.0.2.2', '192.0.2.3'];
    for (const address of shared) {
      const trial = await owner();
      for (let i = 0; i < 6; i += 1)
        expect((await activate(trial, android(TOKEN_2), address)).status).toBe(202);
    }
    const calls = stub.calls.length;
    expectError(
      await activate(await owner(), android(TOKEN_2)),
      503,
      'pass_verification_unavailable',
    );
    expect(stub.calls).toHaveLength(calls);
    expect((await activate(paid, android(TOKEN_2))).status).toBe(202);
    expect(stub.calls).toHaveLength(calls + 1);
  });

  it('limits unpaid contracts to 12 attempts an hour per address, refusing without counting', async () => {
    await start();
    const paid = await owner();
    await buy(paid, android(TOKEN));
    pending();
    const shared = '192.0.2.10';
    const [a, b, c] = [await owner(), await owner(), await owner()];
    for (const who of [a, b, c]) {
      for (let i = 0; i < 4; i += 1)
        expect((await activate(who!, android(TOKEN_2), shared)).status).toBe(202);
    }
    const calls = stub.calls.length;
    expectError(await activate(c!, android(TOKEN_2), shared), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(calls);
    // The refused attempt used none of c's six: two more from elsewhere, then the hour.
    for (let i = 0; i < 2; i += 1) expect((await activate(c!, android(TOKEN_2))).status).toBe(202);
    expectError(await activate(c!, android(TOKEN_2)), 429, 'rate_limited');
    // A paying contract is not limited by the address.
    expect((await activate(paid, android(TOKEN_2), shared)).status).toBe(202);
  });

  it('treats a contract whose only pass is a test purchase as unpaid', async () => {
    // At 10 %: preconsume cap 22, of which unpaid contracts may use 7.
    await start({ capPercent: 10, testPurchases: 'accept' });
    const paid = await owner();
    await buy(paid, android(TOKEN));
    const tested = await owner();
    answer({ binding: await bindingOf(tested), environment: 'test' });
    expect((await activate(tested, android(TOKEN_2, true))).json.result).toBe('applied');
    pending();
    for (let i = 0; i < 5; i += 1)
      expect((await activate(tested, android(TOKEN_3, true))).status).toBe(202);
    expect((await activate(await owner(), android(TOKEN_3, true))).status).toBe(202);
    server.clock.advance(3_600_000);
    const calls = stub.calls.length;
    expectError(
      await activate(tested, android(TOKEN_3, true)),
      503,
      'pass_verification_unavailable',
    );
    expect(stub.calls).toHaveLength(calls);
    expect((await activate(paid, android(TOKEN_3, true))).status).toBe(202);
    // And the address limiter applies to it.
    const shared = '192.0.2.20';
    for (const who of [await owner(), await owner()]) {
      for (let i = 0; i < 6; i += 1)
        expect((await activate(who, android(TOKEN_3), shared)).status).toBe(202);
    }
    expectError(await activate(tested, android(TOKEN_3), shared), 429, 'rate_limited');
    expect((await activate(paid, android(TOKEN_3), shared)).status).toBe(202);
  });

  it('answers the tables before the address limiter, which a refused attempt never uses', async () => {
    await start({ capPercent: 10 });
    pending();
    const exhausted = '192.0.2.30';
    const owners: Owner[] = [];
    for (const address of [exhausted, exhausted, '192.0.2.31', '192.0.2.31', '192.0.2.32']) {
      const who = await owner();
      owners.push(who);
      for (let i = 0; i < 6; i += 1)
        expect((await activate(who, android(TOKEN), address)).status).toBe(202);
    }
    const calls = stub.calls.length;
    // The unpaid share (30) and the address (12) are both used: the share answers.
    expectError(
      await activate(await owner(), android(TOKEN), exhausted),
      503,
      'pass_verification_unavailable',
    );
    // Over its hour from that address: 429 either way.
    expectError(await activate(owners[0]!, android(TOKEN), exhausted), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(calls);
  });

  it('keeps an address unit an over-share attempt did not use, across midnight', async () => {
    await start({ capPercent: 10 });
    pending();
    at('2026-09-09T22:00:00.000Z');
    const fill: Array<[string, number]> = [
      ['192.0.2.41', 6],
      ['192.0.2.41', 6],
      ['192.0.2.42', 6],
      ['192.0.2.42', 1],
    ];
    for (const [address, count] of fill) {
      const who = await owner();
      for (let i = 0; i < count; i += 1)
        expect((await activate(who, android(TOKEN), address)).status).toBe(202);
    }
    // Eleven units of one address, all within (23:10, 23:30], the last of the unpaid 30.
    const address = '192.0.2.40';
    at('2026-09-09T23:11:00.000Z');
    for (const count of [6, 5]) {
      const who = await owner();
      for (let i = 0; i < count; i += 1) {
        expect((await activate(who, android(TOKEN), address)).status).toBe(202);
        server.clock.advance(60_000);
      }
    }
    at('2026-09-09T23:30:00.000Z');
    const calls = stub.calls.length;
    expectError(
      await activate(await owner(), android(TOKEN), address),
      503,
      'pass_verification_unavailable',
    );
    expect(stub.calls).toHaveLength(calls);
    // A new UTC day: the share is back, and the address still has its twelfth unit.
    at('2026-09-10T00:10:00.000Z');
    expect((await activate(await owner(), android(TOKEN), address)).status).toBe(202);
    expectError(await activate(await owner(), android(TOKEN), address), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(calls + 1);
  });

  it('counts the check before a consume in the 24 a day, and never a refused attempt', async () => {
    await start();
    // Applied the day before: a paying contract, so only its own hour and day can answer.
    const who = await owner();
    await buy(who, android(TOKEN));
    at('2026-09-10T10:00:00.000Z');
    pending();
    for (let hour = 0; hour < 4; hour += 1) {
      // Two hours of checks before a consume, then two of activations.
      const body = hour < 2 ? android(TOKEN_2, true) : android(TOKEN_2);
      for (let i = 0; i < 6; i += 1) expect((await activate(who, body)).status).toBe(202);
      // Refused by the hour: these spend nothing of the day.
      if (hour === 0) {
        for (let i = 0; i < 6; i += 1) expectError(await activate(who, body), 429, 'rate_limited');
      }
      server.clock.advance(3_600_000);
    }
    expect(stub.calls).toHaveLength(1 + 24);
    expectError(await activate(who, android(TOKEN_2)), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(1 + 24);
  }, 30_000);

  it('counts the addresses of one IPv6 /64 as one address for unpaid contracts', async () => {
    await start();
    pending();
    const [a, b, c] = [await owner(), await owner(), await owner()];
    for (let i = 1; i <= 12; i += 1) {
      const address = `2001:db8:1:2::${i.toString(16)}`;
      expect((await activate(i <= 6 ? a! : b!, android(TOKEN), address)).status).toBe(202);
    }
    expectError(await activate(c!, android(TOKEN), '2001:db8:1:2::ff'), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(12);
    // The neighbouring /64 is another subscriber.
    expect((await activate(c!, android(TOKEN), '2001:db8:1:3::1')).status).toBe(202);
    expect(stub.calls).toHaveLength(13);
  });

  it('counts a contract whose only production pass was refunded as unpaid again', async () => {
    await start();
    const who = await owner();
    await buy(who, android(TOKEN));
    answer({ binding: await bindingOf(who), state: 'refunded' });
    expectError(await activate(who, android(TOKEN, true)), 409, 'pass_revoked');
    pending();
    const shared = '192.0.2.50';
    for (const other of [await owner(), await owner()]) {
      for (let i = 0; i < 6; i += 1)
        expect((await activate(other, android(TOKEN_2), shared)).status).toBe(202);
    }
    const calls = stub.calls.length;
    // The address limiter applies to it again, as to any unpaid contract.
    expectError(await activate(who, android(TOKEN_2), shared), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(calls);
  });

  it('keeps the two club day caps apart, and counts unpaid attempts in the club day', async () => {
    // At 3 %: activate cap 13, of which unpaid contracts may use 9; preconsume cap 6.
    await start({ capPercent: 3 });
    const [p1, p2, p3] = [await owner(), await owner(), await owner()];
    // Paying contracts, applied the day before.
    for (const [who, token] of [
      [p1!, TOKEN],
      [p2!, TOKEN_2],
      [p3!, TOKEN_3],
    ] as const) {
      await buy(who, android(token));
    }
    at('2026-09-10T10:00:00.000Z');
    pending();
    const fresh = 'fake-purchase-token-0100';
    // Nine unpaid attempts: the unpaid share, and nine of the club's thirteen.
    for (const [count, who] of [
      [6, await owner()],
      [3, await owner()],
    ] as const) {
      for (let i = 0; i < count; i += 1)
        expect((await activate(who, android(fresh))).status).toBe(202);
    }
    for (let i = 0; i < 4; i += 1) expect((await activate(p1!, android(fresh))).status).toBe(202);
    const calls = stub.calls.length;
    expectError(await activate(p1!, android(fresh)), 503, 'pass_verification_unavailable');
    // Refused by the club's cap: these spend none of p2's hour.
    for (let i = 0; i < 6; i += 1)
      expectError(await activate(p2!, android(fresh)), 503, 'pass_verification_unavailable');
    expect(stub.calls).toHaveLength(calls);
    // The checks before a consume have a cap of their own, still unused.
    for (let i = 0; i < 6; i += 1)
      expect((await activate(p2!, android(fresh, true))).status).toBe(202);
    expect(stub.calls).toHaveLength(calls + 6);
    // Which is enforced too.
    expectError(await activate(p3!, android(fresh, true)), 503, 'pass_verification_unavailable');
    expect(stub.calls).toHaveLength(calls + 6);
  }, 30_000);
});
