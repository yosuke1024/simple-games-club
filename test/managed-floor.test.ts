/**
 * After a Basic contract expires, its holder keeps what Trial allows on one club (plan §3.2,
 * decision 2), and every other club answers membership with `club.stopped` (decision 5).
 * Trial, valid Basic and the Public club are unchanged. Node and workerd.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MANAGED_ADMIN_KEY,
  SETUP_KEY,
  START,
  startServer,
  type Reply,
  type TestServer,
} from './helpers.js';

const ROOT = '/api/v1/managed';
const UNTIL = '2026-10-09T09:00:00.000Z';
const EXPIRED = new Date(START.getTime() - 1).toISOString();
const SERVICE = 'online-verification-test-secret-at-least-32';
const load = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const challenge = load('challenge.create.request.json');
const submission = load('result.submit.request.json');
const ranking = {
  gameId: 'sudoku',
  contractVersion: 1,
  paramsKey: 'easy',
  params: { difficulty: 'easy' },
  seed: 's1',
  boardDigest: 'sd1:9f3a1c07',
  outcome: 'completed',
  facts: { elapsedSeconds: 100 },
};

interface MemberShape {
  id: string;
  nickname: string;
  role: string;
  joinedAt: string;
}
interface Club {
  id: string;
  path: string;
  token: string;
  shape: { id: string; name: string; createdAt: string };
  members: Array<MemberShape & { token: string }>;
}

let server: TestServer;
let address: number;

beforeEach(async () => {
  server = await startServer({ managed: true, onlineVerificationSecret: SERVICE });
  address = 0;
});
afterEach(async () => {
  await server?.close();
});

const shapeOf = (member: MemberShape): MemberShape => ({
  id: member.id,
  nickname: member.nickname,
  role: member.role,
  joinedAt: member.joinedAt,
});

async function grant(reference: string, validUntil = UNTIL) {
  const reply = await server.api(`${ROOT}/admin/owners`, {
    token: MANAGED_ADMIN_KEY,
    body: { reference, plan: 'basic', validUntil },
  });
  expect(reply.status).toBe(201);
  return { id: reply.json.owner.id as string, token: reply.json.ownerToken as string };
}

async function setUntil(owner: { id: string }, validUntil: string) {
  const reply = await server.api(`${ROOT}/admin/owners/${owner.id}`, {
    method: 'PATCH',
    token: MANAGED_ADMIN_KEY,
    body: { validUntil },
  });
  expect(reply.status).toBe(200);
}

const createClub = (owner: { token: string }, clientId: string) =>
  server.api(`${ROOT}/clubs`, {
    token: owner.token,
    body: { name: 'Family', nickname: 'Host', clientId },
  });

async function create(owner: { token: string }, clientId: string): Promise<Club> {
  const reply = await createClub(owner, clientId);
  expect(reply.status).toBe(201);
  const club: Club = {
    id: reply.json.club.id,
    path: `/clubs/${reply.json.club.id}/api/v1`,
    token: reply.json.memberToken,
    shape: reply.json.club,
    members: [{ ...shapeOf(reply.json.member), token: reply.json.memberToken }],
  };
  await settings(club, { visibility: 'public' });
  return club;
}

async function settings(club: Club, body: Record<string, unknown>) {
  const reply = await server.api(`${club.path}/settings`, {
    method: 'PATCH',
    token: club.token,
    body,
  });
  expect(reply.status).toBe(200);
}

const join = (club: Club) =>
  server.api(`${club.path}/join`, {
    body: { nickname: `Friend${address + 1}` },
    headers: { 'X-Forwarded-For': `203.0.113.${++address}` },
  });

const admit = (club: Club, reply: Reply) =>
  club.members.push({ ...shapeOf(reply.json.member), token: reply.json.memberToken });

async function grow(club: Club, total: number) {
  while (club.members.length < total) {
    const reply = await join(club);
    expect(reply.status).toBe(201);
    admit(club, reply);
  }
}

async function remove(club: Club) {
  const gone = club.members.pop()!;
  const reply = await server.api(`${club.path}/members/${gone.id}`, {
    method: 'DELETE',
    token: club.token,
  });
  expect(reply.status).toBe(204);
}

const record = (club: Club) =>
  server.api(`${club.path}/rankings/results`, { token: club.token, body: ranking });
const invite = (club: Club) =>
  server.api(`${club.path}/invite`, { token: club.token, body: { role: 'member' } });
const listed = async (): Promise<string[]> =>
  (await server.api(`${ROOT}/directory`)).json.clubs.map((club: { id: string }) => club.id);
const membership = (club: Club, memberIds = club.members.map((member) => member.id)) =>
  server.api(`${club.path}/online-membership/status`, { token: SERVICE, body: { memberIds } });

/** The tenant's answer, built from what the fixture was told — never from the reply under test. */
const answer = (club: Club, stopped = false): string =>
  JSON.stringify({
    v: 1,
    club: stopped ? { ...club.shape, stopped: true } : club.shape,
    allowedGameIds: null,
    members: club.members.map(shapeOf),
  });

