const audiences = { client: 'clients', supplier: 'shops', rider: 'riders' };

export function shopMapVisibility(profile) {
  return profile?.mapVisibility ?? { clients: true, shops: true, riders: true, version: 1 };
}

export function shopVisibleTo(profile, viewer) {
  if (viewer?.role === 'supplier' && profile?.userId === viewer.id) return true;
  const audience = audiences[viewer?.role ?? 'client'];
  return !audience || shopMapVisibility(profile)[audience];
}
