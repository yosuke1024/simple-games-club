/**
 * Refund re-checks (managed-clubs.md §9「返金」), on Node and on workerd alike, against a fake
 * verification service: when a request starts one, what each answer does to the row, and what
 * never starts one. A re-check starts with the request, and its answer does not wait for it —
 * a tracked promise on Node, `waitUntil` on Workers — so a test waits for its result: `settle()`
 * on Node, polling on Workers. Whether a re-check starts at all is decided before the answer leaves, so
 * "nothing started" is asserted at once. Every token, transaction id and order id is fabricated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { candidateId } from '../src/managed/pass.js';
import {
  MANAGED_ADMIN_KEY,
  PASS_PRODUCT,
  startServer,
  type PassOptions,
  type Reply,
  type TestServer,
} from './helpers.js';
import {
  appleProof,
  lookupOk,
  ok,
  startPassStub,
  type AnswerFields,
  type LookupFields,
  type PassStub,
  type StubAnswer,
  type StubCall,
} from './passStub.js';

const ROOT = '/api/v1/managed';
const DAY = 86_400_000;
const HOUR = 3_600_000;
const TOKEN = 'fake-purchase-token-0001';
const TOKEN_2 = 'fake-purchase-token-0002';
const TOKEN_3 = 'fake-purchase-token-0003';
const OTID = '2000000000000001';
const TID = '2000000000000002';
const ORDER = 'GPA.0000-0000-0000-00001';
/** The applied time of every pass bought at the start, and its fixed re-check points. */
const APPLIED = '2026-09-09T09:00:00.000Z';
const day = (n: number, extraMs = 0): string =>
  new Date(Date.parse(APPLIED) + n * DAY + extraMs).toISOString();
/** The only lines the re-checks may print: fixed strings, never an id or a reference. */
const FIXED_LINES = [
  'pass recheck failed',
  'pass recheck scheduling failed',
  'pass reference could not be opened',
  'pass verifier answered another product',
  ...['disabled', 'credential', 'origin', 'method', 'query', 'body', 'budget'].map(
    (code) => `pass verification refused: ${code}`,
  ),
];
const SENT = [TOKEN, TOKEN_2, TOKEN_3, OTID, TID, ORDER];

let server: TestServer;
let stub: PassStub;
let errors: ReturnType<typeof vi.spyOn>;
let printed: string[] = [];

interface Owner {
  id: string;
  token: string;
}

beforeEach(async () => {
  stub = await startPassStub();
  printed = [];
  errors = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    printed.push(JSON.stringify(args));
  });
});

afterEach(async () => {
  stub.release();
  await server?.close();
  await stub.close();
  expect(stub.problems).toEqual([]);
  // One fixed string per line, no second argument, and nothing the club was sent or keeps.
  for (const call of errors.mock.calls) {
    expect(call).toHaveLength(1);
    expect(FIXED_LINES).toContain(call[0]);
  }
  for (const secret of SENT) expect(printed.join('\n')).not.toContain(secret);
  vi.restoreAllMocks();
});

async function start(passes: Omit<PassOptions, 'stub'> = {}): Promise<void> {
  server = await startServer({ managed: true, passes: { stub, ...passes } });
}

const at = (iso: string): void => {
  server.clock.now = new Date(iso);
};

