/**
 * `POST /passes/recover` (managed-clubs.md「パスの API」, §9「鍵をなくしたとき」): a new owner key
 * for a store purchase proof, on Node and on workerd alike, against a fake verification service.
 * Every proof, token, transaction id and binding here is fabricated; the fake answers what the
 * test scripts.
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
  startPassStub,
  type AnswerFields,
  type PassStub,
  type StubAnswer,
} from './passStub.js';

const ROOT = '/api/v1/managed';
const TOKEN = 'fake-purchase-token-0001';
const TOKEN_2 = 'fake-purchase-token-0002';
const TOKEN_3 = 'fake-purchase-token-0003';
const OTID = '2000000000000001';
const OTID_2 = '2000000000000011';
const TID = '2000000000000002';
const TID_2 = '2000000000000003';
const UNKNOWN_BINDING = '00000000-0000-4000-8000-000000000000';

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
  // The club sent nothing the real service would refuse, and no scripted answer was impossible.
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
async function owner(plan: 'trial' | 'basic' = 'trial'): Promise<Owner> {
  references += 1;
  const reply = await server.api(`${ROOT}/admin/owners`, {
    token: MANAGED_ADMIN_KEY,
    body: {
      reference: `recover_owner_${references}`,
      plan,
      validUntil: plan === 'trial' ? null : '2027-01-01T00:00:00.000Z',
    },
  });
  expect(reply.status).toBe(201);
  return { id: reply.json.owner.id, token: reply.json.ownerToken };
}

async function bindingOf(who: Owner): Promise<string> {
  const reply = await server.api(`${ROOT}/passes`, { token: who.token });
  expect(reply.status).toBe(200);
  return reply.json.binding as string;
}

// Every request comes from an address of its own unless a test names one, so only the limit a
// test means to reach can answer.
let addresses = 0;
const freshAddress = (): string => {
  addresses += 1;
  return `198.51.${Math.floor(addresses / 250) % 250}.${(addresses % 250) + 1}`;
};

const android = (token: string) => ({ platform: 'android', purchaseToken: token });
/** A proof signed a minute before the server's clock unless a test names another time. */
const ios = (
  otid: string,
  tid: string,
  options: { binding?: string; environment?: string; signedDate?: number | string | null } = {},
) => ({
  platform: 'ios',
  signedTransaction: appleProof({
    otid,
    tid,
    environment: options.environment,
    appAccountToken: options.binding,
    signedDate:
      options.signedDate === undefined ? server.clock.now.getTime() - 60_000 : options.signedDate,
  }),
});

/** Every recovery here; none of them, whatever it is refused for, is ever answered 401. */
async function recover(body: unknown, ip = freshAddress()): Promise<Reply> {
  const reply = await server.api(`${ROOT}/passes/recover`, {
    body,
    headers: { 'X-Forwarded-For': ip },
  });
  expect(reply.status).not.toBe(401);
  return reply;
}
const activate = (who: Owner, body: unknown): Promise<Reply> =>
  server.api(`${ROOT}/passes/activate`, {
    token: who.token,
    body,
    headers: { 'X-Forwarded-For': freshAddress() },
  });

const answer = (fields: AnswerFields): void => stub.respond((call) => ok(call, fields));
const fixed = (reply: StubAnswer): void => stub.respond(() => reply);
const notFoundAnswer: StubAnswer = { status: 404, body: { error: 'purchase-not-found' } };
const invalidAnswer: StubAnswer = { status: 400, body: { error: 'purchase-invalid' } };

const at = (iso: string): void => {
  server.clock.now = new Date(iso);
};

function expectError(reply: Reply, status: number, code: string): void {
  expect({ status: reply.status, code: reply.json?.error?.code }).toEqual({ status, code });
}

/** An Android purchase applied to `who` through activate, the way the app sends it. */
async function buyAndroid(who: Owner, token = TOKEN): Promise<void> {
  answer({ binding: await bindingOf(who) });
  const reply = await activate(who, android(token));
  expect(reply.status).toBe(200);
  expect(reply.json.result).toBe('applied');
}

