import { createHash, randomBytes } from 'node:crypto';
import { activeAccount, staffAccess } from './staff-access.js';
import { memberFail as fail, membershipLive, partnerFor } from './member-perks.js';

const digest = token => createHash('sha256').update(token).digest('hex');
const invalid = () => fail(404, 'member_card_invalid');

function current(store, row, at) {
  const member = row && store.users.find(user => user.id === row.clientId);
  if (!activeAccount(member) || !membershipLive(row, at) || !partnerFor(store, row.organizationUserId)) invalid();
}

export async function issueMemberCard(store, database, row, at) {
  current(store, row, at);
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Math.min(Date.parse(at) + 60_000, Date.parse(row.termEndsAt))).toISOString();
  await database.query(`INSERT INTO member_card_codes(membership_id, membership_version, token_hash, expires_at)
    VALUES ($1,$2,$3,$4) ON CONFLICT (membership_id) DO UPDATE SET
      membership_version=excluded.membership_version, token_hash=excluded.token_hash, expires_at=excluded.expires_at`,
  [row.id, row.version, digest(token), expiresAt]);
  return { token, expiresAt };
}

export async function scanMemberCard(store, database, user, token, at) {
  const booth = user.role === 'staff' && staffAccess(store, user)?.role === 'booth_staff';
  if (!booth && !(user.role === 'client' && partnerFor(store, user.id))) fail(403, 'forbidden');
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) invalid();
  const { rows: [code] } = await database.query(`DELETE FROM member_card_codes c USING organization_memberships m
    WHERE c.token_hash=$1 AND c.expires_at>$2 AND m.id=c.membership_id AND c.membership_version=m.version
      AND ($3::boolean OR m.organization_user_id=$4) RETURNING c.membership_id`, [digest(token), at, booth, user.id]);
  const row = code && store.organizationMemberships.find(item => item.id === code.membership_id);
  current(store, row, at);
  return row;
}
