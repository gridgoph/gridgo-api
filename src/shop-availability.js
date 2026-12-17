import { AvailabilityError, addOpeningMilliseconds, defaultShopSchedule, isOpenAt, openStretchEnd, weeklyWindows } from './availability.js';
import { operatingHours } from './operating-hours.js';

export const NIGHT_MODES = ['off', 'until_21', 'until_23', 'all_night'];
const DAY = 86400000;
export const manilaDay = at => new Date(Date.parse(at) + 480 * 60000).toISOString().slice(0, 10);
const midnight = day => Date.parse(`${day}T00:00:00+08:00`);
export const shopPaused = (profile, at) => profile?.availability?.missedJobPause?.active===true
  ||Date.parse(profile?.availability?.pausedUntil)>Date.parse(at)
  ||profile?.availability?.openRestoreClosed===true&&Date.parse(profile.availability.openUntil)<=Date.parse(at);
const closedOn = (schedule, day) => schedule.closures?.some(c => c.startDay <= day && c.endDay >= day);

/** Separate night windows leave published production calendars unchanged. */
export function nightWindow(profile, at) {
  if(Date.parse(profile?.availability?.openUntil)>Date.parse(at))return {night:manilaDay(at),startsAt:at,endsAt:profile.availability.openUntil,temporary:true};
  const mode = profile?.availability?.nightJobs || 'off';
  if (!NIGHT_MODES.includes(mode) || mode === 'off') return null;
  const schedule = profile.schedule || defaultShopSchedule();
  if (schedule.utcOffsetMinutes !== 480) return null;
  const now = Date.parse(at), today = midnight(manilaDay(at));
  for (const startDay of [today - DAY, today]) {
    const day = manilaDay(new Date(startDay).toISOString());
    if (closedOn(schedule, day)) continue;
    const windows = weeklyWindows(schedule, new Date(`${day}T00:00:00Z`).getUTCDay());
    if (!windows.length) continue;
    const close = Math.max(...windows.map(w => w.closesMinute), schedule.extension?.day === day ? schedule.extension.closesMinute : 0);
    const tomorrow = manilaDay(new Date(startDay + DAY).toISOString());
    const nextWindows = weeklyWindows(schedule, new Date(`${tomorrow}T00:00:00Z`).getUTCDay());
    const until = mode === 'until_21' ? 1260 : mode === 'until_23' ? 1380
      : 1440 + (nextWindows.length ? Math.min(...nextWindows.map(w => w.opensMinute)) : 480);
    const start = startDay + close * 60000, end = startDay + until * 60000;
    if (now >= start && now < end && !closedOn(schedule, manilaDay(at)) && !isOpenAt(schedule, at)) {
      return { night: day, startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString() };
    }
  }
  return null;
}

export function expressAvailability(profile, settings, at, fulfillmentMode = 'pickup') {
  if (profile?.isClosed || shopPaused(profile, at) || profile?.expressEnabled === false) return null;
  if(profile?.homePrinter) {
    if(profile.homePrinter.onboardingLiveAt&&profile.schedule&&!isOpenAt(profile.schedule,at))return null;
    const deliveryAvailable=isOpenAt(operatingHours(settings).schedule,at);
    if(!profile.homePrinter.online || fulfillmentMode==='pickup'&&!profile.pickupAvailable || fulfillmentMode==='delivery'&&!deliveryAvailable)return null;
    return {nightWindow:{startsAt:at,endsAt:new Date(Date.parse(at)+DAY).toISOString(),home:true},deliveryAvailable};
  }
  const night = nightWindow(profile, at);
  if (!night && !isOpenAt(profile?.schedule || defaultShopSchedule(), at)) return null;
  const deliveryAvailable = isOpenAt(operatingHours(settings).schedule, at);
  if (fulfillmentMode === 'delivery' && !deliveryAvailable) return null;
  return { nightWindow: night, deliveryAvailable };
}

/** Open for Express by either way of getting the job: a delivery-only home
 * printer is open when online even though it takes no pickups. */
export function shopOpenForExpress(profile, settings, at) {
  return Boolean(profile && (expressAvailability(profile, settings, at, 'pickup') || expressAvailability(profile, settings, at, 'delivery')));
}

/** The shop's weekly hours, as expressAvailability reads them (a shop without its own uses the default). */
const alertSchedule = profile => profile.homePrinter ? profile.schedule || null : profile.schedule || defaultShopSchedule();

const never = fn => { try { return fn(); } catch (error) { if (error instanceof AvailabilityError) return null; throw error; } };

/** The shop's next opening by its weekly hours (as shopHoursStatus reads it), or null. */
export function nextOpeningFrom(profile, from) {
  const schedule = alertSchedule(profile);
  return schedule ? never(() => addOpeningMilliseconds(schedule, from, 0)) : null;
}

/** The latest 9 PM Manila at or before `at`. */
export function lastNightStart(at) {
  const nine = Date.parse(`${manilaDay(at)}T21:00:00+08:00`);
  return nine <= Date.parse(at) ? nine : nine - DAY;
}

/**
 * Whether `at` falls between 9 PM and the shop's next opening. The night's
 * open stretch is the one open at 9 PM, or one that opens later the same
 * evening (before midnight); windows that run on through midnight are one
 * stretch. The quiet lasts from 9 PM to the first opening after that stretch
 * ends, so a late shop (18:00-02:00) with night alerts off is quiet from 02:00
 * until 18:00. A shop with no opening ahead stays quiet.
 */
export function nightAlertsQuiet(profile, at) {
  const schedule = alertSchedule(profile);
  if (!schedule) return true;
  const nineMs = lastNightStart(at), nine = new Date(nineMs).toISOString();
  const evening = isOpenAt(schedule, nine) ? nine : never(() => addOpeningMilliseconds(schedule, nine, 0));
  const lateStart = evening !== null && Date.parse(evening) < nineMs + 3 * 3600000 ? evening : null;
  const end = lateStart === null ? nine : never(() => openStretchEnd(schedule, lateStart));
  if (end === null) return false; // never closes: always open
  const reopen = never(() => addOpeningMilliseconds(schedule, end, 0));
  return reopen === null || Date.parse(at) < Date.parse(reopen);
}

export function nightPingsMuted(profile, at) {
  return profile.availability?.clientsWaitingNight === false && nightAlertsQuiet(profile, at);
}