let references = 0;
async function owner(): Promise<Owner> {
  references += 1;
  const reply = await server.api(`${ROOT}/admin/owners`, {
    token: MANAGED_ADMIN_KEY,
    body: { reference: `recheck_owner_${references}`, plan: 'trial', validUntil: null },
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

const android = (token: string) => ({ platform: 'android', purchaseToken: token });
const ios = (otid: string, tid: string, binding: string) => ({
  platform: 'ios',
  signedTransaction: appleProof({ otid, tid, appAccountToken: binding }),
});

async function bindingOf(who: Owner): Promise<string> {
  const reply = await server.api(`${ROOT}/passes`, { token: who.token });
  expect(reply.status).toBe(200);
  return reply.json.binding as string;
}

/** A purchase applied through the route; returns its pass id. */
async function buy(
  who: Owner,
  proof: (binding: string) => unknown,
  fields: AnswerFields = {},
): Promise<string> {
  const binding = await bindingOf(who);
  stub.respond((call) => ok(call, { binding, ...fields }));
  const reply = await activate(who, proof(binding));
  expect(reply.status).toBe(200);
  expect(reply.json.result).toBe('applied');
  const rows = (await server.api(`${ROOT}/passes`, { token: who.token })).json.passes as Array<{
    id: string;
  }>;
  return rows.at(-1)!.id;
}

interface PassRecord {
  id: string;
  state: string;
  startsAt: string;
  endsAt: string;
  acknowledged: boolean;
  verifiedAt: string;
  nextCheck: string | null;
  checkFailures: number;
}

const admin = (path: string, init: { method?: string; body?: unknown } = {}) =>
  server.api(`${ROOT}${path}`, { token: MANAGED_ADMIN_KEY, ...init });
const passOf = async (id: string): Promise<PassRecord> =>
  (await admin(`/admin/passes/${id}`)).json.pass as PassRecord;
const marksOf = async (id: string): Promise<string[]> =>
  ((await admin(`/admin/passes/${id}`)).json.marks as Array<{ kind: string }>).map((m) => m.kind);
const expiryOf = async (who: Owner): Promise<string | null> =>
  (await admin(`/admin/owners/${who.id}`)).json.owner.validUntil;
const ownerRead = (who: Owner): Promise<Reply> => server.api(`${ROOT}/owner`, { token: who.token });
const rechecks = (): StubCall[] => stub.calls.filter((call) => call.kind === 'recheck');

/**
 * Polls until `done` holds, about ten seconds at most. On Node it first waits for the started
 * re-checks, unless the stub holds them (`settle: false`), when that would never return.
 */
async function eventually<T>(
  read: () => Promise<T> | T,
  done: (value: T) => boolean,
  options: { settle: boolean } = { settle: true },
): Promise<T> {
  if (options.settle) await server.settle();
  const until = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Waits for the re-check calls to reach `count`, then for `id`'s row to leave `lease`. */
async function rechecked(id: string, count: number): Promise<PassRecord> {
  const calls = await eventually(
    () => rechecks().length,
    (n) => n >= count,
  );
  expect(calls).toBe(count);
  return eventually(
    () => passOf(id),
    (pass) => pass.verifiedAt === server.clock.now.toISOString() || !isLease(pass),
  );
}

/** A row's `nextCheck` while a started re-check holds it: an hour after the request. */
const isLease = (pass: PassRecord): boolean =>
  pass.nextCheck === new Date(server.clock.now.getTime() + HOUR).toISOString();

/** Answers every lookup with what the store holds, changed by `fields`. */
const lookups = (fields: LookupFields | ((call: StubCall) => LookupFields)): void =>
  stub.respondLookup((call) =>
    lookupOk(call, stub.store, typeof fields === 'function' ? fields(call) : fields),
  );
/** Answers every lookup with one of the service's fixed answers. */
const fixedLookups = (answer: StubAnswer): void => stub.respondLookup(() => answer);

describe('when a re-check starts', { timeout: 60_000 }, () => {
  it('asks at the first point, three days after applying, from an owner request', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    const iosOwner = await owner();
    const onIos = await buy(iosOwner, (binding) => ios(OTID, TID, binding));
    expect((await passOf(id)).nextCheck).toBe(day(3));

    at(day(3, -1));
    expect((await ownerRead(who)).status).toBe(200);
    expect((await ownerRead(iosOwner)).status).toBe(200);
    await server.settle();
    expect(rechecks()).toEqual([]);

    at(day(3));
    expect((await ownerRead(who)).status).toBe(200);
    const pass = await rechecked(id, 1);
    expect(rechecks()[0]).toEqual({
      v: 1,
      kind: 'recheck',
      lookup: { platform: 'android', environment: 'production', reference: TOKEN },
    });
    expect(pass).toMatchObject({
      state: 'applied',
      acknowledged: true,
      verifiedAt: day(3),
      nextCheck: day(17),
      checkFailures: 0,
    });

    // iOS is looked up by the transaction applied, not the original one.
    expect((await ownerRead(iosOwner)).status).toBe(200);
    const iosPass = await rechecked(onIos, 2);
    expect(rechecks()[1]!.lookup).toEqual({
      platform: 'ios',
      environment: 'production',
      reference: TID,
    });
    expect(iosPass).toMatchObject({ verifiedAt: day(3), nextCheck: day(17), checkFailures: 0 });
  });

  it('asks from a member request to one of the holder’s clubs', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    const created = await server.api(`${ROOT}/clubs`, {
      token: who.token,
      body: { name: 'Family', nickname: 'Host', clientId: 'recheck-club-1' },
    });
    expect(created.status).toBe(201);
    await server.settle();
    expect(rechecks()).toEqual([]);
    at(day(3));
    const read = await server.api(`/clubs/${created.json.club.id}/api/v1/club`, {
      token: created.json.memberToken,
    });
    expect(read.status).toBe(200);
    const pass = await rechecked(id, 1);
    expect(pass).toMatchObject({ verifiedAt: day(3), nextCheck: day(17) });
  });

  it('waits six hours more for an Android purchase not yet acknowledged', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: false });
    expect((await passOf(id)).nextCheck).toBe(day(3, 6 * HOUR));
    at(day(3, 6 * HOUR - 1));
    await ownerRead(who);
    await server.settle();
    expect(rechecks()).toEqual([]);
    at(day(3, 6 * HOUR));
    lookups({ acknowledged: true });
    await ownerRead(who);
    const pass = await rechecked(id, 1);
    expect(pass).toMatchObject({ acknowledged: true, nextCheck: day(17), checkFailures: 0 });
  });

  it('keeps to the fixed points: one check for a contract idle for weeks, none after day 90', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    const steps: Array<[number, string | null]> = [
      [3, day(17)],
      // Idle past day 31: one check, then the next point after it.
      [40, day(45)],
      [45, day(59)],
      [59, day(73)],
      [73, day(87)],
      [87, day(90)],
      [90, null],
    ];
    let count = 0;
    let previous = day(3);
    for (const [n, next] of steps) {
      if (previous === day(n)) {
        // Just before a point nothing is due.
        at(day(n, -HOUR));
        await ownerRead(who);
        await server.settle();
        expect(rechecks()).toHaveLength(count);
      }
      if (next !== null) previous = next;
      at(day(n));
      await ownerRead(who);
      count += 1;
      const pass = await rechecked(id, count);
      expect([n, pass.verifiedAt, pass.nextCheck]).toEqual([n, day(n), next]);
    }
    at(day(200));
    await ownerRead(who);
    await server.settle();
    expect(rechecks()).toHaveLength(count);
  });

  it('asks a contract nobody reached once, however late: past day 90 that check is the last', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    // No request for 120 days: the day-3 check is still owed, and it is not dropped.
    at(day(120));
    await ownerRead(who);
    const pass = await rechecked(id, 1);
    expect(pass).toMatchObject({ state: 'applied', verifiedAt: day(120), nextCheck: null });
    at(day(121));
    await ownerRead(who);
    await server.settle();
    at(day(200));
    await ownerRead(who);
    await server.settle();
    expect(rechecks()).toHaveLength(1);
  });

  it('applies the refund that late check finds, whenever the refund was made', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    expect(await expiryOf(who)).toBe('2027-09-09T09:00:00.000Z');
    lookups({ state: 'refunded' });
    at(day(120));
    await ownerRead(who);
    const pass = await eventually(
      () => passOf(id),
      (row) => row.state === 'revoked',
    );
    expect(pass).toMatchObject({ state: 'revoked', verifiedAt: day(120), nextCheck: null });
    // The 120 days used are kept; the rest of the pass is taken.
    expect(await expiryOf(who)).toBe(day(120));
    expect(await marksOf(id)).toEqual([]);
  });

  it('starts at most two from one request, and each row once while its lease holds', async () => {
    await start();
    const who = await owner();
    const ids = [
      await buy(who, () => android(TOKEN), { acknowledged: true }),
      await buy(who, () => android(TOKEN_2), { acknowledged: true }),
      await buy(who, () => android(TOKEN_3), { acknowledged: true }),
    ];
    stub.hold();
    at(day(3));
    await ownerRead(who);
    // Decided before the answer: two rows leased for an hour, the third still due.
    const leased = await Promise.all(ids.map(passOf));
    expect(leased.map((pass) => pass.nextCheck)).toEqual([day(3, HOUR), day(3, HOUR), day(3)]);
    // A second request a second later leases the third, and asks nothing again of the first two.
    at(day(3, 1000));
    await ownerRead(who);
    at(day(3, 2000));
    await ownerRead(who);
    expect((await passOf(ids[2]!)).nextCheck).toBe(day(3, 1000 + HOUR));
    await eventually(
      () => rechecks().length,
      (n) => n >= 3,
      { settle: false },
    );
    stub.release();
    const done = await eventually(
      () => Promise.all(ids.map(passOf)),
      (passes) => passes.every((pass) => pass.nextCheck === day(17)),
    );
    expect(done.map((pass) => pass.nextCheck)).toEqual([day(17), day(17), day(17)]);
    expect(
      rechecks()
        .map((call) => call.lookup!.reference)
        .sort(),
    ).toEqual([TOKEN, TOKEN_2, TOKEN_3].sort());
  });

  it('stops at the day cap and starts again in the next UTC day of the request', async () => {
    // At 3 % the re-check cap is 13 a UTC day. A held answer keeps each lease unanswered, so
    // the same row is leased again every hour and spends a unit each time.
    await start({ capPercent: 3 });
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    stub.hold();
    for (let hour = 0; hour < 13; hour += 1) {
      at(day(3, hour * HOUR));
      await ownerRead(who);
      expect([hour, (await passOf(id)).nextCheck]).toEqual([hour, day(3, (hour + 1) * HOUR)]);
    }
    for (const late of [day(3, 13 * HOUR), '2026-09-12T23:59:59.999Z']) {
      at(late);
      await ownerRead(who);
      // Due, but the cap is reached: nothing leased, nothing started.
      expect((await passOf(id)).nextCheck).toBe(day(3, 13 * HOUR));
    }
    await eventually(
      () => rechecks().length,
      (n) => n >= 13,
      { settle: false },
    );
    expect(rechecks()).toHaveLength(13);
    at('2026-09-13T00:00:00.000Z');
    await ownerRead(who);
    expect((await passOf(id)).nextCheck).toBe('2026-09-13T01:00:00.000Z');
    expect(
      await eventually(
        () => rechecks().length,
        (n) => n >= 14,
        { settle: false },
      ),
    ).toBe(14);
    stub.release();
    const pass = await eventually(
      () => passOf(id),
      (p) => p.nextCheck === day(17),
    );
    expect(pass.nextCheck).toBe(day(17));
    expect(rechecks()).toHaveLength(14);
  });

  it('starts the two due earliest, whatever their ids', async () => {
    await start();
    const who = await owner();
    // Ordered by id, the latest bought is the middle one: picked by id either way, never by time.
    const [low, middle, high] = [TOKEN, TOKEN_2, TOKEN_3].sort((a, b) => {
      const [x, y] = [a, b].map((t) => candidateId('android', 'production', PASS_PRODUCT, t));
      return x! < y! ? -1 : 1;
    });
    at(APPLIED);
    const first = await buy(who, () => android(low!), { acknowledged: true });
    at(day(0, HOUR));
    const second = await buy(who, () => android(high!), { acknowledged: true });
    at(day(0, 2 * HOUR));
    const latest = await buy(who, () => android(middle!), { acknowledged: true });
    stub.hold();
    at(day(3, 2 * HOUR));
    await ownerRead(who);
    // Decided before the answer: the two earliest leased, the latest still due at its point.
    expect(
      await Promise.all([first, second, latest].map(async (id) => (await passOf(id)).nextCheck)),
    ).toEqual([day(3, 3 * HOUR), day(3, 3 * HOUR), day(3, 2 * HOUR)]);
  });

  it('starts a contract’s own due passes, never another contract’s', async () => {
    await start();
    const other = await owner();
    const others = [
      await buy(other, () => android(TOKEN), { acknowledged: true }),
      await buy(other, () => android(TOKEN_2), { acknowledged: true }),
    ];
    at(day(0, HOUR));
    const who = await owner();
    const id = await buy(who, () => android(TOKEN_3), { acknowledged: true });
    stub.hold();
    // The other contract's two passes have been due an hour longer.
    at(day(3, HOUR));
    await ownerRead(who);
    expect((await passOf(id)).nextCheck).toBe(day(3, 2 * HOUR));
    for (const pass of others) expect((await passOf(pass)).nextCheck).toBe(day(3));
    stub.release();
    expect(await rechecked(id, 1)).toMatchObject({ verifiedAt: day(3, HOUR) });
    expect(rechecks().map((call) => call.lookup!.reference)).toEqual([TOKEN_3]);
  });
});

