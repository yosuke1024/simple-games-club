/**
 * The registry's side of the floor and the stopped mark, against a recorded tenant: the
 * answer text at the transport boundary, and floor choice with a reservation that never
 * finished (no HTTP path leaves one behind on purpose); and, over a real tenant, an approval
 * interrupted between its two statements. Node only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { hashToken } from '../src/auth/tokens.js';
import { openDatabase, type NodeDatabase } from '../src/db/database.js';
import { Store } from '../src/db/store.js';
import type { ApiRequest, ApiResponse } from '../src/http/api.js';
import { createManagedApi } from '../src/managed/api.js';
import { ManagedStore, type ManagedClub } from '../src/managed/store.js';
import {
  ManagedTenant,
  managedMemberToken,
  type ManagedSession,
  type ManagedTransport,
} from '../src/managed/tenant.js';

const databases: NodeDatabase[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

const OWNER_ID = 'o_floor0000001';
const NOW = new Date('2026-10-23T12:00:00.000Z');
const SECRET = 'test-managed-secret-0123456789abcdef';
const VALID = '2026-11-23T12:00:00.000Z';
const EXPIRED = new Date(NOW.getTime() - 1).toISOString();
const CREATED = '2026-01-01T00:00:00.000Z';

// What the tenant wrote, character for character: escapes, a line separator, astral
// characters and markup must all reach remote-signaling as they left the tenant.
const tenantText = (clubId: string): string =>
  JSON.stringify({
    v: 1,
    club: { id: clubId, name: 'Fake "Club" \\ </script>   \u{1F3B2}', createdAt: CREATED },
    allowedGameIds: ['fake-game'],
    members: [{ id: 'm_fake1', nickname: 'Fake é́ \u{1F600}', role: 'owner', joinedAt: CREATED }],
  });
const markedText = (clubId: string): string => {
  const text = tenantText(clubId);
  const end = `"createdAt":"${CREATED}"}`;
  expect(text.split(end)).toHaveLength(2);
  return text.replace(end, `"createdAt":"${CREATED}","stopped":true}`);
};

function apiRequest(method: string, path: string, input?: unknown): ApiRequest {
  const encoded = new TextEncoder().encode(input === undefined ? '' : JSON.stringify(input));
  return {
    method,
    url: new URL(`https://managed.example.test${path}`),
    header: (name) => (name === 'authorization' ? 'Bearer owner-token' : undefined),
    clientIp: '192.0.2.1',
    origin: 'https://managed.example.test',
    now: NOW,
    body: {
      contentType: 'application/json',
      contentLength: String(encoded.byteLength),
      async *chunks() {
        yield encoded;
      },
    },
  };
}

function harness(validUntil: string) {
  const database = openDatabase(':memory:');
  databases.push(database);
  const store = new ManagedStore(database.driver);
  store.addOwner({
    id: OWNER_ID,
    reference: 'fixture',
    plan: 'basic',
    tokenHash: hashToken(SECRET, 'owner-token'),
    createdAt: NOW.toISOString(),
    validUntil,
    credentialVersion: 1,
  });
  const calls: string[] = [];
  // What the tenant says about an approval (would it add a member?), and every question.
  const admission: { reply: boolean | Error } = { reply: false };
  const admits: Array<{ id: string; requestId: string; now: Date }> = [];
  // Every describe() the registry made, by club id: a tenant read like any other call.
  const describes: string[] = [];
  // Every authorizeOwner() the registry made: club id and token.
  const owners: string[] = [];
  // Further tokens the stub accepts as an owner's.
  const ownerTokens = new Set<string>();
  const reserve = (
    id: string,
    ready: boolean,
    memberCount = 1,
    ownerId = OWNER_ID,
  ): ManagedClub => {
    const club: ManagedClub = {
      id,
      ownerId,
      clientId: `client-${id}`,
      name: 'Club',
      nickname: 'Owner',
      createdAt: CREATED,
      memberCount,
      status: 'provisioning',
      visibility: 'private',
      approvalRequired: false,
      allowedGameIds: null,
    };
    store.reserveClub(club);
    if (ready) {
      store.syncClub(id, {
        name: 'Club',
        memberCount,
        settings: { visibility: 'public', approvalRequired: false, allowedGameIds: null },
      });
    }
    return club;
  };
  const session = (id: string): ManagedSession => ({
    club: { id, name: 'Club', createdAt: CREATED },
    member: { id: 'm_fake1', nickname: 'Owner', role: 'owner', joinedAt: CREATED },
    memberToken: 'fake-member-token',
  });
  const transport: ManagedTransport = {
    initialize: async (input) => {
      calls.push(`initialize ${input.club.id}`);
      return session(input.club.id);
    },
    connect: async (id) => {
      calls.push(`connect ${id}`);
      return session(id);
    },
    rekeyOwner: async () => {
      throw new Error('unused');
    },
    // The harness's owner token is an owner of every club; any other token is not, unless
    // a test adds it to ownerTokens (a second owner of the club).
    authorizeOwner: async (id, token) => {
      owners.push(`${id} ${token}`);
      return token === 'owner-token' || ownerTokens.has(token);
    },
    admits: async (id, requestId, now) => {
      admits.push({ id, requestId, now });
      if (admission.reply instanceof Error) throw admission.reply;
      return admission.reply;
    },
    describe: async (id) => {
      describes.push(id);
      return {
        name: 'Club',
        memberCount: store.club(id)!.memberCount,
        settings: { visibility: 'public', approvalRequired: false, allowedGameIds: null },
      };
    },
    request: async (id, request): Promise<ApiResponse> => {
      calls.push(`${request.method} ${id} ${request.url.pathname}`);
      const text = request.url.pathname.startsWith('/api/v1/online-membership')
        ? tenantText(id)
        : '{}';
      return {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(new TextEncoder().encode(text).byteLength),
        },
        body: text,
      };
    },
  };
  const api = createManagedApi({
    store,
    config: { secret: SECRET, adminKey: 'test-managed-admin-0123456789abcdef', corsOrigins: [] },
    transport,
  });
  return {
    store,
    calls,
    admission,
    admits,
    describes,
    owners,
    ownerTokens,
    reserve,
    approve: (
      id: string,
      segment: string,
      query = '',
      shape: (request: ApiRequest) => ApiRequest = (request) => request,
    ) =>
      api.handle(
        shape(
          apiRequest('POST', `/clubs/${id}/api/v1/join-requests/${segment}/approve${query}`, {}),
        ),
      ),
    join: (id: string, shape: (request: ApiRequest) => ApiRequest = (request) => request) =>
      api.handle(shape(apiRequest('POST', `/clubs/${id}/api/v1/join`, { nickname: 'Fake' }))),
    status: (id: string) =>
      api.handle(
        apiRequest('POST', `/clubs/${id}/api/v1/online-membership/status`, {
          memberIds: ['m_fake1'],
        }),
      ),
    identity: (id: string) =>
      api.handle(apiRequest('GET', `/clubs/${id}/api/v1/online-membership`)),
    record: (id: string) =>
      api.handle(apiRequest('POST', `/clubs/${id}/api/v1/rankings/results`, {})),
    connect: (id: string) =>
      api.handle(apiRequest('POST', `/api/v1/managed/clubs/${id}/connect`, {})),
    create: (clientId: string) =>
      api.handle(
        apiRequest('POST', '/api/v1/managed/clubs', { name: 'Club', nickname: 'Owner', clientId }),
      ),
  };
}

const code = (response: ApiResponse) =>
  (JSON.parse(response.body!) as { error: { code: string } }).error.code;

describe('the stopped mark at the transport boundary', () => {
  it("passes the tenant's text through unchanged unless the club is stopped", async () => {
    const valid = harness(VALID);
    valid.reserve('c_floorvalid01', true);
    valid.reserve('c_floorvalid02', true);
    for (const id of ['c_floorvalid01', 'c_floorvalid02']) {
      const response = await valid.status(id);
      expect(response.body).toBe(tenantText(id));
      expect(response.headers['content-length']).toBe(
        String(new TextEncoder().encode(tenantText(id)).byteLength),
      );
    }

    const lapsed = harness(EXPIRED);
    lapsed.reserve('c_floorfloor01', true);
    lapsed.reserve('c_floorother01', true);
    expect((await lapsed.status('c_floorfloor01')).body).toBe(tenantText('c_floorfloor01'));
    const marked = await lapsed.status('c_floorother01');
    expect(marked.status).toBe(200);
    expect(marked.body).toBe(markedText('c_floorother01'));
    expect(marked.headers).not.toHaveProperty('content-length');
    expect(marked.headers['content-type']).toBe('application/json; charset=utf-8');
    expect((await lapsed.identity('c_floorother01')).body).toBe(tenantText('c_floorother01'));
  });
});

describe('the floor club', () => {
  it('is the oldest ready club, never a reservation that did not finish', async () => {
    const h = harness(EXPIRED);
    h.reserve('c_floorstuck01', false);
    h.reserve('c_floorready01', true);
    expect((await h.record('c_floorready01')).status).toBe(200);
    expect(h.store.directory(null, NOW.toISOString()).clubs.map((club) => club.id)).toEqual([
      'c_floorready01',
    ]);
    expect((await h.status('c_floorready01')).body).toBe(tenantText('c_floorready01'));
    const stuck = await h.connect('c_floorstuck01');
    expect(stuck.status).toBe(403);
    expect(code(stuck)).toBe('subscription_inactive');
    expect(h.calls).not.toContain('initialize c_floorstuck01');
    expect((await h.connect('c_floorready01')).status).toBe(200);
  });

  it('is the oldest reservation when no club is ready, so it can still be finished', async () => {
    const h = harness(EXPIRED);
    h.reserve('c_floorstuck01', false);
    h.reserve('c_floorstuck02', false);
    const second = await h.connect('c_floorstuck02');
    expect(second.status).toBe(403);
    expect(code(second)).toBe('subscription_inactive');
    expect((await h.connect('c_floorstuck01')).status).toBe(200);
    expect(h.calls).toEqual(['initialize c_floorstuck01']);
    expect(h.store.club('c_floorstuck01')!.status).toBe('ready');
    expect(code(await h.create('another-club-1'))).toBe('subscription_inactive');
  });

  it('finishes its own unfinished creation on a retry with the same clientId', async () => {
    const h = harness(EXPIRED);
    h.reserve('c_floorstuck01', false);
    h.reserve('c_floorstuck02', false);
    const other = await h.create('client-c_floorstuck02');
    expect(other.status).toBe(403);
    expect(code(other)).toBe('subscription_inactive');
    expect((await h.create('client-c_floorstuck01')).status).toBe(200);
    expect(h.calls).toEqual(['initialize c_floorstuck01']);
    expect(h.store.club('c_floorstuck01')!.status).toBe('ready');
    expect(code(await h.create('another-club-1'))).toBe('subscription_inactive');
    expect(h.store.clubs(OWNER_ID)).toHaveLength(2);
  });
});

describe('an approval at the floor club member limit', () => {
  const FLOOR = 'c_floorfloor01';
  const approveCall = (segment: string) => `POST ${FLOOR} /api/v1/join-requests/${segment}/approve`;
  const atLimit = () => {
    const h = harness(EXPIRED);
    h.reserve(FLOOR, true, 10);
    return h;
  };

  it('asks the club once whether the approval would add a member, then forwards a no', async () => {
    for (const members of [10, 11]) {
      const h = harness(EXPIRED);
      h.reserve(FLOOR, true, members);
      h.admission.reply = false;
      const response = await h.approve(FLOOR, 'jr_fakedone000', '?fake=1');
      expect(response.status, String(members)).toBe(200);
      expect(h.admits).toEqual([{ id: FLOOR, requestId: 'jr_fakedone000', now: NOW }]);
      expect(h.admits[0]!.now).toBe(NOW);
      expect(h.calls).toEqual([approveCall('jr_fakedone000')]);
    }
  });

  it('refuses an approval that would add a member, forwarding nothing', async () => {
    for (const members of [10, 11]) {
      const h = harness(EXPIRED);
      h.reserve(FLOOR, true, members);
      h.admission.reply = true;
      const response = await h.approve(FLOOR, 'jr_fakepending');
      expect(response.status, String(members)).toBe(403);
      expect(code(response)).toBe('subscription_inactive');
      expect(h.admits).toEqual([{ id: FLOOR, requestId: 'jr_fakepending', now: NOW }]);
      expect(h.calls).toEqual([]);
    }
  });

  it('lets a thrown transport error propagate as a 500, forwarding nothing', async () => {
    const h = atLimit();
    h.admission.reply = new Error('fake tenant unreachable');
    const response = await h.approve(FLOOR, 'jr_fakedone000');
    expect(response.status).toBe(500);
    expect(code(response)).toBe('internal_error');
    expect(h.admits).toHaveLength(1);
    expect(h.calls).toEqual([]);
  });

  it('refuses a segment that is not an id as the club writes it, without asking', async () => {
    const h = atLimit();
    for (const segment of [
      'jr%5Ffakedone00',
      'jr_fake.done00',
      'jr_fake%2edone0',
      `jr_${'a'.repeat(62)}`,
      'jr_fake~done00',
    ]) {
      const response = await h.approve(FLOOR, segment);
      expect(response.status, segment).toBe(403);
      expect(code(response)).toBe('subscription_inactive');
    }
    expect(h.calls).toEqual([]);
  });

  it('never asks for a join, a segment that is not an id, nor below the limit', async () => {
    const h = atLimit();
    h.admission.reply = false;
    expect(code(await h.join(FLOOR))).toBe('subscription_inactive');
    for (const segment of ['jr%5Ffakedone00', 'jr_fake.done00', `jr_${'a'.repeat(62)}`]) {
      expect(code(await h.approve(FLOOR, segment)), segment).toBe('subscription_inactive');
    }
    expect(h.admits).toEqual([]);
    expect(h.calls).toEqual([]);

    const below = harness(EXPIRED);
    below.reserve(FLOOR, true, 9);
    below.admission.reply = new Error('must not be asked');
    expect((await below.approve(FLOOR, 'jr_fakedone000')).status).toBe(200);
    expect(below.admits).toEqual([]);
    expect(below.calls).toEqual([approveCall('jr_fakedone000')]);
  });
});

describe("the floor's join limit and owner check, before the club is asked", () => {
  const FLOOR = 'c_floorfloor01';
  const OTHER = 'c_floorother01';
  const from =
    (clientIp: string, at = NOW) =>
    (request: ApiRequest): ApiRequest => ({ ...request, clientIp, now: at });
  const bearer =
    (authorization: string | undefined) =>
    (request: ApiRequest): ApiRequest => ({
      ...request,
      header: (name) => (name === 'authorization' ? authorization : request.header(name)),
    });
  const tenantCalls = (h: ReturnType<typeof harness>) =>
    h.calls.length + h.describes.length + h.owners.length;

  it('answers the eleventh join from one address 429 without asking the club', async () => {
    const h = harness(EXPIRED);
    h.reserve(FLOOR, true, 10);
    h.reserve(OTHER, true, 1);
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const refused = await h.join(FLOOR, from('198.51.100.1'));
      expect(refused.status, `attempt ${attempt}`).toBe(403);
      expect(code(refused)).toBe('subscription_inactive');
      expect(h.describes).toHaveLength(attempt);
    }
    expect(h.calls).toEqual([]);
    // A join is never checked against the club's owners.
    expect(h.owners).toEqual([]);

    const limited = await h.join(FLOOR, from('198.51.100.1'));
    expect(limited.status).toBe(429);
    expect(code(limited)).toBe('rate_limited');
    expect(tenantCalls(h)).toBe(10);

    // Another address in the same minute is not limited.
    expect(code(await h.join(FLOOR, from('198.51.100.2')))).toBe('subscription_inactive');
    expect(h.describes).toHaveLength(11);

    // The holder's other club is refused by the outer gate, without a tenant call.
    const other = await h.join(OTHER, from('198.51.100.1'));
    expect(other.status).toBe(403);
    expect(code(other)).toBe('subscription_inactive');
    expect(tenantCalls(h)).toBe(11);

    // After the window the first address is served again.
    const later = new Date(NOW.getTime() + 60_001);
    expect(code(await h.join(FLOOR, from('198.51.100.1', later)))).toBe('subscription_inactive');
    expect(h.describes).toHaveLength(12);
  });

  it("counts joins per club: one floor club's count does not limit another's", async () => {
    const h = harness(EXPIRED);
    h.store.addOwner({
      id: 'o_floor0000002',
      reference: 'fixture-2',
      plan: 'basic',
      tokenHash: hashToken(SECRET, 'second-owner-token'),
      createdAt: NOW.toISOString(),
      validUntil: EXPIRED,
      credentialVersion: 1,
    });
    h.reserve(FLOOR, true, 10);
    h.reserve('c_floorsecond1', true, 10, 'o_floor0000002');
    for (let attempt = 0; attempt < 10; attempt += 1) await h.join(FLOOR, from('198.51.100.1'));
    expect((await h.join(FLOOR, from('198.51.100.1'))).status).toBe(429);
    const second = await h.join('c_floorsecond1', from('198.51.100.1'));
    expect(second.status).toBe(403);
    expect(code(second)).toBe('subscription_inactive');
    expect(h.describes.at(-1)).toBe('c_floorsecond1');
  });

  it("does not count the floor club's other requests", async () => {
    const h = harness(EXPIRED);
    h.reserve(FLOOR, true, 9);
    for (let attempt = 1; attempt <= 70; attempt += 1) {
      expect((await h.record(FLOOR)).status, `record ${attempt}`).toBe(200);
    }
    expect((await h.join(FLOOR)).status).toBe(200);
    expect((await h.approve(FLOOR, 'jr_fakedone000')).status).toBe(200);
  });

  it("leaves a valid Basic contract's joins to the club", async () => {
    const h = harness(VALID);
    h.reserve(FLOOR, true, 10);
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      expect((await h.join(FLOOR, from('198.51.100.1'))).status, `join ${attempt}`).toBe(200);
    }
    expect(h.calls).toEqual(Array.from({ length: 11 }, () => `POST ${FLOOR} /api/v1/join`));
  });

  it('refuses an approval without a token, asking the club nothing', async () => {
    for (const members of [9, 10]) {
      const h = harness(EXPIRED);
      h.reserve(FLOOR, true, members);
      for (const authorization of [undefined, 'Basic owner-token', 'Bearer ']) {
        const response = await h.approve(FLOOR, 'jr_fakedone000', '', bearer(authorization));
        expect(response.status, `${members} ${authorization}`).toBe(403);
        expect(code(response)).toBe('subscription_inactive');
      }
      expect(h.owners).toEqual([]);
      expect(h.describes).toEqual([]);
      expect(h.calls).toEqual([]);
    }
  });

  it('refuses an approval by anyone but an owner after one owner check', async () => {
    for (const members of [9, 10]) {
      const h = harness(EXPIRED);
      h.reserve(FLOOR, true, members);
      const response = await h.approve(
        FLOOR,
        'jr_fakedone000',
        '',
        bearer('Bearer fake-member-token'),
      );
      expect(response.status, String(members)).toBe(403);
      expect(code(response)).toBe('subscription_inactive');
      expect(h.owners).toEqual([`${FLOOR} fake-member-token`]);
      expect(h.describes).toEqual([]);
      expect(h.calls).toEqual([]);
    }
  });

  it("counts an owner's approvals at the club's member rate, apart from joins", async () => {
    const approval = `POST ${FLOOR} /api/v1/join-requests/jr_fakedone000/approve`;
    const h = harness(EXPIRED);
    h.reserve(FLOOR, true, 9);
    for (let attempt = 1; attempt <= 60; attempt += 1) {
      const response = await h.approve(FLOOR, 'jr_fakedone000', '', from('198.51.100.1'));
      expect(response.status, `approval ${attempt}`).toBe(200);
    }
    const limited = await h.approve(FLOOR, 'jr_fakedone000', '', from('198.51.100.1'));
    expect(limited.status).toBe(429);
    expect(code(limited)).toBe('rate_limited');
    expect(h.owners).toHaveLength(61);
    expect(h.calls).toEqual(Array.from({ length: 60 }, () => approval));

    // Spent approvals do not limit joins.
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      expect((await h.join(FLOOR, from('198.51.100.1'))).status, `join ${attempt}`).toBe(200);
    }
    expect((await h.join(FLOOR, from('198.51.100.1'))).status).toBe(429);

    // Spent joins do not limit approvals.
    const g = harness(EXPIRED);
    g.reserve(FLOOR, true, 9);
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      expect((await g.join(FLOOR, from('198.51.100.1'))).status, `join ${attempt}`).toBe(200);
    }
    expect((await g.join(FLOOR, from('198.51.100.1'))).status).toBe(429);
    for (let attempt = 1; attempt <= 60; attempt += 1) {
      const response = await g.approve(FLOOR, 'jr_fakedone000', '', from('198.51.100.1'));
      expect(response.status, `approval ${attempt}`).toBe(200);
    }
    expect(g.calls.filter((call) => call === approval)).toHaveLength(60);
  });

  it("answers an owner's sixty-first approval in a minute 429 before asking the club", async () => {
    const h = harness(EXPIRED);
    h.reserve(FLOOR, true, 10);
    h.admission.reply = true;
    for (let attempt = 1; attempt <= 60; attempt += 1) {
      const response = await h.approve(FLOOR, 'jr_fakepending');
      expect(response.status, `approval ${attempt}`).toBe(403);
      expect(code(response)).toBe('subscription_inactive');
      expect(h.owners).toHaveLength(attempt);
      expect(h.describes).toHaveLength(attempt);
      expect(h.admits).toHaveLength(attempt);
    }
    const limited = await h.approve(FLOOR, 'jr_fakepending');
    expect(limited.status).toBe(429);
    expect(code(limited)).toBe('rate_limited');
    expect(h.owners).toHaveLength(61);
    expect(h.describes).toHaveLength(60);
    expect(h.admits).toHaveLength(60);
    expect(h.calls).toEqual([]);

    // After the window (the request's clock) the owner is served again.
    const later = new Date(NOW.getTime() + 60_001);
    const again = await h.approve(FLOOR, 'jr_fakepending', '', from('192.0.2.1', later));
    expect(again.status).toBe(403);
    expect(code(again)).toBe('subscription_inactive');
    expect(h.owners).toHaveLength(62);
    expect(h.describes).toHaveLength(61);
    expect(h.admits).toHaveLength(61);
    expect(h.calls).toEqual([]);
  });

  it('never counts an approval by anyone but an owner', async () => {
    const h = harness(EXPIRED);
    h.reserve(FLOOR, true, 10);
    for (let attempt = 1; attempt <= 61; attempt += 1) {
      const response = await h.approve(
        FLOOR,
        'jr_fakepending',
        '',
        bearer('Bearer fake-member-token'),
      );
      expect(response.status, `approval ${attempt}`).toBe(403);
      expect(code(response)).toBe('subscription_inactive');
      expect(h.owners).toHaveLength(attempt);
    }
    expect(h.describes).toEqual([]);
    expect(h.admits).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it("counts each owner's approvals apart, and each club's apart", async () => {
    const approval = (id: string) => `POST ${id} /api/v1/join-requests/jr_fakedone000/approve`;
    const h = harness(EXPIRED);
    h.store.addOwner({
      id: 'o_floor0000002',
      reference: 'fixture-2',
      plan: 'basic',
      tokenHash: hashToken(SECRET, 'second-owner-token'),
      createdAt: NOW.toISOString(),
      validUntil: EXPIRED,
      credentialVersion: 1,
    });
    h.reserve(FLOOR, true, 9);
    h.reserve('c_floorsecond1', true, 9, 'o_floor0000002');
    h.ownerTokens.add('fake-second-owner-token');
    for (let attempt = 0; attempt < 60; attempt += 1) await h.approve(FLOOR, 'jr_fakedone000');
    expect((await h.approve(FLOOR, 'jr_fakedone000')).status).toBe(429);

    // A second owner of the same club has an allowance of its own.
    const second = await h.approve(
      FLOOR,
      'jr_fakedone000',
      '',
      bearer('Bearer fake-second-owner-token'),
    );
    expect(second.status).toBe(200);
    expect(h.calls.at(-1)).toBe(approval(FLOOR));

    // The same token at another holder's floor club has an allowance of its own.
    const other = await h.approve('c_floorsecond1', 'jr_fakedone000');
    expect(other.status).toBe(200);
    expect(h.calls.at(-1)).toBe(approval('c_floorsecond1'));
  });

  it("leaves a valid Basic contract's approvals to the club, unchecked here", async () => {
    const h = harness(VALID);
    h.reserve(FLOOR, true, 10);
    expect((await h.approve(FLOOR, 'jr_fakedone000')).status).toBe(200);
    const anonymous = await h.approve(FLOOR, 'jr_fakedone000', '', bearer(undefined));
    expect(anonymous.status).toBe(200);
    expect(h.owners).toEqual([]);
    expect(h.calls).toEqual(
      Array.from({ length: 2 }, () => `POST ${FLOOR} /api/v1/join-requests/jr_fakedone000/approve`),
    );
  });

  it("does not count a valid Basic contract's approvals", async () => {
    const h = harness(VALID);
    h.reserve(FLOOR, true, 10);
    for (let attempt = 1; attempt <= 61; attempt += 1) {
      expect((await h.approve(FLOOR, 'jr_fakedone000')).status, `approval ${attempt}`).toBe(200);
    }
    expect(h.owners).toEqual([]);
    expect(h.admits).toEqual([]);
    expect(h.calls).toEqual(
      Array.from(
        { length: 61 },
        () => `POST ${FLOOR} /api/v1/join-requests/jr_fakedone000/approve`,
      ),
    );
  });
});

/**
 * A real tenant and database behind the registry: states the HTTP harness cannot reach,
 * because no request stops a process between the two statements of an approval.
 */
