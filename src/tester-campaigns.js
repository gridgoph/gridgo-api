/** Internal voucher campaign purposes owned by the tester programme, and the
 * Invite a friend vouchers (api#596) that replace its referral reward. Every one
 * counts against the monthly tester budget and is protected from generic
 * campaign edits. Kept dependency-free so the voucher core can import it. */
export const TESTER_CAMPAIGN_PURPOSES = Object.freeze(['founding_tester', 'tester_referral', 'tester_bug_report', 'invite_friend']);