describe('the requests that start one', { timeout: 60_000 }, () => {
  /** A contract with one pass due now, the clock at its first point. */
  async function due(who?: Owner): Promise<{ who: Owner; id: string }> {
    const holder = who ?? (await owner());
    const id = await buy(holder, () => android(TOKEN), { acknowledged: true });
    at(day(3));
    return { who: holder, id };
  }

  async function startedOnce(id: string): Promise<void> {
    const pass = await rechecked(id, 1);
    expect(pass).toMatchObject({ verifiedAt: day(3), nextCheck: day(17) });
  }

  it('GET /owner', async () => {
    await start();
    const { who, id } = await due();
    expect((await ownerRead(who)).status).toBe(200);
    await startedOnce(id);
  });

  it('GET /passes', async () => {
    await start();
    const { who, id } = await due();
    expect((await server.api(`${ROOT}/passes`, { token: who.token })).status).toBe(200);
    await startedOnce(id);
  });

  it('POST /passes/activate', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    const { id } = await due(who);
    stub.respond((call) => ok(call, { binding }));
    expect((await activate(who, android(TOKEN_2))).json.result).toBe('applied');
    await startedOnce(id);
  });

  it('POST /trial with an existing key', async () => {
    await start();
    const key = 'ab'.repeat(32);
    const created = await server.api(`${ROOT}/trial`, { token: key, body: {} });
    expect(created.status).toBe(201);
    const { id } = await due({ id: created.json.owner.id, token: key });
    expect((await server.api(`${ROOT}/trial`, { token: key, body: {} })).status).toBe(200);
    await startedOnce(id);
  });

  it('POST /clubs', async () => {
    await start();
    const { who, id } = await due();
    const created = await server.api(`${ROOT}/clubs`, {
      token: who.token,
      body: { name: 'Family', nickname: 'Host', clientId: 'recheck-club-2' },
    });
    expect(created.status).toBe(201);
    await startedOnce(id);
  });

  it('POST /clubs/:id/connect', async () => {
    await start();
    const who = await owner();
    const created = await server.api(`${ROOT}/clubs`, {
      token: who.token,
      body: { name: 'Family', nickname: 'Host', clientId: 'recheck-club-3' },
    });
    expect(created.status).toBe(201);
    const { id } = await due(who);
    const connected = await server.api(`${ROOT}/clubs/${created.json.club.id}/connect`, {
      token: who.token,
      body: {},
    });
    expect(connected.status).toBe(200);
    await startedOnce(id);
  });

  it('a club request the lapsed contract’s gate refuses', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    const clubs: string[] = [];
    for (const clientId of ['recheck-club-4', 'recheck-club-5']) {
      const created = await server.api(`${ROOT}/clubs`, {
        token: who.token,
        body: { name: 'Family', nickname: 'Host', clientId },
      });
      expect(created.status).toBe(201);
      clubs.push(created.json.club.id);
    }
    const lowered = await admin(`/admin/owners/${who.id}`, {
      method: 'PATCH',
      body: { validUntil: '2026-09-10T00:00:00.000Z', force: true },
    });
    expect(lowered.status).toBe(200);
    at(day(3));
    // The second club is not the floor club: a lapsed contract's records stop there.
    const refused = await server.api(`/clubs/${clubs[1]}/api/v1/challenges`, { body: {} });
    expect(refused.status).toBe(403);
    expect(refused.json.error.code).toBe('subscription_inactive');
    await startedOnce(id);
  });

  it('not recover, the operator routes or the public directory', async () => {
    await start();
    const { who, id } = await due();
    const recovered = await server.api(`${ROOT}/passes/recover`, {
      body: android('fake-purchase-token-0099'),
      headers: { 'X-Forwarded-For': '192.0.2.50' },
    });
    expect(recovered.status).toBe(404);
    expect((await admin(`/admin/passes/${id}`)).status).toBe(200);
    expect((await admin(`/admin/owners/${who.id}`)).status).toBe(200);
    expect((await admin('/admin/stats')).status).toBe(200);
    expect((await admin('/admin/passes?filter=marked')).status).toBe(200);
    expect((await server.api(`${ROOT}/directory`)).status).toBe(200);
    // Decided before each answer: the row is still due and nothing was asked.
    expect((await passOf(id)).nextCheck).toBe(day(3));
    await server.settle();
    expect(stub.calls).toHaveLength(1);
    // It was due all along.
    await ownerRead(who);
    await startedOnce(id);
  });

  it('not a recovery that finds the contract by one of its due passes', async () => {
    await start();
    const who = await owner();
    const binding = await bindingOf(who);
    const recovered = await buy(who, () => android(TOKEN), { acknowledged: true });
    const other = await buy(who, () => android(TOKEN_2), { acknowledged: true });
    at(day(3));
    stub.respond((call) => ok(call, { binding, acknowledged: true }));
    const reply = await server.api(`${ROOT}/passes/recover`, {
      body: android(TOKEN),
      headers: { 'X-Forwarded-For': '192.0.2.51' },
    });
    expect(reply.status).toBe(200);
    // Decided before the answer: neither pass was leased.
    expect((await passOf(other)).nextCheck).toBe(day(3));
    expect((await passOf(recovered)).nextCheck).toBe(day(3));
    await server.settle();
    expect(rechecks()).toEqual([]);
    // Both were due all along: the recovered key's first request starts them.
    expect((await ownerRead({ id: who.id, token: reply.json.ownerToken })).status).toBe(200);
    expect(await rechecked(other, 2)).toMatchObject({ verifiedAt: day(3), nextCheck: day(17) });
  });

  it('not an owner request the owner limit refuses', async () => {
    await start();
    const { who, id } = await due();
    // Sixty requests a minute, all just before the pass is due.
    at(day(3, -1));
    for (let n = 0; n < 60; n += 1) expect((await ownerRead(who)).status).toBe(200);
    at(day(3));
    expect((await ownerRead(who)).status).toBe(429);
    expect((await passOf(id)).nextCheck).toBe(day(3));
    await server.settle();
    expect(rechecks()).toEqual([]);
    at(day(3, 60_000));
    expect((await ownerRead(who)).status).toBe(200);
    expect(await rechecked(id, 1)).toMatchObject({
      verifiedAt: day(3, 60_000),
      nextCheck: day(17),
    });
  });
});

