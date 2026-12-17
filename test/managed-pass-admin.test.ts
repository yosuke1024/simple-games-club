/**
 * The operator's pass routes (managed-clubs.md「パスの API」) and the `passes` statistics, on Node
 * and on workerd alike, against a fake verification service. Every token, transaction id and
 * order id here is fabricated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_ADMIN_KEY,
  startServer,
  type PassOptions,
  type Reply,
  type TestServer,
} from './helpers.js';
import { appleProof, ok, startPassStub, type AnswerFields, type PassStub } from './passStub.js';

const ROOT = '/api/v1/managed';
const PRODUCT = 'club_pass_12m';
const TOKEN = 'fake-purchase-token-0001';
const TOKEN_2 = 'fake-purchase-token-0002';
const TOKEN_3 = 'fake-purchase-token-0003';
const TOKEN_4 = 'fake-purchase-token-0004';
const OTID = '2000000000000001';
const TID = '2000000000000002';
const TID_2 = '2000000000000003';
const OTID_2 = '2000000000000004';
const TID_3 = '2000000000000005';
const ORDER = 'GPA.0000-0000-0000-00001';
const ORDER_2 = 'GPA.0000-0000-0000-00002';
const UNKNOWN_ID = '0123456789abcdef0123456789abcdef';
const PASS_KEYS = [
  'id',
  'ownerId',
  'platform',
  'environment',
  'productId',
  'state',
  'purchasedAt',
  'appliedAt',
  'startsAt',
  'endsAt',
  'acknowledged',
  'verifiedAt',
  'nextCheck',
  'checkFailures',
];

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
async function owner(): Promise<Owner> {
  references += 1;
  const reply = await server.api(`${ROOT}/admin/owners`, {
    token: MANAGED_ADMIN_KEY,
    body: { reference: `admin_pass_owner_${references}`, plan: 'trial', validUntil: null },
  });
  expect(reply.status).toBe(201);
  return { id: reply.json.owner.id, token: reply.json.ownerToken };
}

let addresses = 0;
const activate = (who: Owner, body: unknown): Promise<Reply> => {
  addresses += 1;
  return server.api(`${ROOT}/passes/activate`, {
    token: who.token,
    body,
    headers: {
      'X-Forwarded-For': `198.51.${Math.floor(addresses / 250)}.${(addresses % 250) + 1}`,
    },
  });
};

const android = (token: string, preconsume = false) =>
  preconsume
    ? { platform: 'android', purchaseToken: token, preconsume: true }
    : { platform: 'android', purchaseToken: token };
/** `binding` is the appAccountToken the app handed the store; the service answers it back. */
const ios = (
  otid: string,
  tid: string,
  binding: string,
  environment: 'Production' | 'Sandbox' = 'Production',
) => ({
  platform: 'ios',
  signedTransaction: appleProof({ otid, tid, environment, appAccountToken: binding }),
});

async function bindingOf(who: Owner): Promise<string> {
  const reply = await server.api(`${ROOT}/passes`, { token: who.token });
  expect(reply.status).toBe(200);
  return reply.json.binding as string;
}

async function send(who: Owner, body: unknown, fields: AnswerFields = {}): Promise<Reply> {
  const binding = await bindingOf(who);
  stub.respond((call) => ok(call, { binding, ...fields }));
  return activate(who, body);
}

async function buy(who: Owner, body: unknown, fields: AnswerFields = {}): Promise<string> {
  const reply = await send(who, body, fields);
  expect(reply.status).toBe(200);
  expect(reply.json.result).toBe('applied');
  const rows = (await server.api(`${ROOT}/passes`, { token: who.token })).json.passes as Array<{
    id: string;
    appliedAt: string;
  }>;
  return rows.at(-1)!.id;
}

const admin = (path: string, init: { method?: string; body?: unknown; token?: string } = {}) =>
  server.api(`${ROOT}${path}`, { token: MANAGED_ADMIN_KEY, ...init });
const lookupAs = (token: string | undefined, body: unknown) =>
  server.api(`${ROOT}/admin/passes/lookup`, { token, body });
const lookup = (body: unknown) => lookupAs(MANAGED_ADMIN_KEY, body);

