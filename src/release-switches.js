/**
 * Release switches for fixed-price Express and held payments (api#562),
 * Knock, Clients waiting, the shop profile (api#583),
 * closed-shop Express pricing (api#597) and Invite a friend (api#596,
 * docs/INVITE_FRIEND_API.md). Each is `{enabled}`, off by default; absent on
 * an older database means off. Kept import-free so operational settings can
 * load it without a cycle.
 */
export const RELEASE_SWITCHES = Object.freeze({
  oneOrderFlow: 'invalid_one_order_flow_settings',
  newOrderFlow: 'invalid_new_order_flow_settings',
  fixedPriceExpress: 'invalid_fixed_price_express_settings',
  heldPayments: 'invalid_held_payments_settings',
  knock: 'invalid_knock_settings',
  clientsWaiting: 'invalid_clients_waiting_settings',
  shopProfile: 'invalid_shop_profile_settings',
  inviteFriend: 'invalid_invite_friend_settings',
  inviteFriendSignupOnly: 'invalid_invite_friend_signup_only_settings',
  closedShopPrice: 'invalid_closed_shop_price_settings',
});

export const releaseSwitch = (settings, key) => ({ enabled: false, ...settings?.[key] });

export const releaseSwitches = (settings) =>
  Object.fromEntries(Object.keys(RELEASE_SWITCHES).map((key) => [key, releaseSwitch(settings, key)]));

/** A partial object keeps the stored value; anything else goes to validation as sent. */
export const nextReleaseSwitches = (settings, body) =>
  Object.fromEntries(Object.keys(RELEASE_SWITCHES).map((key) => {
    if (!Object.hasOwn(body, key)) return [key, releaseSwitch(settings, key)];
    const value = body[key];
    return [key, value && typeof value === 'object' && !Array.isArray(value) ? { ...releaseSwitch(settings, key), ...value } : value];
  }));

export function validateReleaseSwitches(settings) {
  for (const [key, code] of Object.entries(RELEASE_SWITCHES)) {
    const value = settings?.[key];
    if (value === undefined) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((k) => k !== 'enabled') || typeof value.enabled !== 'boolean') {
      throw Object.assign(new Error(code), { status: 400, code });
    }
  }
}