describe('what each answer does', { timeout: 60_000 }, () => {
  it('a refund: the unexpired part is taken once, and a revoked row is not asked again', async () => {
    await start();
    const who = await owner();
    const first = await buy(who, () => android(TOKEN), { acknowledged: true, orderId: ORDER });
    const later = await buy(who, () => android(TOKEN_2), { acknowledged: true });
    expect(await expiryOf(who)).toBe('2028-09-09T09:00:00.000Z');
    lookups((call) => (call.lookup!.reference === TOKEN ? { state: 'refunded' } : {}));
    at(day(3));
    await ownerRead(who);
    await eventually(
      () => passOf(first),
      (pass) => pass.state === 'revoked',
    );
    await rechecked(later, 2);
    // 362 days were left of the first pass.
    expect(await expiryOf(who)).toBe('2027-09-13T09:00:00.000Z');
    expect(await passOf(first)).toMatchObject({
      state: 'revoked',
      verifiedAt: day(3),
      nextCheck: null,
    });
    expect(await passOf(later)).toMatchObject({
      state: 'applied',
      startsAt: day(3),
      endsAt: '2027-09-13T09:00:00.000Z',
      nextCheck: day(17),
    });
    expect(await marksOf(first)).toEqual([]);
    at(day(3, HOUR));
    await ownerRead(who);
    at(day(20));
    await ownerRead(who);
    await rechecked(later, 3);
    expect(rechecks().filter((call) => call.lookup!.reference === TOKEN)).toHaveLength(1);
    expect(await expiryOf(who)).toBe('2027-09-13T09:00:00.000Z');
  });

  it('a refund where the ledger is not consistent goes to review, taking nothing', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    const lowered = await admin(`/admin/owners/${who.id}`, {
      method: 'PATCH',
      body: { validUntil: '2027-01-01T00:00:00.000Z', force: true },
    });
    expect(lowered.status).toBe(200);
    lookups({ state: 'refunded' });
    at(day(3));
    await ownerRead(who);
    await eventually(
      () => passOf(id),
      (pass) => pass.state === 'revoked',
    );
    expect(await expiryOf(who)).toBe('2027-01-01T00:00:00.000Z');
    expect(await marksOf(id)).toEqual(['refund_review']);
  });

  it('a refund on a consistent contract that carries force_lowered is subtracted', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    expect(
      (
        await admin(`/admin/owners/${who.id}`, {
          method: 'PATCH',
          body: { validUntil: '2028-01-01T00:00:00.000Z' },
        })
      ).status,
    ).toBe(200);
    // Lowered with force, but not below the pass's end: still consistent.
    expect(
      (
        await admin(`/admin/owners/${who.id}`, {
          method: 'PATCH',
          body: { validUntil: '2027-12-01T00:00:00.000Z', force: true },
        })
      ).status,
    ).toBe(200);
    lookups({ state: 'refunded' });
    at(day(3));
    await ownerRead(who);
    await eventually(
      () => passOf(id),
      (pass) => pass.state === 'revoked',
    );
    expect(await expiryOf(who)).toBe('2026-12-04T00:00:00.000Z');
    expect(await marksOf(id)).toEqual([]);
  });

  it('a configuration answer for eight days: still scheduled, no failure, no mark', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    fixedLookups({ status: 401, body: { error: 'credential' } });
    for (let n = 3; n < 11; n += 1) {
      at(day(n));
      await ownerRead(who);
      const pass = await rechecked(id, n - 2);
      expect([n, pass.nextCheck, pass.checkFailures, pass.verifiedAt]).toEqual([
        n,
        day(n + 1),
        0,
        APPLIED,
      ]);
    }
    expect(await marksOf(id)).toEqual([]);
    expect(errors.mock.calls.map((call: unknown[]) => call[0])).toEqual(
      new Array(8).fill('pass verification refused: credential'),
    );
    lookups({});
    at(day(11));
    await ownerRead(who);
    const pass = await rechecked(id, 9);
    expect(pass).toMatchObject({ verifiedAt: day(11), nextCheck: day(17), checkFailures: 0 });
  });

  it('another product, or the budget, waits a day without counting', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    lookups({ impossibleProductId: 'another_product' });
    at(day(3));
    await ownerRead(who);
    let pass = await rechecked(id, 1);
    expect([pass.nextCheck, pass.checkFailures]).toEqual([day(4), 0]);
    fixedLookups({ status: 429, body: { error: 'budget' } });
    at(day(4));
    await ownerRead(who);
    pass = await rechecked(id, 2);
    expect([pass.nextCheck, pass.checkFailures]).toEqual([day(5), 0]);
    expect(errors.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      'pass verifier answered another product',
      'pass verification refused: budget',
    ]);
  });

  it('an answer that waits a day keeps the failures counted so far', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    fixedLookups({ status: 503, body: { error: 'purchase-unavailable' } });
    at(day(3));
    await ownerRead(who);
    expect((await rechecked(id, 1)).checkFailures).toBe(1);
    const waits: Array<() => void> = [
      () => fixedLookups({ status: 401, body: { error: 'credential' } }),
      () => lookups({ impossibleProductId: 'another_product' }),
      () => fixedLookups({ status: 429, body: { error: 'budget' } }),
    ];
    for (const [n, script] of waits.entries()) {
      script();
      at(day(4 + n));
      await ownerRead(who);
      const pass = await rechecked(id, n + 2);
      expect([n, pass.checkFailures, pass.nextCheck]).toEqual([n, 1, day(5 + n)]);
    }
  });

  it('records the acknowledgement as the store answers it', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    lookups({ acknowledged: false });
    at(day(3));
    await ownerRead(who);
    expect(await rechecked(id, 1)).toMatchObject({ acknowledged: false, nextCheck: day(17) });
    lookups({ acknowledged: true });
    at(day(17));
    await ownerRead(who);
    expect(await rechecked(id, 2)).toMatchObject({ acknowledged: true, nextCheck: day(31) });
  });

  it('expects the product of the pass’s own platform', async () => {
    // The Android product is the one the fake service answers; the iOS one differs.
    await start({ products: { ios: 'club_pass_ios_only', android: PASS_PRODUCT } });
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    at(day(3));
    await ownerRead(who);
    expect(await rechecked(id, 1)).toMatchObject({
      verifiedAt: day(3),
      nextCheck: day(17),
      checkFailures: 0,
    });
    expect(errors).not.toHaveBeenCalled();
  });

  it('seven failures in a row: the operator’s mark, and no more re-checks', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    // Every kind of failure counts the same: unavailable, pending, a malformed answer, a drop.
    const failures: StubAnswer[] = [
      { status: 503, body: { error: 'purchase-unavailable' } },
      { status: 503, body: { error: 'purchase-unavailable' } },
      { status: 200, body: { not: 'an answer' } },
      { status: 503, body: { error: 'purchase-unavailable' } },
      'drop',
      { status: 503, body: { error: 'purchase-unavailable' } },
    ];
    for (let n = 0; n < 7; n += 1) {
      const answer = failures[n];
      if (answer === undefined) lookups({ state: 'pending' });
      else fixedLookups(answer);
      at(day(3 + n));
      await ownerRead(who);
      const pass = await rechecked(id, n + 1);
      expect([n, pass.checkFailures, pass.nextCheck]).toEqual([
        n,
        n + 1,
        n < 6 ? day(4 + n) : null,
      ]);
    }
    expect(await marksOf(id)).toEqual(['recheck_gave_up']);
    expect((await passOf(id)).state).toBe('applied');
    lookups({});
    at(day(17));
    await ownerRead(who);
    await server.settle();
    expect(rechecks()).toHaveLength(7);
  });

  it('a success after failures starts the count again', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    fixedLookups({ status: 503, body: { error: 'purchase-unavailable' } });
    at(day(3));
    await ownerRead(who);
    expect((await rechecked(id, 1)).checkFailures).toBe(1);
    lookups({});
    at(day(4));
    await ownerRead(who);
    expect(await rechecked(id, 2)).toMatchObject({ checkFailures: 0, nextCheck: day(17) });
  });

  it('not found, or invalid: the operator’s mark, no failure, no refund, no more re-checks', async () => {
    await start();
    const cases: Array<[string, StubAnswer, string]> = [
      [TOKEN, { status: 404, body: { error: 'purchase-not-found' } }, 'store_not_found'],
      [TOKEN_2, { status: 400, body: { error: 'purchase-invalid' } }, 'store_invalid'],
    ];
    const bought: Array<{ who: Owner; id: string; expiry: string | null; mark: string }> = [];
    for (const [token, , mark] of cases) {
      const who = await owner();
      const id = await buy(who, () => android(token), { acknowledged: true });
      bought.push({ who, id, expiry: await expiryOf(who), mark });
    }
    stub.respondLookup((call) => cases.find(([token]) => token === call.lookup!.reference)![1]);
    at(day(3));
    let count = 0;
    for (const { who, id, expiry, mark } of bought) {
      await ownerRead(who);
      count += 1;
      const pass = await rechecked(id, count);
      expect([mark, pass.state, pass.checkFailures, pass.nextCheck]).toEqual([
        mark,
        'applied',
        0,
        null,
      ]);
      expect(await marksOf(id)).toEqual([mark]);
      expect(await expiryOf(who)).toBe(expiry);
    }
    at(day(17));
    for (const { who } of bought) await ownerRead(who);
    await server.settle();
    expect(rechecks()).toHaveLength(2);
  });
});

