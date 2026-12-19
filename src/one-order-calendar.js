import { schedulingDay, deadlineDayReason, operatingHours } from './operating-hours.js';
import { supplierVerified } from './supplier-verification.js';
import { fail, priceJob } from './order-flow-catalog.js';

const DAY = 86400000;
export function dayStart(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) fail('invalid_request_date', 400);
  const ms = Date.parse(day + 'T00:00:00+08:00');
  if (!Number.isFinite(ms) || schedulingDay(new Date(ms).toISOString()) !== day) fail('invalid_request_date', 400);
  return ms;
}

// The client's date is a ready-by day. Use the end of that day's
// GRIDGO dispatch window, even when the shop can finish well in advance.
export function datedPromise(settings, day) {
  const start = dayStart(day);
  const policy = operatingHours(settings);
  const window = policy.schedule.week.find(w => w.weekday === new Date(day).getUTCDay());
  if (!window || window.opensMinute >= policy.priorityDispatchCutoffMinute) fail('deadline_not_met');
  return new Date(start + Math.min(window.closesMinute, policy.priorityDispatchCutoffMinute) * 60000).toISOString();
}

// Probe the frozen queue and selected speed, as in sameDayOrderBy. Find
// the first millisecond that misses the promised time or quote validity.
// Secured jobs must not silently become tight as the client waits to pay.
export function datedPayExpiry(priced, at, readyAt, validUntil) {
  let low = Date.parse(at), high = Math.min(Date.parse(readyAt), validUntil);
  if (high <= low) fail('deadline_not_met');
  const tight = priced.projection.scheduling.tightDeadline;
  while (high - low > 1) {
    const mid = low + Math.floor((high - low) / 2);
    const { scheduling } = priced.projectAt(new Date(mid).toISOString()).projection;
    if (scheduling.reason || (!tight && scheduling.tightDeadline)) high = mid;
    else low = mid;
  }
  return new Date(high).toISOString();
}

// Price each listing and speed once per job. Calendar length never multiplies
// the cost of preparing a document or walking a shop's production queue.
export function flowChoices(store, job, id, origin = null, dated = true, { allowPendingOutput = true } = {}) {
  const choices = [];
  for (const { item, listing } of job.listings) {
    if (item.supplierId === job.client.id) continue;
    let ordinary = null;
    const tiers = job.print.express || item.pricedByColour ? [] : listing.speedTiers.filter(t =>
      t.turnaroundHours < (listing.minimumTurnaroundHours ?? listing.turnaroundHours)
      && (Number.isSafeInteger(t.priceMinor) && t.priceMinor > 0 || Number.isSafeInteger(t.surchargeMinor) && t.surchargeMinor >= 0));
    for (const tier of [null, ...tiers]) {
      const selection = { supplierId: item.supplierId, itemId: item.id, origin,
        dated, deferFulfillment: true, speedTierId: tier?.id ?? null };
      try {
        const priced = priceJob(store, job, selection, id, { allowPendingOutput });
        const readyBy = priced.projection.scheduling.securedReadyBy;
        const priceMinor = priced.payment.totalMinor - priced.quote.deliveryFeeMinor;
        if (!readyBy || priceMinor <= 0) continue;
        if (!tier) ordinary = { readyBy, shopPayMinor: priced.shopPayMinor,
          usualProductionDays: listing.turnaroundDays ?? null,
          usualProductionHours: listing.turnaroundDays == null ? listing.turnaroundHours : null };
        if (tier && (!ordinary || readyBy >= ordinary.readyBy)) continue;
        choices.push({ selection, priced, readyBy, priceMinor, rush: !!tier, ordinary });
      } catch (error) {
        if (![400, 404, 409].includes(error.status)) throw error;
      }
    }
  }
  return choices;
}

export const closedReason = (store, day, at) =>
  new Date(day).getUTCDay() === 0 ? 'gridgo_closed_sunday' : deadlineDayReason(store.settings, day + 'T12:00:00+08:00', at);