describe('an approval at the floor club member limit, against a real club', () => {
  const CLUB = 'c_floorreal001';
  const TENANT_CONFIG = {
    setupKey: null,
    secret: SECRET,
    corsOrigins: [],
    openJoin: false,
    hosting: { provider: 'managed', manageUrl: null },
  };
  const LATER = new Date(NOW.getTime() + 60 * 60 * 1000).toISOString();

  function realClub(validUntil = EXPIRED) {
    const registryDb = openDatabase(':memory:');
    const tenantDb = openDatabase(':memory:');
    databases.push(registryDb, tenantDb);
    const registry = new ManagedStore(registryDb.driver);
    registry.addOwner({
      id: OWNER_ID,
      reference: 'fixture',
      plan: 'basic',
      tokenHash: hashToken(SECRET, 'owner-token'),
      createdAt: NOW.toISOString(),
      validUntil,
      credentialVersion: 1,
    });
    const club: ManagedClub = {
      id: CLUB,
      ownerId: OWNER_ID,
      clientId: 'client-real',
      name: 'Club',
      nickname: 'Owner',
      createdAt: CREATED,
      memberCount: 1,
      status: 'provisioning',
      visibility: 'private',
      approvalRequired: false,
      allowedGameIds: null,
    };
    registry.reserveClub(club);
    const tenant = new ManagedTenant(tenantDb.driver, TENANT_CONFIG);
    const ownerToken = managedMemberToken(SECRET, OWNER_ID, CLUB, 1);
    tenant.initialize({ club, memberToken: ownerToken, credentialVersion: 1, maxMembers: 50 });
    const store = new Store(tenantDb.driver);
    const asked: string[] = [];
    const transport: ManagedTransport = {
      initialize: async (input) => tenant.initialize(input),
      connect: async (_id, key) => tenant.connect(key),
      describe: async () => tenant.describe(),
      rekeyOwner: async (_id, key) => tenant.rekeyOwner(key),
      authorizeOwner: async (_id, token, key) => tenant.authorizeOwner(token, key),
      admits: async (_id, requestId, now) => {
        asked.push(requestId);
        return tenant.approvalAdmits(requestId, now);
      },
      request: async (_id, input, key) => tenant.handle(input, key),
    };
    const api = createManagedApi({
      store: registry,
      config: { secret: SECRET, adminKey: 'test-managed-admin-0123456789abcdef', corsOrigins: [] },
      transport,
    });
    let serial = 0;
    const member = () => {
      serial += 1;
      return store.createMember(
        `m_fakemember${serial}`,
        'Fake',
        'member',
        hashToken(SECRET, `fake-member-${serial}`),
        CREATED,
      ).id;
    };
    /** A pending request, as `requestAdmission` writes one. */
    const pending = (id: string, expiresAt = LATER) => {
      expect(
        store.policy.createRequest({
          id,
          nickname: 'Fake',
          tokenHash: hashToken(SECRET, `fake-request-${id}`),
          memberId: `m_for_${id}`,
          status: 'pending',
          createdAt: CREATED,
          expiresAt,
        }),
      ).toBe(true);
      return store.policy.requestById(id)!;
    };
    /**
     * The state a stop between `approveRequest`'s two statements leaves: its first statement
     * (the member INSERT, copied verbatim) ran, its status UPDATE did not.
     */
    const interrupted = (id: string) => {
      const request = pending(id);
      tenantDb.driver.run(
        `INSERT OR IGNORE INTO members (id, nickname, role, joined_at, token_hash)
         SELECT member_id, nickname, 'member', ?, token_hash FROM join_requests
         WHERE id = ? AND status = 'pending' AND expires_at > ?
           AND (SELECT COUNT(*) FROM members WHERE revoked_at IS NULL) < ?`,
        NOW.toISOString(),
        id,
        NOW.toISOString(),
        50,
      );
      expect(store.memberById(request.memberId)).not.toBeNull();
      expect(store.policy.requestById(id)!.status).toBe('pending');
      return request;
    };
    const sync = () => registry.syncClub(CLUB, tenant.describe());
    const approve = (id: string) =>
      api.handle({
        ...apiRequest('POST', `/clubs/${CLUB}/api/v1/join-requests/${id}/approve`, {}),
        header: (name) => (name === 'authorization' ? `Bearer ${ownerToken}` : undefined),
      });
    return {
      tenant,
      store,
      tenantDb,
      registry,
      asked,
      member,
      pending,
      interrupted,
      sync,
      approve,
    };
  }

  it('completes an interrupted approval at ten members and still refuses a new one', async () => {
    const c = realClub();
    for (let i = 0; i < 8; i++) c.member();
    const stopped = c.interrupted('jr_fakestopped');
    c.pending('jr_fakepending');
    expect(c.store.countActive()).toBe(10);
    c.sync();

    const retried = await c.approve('jr_fakestopped');
    expect(retried.status).toBe(200);
    expect(JSON.parse(retried.body!).status).toBe('approved');
    expect(c.store.countActive()).toBe(10);
    expect(c.store.policy.requestById(stopped.id)!.status).toBe('approved');

    const refusedNew = await c.approve('jr_fakepending');
    expect(refusedNew.status).toBe(403);
    expect(code(refusedNew)).toBe('subscription_inactive');
    expect(c.store.countActive()).toBe(10);
    expect(c.store.policy.requestById('jr_fakepending')!.status).toBe('pending');
    expect(c.asked).toEqual(['jr_fakestopped', 'jr_fakepending']);
  });

  it('passes through an interrupted approval whose member was then removed', async () => {
    const c = realClub();
    const stopped = c.interrupted('jr_fakestopped');
    c.store.revokeMember(stopped.memberId, NOW.toISOString());
    for (let i = 0; i < 9; i += 1) c.member();
    expect(c.store.countActive()).toBe(10);
    c.sync();

    const retried = await c.approve('jr_fakestopped');
    expect(retried.status).toBe(200);
    expect(JSON.parse(retried.body!).status).toBe('approved');
    expect(c.store.countActive()).toBe(10);
    expect(c.store.memberById(stopped.memberId)!.revokedAt).not.toBeNull();
    expect(c.asked).toEqual(['jr_fakestopped']);
  });

  it("passes through a request that has expired by the request's clock", async () => {
    const c = realClub();
    for (let i = 0; i < 9; i += 1) c.member();
    c.pending('jr_fakeexpired', NOW.toISOString());
    c.sync();

    const late = await c.approve('jr_fakeexpired');
    expect(late.status).toBe(409);
    expect(code(late)).toBe('request_decided');
    expect(c.store.countActive()).toBe(10);
    expect(c.store.memberById('m_for_jr_fakeexpired')).toBeNull();
    expect(c.asked).toEqual(['jr_fakeexpired']);
  });
});

