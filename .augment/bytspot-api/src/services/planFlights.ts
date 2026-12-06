import { distanceMeters } from './recommendations';

/**
 * The timing rules for a flight around a Plan. Pure: no clock, no database,
 * no network. Drive times are deliberate overestimates from straight-line
 * distance, because leaving too early costs a coffee and leaving too late
 * costs the flight.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const DOMESTIC_AIRPORT_MINS = 120;
export const INTERNATIONAL_AIRPORT_MINS = 180;
/** Deplaning, and bags for anyone who checked one. */
export const LANDING_TO_KERB_MINS = 30;
/** Used when there is no Plan location to drive from or to. */
export const UNKNOWN_DRIVE_MINS = 45;

export interface Point { lat: number; lng: number }

export interface FlightTimes {
  scheduledOut: Date;
  scheduledIn: Date;
  estimatedOut: Date | null;
  estimatedIn: Date | null;
  actualOut: Date | null;
  actualIn: Date | null;
  cancelled: boolean;
  international: boolean;
}

/** About 30 km/h door to door, plus ten minutes, never under 20 or over two hours. */
export function driveMins(from: Point | null, to: Point | null): number {
  if (!from || !to) return UNKNOWN_DRIVE_MINS;
  const minutes = Math.round(distanceMeters(from, to) / 500) + 10;
  return Math.min(120, Math.max(20, minutes));
}

export function departureAt(f: FlightTimes): Date {
  return f.actualOut ?? f.estimatedOut ?? f.scheduledOut;
}

export function arrivalAt(f: FlightTimes): Date {
  return f.actualIn ?? f.estimatedIn ?? f.scheduledIn;
}

/** Minutes late leaving the gate; negative when early. */
export function departureDelayMins(f: FlightTimes): number {
  return Math.round((departureAt(f).getTime() - f.scheduledOut.getTime()) / MINUTE_MS);
}

export function arrivalDelayMins(f: FlightTimes): number {
  return Math.round((arrivalAt(f).getTime() - f.scheduledIn.getTime()) / MINUTE_MS);
}

/** When to leave for the airport: the gate time, less time at the airport, less the drive. */
export function leaveBy(f: FlightTimes, from: Point | null, airportPoint: Point | null): Date {
  const atAirport = f.international ? INTERNATIONAL_AIRPORT_MINS : DOMESTIC_AIRPORT_MINS;
  return new Date(departureAt(f).getTime() - (atAirport + driveMins(from, airportPoint)) * MINUTE_MS);
}

/**
 * A flight meant to land before the Plan that now gets its traveller there
 * after it starts. Null when it was never meant to (a flight out, or one that
 * lands after the Plan anyway) or when it still works.
 */
export function landingConflict(f: FlightTimes, plan: { startsAt: Date | null }, to: Point | null, airportPoint: Point | null): { reachAt: Date } | null {
  if (f.cancelled || !plan.startsAt || f.scheduledIn.getTime() > plan.startsAt.getTime()) return null;
  const reachAt = new Date(arrivalAt(f).getTime() + (LANDING_TO_KERB_MINS + driveMins(airportPoint, to)) * MINUTE_MS);
  return reachAt.getTime() > plan.startsAt.getTime() ? { reachAt } : null;
}

/**
 * A flight out after the Plan has started whose leave-by time falls before
 * the Plan ends, so the night has to end early. Null otherwise.
 */
export function departureConflict(f: FlightTimes, plan: { startsAt: Date | null; endsAt: Date | null }, from: Point | null, airportPoint: Point | null): { leaveBy: Date } | null {
  if (f.cancelled || !plan.startsAt || f.scheduledOut.getTime() <= plan.startsAt.getTime()) return null;
  const ends = plan.endsAt ?? new Date(plan.startsAt.getTime() + 4 * HOUR_MS);
  const leave = leaveBy(f, from, airportPoint);
  return leave.getTime() < ends.getTime() ? { leaveBy: leave } : null;
}

/**
 * When to ask FlightAware again. Hourly checks would waste a paid query on a
 * flight days away, and a five-minute check on one that has landed. Null
 * means stop: landed, cancelled, or well past its arrival.
 */
export function nextCheckAt(f: FlightTimes, now: Date): Date | null {
  if (f.cancelled || f.actualIn || now.getTime() > arrivalAt(f).getTime() + 3 * HOUR_MS) return null;
  const untilOut = departureAt(f).getTime() - now.getTime();
  if (untilOut > 48 * HOUR_MS) return new Date(departureAt(f).getTime() - 48 * HOUR_MS);
  if (untilOut > 6 * HOUR_MS) return new Date(now.getTime() + 3 * HOUR_MS);
  if (untilOut > HOUR_MS) return new Date(now.getTime() + 30 * MINUTE_MS);
  return new Date(now.getTime() + 10 * MINUTE_MS);
}

/** "4:10 PM" at the airport's own clock. */
export function clockAt(at: Date, timeZone: string | null): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: timeZone || 'America/New_York', hour: 'numeric', minute: '2-digit' }).format(at);
}

/** "DL 1234" for a lock screen. */
export function spokenIdent(ident: string): string {
  const match = /^([A-Z]{3}|[A-Z0-9]{2})(\d.*)$/.exec(ident);
  return match ? `${match[1]} ${match[2]}` : ident;
}
