import { expressRates } from './express-orders.js';
import { signupRatesSql } from './signup-document-prices.js';

// Kept outside platform settings and the domain serializer. Never persist a
// preview roster, copy it to a user or accept a policy from a JSON request.
// A transferred shop's business ID may now belong to a former owner.
// Select one enrolled owner in the same audience for the weekly reminder.
export const marketOwnerJoin = `
  JOIN LATERAL (
    SELECT o.user_id FROM shop_memberships o
    JOIN users owner_user ON owner_user.id=o.user_id AND owner_user.account_status='active'
      AND owner_user.review_data=u.review_data
    JOIN design_preview_accounts d ON d.user_id=o.user_id AND d.enabled
    WHERE o.shop_id=u.id AND o.status='active' AND o.role='owner'
    ORDER BY (o.user_id=u.id) DESC, o.user_id LIMIT 1
  ) recipient ON true`;

export async function loadMarketPolicy(db, store) {
  const ids = store.supplierProfiles.map((row) => row.userId);
  const { rows } = await db.query(
    `
    SELECT p.review_data, p.enabled, p.rates, p.version,
      ARRAY(SELECT u.id FROM users u ${marketOwnerJoin}
        JOIN user_role_memberships m ON m.user_id=u.id AND m.role='supplier'
        JOIN approval_cases a ON a.user_id=u.id AND a.kind='supplier' AND a.status='approved'
        WHERE u.id=ANY($1::text[]) AND u.account_status='active' AND u.review_data=p.review_data) AS shops
    FROM preview_market_prices p JOIN platform_settings s ON s.singleton
    WHERE s.settings#>'{designPreview,enabled}'='true'::jsonb`,
    [ids],
  );
  store.marketPolicies = rows.map(({ review_data, enabled, rates, version, shops }) => ({
    reviewData: review_data,
    enabled,
    rates,
    version,
    shops: new Set(shops),
  }));
  // Scoped maps, Knocks and checkout omit settings history. Read only the signup
  // schedule for loaded legacy services with an enrolled shop.
  if (!store.signupRates) {
    const services = store.supplierServices.filter(s => s.documentCapabilities &&
      !s.documentCapabilities.pricesMinor && policyForShop(store, s.supplierId)?.enabled);
    if (services.length) {
      const { rows } = await db.query(
        `SELECT id, ${signupRatesSql} FROM supplier_services WHERE id=ANY($1::text[])`,
        [services.map(s => s.id), expressRates()],
      );
      store.signupRates = new Map(rows.map(row => [row.id, row.signup_rates]));
    }
  }
  return store;
}

export const policyForShop = (store, shopId) => store.marketPolicies?.find((p) => p.shops.has(shopId));

export const sourceOf = (entries) => {
  const sources = new Set(entries.map((row) => row.priceSource).filter(Boolean));
  return sources.size > 1 ? 'mixed' : sources.values().next().value;
};

// Retain only rates this request actually used. No policy, roster, or other
// shop prices travel with a Knock or a fixed Print now request.
export function frozenMarketRates(prints) {
  const rates = {};
  for (const print of prints) {
    const pages = print.pagePricing?.pages ?? [
      {
        tier: print.colour === 'bw' ? 'bw' : 'full',
        priceSource: print.priceSource,
        priceMinor: print.rateMinor,
      },
    ];
    for (const { tier, priceSource, priceMinor } of pages) {
      if (priceSource === 'market') (rates[print.paper] ||= {})[tier] = priceMinor;
    }
  }
  return Object.keys(rates).length ? rates : null;
}

// An existing request may finish on its own frozen market terms. Service,
// size, layout, equipment, assignment and listing checks still run.
export function applyFrozenMarket(store, shopId, rates) {
  if (rates) store.marketPolicies = [{ enabled: true, shops: new Set([shopId]), rates, frozen: true }];
}