describe('what does not stop or start re-checks', { timeout: 60_000 }, () => {
  it('a server without the pass settings asks nothing; with them again it does', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    await server.reopen({ passes: null });
    at(day(3));
    await ownerRead(who);
    await server.api(`${ROOT}/passes`, { token: who.token });
    expect((await passOf(id)).nextCheck).toBe(day(3));
    await server.settle();
    expect(rechecks()).toEqual([]);
    await server.reopen({ passes: { stub } });
    await ownerRead(who);
    expect(await rechecked(id, 1)).toMatchObject({ verifiedAt: day(3), nextCheck: day(17) });
  });

  it('a server that reaches the service but lacks a secret asks nothing', async () => {
    await start();
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    // The address (or the binding) is there, the sealing secret is not: passes are off.
    await server.reopen({ passes: { stub, omit: ['CLUB_PASS_SEALING_SECRET'] } });
    at(day(3));
    expect((await ownerRead(who)).status).toBe(200);
    // Decided before the answer: no lease. This is the line that can fail on both runtimes.
    expect((await passOf(id)).nextCheck).toBe(day(3));
    // Node waits for anything started; on Workers `settle()` returns at once, so there the
    // next line only repeats what the missing lease already showed.
    await server.settle();
    expect(rechecks()).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
  });

  it('ended sales', async () => {
    await start({ sales: 'ended' });
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true });
    at(day(3));
    await ownerRead(who);
    expect(await rechecked(id, 1)).toMatchObject({ verifiedAt: day(3), nextCheck: day(17) });
  });

  it('test purchases refused after a test pass was applied', async () => {
    await start({ testPurchases: 'accept' });
    const who = await owner();
    const id = await buy(who, () => android(TOKEN), { acknowledged: true, environment: 'test' });
    await server.reopen({ passes: { stub } });
    at(day(3));
    await ownerRead(who);
    expect(await rechecked(id, 1)).toMatchObject({ verifiedAt: day(3), nextCheck: day(17) });
    expect(rechecks()[0]!.lookup).toEqual({
      platform: 'android',
      environment: 'test',
      reference: TOKEN,
    });
  });
});
