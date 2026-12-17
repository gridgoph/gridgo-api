import { identityHasMembership } from './authorization-context.js';
import { voucherFail as fail } from './vouchers.js';
import { createInviteCode, recordTesterInstallation } from './tester-invites.js';
import { testerBudget } from './tester-rewards.js';
import { inviteFriendEnabled, publicInviteFriend, claimReferral, cancelReferral, resumeReferral, staffReferral, REFERRAL_STATUSES } from './referrals.js';

const object = body => { if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'invalid_request'); return body; };
const reasonOf = body => {
  if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 1000) fail(400, 'referral_reason_required');
  return body.reason.trim();
};
export const isReferralRoute = path => /^\/(me\/invite-friend(?:\/|$)|ops\/referrals$|admin\/referrals\/)/.test(path);

/** Invite a friend routes (docs/INVITE_FRIEND_API.md). Returns null for other paths. */
export async function routeReferrals({ req, url, store, user, readBody, now, id }) {
  const path = url.pathname;
  if (!isReferralRoute(path)) return null;
  if (!user) fail(401, 'unauthorized');
  const superAdmin = identityHasMembership(user, 'super_admin');
  const ops = superAdmin || identityHasMembership(user, 'ops_admin');
  const clientRoute = path.startsWith('/me/');
  if (clientRoute ? !identityHasMembership(user, 'client') : path.startsWith('/admin/') ? !superAdmin : !ops) fail(403, 'forbidden');
  const at = now(), ctx = { id, at, actorId: user.id };
  const result = (body, mutated = false) => ({ status: 200, body, mutated });

  if (clientRoute) {
    const view = () => ({ serverTime: at, ...publicInviteFriend(store, user.id, at) });
    if (path === '/me/invite-friend' && req.method === 'GET') return result(inviteFriendEnabled(store) ? view() : { serverTime: at, enabled: false });
    if (!['/me/invite-friend/code', '/me/invite-friend/claim'].includes(path) || req.method !== 'POST') fail(404, 'not_found');
    if (!inviteFriendEnabled(store)) fail(409, 'invite_friend_off');
    const body = object(await readBody(req));
    if (path.endsWith('/code')) {
      if (body.installationId != null) recordTesterInstallation(store, user.id, body.installationId, ctx);
      createInviteCode(store, user.id, ctx);
    } else claimReferral(store, user.id, body, ctx);
    return result(view(), true);
  }

  if (path === '/ops/referrals' && req.method === 'GET') {
    const params = url.searchParams;
    const status = params.get('status');
    if (status && !REFERRAL_STATUSES.includes(status)) fail(400, 'invalid_referral_status');
    const offset = Number(params.get('offset') || 0), limit = Number(params.get('limit') || 100);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) fail(400, 'invalid_pagination');
    const rows = (store.clientReferrals || []).filter(r => (!status || r.status === status)
      && (!params.has('inviterId') || r.inviterId === params.get('inviterId'))
      && (!params.has('clientId') || r.clientId === params.get('clientId')))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    return result({ serverTime: at, enabled: inviteFriendEnabled(store), total: rows.length,
      referrals: rows.slice(offset, offset + limit).map(r => staffReferral(store, r, at)), budget: testerBudget(store, at) });
  }

  const action = /^\/admin\/referrals\/([^/]+)\/(cancel|resume)$/.exec(path);
  if (action && req.method === 'POST') {
    const referral = (store.clientReferrals || []).find(r => r.id === action[1]);
    if (!referral) fail(404, 'referral_not_found');
    const reason = reasonOf(object(await readBody(req)));
    if (action[2] === 'cancel') cancelReferral(store, referral, reason, ctx);
    else {
      if (!inviteFriendEnabled(store)) fail(409, 'invite_friend_off');
      resumeReferral(store, referral, ctx);
      store.auditLog.push({ id: id('aud'), at, actorId: user.id, actorRole: user.role, action: 'referral.resume_requested',
        entityType: 'client_referral', entityId: referral.id, detail: { status: referral.status }, reason });
    }
    return result({ referral: staffReferral(store, referral, at), budget: testerBudget(store, at) }, true);
  }
  fail(404, 'not_found');
}