function expectRecovered(reply: Reply, who: Owner, applied: boolean): Owner {
  expect(reply.status).toBe(200);
  expect(reply.headers.get('cache-control')).toBe('no-store');
  expect(Object.keys(reply.json).sort()).toEqual(['applied', 'owner', 'ownerToken', 'result', 'v']);
  expect(reply.json).toMatchObject({ v: 1, result: 'recovered', applied });
  expect(reply.json.owner).toMatchObject({ id: who.id, status: 'active' });
  expect(reply.json.ownerToken).toMatch(/^[A-Za-z0-9_-]{20,}$/);
  expect(reply.json.ownerToken).not.toBe(who.token);
  return { id: who.id, token: reply.json.ownerToken as string };
}

const ownerReply = (who: Owner): Promise<Reply> =>
  server.api(`${ROOT}/owner`, { token: who.token });

async function passesOf(who: Owner): Promise<Array<Record<string, unknown>>> {
  const reply = await server.api(`${ROOT}/passes`, { token: who.token });
  expect(reply.status).toBe(200);
  return reply.json.passes as Array<Record<string, unknown>>;
}

describe('POST /passes/recover', () => {
  it('finds an iOS purchase by its binding in any case, applies it, and issues a key', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    answer({});
    const reply = await recover(ios(OTID, TID, { binding: binding.toLowerCase() }));
    const fresh = expectRecovered(reply, who, true);
    expect(reply.json.owner.plan).toBe('basic');
    expect(stub.calls.map((call) => call.kind)).toEqual(['recover']);
    // The new key works, the old one does not.
    expect((await ownerReply(fresh)).status).toBe(200);
    expectError(await ownerReply(who), 401, 'unauthorized');
    expect(await passesOf(fresh)).toHaveLength(1);
    // The key appears in the answer only.
    expect(JSON.stringify(errors.mock.calls)).not.toContain(fresh.token);
  });

  it('answers an unknown or missing binding 404 without asking the service', async () => {
    await start();
    await owner();
    answer({});
    expectError(await recover(ios(OTID, TID, { binding: UNKNOWN_BINDING })), 404, 'pass_not_found');
    expectError(await recover(ios(OTID, TID)), 404, 'pass_not_found');
    expectError(await recover(ios(OTID, TID, { binding: 'not-a-uuid' })), 404, 'pass_not_found');
    expect(stub.calls).toHaveLength(0);
  });

  it('says nothing about a revoked iOS purchase before the service has verified the proof', async () => {
    await start();
    const buyer = await owner();
    // A refund found by activate leaves a revoked row for this original transaction.
    answer({ state: 'refunded' });
    const refunded = await activate(buyer, ios(OTID, TID, { binding: await bindingOf(buyer) }));
    expectError(refunded, 409, 'pass_revoked');
    // Another contract's binding in a forged payload naming that transaction, and an unknown
    // one: the service refuses both forgeries, and the answers are the same.
    const other = await owner();
    const binding = await bindingOf(other);
    fixed(invalidAnswer);
    const before = stub.calls.length;
    const named = await recover(ios(OTID, TID_2, { binding }));
    const unknown = await recover(ios(OTID_2, TID_2, { binding }));
    expectError(named, 400, 'purchase_invalid');
    expectError(unknown, 400, 'purchase_invalid');
    expect(named.json).toEqual(unknown.json);
    expect(stub.calls.length - before).toBe(2);
  });

  it('recovers a contract from an applied Android purchase, and refuses unknown and revoked ones', async () => {
    await start();
    const who = await owner();
    await buyAndroid(who);
    const binding = await bindingOf(who);
    const calls = stub.calls.length;
    expectError(await recover(android(TOKEN_2)), 404, 'pass_not_found');
    expect(stub.calls).toHaveLength(calls);
    answer({ binding });
    const fresh = expectRecovered(await recover(android(TOKEN)), who, false);
    expect(stub.calls.at(-1)?.kind).toBe('recover');
    expectError(await ownerReply(who), 401, 'unauthorized');
    expect((await ownerReply(fresh)).status).toBe(200);
    // A refund found on the way revokes the pass; the next send is refused from the ledger.
    answer({ binding, state: 'refunded' });
    expectError(await recover(android(TOKEN)), 409, 'pass_revoked');
    const afterRefund = stub.calls.length;
    expectError(await recover(android(TOKEN)), 409, 'pass_revoked');
    expect(stub.calls).toHaveLength(afterRefund);
    expect((await passesOf(fresh))[0]).toMatchObject({ state: 'revoked' });
  });

  it('refuses a body that is not a recovery proof', async () => {
    await start();
    for (const body of [
      { platform: 'android', purchaseToken: TOKEN, preconsume: true },
      { platform: 'android', purchaseToken: TOKEN, extra: 1 },
      { platform: 'windows' },
    ]) {
      expectError(await recover(body), 400, 'invalid_request');
    }
    expect(stub.calls).toHaveLength(0);
  });

  it('answers passes_disabled without settings, before reading the body', async () => {
    await start(null);
    expectError(await recover(android(TOKEN)), 404, 'passes_disabled');
    expectError(await recover({ nonsense: true }), 404, 'passes_disabled');
  });

  it('counts a sender before it says passes are off', async () => {
    await start(null);
    const address = '203.0.113.10';
    for (let i = 0; i < 10; i += 1) {
      expectError(await recover(android(TOKEN), address), 404, 'passes_disabled');
    }
    expectError(await recover(android(TOKEN), address), 429, 'rate_limited');
  });

  it('recovers with a test purchase where test purchases are accepted', async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    const binding = await bindingOf(who);
    answer({ binding, environment: 'test' });
    expect((await activate(who, android(TOKEN))).json.result).toBe('applied');
    const fresh = expectRecovered(await recover(android(TOKEN)), who, false);
    answer({});
    const again = expectRecovered(
      await recover(ios(OTID, TID, { binding, environment: 'Sandbox' })),
      fresh,
      true,
    );
    expect((await passesOf(again)).map((pass) => pass.environment)).toEqual(['test', 'test']);
  });

  it('refuses an iOS proof without a readable signedDate as invalid, asking nothing', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    answer({});
    for (const signedDate of [null, '1780000000000']) {
      expectError(await recover(ios(OTID, TID, { binding, signedDate })), 400, 'purchase_invalid');
    }
    expect(stub.calls).toHaveLength(0);
  });

  it('refuses a stale proof without counting it, and accepts a fresh one', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    answer({});
    const now = server.clock.now.getTime();
    const stale = ios(OTID, TID, { binding, signedDate: now - 24 * 3_600_000 - 1 });
    for (let i = 0; i < 10; i += 1) expectError(await recover(stale), 409, 'pass_proof_stale');
    expect(stub.calls).toHaveLength(0);
    // Exactly at the edge of the window is still fresh.
    const fresh = expectRecovered(
      await recover(ios(OTID, TID, { binding, signedDate: now - 24 * 3_600_000 })),
      who,
      true,
    );
    expect(fresh.id).toBe(who.id);
    // The ten stale proofs used none of the contract's ten calls: nine more reach the service.
    fixed(notFoundAnswer);
    for (let i = 0; i < 9; i += 1) {
      expectError(await recover(ios(OTID_2, TID_2, { binding })), 404, 'pass_not_found');
    }
    expect(stub.calls).toHaveLength(10);
    expectError(await recover(ios(OTID_2, TID_2, { binding })), 429, 'rate_limited');
    expect(stub.calls).toHaveLength(10);
  });

  it('accepts any signedDate when the window is set to 0', async () => {
    await start({ proofHours: 0 });
    const who = await owner();
    answer({});
    expectRecovered(
      await recover(ios(OTID, TID, { binding: await bindingOf(who), signedDate: 1 })),
      who,
      true,
    );
  });

  it('maps the service failures of a recovery', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    const cases: Array<[StubAnswer, number, string]> = [
      [notFoundAnswer, 404, 'pass_not_found'],
      [invalidAnswer, 400, 'purchase_invalid'],
      [{ status: 429, body: { error: 'budget' } }, 503, 'pass_verification_unavailable'],
      [
        { status: 503, body: { error: 'purchase-unavailable' } },
        503,
        'pass_verification_unavailable',
      ],
      [{ status: 200, body: '<html>' }, 503, 'pass_verification_unavailable'],
    ];
    for (const [scripted, status, code] of cases) {
      fixed(scripted);
      expectError(await recover(ios(OTID, TID, { binding })), status, code);
    }
    expect(stub.calls).toHaveLength(cases.length);
    expect(await passesOf(who)).toEqual([]);
  });

  it('answers 404 for a verified purchase without a binding or with another contract’s', async () => {
    await start();
    const who = await owner();
    await buyAndroid(who);
    const other = await owner();
    for (const binding of [null, await bindingOf(other)]) {
      answer({ binding });
      expectError(await recover(android(TOKEN)), 404, 'pass_not_found');
    }
    // The key is unchanged.
    expect((await ownerReply(who)).status).toBe(200);
  });

  it('revokes a refunded purchase whatever binding the store answers with', async () => {
    await start();
    const who = await owner();
    await buyAndroid(who);
    await buyAndroid(who, TOKEN_2);
    const other = await owner();
    answer({ binding: await bindingOf(other), state: 'refunded' });
    expectError(await recover(android(TOKEN)), 409, 'pass_revoked');
    answer({ binding: null, state: 'refunded' });
    expectError(await recover(android(TOKEN_2)), 409, 'pass_revoked');
    expect((await passesOf(who)).map((pass) => pass.state)).toEqual(['revoked', 'revoked']);
  });

  it('records the store’s fresh answer on a purchase already on the contract', async () => {
    await start();
    const who = await owner();
    await buyAndroid(who);
    const [pass] = await passesOf(who);
    const record = async (): Promise<Record<string, unknown>> => {
      const reply = await server.api(`${ROOT}/admin/passes/${String(pass!.id)}`, {
        token: MANAGED_ADMIN_KEY,
      });
      expect(reply.status).toBe(200);
      return reply.json.pass as Record<string, unknown>;
    };
    expect(await record()).toMatchObject({ acknowledged: false });
    server.clock.advance(3_600_000);
    answer({ binding: await bindingOf(who), acknowledged: true });
    expectRecovered(await recover(android(TOKEN)), who, false);
    expect(await record()).toMatchObject({
      acknowledged: true,
      verifiedAt: server.clock.now.toISOString(),
    });
  });

  it('answers a pending purchase 404, keeps nothing, and counts the call', async () => {
    await start();
    const who = await owner();
    await buyAndroid(who);
    answer({ binding: await bindingOf(who), state: 'pending' });
    const before = stub.calls.length;
    for (let i = 0; i < 10; i += 1)
      expectError(await recover(android(TOKEN)), 404, 'pass_not_found');
    expect(stub.calls.length - before).toBe(10);
    expectError(await recover(android(TOKEN)), 429, 'rate_limited');
    expect(stub.calls.length - before).toBe(10);
    expect(await passesOf(who)).toHaveLength(1);
  });

  it('refuses a refunded test purchase when test purchases are not accepted, writing nothing', async () => {
    await start();
    const who = await owner();
    answer({ state: 'refunded' });
    const reply = await recover(
      ios(OTID, TID, { binding: await bindingOf(who), environment: 'Sandbox' }),
    );
    expectError(reply, 400, 'purchase_invalid');
    expect(stub.calls).toHaveLength(1);
    const lookup = await server.api(`${ROOT}/admin/passes/lookup`, {
      token: MANAGED_ADMIN_KEY,
      body: { platform: 'ios', originalTransactionId: OTID },
    });
    expect(lookup.json.passes).toEqual([]);
  });
});

