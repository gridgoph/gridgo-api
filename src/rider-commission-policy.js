const DAY_MS = 86400000;
const MANILA_OFFSET_MS = 8 * 3600000;

export function riderCommissionFreeEnabled(settings, env = process.env) {
  return settings?.riderCommissionFreeEnabled ?? ['development', 'test'].includes(env.NODE_ENV);
}

export function commissionFreeDates(at) {
  const commissionFreeStartDate = new Date(Date.parse(at) + MANILA_OFFSET_MS).toISOString().slice(0, 10);
  const start = Date.parse(`${commissionFreeStartDate}T00:00:00+08:00`);
  return { commissionFreeStartDate, commissionFreeEndDate: new Date(start + 8 * DAY_MS - 1).toISOString() };
}

export function commissionFreeState(period, settings, at) {
  const enabled = riderCommissionFreeEnabled(settings);
  const startDate = period?.commissionFreeStartDate ?? null;
  const endDate = period?.commissionFreeEndDate ?? null;
  const start = startDate ? Date.parse(`${startDate}T00:00:00+08:00`) : null;
  const current = Date.parse(at);
  const state = !period ? 'before_first_delivery' : current > Date.parse(endDate) ? 'ended' : 'active';
  return {
    enabled, state, commissionFreeStartDate: startDate, commissionFreeEndDate: endDate,
    timeZone: 'Asia/Manila', totalDays: 7,
    day: start == null ? 0 : Math.min(7, Math.max(1, Math.floor((current - start) / DAY_MS) + 1)),
    riderCommissionBps: enabled && state === 'active' && current >= start ? 10000 : (settings?.riderCommissionBps ?? 8000),
  };
}