function refused(reply: Reply) {
  expect(reply.status).toBe(403);
  expect(reply.json.error.code).toBe('subscription_inactive');
}

/** remote-signaling's reading of the answer (`checkMemberships`): accepted, and whether stopped. */
function accepted(reply: Reply, memberIds: string[]): boolean {
  expect(reply.status).toBe(200);
  expect(reply.text.length).toBeLessThanOrEqual(32_768);
  const value = JSON.parse(reply.text);
  expect(value.v).toBe(1);
  expect(value.club.id).toMatch(/^c_[A-Za-z0-9_-]{1,80}$/);
  expect(value).toHaveProperty('allowedGameIds');
  expect(
    value.allowedGameIds === null ||
      (Array.isArray(value.allowedGameIds) &&
        value.allowedGameIds.length <= 128 &&
        value.allowedGameIds.every(
          (id: unknown) => typeof id === 'string' && /^[a-z0-9-]{1,64}$/.test(id),
        )),
  ).toBe(true);
  expect(Array.isArray(value.members)).toBe(true);
  expect(value.members.length).toBeLessThanOrEqual(memberIds.length);
  for (const member of value.members) {
    expect(memberIds).toContain(member.id);
    expect(typeof member.nickname).toBe('string');
    expect(member.nickname.length).toBeLessThanOrEqual(100);
  }
  const ids = value.members.map((member: { id: string }) => member.id);
  expect(new Set(ids).size).toBe(ids.length);
  return value.club.stopped === true;
}

