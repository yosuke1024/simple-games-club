/**
 * The operator's `force` on `PATCH /admin/owners/:id` (managed-clubs.md「パスの API」, §9「期間の
 * 数え方」), and what a forced lowering does to the refunds that follow, on Node and on workerd
 * alike. The dates and numbers are the worked examples of the refund rule, written out here as
 * literals. The contract mark `force_lowered` has no route of its own; the store test reads it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MANAGED_ADMIN_KEY, startServer, type Reply, type TestServer } from './helpers.js';
import { ok, startPassStub, type AnswerFields, type PassStub } from './passStub.js';

const ROOT = '/api/v1/managed';
const TOKEN = 'fake-purchase-token-0001';
const TOKEN_2 = 'fake-purchase-token-0002';

let server: TestServer;
let stub: PassStub;

interface Owner {
  id: string;
  token: string;
}

beforeEach(async () => {
  stub = await startPassStub();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  await server?.close();
  await stub.close();
  expect(stub.problems).toEqual([]);
  vi.restoreAllMocks();
});

async function start(configured = true): Promise<void> {
  server = await startServer({ managed: true, passes: configured ? { stub } : null });
}

const at = (iso: string): void => {
  server.clock.now = new Date(iso);
};

let references = 0;
async function owner(
  plan: 'trial' | 'basic' = 'trial',
  validUntil: string | null = null,
): Promise<Owner> {
  references += 1;
  const reply = await server.api(`${ROOT}/admin/owners`, {
    token: MANAGED_ADMIN_KEY,
    body: { reference: `force_owner_${references}`, plan, validUntil },
  });
  expect(reply.status).toBe(201);
  return { id: reply.json.owner.id, token: reply.json.ownerToken };
}

let addresses = 0;
const freshAddress = (): string => {
  addresses += 1;
  return `198.51.${Math.floor(addresses / 250) % 250}.${(addresses % 250) + 1}`;
};

const android = (token: string, preconsume = false) =>
  preconsume
    ? { platform: 'android', purchaseToken: token, preconsume: true }
    : { platform: 'android', purchaseToken: token };

const activate = (who: Owner, body: unknown): Promise<Reply> =>
  server.api(`${ROOT}/passes/activate`, {
    token: who.token,
    body,
    headers: { 'X-Forwarded-For': freshAddress() },
  });

async function bindingOf(who: Owner): Promise<string> {
  const reply = await server.api(`${ROOT}/passes`, { token: who.token });
  expect(reply.status).toBe(200);
  return reply.json.binding as string;
}

const answer = async (who: Owner, fields: AnswerFields = {}): Promise<void> => {
  const binding = await bindingOf(who);
  stub.respond((call) => ok(call, { binding, ...fields }));
};

async function buy(who: Owner, token: string): Promise<void> {
  await answer(who);
  const reply = await activate(who, android(token));
  expect(reply.status).toBe(200);
  expect(reply.json.result).toBe('applied');
}

/** The refund reaches the club as an Android check before a consume, which always asks. */
async function refund(who: Owner, token: string): Promise<void> {
  await answer(who, { state: 'refunded' });
  const reply = await activate(who, android(token, true));
  expect(reply.status).toBe(409);
  expect(reply.json.error.code).toBe('pass_revoked');
}

const patch = (who: Owner, body: Record<string, unknown>): Promise<Reply> =>
  server.api(`${ROOT}/admin/owners/${who.id}`, {
    method: 'PATCH',
    token: MANAGED_ADMIN_KEY,
    body,
  });

async function expiryOf(who: Owner): Promise<{ plan: string; validUntil: string | null }> {
  const reply = await server.api(`${ROOT}/admin/owners/${who.id}`, { token: MANAGED_ADMIN_KEY });
  expect(reply.status).toBe(200);
  return { plan: reply.json.owner.plan, validUntil: reply.json.owner.validUntil };
}

interface PassView {
  id: string;
  state: string;
  startsAt: string;
  endsAt: string;
}

async function passesOf(who: Owner): Promise<PassView[]> {
  const reply = await server.api(`${ROOT}/passes`, { token: who.token });
  expect(reply.status).toBe(200);
  return reply.json.passes as PassView[];
}