function expectError(reply: Reply, status: number, code: string): void {
  expect(reply.status).toBe(status);
  expect(reply.json.error.code).toBe(code);
}

const ids = (reply: Reply): string[] =>
  (reply.json.passes as Array<{ id: string }>).map((p) => p.id);

describe('the operator pass routes', () => {
  it('need the operator key before anything else is looked at', async () => {
    for (const configured of [true, false]) {
      await start(configured ? {} : null);
      const who = await owner();
      for (const token of [undefined, 'wrong-operator-key-0123456789abcdef0123', who.token]) {
        const replies = [
          await server.api(`${ROOT}/admin/passes/${UNKNOWN_ID}`, { token }),
          await server.api(`${ROOT}/admin/passes?filter=test`, { token }),
          await server.api(`${ROOT}/admin/passes?filter=nope&after=x`, { token }),
          await server.api(`${ROOT}/admin/passes`, { token }),
          await lookupAs(token, { platform: 'android', orderId: ORDER }),
          await lookupAs(token, { nothing: true }),
          await server.api(`${ROOT}/admin/passes/lookup`, {
            token,
            raw: 'not json',
            headers: { 'Content-Type': 'text/plain' },
          }),
        ];
        for (const reply of replies) expectError(reply, 401, 'unauthorized');
      }
      await server.close();
      server = undefined as unknown as TestServer;
    }
    expect(stub.calls).toHaveLength(0);
  });

  it('answers a pass by id with its marks, never its reference or order key', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    const id = await buy(who, ios(OTID, TID, binding));
    // The same purchase with another transaction, twice an hour apart: one mark, from the first.
    for (let i = 0; i < 2; i += 1) {
      expect((await activate(who, ios(OTID, TID_2, binding))).json.result).toBe('already-applied');
      server.clock.advance(60 * 60 * 1000);
    }
    const reply = await admin(`/admin/passes/${id}`);
    expect(reply.status).toBe(200);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(Object.keys(reply.json)).toEqual(['pass', 'marks']);
    expect(Object.keys(reply.json.pass)).toEqual(PASS_KEYS);
    expect(reply.json).toEqual({
      pass: {
        id,
        ownerId: who.id,
        platform: 'ios',
        environment: 'production',
        productId: PRODUCT,
        state: 'applied',
        purchasedAt: '2026-09-09T08:00:00.000Z',
        appliedAt: '2026-09-09T09:00:00.000Z',
        startsAt: '2026-09-09T09:00:00.000Z',
        endsAt: '2027-09-09T09:00:00.000Z',
        // The service always answers iOS acknowledged; its first look is three days on, no later.
        acknowledged: true,
        verifiedAt: '2026-09-09T09:00:00.000Z',
        nextCheck: '2026-09-12T09:00:00.000Z',
        checkFailures: 0,
      },
      marks: [{ kind: 'transaction_differs', createdAt: '2026-09-09T09:00:00.000Z' }],
    });
    for (const secret of [OTID, TID, TID_2]) expect(reply.text).not.toContain(secret);

    const androidId = await buy(who, android(TOKEN), { orderId: ORDER, acknowledged: true });
    const second = await admin(`/admin/passes/${androidId}`);
    expect(second.json).toEqual({
      pass: {
        id: androidId,
        ownerId: who.id,
        platform: 'android',
        environment: 'production',
        productId: PRODUCT,
        state: 'applied',
        purchasedAt: '2026-09-09T08:00:00.000Z',
        appliedAt: '2026-09-09T11:00:00.000Z',
        startsAt: '2027-09-09T09:00:00.000Z',
        endsAt: '2028-09-09T09:00:00.000Z',
        acknowledged: true,
        verifiedAt: '2026-09-09T11:00:00.000Z',
        nextCheck: '2026-09-12T11:00:00.000Z',
        checkFailures: 0,
      },
      marks: [],
    });
    expect(second.text).not.toContain(TOKEN);
    expect(second.text).not.toContain(ORDER);

    expectError(await admin(`/admin/passes/${UNKNOWN_ID}`), 404, 'not_found');
  });

  it('lists test and marked passes by id, fifty to a page, with a cursor', async () => {
    await start({ testPurchases: 'accept' });
    const testIds: string[] = [];
    // Six an hour per contract: nine contracts hold the fifty-one test purchases.
    for (let n = 0; n < 51; n += 6) {
      const who = await owner();
      for (let i = n; i < Math.min(n + 6, 51); i += 1) {
        testIds.push(
          await buy(who, android(`fake-purchase-token-1${String(i).padStart(3, '0')}`), {
            environment: 'test',
          }),
        );
      }
    }
    testIds.sort();
    // A production purchase is not a test pass; marked once another transaction is sent.
    const who = await owner();
    const binding = await bindingOf(who);
    const production = await buy(who, ios(OTID, TID, binding));
    expect((await activate(who, ios(OTID, TID_2, binding))).json.result).toBe('already-applied');

    const first = await admin('/admin/passes?filter=test');
    expect(first.status).toBe(200);
    expect(Object.keys(first.json)).toEqual(['passes', 'nextCursor']);
    expect(ids(first)).toEqual(testIds.slice(0, 50));
    expect(first.json.nextCursor).toBe(testIds[49]);
    for (const pass of first.json.passes) expect(Object.keys(pass)).toEqual(PASS_KEYS);
    const second = await admin(`/admin/passes?filter=test&after=${first.json.nextCursor}`);
    expect(ids(second)).toEqual(testIds.slice(50));
    expect(second.json.nextCursor).toBeNull();
    const middle = await admin(`/admin/passes?filter=test&after=${testIds[47]}`);
    expect(ids(middle)).toEqual(testIds.slice(48));
    expect(middle.json.nextCursor).toBeNull();

    // A second mark on the same pass: a refund found after a forced lowering goes to review.
    const lowered = await admin(`/admin/owners/${who.id}`, {
      method: 'PATCH',
      body: { plan: 'basic', validUntil: '2027-01-01T00:00:00.000Z', force: true },
    });
    expect(lowered.status).toBe(200);
    stub.respond((call) => ok(call, { state: 'refunded' }));
    expectError(await activate(await owner(), ios(OTID, TID, binding)), 409, 'pass_revoked');
    expect(
      (await admin(`/admin/passes/${production}`)).json.marks.map((m: { kind: string }) => m.kind),
    ).toEqual(['transaction_differs', 'refund_review']);

    const marked = await admin('/admin/passes?filter=marked');
    // Once, however many marks it carries.
    expect(ids(marked)).toEqual([production]);
    expect(marked.json.nextCursor).toBeNull();
    expect((await admin(`/admin/passes?filter=marked&after=${production}`)).json).toEqual({
      passes: [],
      nextCursor: null,
    });

    for (const query of [
      '',
      '?after=' + testIds[0],
      '?filter=',
      '?filter=all',
      '?filter=Test',
      '?filter=test&after=',
      '?filter=test&after=xyz',
      `?filter=test&after=${testIds[0]!.toUpperCase()}`,
      `?filter=test&after=${testIds[0]!.slice(1)}`,
      `?filter=marked&after=${testIds[0]}0`,
    ]) {
      expectError(await admin(`/admin/passes${query}`), 400, 'invalid_request');
    }
  });

  it('looks a purchase up by order id, token or original transaction id', async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    const binding = await bindingOf(who);
    const onAndroid = await buy(who, android(TOKEN), { orderId: ORDER });
    const onIos = await buy(who, ios(OTID, TID, binding));
    const tested = await buy(who, android(TOKEN_2), { environment: 'test', orderId: ORDER_2 });
    const testedOnIos = await buy(who, ios(OTID_2, TID_3, binding, 'Sandbox'), {
      environment: 'test',
    });

    const byOrder = await lookup({ platform: 'android', orderId: ORDER });
    expect(byOrder.status).toBe(200);
    expect(Object.keys(byOrder.json)).toEqual(['passes']);
    expect(ids(byOrder)).toEqual([onAndroid]);
    expect(Object.keys(byOrder.json.passes[0])).toEqual(PASS_KEYS);
    expect(byOrder.json.passes[0]).toMatchObject({ ownerId: who.id, state: 'applied' });
    expect(ids(await lookup({ platform: 'android', purchaseToken: TOKEN }))).toEqual([onAndroid]);
    expect(ids(await lookup({ platform: 'ios', originalTransactionId: OTID }))).toEqual([onIos]);
    // A test purchase is found the same ways.
    expect(ids(await lookup({ platform: 'android', purchaseToken: TOKEN_2 }))).toEqual([tested]);
    expect(ids(await lookup({ platform: 'android', orderId: ORDER_2 }))).toEqual([tested]);
    expect(ids(await lookup({ platform: 'ios', originalTransactionId: OTID_2 }))).toEqual([
      testedOnIos,
    ]);
    // Nothing matches: an empty list, not an error.
    for (const body of [
      { platform: 'android', orderId: 'GPA.0000-0000-0000-00099' },
      { platform: 'android', purchaseToken: TOKEN_3 },
      { platform: 'ios', originalTransactionId: '2000000000000099' },
      // An iOS transaction id is not the original one; a token is not an order id.
      { platform: 'ios', originalTransactionId: TID },
      { platform: 'android', orderId: TOKEN },
    ]) {
      const reply = await lookup(body);
      expect(reply.status).toBe(200);
      expect(reply.json).toEqual({ passes: [] });
    }
    // Neither the answers nor any log line repeat what was sent.
    const replies = [
      await lookup({ platform: 'android', orderId: ORDER }),
      await lookup({ platform: 'android', purchaseToken: TOKEN }),
      await lookup({ platform: 'ios', originalTransactionId: OTID }),
      await lookup({ platform: 'android', purchaseToken: TOKEN_2 }),
      await lookup({ platform: 'android', orderId: ORDER_2 }),
      await lookup({ platform: 'ios', originalTransactionId: OTID_2 }),
    ];
    const sent = [ORDER, ORDER_2, TOKEN, TOKEN_2, OTID, TID, OTID_2, TID_3];
    for (const reply of replies) {
      expect(reply.json.passes).toHaveLength(1);
      for (const secret of sent) expect(reply.text).not.toContain(secret);
    }
    const printed = JSON.stringify(errors.mock.calls);
    for (const secret of sent) expect(printed).not.toContain(secret);
  });

  it('looks a purchase up with the product of the platform it names', async () => {
    // The service always answers club_pass_12m, so in production both CLUB_PASS_PRODUCT_* must
    // be that. Distinct ids here only guard the club's per-platform derivation of ids and keys;
    // the answers that name them are ones the service never gives.
    const products = { ios: 'club_pass_12m_ios', android: 'club_pass_12m_android' };
    await start({ products });
    const who = await owner();
    const binding = await bindingOf(who);
    stub.respond((call) =>
      ok(call, { binding, impossibleProductId: products[call.proof!.platform] }),
    );
    expect((await activate(who, android(TOKEN))).json.result).toBe('applied');
    const signedTransaction = appleProof({ otid: OTID, tid: TID, appAccountToken: binding });
    expect((await activate(who, { platform: 'ios', signedTransaction })).json.result).toBe(
      'applied',
    );
    const onIos = await lookup({ platform: 'ios', originalTransactionId: OTID });
    expect(onIos.json.passes).toEqual([
      expect.objectContaining({ platform: 'ios', productId: products.ios }),
    ]);
    const onAndroid = await lookup({ platform: 'android', purchaseToken: TOKEN });
    expect(onAndroid.json.passes).toEqual([
      expect.objectContaining({ platform: 'android', productId: products.android }),
    ]);
  });

  it('refuses any other lookup body without echoing it', async () => {
    await start();
    for (const body of [
      {},
      [],
      { platform: 'android' },
      { orderId: ORDER },
      { platform: 'android', orderId: ORDER, purchaseToken: TOKEN },
      { platform: 'android', orderId: ORDER, extra: true },
      { platform: 'android', orderId: '.' },
      { platform: 'android', orderId: '..' },
      { platform: 'android', orderId: 'GPA 0000' },
      { platform: 'android', orderId: 12345 },
      { platform: 'android', purchaseToken: 'two words' },
      { platform: 'android', purchaseToken: '' },
      { platform: 'android', originalTransactionId: OTID },
      { platform: 'ios', orderId: ORDER },
      { platform: 'ios', purchaseToken: TOKEN },
      { platform: 'ios', originalTransactionId: 'abc' },
      { platform: 'ios', originalTransactionId: 2000000000000001 },
      { platform: 'web', purchaseToken: TOKEN },
    ]) {
      const reply = await lookup(body);
      expect({ body, status: reply.status, code: reply.json?.error?.code }).toEqual({
        body,
        status: 400,
        code: 'invalid_request',
      });
      for (const secret of [ORDER, TOKEN, OTID]) expect(reply.text).not.toContain(secret);
    }
    const text = await server.api(`${ROOT}/admin/passes/lookup`, {
      token: MANAGED_ADMIN_KEY,
      raw: JSON.stringify({ platform: 'android', orderId: ORDER }),
      headers: { 'Content-Type': 'text/plain' },
    });
    expectError(text, 400, 'invalid_request');
  });

  it('finds a purchase refunded before it was applied by its order id', async () => {
    await start();
    const who = await owner();
    const refused = await send(who, android(TOKEN_4), { state: 'refunded', orderId: ORDER });
    expectError(refused, 409, 'pass_revoked');
    const reply = await lookup({ platform: 'android', orderId: ORDER });
    expect(reply.status).toBe(200);
    expect(reply.json.passes).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{32}$/),
        ownerId: null,
        platform: 'android',
        environment: 'production',
        productId: PRODUCT,
        state: 'revoked',
        purchasedAt: '2026-09-09T08:00:00.000Z',
        appliedAt: null,
        startsAt: null,
        endsAt: null,
        acknowledged: false,
        verifiedAt: '2026-09-09T09:00:00.000Z',
        nextCheck: null,
        checkFailures: 0,
      },
    ]);
    expect(ids(await lookup({ platform: 'android', purchaseToken: TOKEN_4 }))).toEqual(ids(reply));
  });

  it('answers lookup 404 passes_disabled where passes are not configured, and still reads', async () => {
    await start(null);
    expectError(await lookup({ platform: 'android', orderId: ORDER }), 404, 'passes_disabled');
    expectError(await lookup({ nothing: true }), 404, 'passes_disabled');
    // The ledger outlives its configuration: the reads by id and by list still answer.
    expect((await admin('/admin/passes?filter=test')).json).toEqual({
      passes: [],
      nextCursor: null,
    });
    expectError(await admin(`/admin/passes/${UNKNOWN_ID}`), 404, 'not_found');
    expect(stub.calls).toHaveLength(0);
  });
});