describe('the floor after a Basic contract expires', { timeout: 30_000 }, () => {
  it('keeps the oldest club usable within ten members and stops the second club', async () => {
    const owner = await grant('billing_floor_1');
    const a = await create(owner, 'floor-club-a');
    const b = await create(owner, 'floor-club-b');
    await grow(a, 9);
    await setUntil(owner, EXPIRED);

    expect(await listed()).toEqual([a.id]);
    expect((await record(a)).status).toBe(201);
    const created = await server.api(`${a.path}/challenges`, { token: a.token, body: challenge });
    expect(created.status).toBe(201);
    expect((await invite(a)).status).toBe(201);

    refused(await record(b));
    refused(await server.api(`${b.path}/challenges`, { token: b.token, body: challenge }));
    refused(
      await server.api(`${b.path}/challenges/chal_unknown/results`, {
        token: b.token,
        body: submission,
      }),
    );
    refused(
      await server.api(`${b.path}/albums`, {
        token: b.token,
        body: { title: 'Ours', tables: [{ gameId: 'sudoku', paramsKey: 'easy' }] },
      }),
    );
    refused(await invite(b));
    refused(await join(b));
    expect((await server.api(`${b.path}/club`, { token: b.token })).status).toBe(200);

    // Four members: one more may join. Five: records and listing go on, admissions stop.
    const tenth = await join(a);
    expect(tenth.status).toBe(201);
    admit(a, tenth);
    refused(await join(a));
    refused(await invite(a));
    expect((await record(a)).status).toBe(201);
    expect(
      (
        await server.api(`${a.path}/challenges/${created.json.id}/results`, {
          token: a.members[1]!.token,
          body: submission,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await server.api(`${a.path}/albums`, {
          token: a.token,
          body: { title: 'Ours', tables: [{ gameId: 'sudoku', paramsKey: 'easy' }] },
        })
      ).status,
    ).toBe(201);
    expect(await listed()).toEqual([a.id]);

    // Eleven members (joined while valid): the floor club stops too, until it is back at ten.
    await setUntil(owner, UNTIL);
    await grow(a, 11);
    await setUntil(owner, EXPIRED);
    refused(await record(a));
    refused(await invite(a));
    refused(await join(a));
    expect(await listed()).toEqual([]);
    await remove(a);
    expect((await record(a)).status).toBe(201);
    expect(await listed()).toEqual([a.id]);
    refused(await join(a));
  });

  it("admits against the club's own count inside its lock, joins and approvals alike", async () => {
    const owner = await grant('billing_floor_2');
    const a = await create(owner, 'lock-club-a');
    await grow(a, 9);
    await setUntil(owner, EXPIRED);
    const both = await Promise.all([join(a), join(a)]);
    expect(both.map((reply) => reply.status).sort()).toEqual([201, 403]);
    refused(both.find((reply) => reply.status === 403)!);
    admit(
      a,
      both.find((reply) => reply.status === 201)!,
    );

    await remove(a);
    await settings(a, { visibility: 'public', approvalRequired: true });
    const first = await join(a);
    const second = await join(a);
    expect([first.status, second.status]).toEqual([202, 202]);
    const approve = (pending: Reply) =>
      server.api(`${a.path}/join-requests/${pending.json.request.id}/approve`, {
        token: a.token,
        body: {},
      });
    expect((await approve(first)).status).toBe(200);
    refused(await approve(second));
    refused(await join(a));
  });

  it('lets a holder with no club create one after expiry, and only one', async () => {
    const owner = await grant('billing_floor_3', EXPIRED);
    const a = await create(owner, 'first-after-expiry');
    refused(await createClub(owner, 'second-after-expiry'));
    expect((await record(a)).status).toBe(201);
    expect(await listed()).toEqual([a.id]);
    const connected = await server.api(`${ROOT}/clubs/${a.id}/connect`, {
      token: owner.token,
      body: {},
    });
    expect(connected.status).toBe(200);
    expect(connected.json.member.id).toBe(a.members[0]!.id);
  });

  it('resumes the floor club when its creation is retried with the same clientId', async () => {
    const owner = await grant('billing_floor_6', EXPIRED);
    const first = await createClub(owner, 'retry-after-expiry');
    expect(first.status).toBe(201);
    const replay = await createClub(owner, 'retry-after-expiry');
    expect(replay.status).toBe(200);
    expect(replay.json.club.id).toBe(first.json.club.id);
    expect(replay.json.memberToken).toBe(first.json.memberToken);
    refused(await createClub(owner, 'other-after-expiry'));
    const portfolio = await server.api(`${ROOT}/owner`, { token: owner.token });
    expect(portfolio.json.clubs.map((club: { id: string }) => club.id)).toEqual([
      first.json.club.id,
    ]);
  });

  it('changes nothing until valid_until has passed, and everything from that instant', async () => {
    const owner = await grant('billing_floor_4');
    const a = await create(owner, 'edge-club-a');
    const b = await create(owner, 'edge-club-b');
    server.clock.now = new Date(new Date(UNTIL).getTime() - 1);
    expect((await record(b)).status).toBe(201);
    expect((await membership(b)).text).toBe(answer(b));
    expect(await listed()).toEqual([a.id, b.id]);
    for (const at of [0, 1]) {
      server.clock.now = new Date(new Date(UNTIL).getTime() + at);
      refused(await record(b));
      expect((await membership(b)).text).toBe(answer(b, true));
      expect((await membership(a)).text).toBe(answer(a));
      expect((await record(a)).status).toBe(201);
      expect(await listed()).toEqual([a.id]);
    }
  });

  it('leaves an operator-suspended Trial blocked, unlisted and unmarked, as before', async () => {
    const key = randomBytes(32).toString('hex');
    const trial = await server.api(`${ROOT}/trial`, { token: key, body: {} });
    expect(trial.status).toBe(201);
    const owner = { id: trial.json.owner.id as string, token: key };
    const a = await create(owner, 'trial-club-a');
    await grow(a, 2);
    await setUntil(owner, EXPIRED);
    refused(await record(a));
    refused(await invite(a));
    refused(await join(a));
    refused(await createClub(owner, 'trial-club-b'));
    expect(await listed()).toEqual([]);
    expect((await membership(a)).text).toBe(answer(a));
  });

  it('leaves a valid Basic contract and the Public club as before', async () => {
    const owner = await grant('billing_floor_5');
    const clubs = [
      await create(owner, 'valid-club-a'),
      await create(owner, 'valid-club-b'),
      await create(owner, 'valid-club-c'),
    ];
    await grow(clubs[0]!, 11);
    for (const club of clubs) {
      expect((await record(club)).status).toBe(201);
      expect((await invite(club)).status).toBe(201);
      expect((await membership(club)).text).toBe(answer(club));
    }
    expect((await join(clubs[2]!)).status).toBe(201);
    expect(await listed()).toEqual(clubs.map((club) => club.id));

    const claimed = await server.api('/api/v1/claim', {
      body: { setupKey: SETUP_KEY, nickname: 'Yoh' },
    });
    expect(claimed.status).toBe(201);
    const status = await server.api('/api/v1/online-membership/status', {
      token: SERVICE,
      body: { memberIds: [claimed.json.member.id] },
    });
    expect(status.text).toBe(
      JSON.stringify({
        v: 1,
        club: claimed.json.club,
        allowedGameIds: null,
        members: [shapeOf(claimed.json.member)],
      }),
    );
  });
});

describe("a retried approval at the floor's member limit", { timeout: 30_000 }, () => {
  const decide = (club: Club, id: string, decision = 'approve', token = club.token) =>
    server.api(`${club.path}/join-requests/${id}/${decision}`, { token, body: {} });
  const pendingIds = async (club: Club): Promise<string[]> => {
    const reply = await server.api(`${club.path}/join-requests`, { token: club.token });
    expect(reply.status).toBe(200);
    return reply.json.map((request: { id: string }) => request.id);
  };
  const memberCount = async (owner: { token: string }, club: Club): Promise<number> => {
    const reply = await server.api(`${ROOT}/owner`, {
      token: owner.token,
      headers: { Accept: 'application/json; sg=2' },
    });
    expect(reply.status).toBe(200);
    return reply.json.clubs.find((item: { id: string }) => item.id === club.id).memberCount;
  };
  const request = async (club: Club): Promise<string> => {
    const reply = await join(club);
    expect(reply.status).toBe(202);
    return reply.json.request.id;
  };
  /** An expired Basic holder's floor club that requires approval, with four members. */
  async function floorOfNine(reference: string) {
    const owner = await grant(reference);
    const a = await create(owner, `${reference}-club`);
    await grow(a, 9);
    await settings(a, { visibility: 'public', approvalRequired: true });
    await setUntil(owner, EXPIRED);
    return { owner, a };
  }

  it('answers the retry of an approval that made the tenth member as the first time', async () => {
    const { owner, a } = await floorOfNine('billing_retry_1');
    const id = await request(a);
    const first = await decide(a, id);
    expect(first.status).toBe(200);
    expect(first.json.status).toBe('approved');
    expect(await memberCount(owner, a)).toBe(10);
    const again = await decide(a, id);
    expect(again.status).toBe(200);
    expect(again.text).toBe(first.text);
    expect(await memberCount(owner, a)).toBe(10);
  });

  it('refuses a pending request at ten members and leaves it pending', async () => {
    const { owner, a } = await floorOfNine('billing_retry_2');
    const first = await request(a);
    const second = await request(a);
    expect((await decide(a, first)).status).toBe(200);
    refused(await decide(a, second));
    expect(await memberCount(owner, a)).toBe(10);
    expect(await pendingIds(a)).toEqual([second]);

    // A segment that is not an id as the club writes it is refused without asking.
    const encoded = second.replace('_', '%5F');
    expect(encoded).not.toBe(second);
    refused(await decide(a, encoded));
    refused(await decide(a, `${second}.`));
    expect(await memberCount(owner, a)).toBe(10);
    expect(await pendingIds(a)).toEqual([second]);

    // A member who is not an owner learns nothing about the pending list.
    const member = await decide(a, second, 'approve', a.members[1]!.token);
    refused(member);
    expect(member.text).not.toContain(second);
    expect(await memberCount(owner, a)).toBe(10);

    // The owner can still see it and reject it.
    const rejected = await decide(a, second, 'reject');
    expect(rejected.status).toBe(200);
    expect(rejected.json.status).toBe('rejected');
    expect(await pendingIds(a)).toEqual([]);
  });

  it("passes a decided or unknown request at ten members to the club's own answer", async () => {
    const { owner, a } = await floorOfNine('billing_retry_3');
    const first = await request(a);
    const second = await request(a);
    expect((await decide(a, first)).status).toBe(200);
    expect((await decide(a, second, 'reject')).status).toBe(200);
    const decided = await decide(a, second);
    expect(decided.status).toBe(409);
    expect(decided.json.error.code).toBe('request_decided');
    const unknown = await decide(a, 'jr_fakeunknown0');
    expect(unknown.status).toBe(404);
    expect(unknown.json.error.code).toBe('not_found');
    expect(await memberCount(owner, a)).toBe(10);
    refused(await join(a));
  });

  it('leaves the retried approval of a valid Basic contract and of a full Trial as before', async () => {
    const owner = await grant('billing_retry_4');
    const a = await create(owner, 'retry-valid-club');
    await settings(a, { visibility: 'public', approvalRequired: true });
    const id = await request(a);
    const first = await decide(a, id);
    expect(first.status).toBe(200);
    expect((await decide(a, id)).text).toBe(first.text);
    expect(await memberCount(owner, a)).toBe(2);

    const key = randomBytes(32).toString('hex');
    const trial = await server.api(`${ROOT}/trial`, { token: key, body: {} });
    expect(trial.status).toBe(201);
    const holder = { id: trial.json.owner.id as string, token: key };
    const t = await create(holder, 'retry-trial-club');
    await grow(t, 9);
    await settings(t, { visibility: 'public', approvalRequired: true });
    const tenth = await request(t);
    const sixth = await request(t);
    const admitted = await decide(t, tenth);
    expect(admitted.status).toBe(200);
    expect(await memberCount(holder, t)).toBe(10);
    expect((await decide(t, tenth)).text).toBe(admitted.text);
    const full = await decide(t, sixth);
    expect(full.status).toBe(409);
    expect(full.json.error.code).toBe('too_many_members');
    expect(await memberCount(holder, t)).toBe(10);
  });
});

describe("the floor's join limit and owner check", { timeout: 30_000 }, () => {
  it("answers a non-owner's approval below the limit 403 and leaves it pending", async () => {
    const owner = await grant('billing_owner_1');
    const a = await create(owner, 'owner-check-club');
    await grow(a, 3);
    await settings(a, { visibility: 'public', approvalRequired: true });
    await setUntil(owner, EXPIRED);
    const pending = await join(a);
    expect(pending.status).toBe(202);
    const id = pending.json.request.id as string;
    const approve = (token: string) =>
      server.api(`${a.path}/join-requests/${id}/approve`, { token, body: {} });
    const pendingIds = async (): Promise<string[]> =>
      (await server.api(`${a.path}/join-requests`, { token: a.token })).json.map(
        (request: { id: string }) => request.id,
      );
    const memberCount = async (): Promise<number> =>
      (await server.api(`${ROOT}/owner`, { token: owner.token })).json.clubs.find(
        (club: { id: string }) => club.id === a.id,
      ).memberCount;

    const member = await approve(a.members[1]!.token);
    refused(member);
    expect(member.text).not.toContain(id);
    refused(await approve('fake-unknown-token'));
    expect(await pendingIds()).toEqual([id]);
    expect(await memberCount()).toBe(3);

    const approved = await approve(a.token);
    expect(approved.status).toBe(200);
    expect(approved.json.status).toBe('approved');
    expect(await memberCount()).toBe(4);
  });

  it('answers the eleventh join from one address 429 before asking the club', async () => {
    const owner = await grant('billing_limit_1');
    const a = await create(owner, 'limit-club-a');
    await grow(a, 10);
    await setUntil(owner, EXPIRED);
    const attempt = () =>
      server.api(`${a.path}/join`, {
        body: { nickname: 'Fake' },
        headers: { 'X-Forwarded-For': '198.51.100.77' },
      });
    for (let count = 0; count < 10; count += 1) refused(await attempt());
    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe('rate_limited');
    const portfolio = await server.api(`${ROOT}/owner`, { token: owner.token });
    expect(portfolio.json.clubs.find((club: { id: string }) => club.id === a.id).memberCount).toBe(
      10,
    );
  });

  it("answers an owner's sixty-first refused approval in a minute 429", async () => {
    const owner = await grant('billing_limit_2');
    const a = await create(owner, 'approval-limit-club');
    await grow(a, 10);
    await settings(a, { visibility: 'public', approvalRequired: true });
    const pending = await join(a);
    expect(pending.status).toBe(202);
    const id = pending.json.request.id as string;
    await setUntil(owner, EXPIRED);
    const approve = () =>
      server.api(`${a.path}/join-requests/${id}/approve`, { token: a.token, body: {} });
    for (let count = 0; count < 60; count += 1) refused(await approve());
    const limited = await approve();
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe('rate_limited');

    const requests = await server.api(`${a.path}/join-requests`, { token: a.token });
    expect(requests.status).toBe(200);
    expect(requests.json.map((request: { id: string }) => request.id)).toEqual([id]);
    const portfolio = await server.api(`${ROOT}/owner`, { token: owner.token });
    expect(portfolio.json.clubs.find((club: { id: string }) => club.id === a.id).memberCount).toBe(
      10,
    );
  });
});

describe('the stopped mark on the membership answer', { timeout: 30_000 }, () => {
  it('adds club.stopped to a stopped club and keeps answering with its members', async () => {
    const owner = await grant('billing_mark_1');
    const a = await create(owner, 'mark-club-a');
    const b = await create(owner, 'mark-club-b');
    await grow(a, 11);
    await grow(b, 2);
    await setUntil(owner, EXPIRED);

    const ids = b.members.map((member) => member.id);
    const stopped = await membership(b, [...ids, 'm_outsider']);
    expect(accepted(stopped, [...ids, 'm_outsider'])).toBe(true);
    expect(stopped.text).toBe(answer(b, true));
    expect(Object.keys(stopped.json.club).at(-1)).toBe('stopped');
    expect(stopped.json.members.map((member: { id: string }) => member.id)).toEqual(ids);

    // The member's own identity answer and refused lookups are never marked.
    const identity = await server.api(`${b.path}/online-membership`, {
      token: b.members[1]!.token,
    });
    expect(identity.status).toBe(200);
    expect(identity.text).not.toContain('stopped');
    const invalid = await membership(b, []);
    expect(invalid.status).toBe(400);
    expect(invalid.text).not.toContain('stopped');
    const unauthenticated = await server.api(`${b.path}/online-membership/status`, {
      token: b.token,
      body: { memberIds: ids },
    });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.text).not.toContain('stopped');

    // The floor club is stopped at eleven members and unmarked again at ten.
    expect(
      accepted(
        await membership(a),
        a.members.map((member) => member.id),
      ),
    ).toBe(true);
    expect((await membership(a)).text).toBe(answer(a, true));
    await remove(a);
    const floor = await membership(a);
    expect(
      accepted(
        floor,
        a.members.map((member) => member.id),
      ),
    ).toBe(false);
    expect(floor.text).toBe(answer(a));
  });
});