async function marksOf(id: string): Promise<string[]> {
  const reply = await server.api(`${ROOT}/admin/passes/${id}`, { token: MANAGED_ADMIN_KEY });
  expect(reply.status).toBe(200);
  return (reply.json.marks as Array<{ kind: string }>).map((mark) => mark.kind);
}

function expectError(reply: Reply, status: number, code: string): void {
  expect(reply.status).toBe(status);
  expect(reply.json.error.code).toBe(code);
}

describe('PATCH /admin/owners/:id with an applied pass', () => {
  it('refuses a lowering without force: true and writes nothing', async () => {
    await start();
    const who = await owner();
    // 2026-09-09T09:00 → 2027-09-09T09:00.
    await buy(who, TOKEN);
    for (const body of [
      { validUntil: '2027-01-01T00:00:00.000Z' },
      { validUntil: '2027-01-01T00:00:00.000Z', force: false },
      { plan: 'basic', validUntil: '2027-09-09T08:59:59.999Z' },
    ]) {
      expectError(await patch(who, body), 409, 'force_required');
    }
    expect(await expiryOf(who)).toEqual({
      plan: 'basic',
      validUntil: '2027-09-09T09:00:00.000Z',
    });
  });

  it('refuses it for a pass whose interval is already over', async () => {
    await start();
    const who = await owner();
    await buy(who, TOKEN);
    at('2028-01-01T00:00:00.000Z');
    expectError(
      await patch(who, { validUntil: '2027-06-01T00:00:00.000Z' }),
      409,
      'force_required',
    );
    expect((await expiryOf(who)).validUntil).toBe('2027-09-09T09:00:00.000Z');
  });

  it('refuses it once the pass settings are gone, because the rows outlive them', async () => {
    await start();
    const who = await owner();
    await buy(who, TOKEN);
    await server.reopen({ passes: null });
    // The deployment no longer sells or verifies passes.
    const view = await server.api(`${ROOT}/passes`, { token: who.token });
    expect(view.json.enabled).toBe(false);
    expect((view.json.passes as PassView[]).map((p) => p.state)).toEqual(['applied']);
    expectError(
      await patch(who, { validUntil: '2027-01-01T00:00:00.000Z' }),
      409,
      'force_required',
    );
    expect((await expiryOf(who)).validUntil).toBe('2027-09-09T09:00:00.000Z');
    expect((await patch(who, { validUntil: '2027-01-01T00:00:00.000Z', force: true })).status).toBe(
      200,
    );
    expect((await expiryOf(who)).validUntil).toBe('2027-01-01T00:00:00.000Z');
  });

  it('refuses it for a contract whose only pass is a test purchase', async () => {
    server = await startServer({ managed: true, passes: { stub, testPurchases: 'accept' } });
    const who = await owner();
    await answer(who, { environment: 'test' });
    expect((await activate(who, android(TOKEN))).json.result).toBe('applied');
    expectError(
      await patch(who, { validUntil: '2027-01-01T00:00:00.000Z' }),
      409,
      'force_required',
    );
    expect((await expiryOf(who)).validUntil).toBe('2027-09-09T09:00:00.000Z');
  });

  it('needs no force to raise or keep the expiry', async () => {
    await start();
    const who = await owner();
    await buy(who, TOKEN);
    for (const validUntil of ['2027-09-09T09:00:00.000Z', '2028-03-01T00:00:00.000Z']) {
      const reply = await patch(who, { validUntil });
      expect(reply.status).toBe(200);
      expect(reply.json.owner).toEqual({
        id: who.id,
        plan: 'basic',
        validUntil,
        status: 'active',
      });
    }
    // force: true on a request that does not lower is accepted and changes nothing more.
    const same = await patch(who, { validUntil: '2028-03-01T00:00:00.000Z', force: true });
    expect(same.status).toBe(200);
    expect((await expiryOf(who)).validUntil).toBe('2028-03-01T00:00:00.000Z');
  });

  it('lowers with force: true', async () => {
    await start();
    const who = await owner();
    await buy(who, TOKEN);
    const reply = await patch(who, { validUntil: '2026-12-01T00:00:00.000Z', force: true });
    expect(reply.status).toBe(200);
    expect(reply.json.owner).toEqual({
      id: who.id,
      plan: 'basic',
      validUntil: '2026-12-01T00:00:00.000Z',
      status: 'active',
    });
    expect(await expiryOf(who)).toEqual({
      plan: 'basic',
      validUntil: '2026-12-01T00:00:00.000Z',
    });
    // The pass keeps its interval: no route moves one.
    expect((await passesOf(who)).map((p) => [p.state, p.startsAt, p.endsAt])).toEqual([
      ['applied', '2026-09-09T09:00:00.000Z', '2027-09-09T09:00:00.000Z'],
    ]);
    // Lowered again, again with force.
    expectError(
      await patch(who, { validUntil: '2026-11-01T00:00:00.000Z' }),
      409,
      'force_required',
    );
    expect((await patch(who, { validUntil: '2026-11-01T00:00:00.000Z', force: true })).status).toBe(
      200,
    );
    expect((await expiryOf(who)).validUntil).toBe('2026-11-01T00:00:00.000Z');
  });

  it('refuses a force that is not a boolean, everywhere, and writes nothing', async () => {
    for (const configured of [true, false]) {
      await start(configured);
      const plain = await owner('basic', '2027-01-01T00:00:00.000Z');
      for (const force of ['yes', 1, null, 'true', {}]) {
        expectError(
          await patch(plain, { validUntil: '2027-06-01T00:00:00.000Z', force }),
          400,
          'invalid_request',
        );
      }
      expect((await expiryOf(plain)).validUntil).toBe('2027-01-01T00:00:00.000Z');
      if (configured) {
        const paid = await owner();
        await buy(paid, TOKEN);
        expectError(
          await patch(paid, { validUntil: '2026-12-01T00:00:00.000Z', force: 'yes' }),
          400,
          'invalid_request',
        );
        expect((await expiryOf(paid)).validUntil).toBe('2027-09-09T09:00:00.000Z');
      }
      await server.close();
      server = undefined as unknown as TestServer;
    }
  });

  it('needs no force once the only pass was revoked', async () => {
    await start();
    const who = await owner();
    await buy(who, TOKEN);
    at('2026-10-09T09:00:00.000Z');
    await refund(who, TOKEN);
    // The refund took its unexpired part: the contract ends when the refund was found.
    expect((await expiryOf(who)).validUntil).toBe('2026-10-09T09:00:00.000Z');
    expect((await patch(who, { validUntil: '2026-10-01T00:00:00.000Z' })).status).toBe(200);
    expect((await expiryOf(who)).validUntil).toBe('2026-10-01T00:00:00.000Z');
  });

  it('still refuses Basic to Trial, with or without force', async () => {
    await start();
    const who = await owner();
    await buy(who, TOKEN);
    for (const force of [undefined, true]) {
      expectError(
        await patch(who, { plan: 'trial', validUntil: '2026-12-01T00:00:00.000Z', force }),
        409,
        'plan_unavailable',
      );
    }
    expect(await expiryOf(who)).toEqual({
      plan: 'basic',
      validUntil: '2027-09-09T09:00:00.000Z',
    });
  });
});