describe('POST /admin/passes/:id/revoke', () => {
  const revoke = (id: string, init: { token?: string; body?: unknown } = {}) =>
    server.api(`${ROOT}/admin/passes/${id}/revoke`, {
      method: 'POST',
      token: MANAGED_ADMIN_KEY,
      ...init,
    });
  const expiryOf = async (who: Owner): Promise<string | null> =>
    (await server.api(`${ROOT}/owner`, { token: who.token })).json.owner.validUntil;
  const passOf = async (id: string) => (await admin(`/admin/passes/${id}`)).json;

  it('needs the operator key', async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    const id = await buy(who, android(TOKEN), { environment: 'test' });
    for (const token of [undefined, 'wrong-operator-key-0123456789abcdef0123', who.token]) {
      expectError(await revoke(id, { token }), 401, 'unauthorized');
      expectError(await revoke(UNKNOWN_ID, { token }), 401, 'unauthorized');
    }
    expect((await passOf(id)).pass.state).toBe('applied');
  });

  it('applies the refund rule to a test pass: the unexpired part goes, a later pass moves', async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    const first = await buy(who, android(TOKEN), { environment: 'test' });
    const later = await buy(who, android(TOKEN_2), { environment: 'test' });
    expect(await expiryOf(who)).toBe('2028-09-09T09:00:00.000Z');
    server.clock.now = new Date('2026-09-10T09:00:00.000Z');
    // The body is not read: whatever is sent, the route answers the same.
    const reply = await revoke(first, { body: { anything: 'ignored' } });
    expect(reply.status).toBe(200);
    expect(Object.keys(reply.json)).toEqual(['pass']);
    expect(Object.keys(reply.json.pass)).toEqual(PASS_KEYS);
    expect(reply.json.pass).toMatchObject({
      id: first,
      ownerId: who.id,
      environment: 'test',
      state: 'revoked',
      startsAt: '2026-09-09T09:00:00.000Z',
      endsAt: '2027-09-09T09:00:00.000Z',
      verifiedAt: '2026-09-10T09:00:00.000Z',
      nextCheck: null,
    });
    // 364 days were left of the first pass: taken from the expiry, and the later pass moves.
    expect(await expiryOf(who)).toBe('2027-09-11T09:00:00.000Z');
    expect((await passOf(later)).pass).toMatchObject({
      state: 'applied',
      startsAt: '2026-09-10T09:00:00.000Z',
      endsAt: '2027-09-11T09:00:00.000Z',
    });
    expect((await passOf(first)).marks).toEqual([]);
    expect(stub.calls).toHaveLength(2);

    // Sent again: the same answer, and nothing is taken twice.
    server.clock.now = new Date('2026-09-11T09:00:00.000Z');
    const again = await revoke(first);
    expect(again.status).toBe(200);
    expect(again.json).toEqual(reply.json);
    expect(await expiryOf(who)).toBe('2027-09-11T09:00:00.000Z');
    expect((await passOf(later)).pass.startsAt).toBe('2026-09-10T09:00:00.000Z');
  });

  it('marks refund_review and takes nothing where the ledger is not consistent', async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    const id = await buy(who, android(TOKEN), { environment: 'test' });
    const lowered = await admin(`/admin/owners/${who.id}`, {
      method: 'PATCH',
      body: { plan: 'basic', validUntil: '2027-01-01T00:00:00.000Z', force: true },
    });
    expect(lowered.status).toBe(200);
    const reply = await revoke(id);
    expect(reply.status).toBe(200);
    expect(reply.json.pass.state).toBe('revoked');
    expect(await expiryOf(who)).toBe('2027-01-01T00:00:00.000Z');
    expect((await passOf(id)).marks.map((m: { kind: string }) => m.kind)).toEqual([
      'refund_review',
    ]);
  });

  it('refuses a production pass with 403 and an unknown id with 404, changing nothing', async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    const id = await buy(who, android(TOKEN));
    const before = await passOf(id);
    server.clock.advance(60_000);
    expectError(await revoke(id), 403, 'forbidden');
    expect(await passOf(id)).toEqual(before);
    expect(await expiryOf(who)).toBe('2027-09-09T09:00:00.000Z');
    expectError(await revoke(UNKNOWN_ID), 404, 'not_found');
    // Not a pass id: not a route.
    expectError(await revoke('not-a-pass-id'), 404, 'not_found');
    expectError(await revoke(id.toUpperCase()), 404, 'not_found');
  });

  it('works where passes are no longer configured, since the rows outlive the settings', async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    const id = await buy(who, android(TOKEN), { environment: 'test' });
    await server.reopen({ passes: null });
    const reply = await revoke(id);
    expect(reply.status).toBe(200);
    expect(reply.json.pass.state).toBe('revoked');
    expect(await expiryOf(who)).toBe('2026-09-09T09:00:00.000Z');
  });

  // The timeout sits above the ten-second wait below.
  it('leaves a revoked pass out of the re-checks', { timeout: 30_000 }, async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    const id = await buy(who, android(TOKEN), { environment: 'test' });
    // A pass of the same contract left applied: its re-check shows the request started them.
    const kept = await buy(who, android(TOKEN_2), { environment: 'test' });
    expect((await revoke(id)).status).toBe(200);
    // Past the first re-check point: an owner request would start one for an applied pass.
    server.clock.advance(4 * 86_400_000);
    const now = server.clock.now.toISOString();
    expect((await server.api(`${ROOT}/owner`, { token: who.token })).status).toBe(200);
    await server.settle();
    // Workers: nothing outside workerd awaits the re-check. Wait on the stub first — no request,
    // so the wait does not spend the operator's rate limit — then for the kept pass's result.
    const rechecks = () => stub.calls.filter((call) => call.kind === 'recheck');
    const until = Date.now() + 10_000;
    while (rechecks().length === 0 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    for (let tries = 0; tries < 20 && (await passOf(kept)).pass.verifiedAt !== now; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect((await passOf(kept)).pass.verifiedAt).toBe(now);
    expect(rechecks().map((call) => call.lookup)).toEqual([
      { platform: 'android', environment: 'test', reference: TOKEN_2 },
    ]);
    expect((await passOf(id)).pass).toMatchObject({ state: 'revoked', nextCheck: null });
  });

  it('does not read the body: a malformed one is answered the same', async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    const id = await buy(who, android(TOKEN), { environment: 'test' });
    const reply = await server.api(`${ROOT}/admin/passes/${id}/revoke`, {
      method: 'POST',
      token: MANAGED_ADMIN_KEY,
      headers: { 'Content-Type': 'application/json' },
      raw: '{"not json',
    });
    expect(reply.status).toBe(200);
    expect(reply.json.pass).toMatchObject({ id, state: 'revoked' });
  });

  it('is POST only: another method on the revoke path revokes nothing', async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    const id = await buy(who, android(TOKEN), { environment: 'test' });
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      const reply = await admin(`/admin/passes/${id}/revoke`, { method });
      // What the router answers for any other method on a path it does not serve.
      const elsewhere = await admin(`/admin/passes/${id}/nothing`, { method });
      expect([method, reply.status, reply.json]).toEqual([
        method,
        elsewhere.status,
        elsewhere.json,
      ]);
      expect([method, reply.status]).toEqual([method, 404]);
    }
    expect((await passOf(id)).pass.state).toBe('applied');
    expect(await expiryOf(who)).toBe('2027-09-09T09:00:00.000Z');
  });
});

