/**
 * The registry's side of the floor and the stopped mark, against a recorded tenant: the
 * answer text at the transport boundary, and floor choice with a reservation that never
 * finished (no HTTP path leaves one behind on purpose). Node only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { hashToken } from '../src/auth/tokens.js';
import { openDatabase, type NodeDatabase } from '../src/db/database.js';
import type { ApiRequest, ApiResponse } from '../src/http/api.js';
import { createManagedApi } from '../src/managed/api.js';
import { ManagedStore, type ManagedClub } from '../src/managed/store.js';
import type { ManagedSession, ManagedTransport } from '../src/managed/tenant.js';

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
  // What the tenant's pending list answers, and every request that asked for it.
  const pending: { reply: ApiResponse | Error } = {
    reply: { status: 200, headers: {}, body: '[]' },
  };
  const listRequests: Array<{ request: ApiRequest; body: number }> = [];
  const reserve = (id: string, ready: boolean, memberCount = 1): ManagedClub => {
    const club: ManagedClub = {
      id,
      ownerId: OWNER_ID,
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
    authorizeOwner: async () => false,
    describe: async (id) => ({
      name: 'Club',
      memberCount: store.club(id)!.memberCount,
      settings: { visibility: 'public', approvalRequired: false, allowedGameIds: null },
    }),
    request: async (id, request): Promise<ApiResponse> => {
      calls.push(`${request.method} ${id} ${request.url.pathname}`);
      if (request.url.pathname === '/api/v1/join-requests') {
        let body = 0;
        for await (const chunk of request.body.chunks()) body += chunk.byteLength;
        listRequests.push({ request, body });
        if (pending.reply instanceof Error) throw pending.reply;
        return pending.reply;
      }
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
    pending,
    listRequests,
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
    join: (id: string) =>
      api.handle(apiRequest('POST', `/clubs/${id}/api/v1/join`, { nickname: 'Fake' })),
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
  const listCall = `GET ${FLOOR} /api/v1/join-requests`;
  const approveCall = (segment: string) => `POST ${FLOOR} /api/v1/join-requests/${segment}/approve`;
  const atLimit = () => {
    const h = harness(EXPIRED);
    h.reserve(FLOOR, true, 5);
    return h;
  };

  it("asks the club's pending list as the caller, then forwards a request not in it", async () => {
    const h = atLimit();
    h.pending.reply = {
      status: 200,
      headers: {},
      body: JSON.stringify([{ id: 'jr_fakeother00', nickname: 'Fake', status: 'pending' }]),
    };
    // The POST presents its own content-length and content-type; the list request must not.
    const response = await h.approve(FLOOR, 'jr_fakedone000', '?fake=1', (post) => ({
      ...post,
      header: (name) =>
        name === 'content-length'
          ? post.body.contentLength
          : name === 'content-type'
            ? 'application/json'
            : post.header(name),
    }));
    expect(response.status).toBe(200);
    expect(h.calls).toEqual([listCall, approveCall('jr_fakedone000')]);

    expect(h.listRequests).toHaveLength(1);
    const { request, body } = h.listRequests[0]!;
    expect(request.method).toBe('GET');
    expect(request.url.pathname).toBe('/api/v1/join-requests');
    expect(request.url.search).toBe('');
    expect(request.header('authorization')).toBe('Bearer owner-token');
    expect(request.header('content-length')).toBeUndefined();
    expect(request.header('content-type')).toBeUndefined();
    expect(request.body.contentLength).toBeUndefined();
    expect(request.body.contentType).toBeUndefined();
    expect(body).toBe(0);
    expect(request.clientIp).toBe('192.0.2.1');
    expect(request.now).toBe(NOW);
    expect(request.origin).toBe(`https://managed.example.test/clubs/${FLOOR}`);
  });

  it('refuses unless the answer is a 200 list of ids without this one', async () => {
    const h = atLimit();
    const answers: ApiResponse[] = [
      { status: 200, headers: {}, body: JSON.stringify([{ id: 'jr_fakedone000' }]) },
      {
        status: 200,
        headers: {},
        body: JSON.stringify([{ id: 'jr_fakeother00' }, { id: 'jr_fakedone000' }]),
      },
      { status: 401, headers: {}, body: '[]' },
      { status: 403, headers: {}, body: '[]' },
      { status: 429, headers: {}, body: '[]' },
      { status: 500, headers: {}, body: '[]' },
      { status: 204, headers: {}, body: null },
      { status: 200, headers: {}, body: null },
      { status: 200, headers: {}, body: 'not json' },
      { status: 200, headers: {}, body: '{}' },
      { status: 200, headers: {}, body: '[null]' },
      { status: 200, headers: {}, body: '[["jr_fakeother00"]]' },
      { status: 200, headers: {}, body: '[{"id":1}]' },
      { status: 200, headers: {}, body: '[{"nickname":"jr_fakeother00"}]' },
      { status: 200, headers: {}, body: '["jr_fakeother00"]' },
    ];
    for (const answer of answers) {
      h.pending.reply = answer;
      const response = await h.approve(FLOOR, 'jr_fakedone000');
      expect(response.status, answer.body ?? String(answer.status)).toBe(403);
      expect(code(response)).toBe('subscription_inactive');
    }
    expect(h.calls).toEqual(answers.map(() => listCall));
  });

  it('lets a thrown transport error propagate as a 500, forwarding nothing', async () => {
    const h = atLimit();
    h.pending.reply = new Error('fake tenant unreachable');
    const response = await h.approve(FLOOR, 'jr_fakedone000');
    expect(response.status).toBe(500);
    expect(code(response)).toBe('internal_error');
    expect(h.calls).toEqual([listCall]);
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

  it('never asks for a join, nor below the limit', async () => {
    const h = atLimit();
    expect(code(await h.join(FLOOR))).toBe('subscription_inactive');
    expect(h.calls).toEqual([]);

    const below = harness(EXPIRED);
    below.reserve(FLOOR, true, 4);
    below.pending.reply = new Error('must not be asked');
    expect((await below.approve(FLOOR, 'jr_fakedone000')).status).toBe(200);
    expect(below.calls).toEqual([approveCall('jr_fakedone000')]);
  });
});
