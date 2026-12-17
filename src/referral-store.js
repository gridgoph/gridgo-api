// Invite a friend referral rows (docs/INVITE_FRIEND_API.md). Relational
// identity, money and lifecycle columns; no JSON blob.
const fields = {
  id: 'id', inviter_id: 'inviterId', client_id: 'clientId', code: 'code', source: 'source',
  tester_invite_id: 'testerInviteId', legacy_reward_id: 'legacyRewardId', installation_id: 'installationId',
  status: 'status', reason: 'reason', created_at: 'createdAt', first_order_id: 'firstOrderId', first_paid_at: 'firstPaidAt',
  amount_minor: 'amountMinor', rewarded_at: 'rewardedAt', voucher_id: 'voucherId', inviter_voucher_id: 'inviterVoucherId',
  cancelled_at: 'cancelledAt', cancelled_by: 'cancelledBy', cancel_reason: 'cancelReason', updated_at: 'updatedAt',
};
export const referralTable = { name: 'client_referrals', keys: ['id'], columns: Object.keys(fields) };
export const emptyReferralStore = () => ({ clientReferrals: [] });
export function referralRows(store, rows) {
  rows.client_referrals = (store.clientReferrals || []).map(item => Object.fromEntries(Object.entries(fields).map(([sql, js]) => [sql, item[js] ?? null])));
}
export function loadReferralRows(store, rows) {
  store.clientReferrals = (rows.client_referrals || []).map(item => Object.fromEntries(Object.entries(fields).map(([sql, js]) => [js, item[sql] ?? null])));
}
