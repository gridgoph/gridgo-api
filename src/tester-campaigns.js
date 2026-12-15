/** Internal voucher campaign purposes owned by the tester programme, and the
 * Invite a friend vouchers (api#596) that replace its referral reward. Every one
 * counts against the monthly tester budget and is protected from generic
 * campaign edits. Kept dependency-free so the voucher core can import it. */
export const TESTER_CAMPAIGN_PURPOSES = Object.freeze(['founding_tester', 'tester_referral', 'tester_bug_report', 'invite_friend']);

export const FOUNDING_USER_LABEL = 'Founding User';

// Issued campaigns and inbox rows keep their original copy in storage.
export function foundingUserCopy(text) {
  return typeof text === 'string' ? text.replace(/\bFounding Tester\b/gi, FOUNDING_USER_LABEL) : text;
}

export function campaignDisplayName(campaign) {
  return campaign?.purpose === 'founding_tester' || campaign?.purpose === 'tester_referral'
    ? foundingUserCopy(campaign.name) : campaign?.name;
}