describe('refunds after a forced lowering', () => {
  /** E4's two stacked passes and its forced lowering below the first pass's end. */
  async function e4(): Promise<{ who: Owner; p1: PassView; p2: PassView }> {
    at('2026-01-10T00:00:05.000Z');
    const who = await owner();
    await buy(who, TOKEN);
    at('2026-02-01T00:00:00.000Z');
    await buy(who, TOKEN_2);
    expect((await expiryOf(who)).validUntil).toBe('2028-01-10T00:00:05.000Z');
    at('2026-04-01T00:00:00.000Z');
    const lowered = await patch(who, { validUntil: '2026-07-01T00:00:00.000Z', force: true });
    expect(lowered.status).toBe(200);
    const [p1, p2] = await passesOf(who);
    expect([p1, p2].map((p) => [p!.startsAt, p!.endsAt])).toEqual([
      ['2026-01-10T00:00:05.000Z', '2027-01-10T00:00:05.000Z'],
      ['2027-01-10T00:00:05.000Z', '2028-01-10T00:00:05.000Z'],
    ]);
    return { who, p1: p1!, p2: p2! };
  }

  it('E4: sends the refund of a pass the lowering cut into to review, taking nothing', async () => {
    await start();
    const { who, p1, p2 } = await e4();
    at('2026-05-01T00:00:00.000Z');
    await refund(who, TOKEN);
    expect(await expiryOf(who)).toEqual({
      plan: 'basic',
      validUntil: '2026-07-01T00:00:00.000Z',
    });
    expect((await passesOf(who)).map((p) => [p.id, p.state, p.startsAt, p.endsAt])).toEqual([
      [p1.id, 'revoked', '2026-01-10T00:00:05.000Z', '2027-01-10T00:00:05.000Z'],
      [p2.id, 'applied', '2027-01-10T00:00:05.000Z', '2028-01-10T00:00:05.000Z'],
    ]);
    expect(await marksOf(p1.id)).toEqual(['refund_review']);
    expect(await marksOf(p2.id)).toEqual([]);
  });

  it('E4, the alternative: a refund of the later pass goes to review too', async () => {
    await start();
    const { who, p1, p2 } = await e4();
    at('2026-05-01T00:00:00.000Z');
    await refund(who, TOKEN_2);
    expect((await expiryOf(who)).validUntil).toBe('2026-07-01T00:00:00.000Z');
    expect((await passesOf(who)).map((p) => [p.id, p.state, p.startsAt, p.endsAt])).toEqual([
      [p1.id, 'applied', '2026-01-10T00:00:05.000Z', '2027-01-10T00:00:05.000Z'],
      [p2.id, 'revoked', '2027-01-10T00:00:05.000Z', '2028-01-10T00:00:05.000Z'],
    ]);
    expect(await marksOf(p2.id)).toEqual(['refund_review']);
  });

  it('E6: once the operator raises the expiry to the last pass end, a refund subtracts', async () => {
    await start();
    const { who, p1, p2 } = await e4();
    at('2026-05-01T00:00:00.000Z');
    await refund(who, TOKEN);
    at('2026-05-02T00:00:00.000Z');
    // Raising needs no force.
    expect((await patch(who, { validUntil: '2028-01-10T00:00:05.000Z' })).status).toBe(200);
    at('2026-06-01T00:00:00.000Z');
    await refund(who, TOKEN_2);
    // cut = 2027-01-10T00:00:05, 365 days taken.
    expect(await expiryOf(who)).toEqual({
      plan: 'basic',
      validUntil: '2027-01-10T00:00:05.000Z',
    });
    expect((await passesOf(who)).map((p) => [p.id, p.state])).toEqual([
      [p1.id, 'revoked'],
      [p2.id, 'revoked'],
    ]);
    expect(await marksOf(p2.id)).toEqual([]);
  });

  it('E4b: a lowering that removes only operator time keeps the automatic subtraction', async () => {
    await start();
    at('2026-01-10T00:00:00.000Z');
    const who = await owner();
    await buy(who, TOKEN);
    expect((await patch(who, { validUntil: '2027-07-10T00:00:00.000Z' })).status).toBe(200);
    at('2026-03-01T00:00:00.000Z');
    expectError(
      await patch(who, { validUntil: '2027-04-10T00:00:00.000Z' }),
      409,
      'force_required',
    );
    expect((await patch(who, { validUntil: '2027-04-10T00:00:00.000Z', force: true })).status).toBe(
      200,
    );
    at('2026-04-01T00:00:00.000Z');
    await refund(who, TOKEN);
    // 284 days taken from 2027-04-10: the 90 days of operator time remain after the refund.
    expect(await expiryOf(who)).toEqual({
      plan: 'basic',
      validUntil: '2026-06-30T00:00:00.000Z',
    });
    const [pass] = await passesOf(who);
    expect([pass!.state, pass!.startsAt, pass!.endsAt]).toEqual([
      'revoked',
      '2026-01-10T00:00:00.000Z',
      '2027-01-10T00:00:00.000Z',
    ]);
    expect(await marksOf(pass!.id)).toEqual([]);
  });
});