describe('GET /admin/stats passes', () => {
  it('counts applied, revoked, refunded-before-applied and test passes', async () => {
    await start({ testPurchases: 'accept' });
    const zero = await admin('/admin/stats');
    expect(Object.keys(zero.json)).toEqual(['generatedAt', 'owners', 'clubs', 'passes', 'perClub']);
    expect(zero.json.passes).toEqual({ applied: 0, revoked: 0, refundedBeforeApplied: 0, test: 0 });

    const x = await owner();
    const y = await owner();
    const z = await owner();
    await buy(x, android(TOKEN));
    await buy(x, ios(OTID, TID, await bindingOf(x)));
    await buy(z, android('fake-purchase-token-0006'));
    await buy(y, android(TOKEN_2));
    // Applied, then refunded: found by the check before a consume.
    expectError(await send(y, android(TOKEN_2, true), { state: 'refunded' }), 409, 'pass_revoked');
    // Refunded before it was applied.
    expectError(
      await send(y, android(TOKEN_3), { state: 'refunded', orderId: ORDER }),
      409,
      'pass_revoked',
    );
    // Test purchases, applied and refunded alike, count only as test.
    await buy(y, android(TOKEN_4), { environment: 'test' });
    expectError(
      await send(y, android('fake-purchase-token-0005'), {
        environment: 'test',
        state: 'refunded',
      }),
      409,
      'pass_revoked',
    );
    // One more of each kind on a third contract, so that no two counts are equal.
    expectError(
      await send(z, android('fake-purchase-token-0007'), { state: 'refunded' }),
      409,
      'pass_revoked',
    );
    await buy(z, android('fake-purchase-token-0008'), { environment: 'test' });
    await buy(z, android('fake-purchase-token-0009'), { environment: 'test' });
    const reply = await admin('/admin/stats');
    expect(reply.status).toBe(200);
    expect(Object.keys(reply.json)).toEqual([
      'generatedAt',
      'owners',
      'clubs',
      'passes',
      'perClub',
    ]);
    expect(reply.json.passes).toEqual({
      applied: 3,
      revoked: 1,
      refundedBeforeApplied: 2,
      test: 4,
    });
    expect(reply.json.owners).toMatchObject({ total: 3, basic: 3 });
    // Statistics read the registry alone: no store call.
    expect(stub.calls).toHaveLength(11);
    expect(reply.text).not.toContain(ORDER);
  });
});
