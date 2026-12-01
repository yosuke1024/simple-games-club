import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimOwner, joinMember, startServer, type TestServer } from './helpers.js';

const secret = 'online-verification-test-secret-at-least-32';
let server: TestServer;
beforeEach(async () => {
  server = await startServer({ onlineVerificationSecret: secret });
}, 60000);
afterEach(() => server?.close(), 60000);

describe('online membership boundary, shared by Node and Workers', { timeout: 30000 }, () => {
  it('verifies active members without changing records or disclosing credentials', async () => {
    const owner = await claimOwner(server),
      member = await joinMember(server, owner);
    const before = await server.api('/api/v1/club', { token: member.token });
    expect((await server.api('/api/v1/online-membership')).status).toBe(401);
    const identity = await server.api('/api/v1/online-membership', { token: member.token });
    expect(identity.status).toBe(200);
    expect(identity.json).toMatchObject({
      v: 1,
      club: { id: owner.clubId },
      member: { id: member.memberId, nickname: 'Ken' },
      allowedGameIds: null,
    });
    expect(identity.text).not.toContain(member.token);
    const body = { memberIds: [owner.memberId, member.memberId, 'm_outside'] };
    for (const token of [undefined, member.token, 'wrong-service-token'])
      expect((await server.api('/api/v1/online-membership/status', { body, token })).status).toBe(
        401,
      );
    const status = await server.api('/api/v1/online-membership/status', { body, token: secret });
    expect(status.status).toBe(200);
    expect(status.json.members.map((m: { id: string }) => m.id)).toEqual([
      owner.memberId,
      member.memberId,
    ]);
    expect((await server.api('/api/v1/club', { token: member.token })).json).toEqual(before.json);
    await server.api(`/api/v1/members/${member.memberId}`, {
      method: 'DELETE',
      token: owner.token,
    });
    expect((await server.api('/api/v1/online-membership', { token: member.token })).status).toBe(
      401,
    );
    expect(
      (
        await server.api('/api/v1/online-membership/status', { body, token: secret })
      ).json.members.map((m: { id: string }) => m.id),
    ).toEqual([owner.memberId]);
  });

  it('fails closed without a service secret and rejects unbounded or duplicate lookup', async () => {
    const owner = await claimOwner(server);
    for (const memberIds of [
      [],
      [owner.memberId, owner.memberId],
      Array(51).fill('m_x'),
      ['not-member'],
      [42],
    ])
      expect(
        (
          await server.api('/api/v1/online-membership/status', {
            token: secret,
            body: { memberIds },
          })
        ).status,
      ).toBe(400);
    await server.reopen({ onlineVerificationSecret: null });
    expect(
      (
        await server.api('/api/v1/online-membership/status', {
          token: secret,
          body: { memberIds: [owner.memberId] },
        })
      ).status,
    ).toBe(401);
  });

  it('keeps managed Trial membership scoped and returns current allowed games', async () => {
    await server.reopen({ managed: true });
    const token = randomBytes(32).toString('hex');
    expect((await server.api('/api/v1/managed/trial', { token, body: {} })).status).toBe(201);
    const created = await server.api('/api/v1/managed/clubs', {
      token,
      body: { name: 'Trial', nickname: 'Host', clientId: 'online-trial-one' },
    });
    expect(created.status).toBe(201);
    const path = `/clubs/${created.json.club.id}/api/v1`;
    const memberToken = created.json.memberToken as string;
    expect(
      (
        await server.api(`${path}/settings`, {
          method: 'PATCH',
          token: memberToken,
          body: { allowedGameIds: ['ludo'] },
        })
      ).status,
    ).toBe(200);
    const identity = await server.api(`${path}/online-membership`, { token: memberToken });
    expect(identity.status).toBe(200);
    expect(identity.json.allowedGameIds).toEqual(['ludo']);
    expect((await server.api('/api/v1/online-membership', { token: memberToken })).status).toBe(
      401,
    );
    const status = await server.api(`${path}/online-membership/status`, {
      token: secret,
      body: { memberIds: [created.json.member.id, 'm_otherclub'] },
    });
    expect(status.status).toBe(200);
    expect(status.json.members.map((m: { id: string }) => m.id)).toEqual([created.json.member.id]);
  });
});
