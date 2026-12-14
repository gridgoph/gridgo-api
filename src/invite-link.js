/**
 * Invite page address (docs/INVITE_FRIEND_API.md#release-order).
 * Super Admin can move the page without changing shared codes.
 * Import-free so operational settings can load it without a cycle.
 */
export function validInviteLinkBaseUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 || value !== value.trim()) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash && !value.includes('#')
      && !url.searchParams.has('code') && Boolean(url.hostname);
  } catch { return false; }
}

/** The shareable link for one personal code, or null until the address is set. */
export function inviteLink(settings, code) {
  const base = settings?.inviteLinkBaseUrl;
  if (!code || !validInviteLinkBaseUrl(base)) return null;
  const url = new URL(base);
  url.searchParams.set('code', code);
  return url.toString();
}