export function calendarFacts(store, job, choices, immediate = []) {
  const today = schedulingDay(job.at);
  const available = choices.filter(c => c.priced.card.selectable);
  function first(rows) {
    if (!rows.length) return null;
    const start = Math.min(...rows.map(c => Date.parse(c.readyBy)));
    for (let i = 0; i < 366; i++) {
      const day = schedulingDay(new Date(start + i * DAY).toISOString());
      if (!closedReason(store, day, job.at)) return day;
    }
    return null;
  }
  return { today, earliestDay: first(available), earliestSecuredDay: first(available.filter(c => !c.rush)),
    expressAvailable: immediate.some(c => c.priced.card.selectable && schedulingDay(c.readyBy) === today) };
}

// For a single listing, offer rush only if ordinary speed misses the date.
export function listingChoicesForDate(choices, date) {
  const eligible = choices.filter(c => c.priced.card.selectable
    && (date == null ? !c.rush : schedulingDay(c.readyBy) <= date));
  const regular = eligible.find(c => !c.rush);
  return regular ? [regular] : eligible;
}

// Compare whole client quotes within one listing. The cheapest shop with
// a finish need not be the cheapest without it. Never subtract those minima.
function finishingPrices(store, job, body, id, current, today) {
  const { date, verifiedOnly = false } = body;
  if (typeof verifiedOnly !== 'boolean') fail('invalid_request', 400);
  if (date != null) dayStart(date);
  const disabled = date != null && (date < today || closedReason(store, date, job.at));
  const listings = disabled ? [] : job.listings.filter(row =>
    !verifiedOnly || supplierVerified(store, row.item.supplierId));
  const results = [];
  for (const control of job.print.controls) {
    if (!control.optional) continue;
    const { key } = control;
    const { [key]: selected, ...otherSpecs } = job.job.specs;
    const minimum = new Map();
    for (const row of listings) {
      const group = row.extras?.get(key);
      if (!group || group.required || !row.options.has(otherSpecs.box)) continue;
      function quotes(optionId) {
        const specs = optionId == null ? otherSpecs : { ...otherSpecs, [key]: optionId };
        const choices = optionId === selected ? current.filter(c => c.selection.itemId === row.item.id)
          : flowChoices(store, { ...job, listings: [row], job: { ...job.job, specs } }, id);
        return listingChoicesForDate(choices, date);
      }
      const without = quotes();
      if (!without.length) continue;
      for (const optionId of group.choices.keys()) {
        for (const choice of quotes(optionId)) {
          const base = without.find(c => c.selection.speedTierId === choice.selection.speedTierId);
          if (!base) continue;
          const delta = choice.priceMinor - base.priceMinor;
          minimum.set(optionId, Math.min(minimum.get(optionId) ?? delta, delta));
        }
      }
    }
    for (const { id: optionId } of control.options) {
      const amount = minimum.get(optionId);
      results.push({ controlKey: key, optionId, fromMinor: Number.isSafeInteger(amount) && amount >= 0 ? amount : null });
    }
  }
  return results;
}

export function flowCalendar(store, job, body, id) {
  const today = schedulingDay(job.at);
  const start = dayStart(body.from ?? today);
  const count = body.days ?? 120;
  if (!Number.isInteger(count) || count < 1 || count > 120) fail('invalid_request_date', 400);
  const choices = flowChoices(store, job, id).filter(c => c.priced.card.selectable)
    .sort((a, b) => Number(a.rush) - Number(b.rush) || a.priceMinor - b.priceMinor || a.readyBy.localeCompare(b.readyBy));
  const days = Array.from({ length: count }, (_, i) => {
    const day = schedulingDay(new Date(start + i * DAY).toISOString());
    const disabled = (status, reason) => ({ day, status, reason, readyBy: null, priceMinor: null });
    if (day < today) return disabled('past', 'past_date');
    const closed = closedReason(store, day, job.at);
    if (closed) return disabled('closed', closed);
    const choice = choices.find(c => schedulingDay(c.readyBy) <= day);
    if (!choice) {
      const tight = choices.some(c => schedulingDay(c.priced.projection.scheduling.earliestReadyBy) <= day);
      return disabled('not_possible', tight ? 'rush_price_required' : choices.length ? 'before_shortest_time' : 'no_eligible_listing');
    }
    return { day, status: choice.rush ? 'rush' : 'secured', reason: null, readyBy: choice.readyBy, priceMinor: choice.priceMinor };
  });
  const immediate = job.print.express ? flowChoices(store, job, id, null, false) : [];
  return { ...calendarFacts(store, job, choices, immediate), days,
    finishingPrices: finishingPrices(store, job, body, id, choices, today) };
}