describe('POST /passes/recover limits', () => {
  it('counts only a reissue: three a UTC day, the fourth answered recover_limited', async () => {
    await start();
    let who = await owner();
    await buyAndroid(who);
    // A second purchase of the same contract, refunded below.
    await buyAndroid(who, TOKEN_3);
    const binding = await bindingOf(who);
    const before = stub.calls.length;
    // Refusals before the reissue use none of the three.
    fixed(invalidAnswer);
    expectError(await recover(android(TOKEN)), 400, 'purchase_invalid');
    answer({ binding, state: 'pending' });
    expectError(await recover(android(TOKEN)), 404, 'pass_not_found');
    answer({ binding: UNKNOWN_BINDING });
    expectError(await recover(android(TOKEN)), 404, 'pass_not_found');
    expectError(await recover(android(TOKEN_2)), 404, 'pass_not_found');
    answer({ binding, state: 'refunded' });
    expectError(await recover(android(TOKEN_3)), 409, 'pass_revoked');
    expectError(
      await recover(
        ios(OTID, TID, { binding, signedDate: server.clock.now.getTime() - 25 * 3_600_000 }),
      ),
      409,
      'pass_proof_stale',
    );
    answer({ binding });
    for (let i = 0; i < 3; i += 1) who = expectRecovered(await recover(android(TOKEN)), who, false);
    expect(stub.calls.length - before).toBe(7);
    expectError(await recover(android(TOKEN)), 429, 'recover_limited');
    // Answered before the service is asked.
    expect(stub.calls.length - before).toBe(7);
    expect((await ownerReply(who)).status).toBe(200);
    at('2026-09-10T00:00:00.000Z');
    expectRecovered(await recover(android(TOKEN)), who, false);
  });

  it('allows ten verification calls a UTC day per contract, each from its own address', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    fixed(notFoundAnswer);
    for (let i = 0; i < 10; i += 1) {
      expectError(await recover(ios(OTID, TID, { binding })), 404, 'pass_not_found');
    }
    const refused = await recover(ios(OTID, TID, { binding }));
    expectError(refused, 429, 'rate_limited');
    expect(stub.calls).toHaveLength(10);
    // Another contract still reaches the service.
    const other = await owner();
    expectError(
      await recover(ios(OTID, TID, { binding: await bindingOf(other) })),
      404,
      'pass_not_found',
    );
    expect(stub.calls).toHaveLength(11);
  });

  it('allows ten recoveries a minute per sender, whatever they name', async () => {
    await start();
    const address = '203.0.113.9';
    for (let i = 0; i < 10; i += 1) {
      expectError(
        await recover(ios(OTID, TID, { binding: UNKNOWN_BINDING }), address),
        404,
        'pass_not_found',
      );
    }
    expectError(await recover(android(TOKEN), address), 429, 'rate_limited');
    expectError(await recover({ nonsense: true }, address), 429, 'rate_limited');
    expectError(await recover(android(TOKEN), freshAddress()), 404, 'pass_not_found');
    // A minute from the first of the ten, not from the refusals.
    server.clock.advance(59_000);
    expectError(await recover(android(TOKEN), address), 429, 'rate_limited');
    server.clock.advance(1_001);
    expectError(await recover(android(TOKEN), address), 404, 'pass_not_found');
    expect(stub.calls).toHaveLength(0);
  });

  it('counts an IPv6 sender by its /64', async () => {
    await start();
    for (let i = 0; i < 10; i += 1) {
      expectError(await recover(android(TOKEN), '2001:db8::1'), 404, 'pass_not_found');
    }
    expectError(await recover(android(TOKEN), '2001:db8::2'), 429, 'rate_limited');
    expectError(await recover(android(TOKEN), '2001:db8:0:1::1'), 404, 'pass_not_found');
  });

  it('keeps the unpaid share of the day cap for contracts with an applied production pass', async () => {
    // At 10 %: recover cap 9, of which contracts without a paid pass may use 3.
    await start({ capPercent: 10 });
    fixed(invalidAnswer);
    for (let i = 0; i < 3; i += 1) {
      const trial = await owner();
      expectError(
        await recover(ios(OTID, TID, { binding: await bindingOf(trial) })),
        400,
        'purchase_invalid',
      );
    }
    expect(stub.calls).toHaveLength(3);
    const fourth = await owner();
    expectError(
      await recover(ios(OTID, TID, { binding: await bindingOf(fourth) })),
      503,
      'pass_verification_unavailable',
    );
    expect(stub.calls).toHaveLength(3);
    const paid = await owner();
    await buyAndroid(paid);
    answer({ binding: await bindingOf(paid) });
    const calls = stub.calls.length;
    expectRecovered(await recover(android(TOKEN)), paid, false);
    expect(stub.calls).toHaveLength(calls + 1);
  });

  // The arrival clock is pinned per request on both runtimes: a request that names a day two
  // before the newest count is the one a long upload produces.
  it('refuses a request from two days before the newest count without asking the service', async () => {
    await start();
    const x = await owner();
    await buyAndroid(x);
    const y = await owner();
    await buyAndroid(y, TOKEN_2);
    at('2026-09-11T00:00:01.000Z');
    answer({ binding: await bindingOf(y) });
    expectRecovered(await recover(android(TOKEN_2)), y, false);
    const calls = stub.calls.length;
    at('2026-09-09T23:59:59.000Z');
    expectError(await recover(android(TOKEN)), 429, 'recover_limited');
    expect(stub.calls).toHaveLength(calls);
  });
});

