/** Compact membership verification; it neither opts in to records nor grants advertising benefits. */
import type { Deps } from './deps.js';
import type { Router } from '../http/router.js';
import { invalidRequest, notFound } from '../http/errors.js';
import { clubShape, memberShape } from './shape.js';
import { settingsOf } from './settings.js';

export function registerOnlineMembership(router: Router, deps: Deps): void {
  const common = () => {
    const club = deps.store.getClub();
    if (!club) throw notFound('this server has not been claimed yet');
    return { v: 1, club: clubShape(club), allowedGameIds: settingsOf(deps).allowedGameIds };
  };
  router.add('GET', '/api/v1/online-membership', { auth: 'member', limit: 'member' }, (ctx) => ({
    status: 200,
    body: { ...common(), member: memberShape(ctx.member!) },
  }));
  router.add(
    'POST',
    '/api/v1/online-membership/status',
    { auth: 'online-service', limit: 'none' },
    async (ctx) => {
      const body = await ctx.body();
      if (
        Object.keys(body).length !== 1 ||
        !Array.isArray(body.memberIds) ||
        body.memberIds.length < 1 ||
        body.memberIds.length > 50 ||
        new Set(body.memberIds).size !== body.memberIds.length ||
        body.memberIds.some((id) => typeof id !== 'string' || !/^m_[A-Za-z0-9_-]{1,80}$/.test(id))
      )
        throw invalidRequest('memberIds must contain 1 to 50 unique member ids');
      const members = (body.memberIds as string[]).flatMap((id) => {
        const member = deps.store.memberById(id);
        return member && member.revokedAt === null ? [memberShape(member)] : [];
      });
      return { status: 200, body: { ...common(), members } };
    },
  );
}
