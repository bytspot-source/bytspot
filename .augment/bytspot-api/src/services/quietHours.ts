/**
 * Quiet hours for pushes that are not about something the member is about to do.
 *
 * 10:00 PM inclusive through 9:00 AM exclusive, America/New_York. The hour comes
 * from Intl, so daylight saving is the zone's own offset rather than a fixed
 * five hours from UTC. An alert that lands in the window is dropped. Nothing
 * here stores it for morning: a crowd reading is stale by then.
 */

export const QUIET_HOURS_TIME_ZONE = 'America/New_York';
/** Quiet from this hour inclusive… */
export const QUIET_HOURS_START_HOUR = 22;
/** …until this hour exclusive. 9:00 AM is a sending hour. */
export const QUIET_HOURS_END_HOUR = 9;

export interface NewYorkClock {
  hour: number;
  weekday: number;
  dayStart: Date;
}

export function newYorkClock(now: Date): NewYorkClock {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: QUIET_HOURS_TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  let hour = Number(get('hour'));
  if (hour === 24) hour = 0;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: QUIET_HOURS_TIME_ZONE, timeZoneName: 'longOffset' })
    .formatToParts(now).find((part) => part.type === 'timeZoneName')?.value ?? 'GMT-05:00';
  const offset = zone.match(/GMT([+-]\d{2}:\d{2})/)?.[1] ?? '-05:00';
  return {
    hour,
    weekday,
    dayStart: new Date(`${get('year')}-${get('month')}-${get('day')}T00:00:00${offset}`),
  };
}

/** 10:00 PM inclusive through 9:00 AM exclusive, America/New_York. */
export function isQuietHours(now: Date): boolean {
  const { hour } = newYorkClock(now);
  return hour >= QUIET_HOURS_START_HOUR || hour < QUIET_HOURS_END_HOUR;
}