describe('ManagedTenant.approvalAdmits', () => {
  const tenantOf = () => {
    const db = openDatabase(':memory:');
    databases.push(db);
    const tenant = new ManagedTenant(db.driver, {
      setupKey: null,
      secret: SECRET,
      corsOrigins: [],
      openJoin: false,
      hosting: { provider: 'managed', manageUrl: null },
    });
    const club: ManagedClub = {
      id: 'c_flooradmit01',
      ownerId: OWNER_ID,
      clientId: 'client-admit',
      name: 'Club',
      nickname: 'Owner',
      createdAt: CREATED,
      memberCount: 1,
      status: 'provisioning',
      visibility: 'private',
      approvalRequired: false,
      allowedGameIds: null,
    };
    tenant.initialize({
      club,
      memberToken: managedMemberToken(SECRET, OWNER_ID, club.id, 1),
      credentialVersion: 1,
      maxMembers: 50,
    });
    const store = new Store(db.driver);
    const add = (id: string, expiresAt: string) =>
      store.policy.createRequest({
        id,
        nickname: 'Fake',
        tokenHash: hashToken(SECRET, `fake-request-${id}`),
        memberId: `m_for_${id}`,
        status: 'pending',
        createdAt: CREATED,
        expiresAt,
      });
    const snapshot = () =>
      ['join_requests', 'members', 'meta', 'club_settings'].map((table) =>
        db.driver.all(`SELECT * FROM ${table} ORDER BY rowid`),
      );
    return { db, tenant, store, add, snapshot };
  };
  const LATER = new Date(NOW.getTime() + 1).toISOString();

  it('is true only for a pending, unexpired request with no member row', () => {
    const t = tenantOf();
    for (const id of [
      'jr_fakepending',
      'jr_fakeapproved',
      'jr_fakerejected',
      'jr_fakecancel',
      'jr_fakeactive',
      'jr_fakerevoked',
    ])
      t.add(id, LATER);
    t.add('jr_fakeexpired', NOW.toISOString());
    expect(
      t.store.policy.approveRequest(
        t.store.policy.requestById('jr_fakeapproved')!,
        NOW.toISOString(),
        50,
      ),
    ).toBe(true);
    t.store.policy.decideRequest('jr_fakerejected', 'rejected', NOW.toISOString());
    t.store.policy.decideRequest('jr_fakecancel', 'cancelled', NOW.toISOString());
    t.store.createMember('m_for_jr_fakeactive', 'Fake', 'member', 'fake-hash-active', CREATED);
    t.store.createMember('m_for_jr_fakerevoked', 'Fake', 'member', 'fake-hash-revoked', CREATED);
    t.store.revokeMember('m_for_jr_fakerevoked', NOW.toISOString());

    const before = t.snapshot();
    expect(t.tenant.approvalAdmits('jr_fakepending', NOW)).toBe(true);
    for (const id of [
      'jr_fakeapproved',
      'jr_fakerejected',
      'jr_fakecancel',
      'jr_fakeexpired',
      'jr_fakeunknown',
      'jr_fakeactive',
      'jr_fakerevoked',
    ])
      expect(t.tenant.approvalAdmits(id, NOW), id).toBe(false);
    // Expiry is judged by the clock it is given, at the instant the route prunes.
    expect(t.tenant.approvalAdmits('jr_fakepending', new Date(LATER))).toBe(false);
    expect(t.tenant.approvalAdmits('jr_fakeexpired', new Date(NOW.getTime() - 1))).toBe(true);
    expect(t.snapshot()).toEqual(before);
    expect(t.store.policy.requestById('jr_fakeexpired')!.status).toBe('pending');
  });
});