describe('POST /passes/recover and the owner key', () => {
  it('kills the old owner key and the holder’s member keys in every club, not the members’', async () => {
    await start();
    const who = await owner();
    await buyAndroid(who);
    const clubs = [];
    for (const clientId of ['recover-club-1', 'recover-club-2']) {
      const reply = await server.api(`${ROOT}/clubs`, {
        token: who.token,
        body: { name: 'Family', nickname: 'Host', clientId },
      });
      expect(reply.status).toBe(201);
      clubs.push({
        id: reply.json.club.id as string,
        memberId: reply.json.member.id as string,
        token: reply.json.memberToken as string,
        path: `/clubs/${reply.json.club.id}/api/v1`,
      });
    }
    const first = clubs[0]!;
    await server.api(`${first.path}/settings`, {
      method: 'PATCH',
      token: first.token,
      body: { visibility: 'public' },
    });
    const member = await server.api(`${first.path}/join`, { body: { nickname: 'Friend' } });
    expect(member.status).toBe(201);
    answer({ binding: await bindingOf(who) });
    const fresh = expectRecovered(await recover(android(TOKEN)), who, false);
    expectError(await ownerReply(who), 401, 'unauthorized');
    for (const club of clubs) {
      expect((await server.api(`${club.path}/club`, { token: club.token })).status).toBe(401);
      const restored = await server.api(`${ROOT}/clubs/${club.id}/connect`, {
        token: fresh.token,
        body: {},
      });
      expect(restored.status).toBe(200);
      expect(restored.json.member.id).toBe(club.memberId);
      expect(
        (await server.api(`${club.path}/club`, { token: restored.json.memberToken })).status,
      ).toBe(200);
    }
    expect(
      (await server.api(`${first.path}/club`, { token: member.json.memberToken })).status,
    ).toBe(200);
  });

  it('marks another transaction of an iOS pass already on the contract once, and the same one never', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    answer({});
    const bought = await activate(who, ios(OTID, TID, { binding }));
    expect(bought.json.result).toBe('applied');
    const [pass] = await passesOf(who);
    const marks = async (): Promise<unknown[]> => {
      const reply = await server.api(`${ROOT}/admin/passes/${String(pass!.id)}`, {
        token: MANAGED_ADMIN_KEY,
      });
      expect(reply.status).toBe(200);
      return (reply.json.marks as Array<{ kind: string }>).map((mark) => mark.kind);
    };
    let current = expectRecovered(await recover(ios(OTID, TID, { binding })), who, false);
    expect(await marks()).toEqual([]);
    current = expectRecovered(await recover(ios(OTID, TID_2, { binding })), current, false);
    expect(await marks()).toEqual(['transaction_differs']);
    current = expectRecovered(await recover(ios(OTID, TID_2, { binding })), current, false);
    expect(await marks()).toEqual(['transaction_differs']);
    expect(await passesOf(current)).toHaveLength(1);
  });
});
