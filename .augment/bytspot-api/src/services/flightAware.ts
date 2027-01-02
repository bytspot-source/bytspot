import { config } from '../config';
import { cached } from '../lib/redis';

/**
 * FlightAware AeroAPI v4: a flight's schedule, live times, delay, gate and
 * cancellation. Live status covers 10 days back to 2 days ahead; a flight
 * further out is found in the schedules feed and goes live once it is close.
 * Nothing here runs without FLIGHTAWARE_API_KEY.
 */

const BASE = 'https://aeroapi.flightaware.com/aeroapi';
const TIMEOUT_MS = 5_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** AeroAPI refuses a live window that ends more than two days ahead. */
const LIVE_AHEAD_MS = 2 * DAY_MS;

type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;
let fetchImpl: FetchLike = (url, init) => fetch(url, init);
/** Tests only: answer AeroAPI calls without the network. Returns a restore function. */
export function useFlightAwareFetchForTest(fake: FetchLike): () => void {
  const previous = fetchImpl;
  fetchImpl = fake;
  return () => { fetchImpl = previous; };
}

export function flightAwareConfigured(): boolean {
  return Boolean(config.flightAwareApiKey);
}

async function get<T>(path: string, query: Record<string, string> = {}): Promise<T | null> {
  if (!config.flightAwareApiKey) return null;
  const qs = new URLSearchParams(query).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${BASE}${path}${qs ? `?${qs}` : ''}`, {
      headers: { 'x-apikey': config.flightAwareApiKey, Accept: 'application/json' },
      signal: controller.signal,
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`AeroAPI ${path.split('/')[1]} answered ${res.status}`);
    return await res.json() as T;
  } finally {
    clearTimeout(timer);
  }
}

/** "dl 1234", "DL-1234" and "dal1234" read as one ident; anything else is not a flight number. */
export function parseFlightIdent(input: string): { ident: string; airline: string; number: string } | null {
  const compact = input.toUpperCase().replace(/[\s-]/g, '');
  const match = /^([A-Z]{3}|[A-Z0-9]{2})(\d{1,4}[A-Z]?)$/.exec(compact);
  if (!match || /^\d+$/.test(match[1])) return null;
  return { ident: compact, airline: match[1], number: match[2] };
}

export interface Airport {
  iata: string;
  name: string | null;
  timeZone: string | null;
  lat: number | null;
  lng: number | null;
  country: string | null;
}

/** An airport's zone, place and country. Airports do not move, so a month's cache is safe. */
export async function airport(code: string): Promise<Airport | null> {
  if (!config.flightAwareApiKey || !/^[A-Z0-9]{3,4}$/.test(code)) return null;
  const found = await cached(`aeroapi:airport:v1:${code}`, 30 * 24 * 60 * 60, async () => {
    const raw = await get<Record<string, unknown>>(`/airports/${encodeURIComponent(code)}`);
    if (!raw) return { missing: true as const };
    const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
    return {
      iata: text(raw.code_iata) ?? code,
      name: text(raw.name),
      timeZone: text(raw.timezone),
      lat: num(raw.latitude),
      lng: num(raw.longitude),
      country: text(raw.country_code),
    };
  });
  return 'missing' in found ? null : found;
}

export interface FlightSnapshot {
  faFlightId: string | null;
  ident: string;
  airline: string | null;
  originIata: string;
  originName: string | null;
  originTimeZone: string | null;
  destinationIata: string;
  destinationName: string | null;
  destinationTimeZone: string | null;
  scheduledOut: Date;
  scheduledIn: Date;
  estimatedOut: Date | null;
  estimatedIn: Date | null;
  actualOut: Date | null;
  actualIn: Date | null;
  gateOrigin: string | null;
  terminalOrigin: string | null;
  status: string | null;
  cancelled: boolean;
}

function date(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function text(value: unknown, max = 120): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

type AirportRef = { code_iata?: unknown; code?: unknown; name?: unknown; timezone?: unknown } | null | undefined;

/** One AeroAPI flight (live) or scheduled flight, or null when it lacks the times a reminder needs. */
export function flightFrom(raw: Record<string, unknown>): FlightSnapshot | null {
  const origin = raw.origin as AirportRef;
  const destination = raw.destination as AirportRef;
  const originIata = text(raw.origin_iata, 4) ?? text(origin?.code_iata, 4) ?? text(origin?.code, 4);
  const destinationIata = text(raw.destination_iata, 4) ?? text(destination?.code_iata, 4) ?? text(destination?.code, 4);
  const scheduledOut = date(raw.scheduled_out) ?? date(raw.scheduled_off);
  const scheduledIn = date(raw.scheduled_in) ?? date(raw.scheduled_on);
  if (!originIata || !destinationIata || !scheduledOut || !scheduledIn) return null;
  return {
    faFlightId: text(raw.fa_flight_id, 200),
    ident: text(raw.ident_iata, 12) ?? text(raw.ident, 12) ?? '',
    airline: text(raw.operator_name) ?? text(raw.operator_iata, 4) ?? null,
    originIata,
    originName: text(origin?.name),
    originTimeZone: text(origin?.timezone, 64),
    destinationIata,
    destinationName: text(destination?.name),
    destinationTimeZone: text(destination?.timezone, 64),
    scheduledOut,
    scheduledIn,
    estimatedOut: date(raw.estimated_out) ?? date(raw.estimated_off),
    estimatedIn: date(raw.estimated_in) ?? date(raw.estimated_on),
    actualOut: date(raw.actual_out) ?? date(raw.actual_off),
    actualIn: date(raw.actual_in) ?? date(raw.actual_on),
    gateOrigin: text(raw.gate_origin, 12),
    terminalOrigin: text(raw.terminal_origin, 12),
    status: text(raw.status, 60),
    cancelled: raw.cancelled === true,
  };
}

/** YYYY-MM-DD of an instant in a zone. */
export function localDate(at: Date, timeZone: string | null): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/**
 * The flight with this ident leaving on `day` (YYYY-MM-DD, read at its own
 * origin). Live when the day is close enough, the published schedule otherwise.
 */
export async function findFlight(ident: string, day: string, now: Date = new Date()): Promise<FlightSnapshot | null> {
  const parsed = parseFlightIdent(ident);
  if (!parsed || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const dayStart = new Date(`${day}T00:00:00Z`);
  // Every timezone's calendar day falls inside this UTC window.
  const from = new Date(dayStart.getTime() - 14 * 60 * 60 * 1000);
  const to = new Date(dayStart.getTime() + DAY_MS + 14 * 60 * 60 * 1000);
  const leavingOnDay = async (rows: Record<string, unknown>[] | undefined): Promise<FlightSnapshot | null> => {
    for (const flight of (rows ?? []).map(flightFrom)) {
      if (!flight) continue;
      const zone = flight.originTimeZone ?? (await airport(flight.originIata))?.timeZone ?? null;
      if (localDate(flight.scheduledOut, zone) === day) return { ...flight, ident: parsed.ident, originTimeZone: zone };
    }
    return null;
  };
  if (from.getTime() <= now.getTime() + LIVE_AHEAD_MS) {
    const end = new Date(Math.min(to.getTime(), now.getTime() + LIVE_AHEAD_MS));
    const live = await get<{ flights?: Record<string, unknown>[] }>(`/flights/${encodeURIComponent(parsed.ident)}`, {
      ident_type: 'designator', start: from.toISOString().slice(0, 19) + 'Z', end: end.toISOString().slice(0, 19) + 'Z',
    });
    const found = await leavingOnDay(live?.flights);
    if (found) return found;
  }
  // The live window can stop short of the day, holding only the day before's flight.
  const scheduled = await get<{ scheduled?: Record<string, unknown>[] }>(
    `/schedules/${from.toISOString().slice(0, 10)}/${new Date(to.getTime() + DAY_MS).toISOString().slice(0, 10)}`,
    { airline: parsed.airline, flight_number: parsed.number.replace(/[A-Z]$/, '') },
  );
  return leavingOnDay(scheduled?.scheduled);
}

/** The current state of a flight already added, by FlightAware's id when it has one. */
export async function refreshFlight(flight: { faFlightId: string | null; ident: string; scheduledOut: Date; originTimeZone: string | null }, now: Date = new Date()): Promise<FlightSnapshot | null> {
  if (flight.faFlightId) {
    const live = await get<{ flights?: Record<string, unknown>[] }>(`/flights/${encodeURIComponent(flight.faFlightId)}`, { ident_type: 'fa_flight_id' });
    const found = (live?.flights ?? []).map(flightFrom).find((f): f is FlightSnapshot => f !== null);
    if (found) return { ...found, ident: flight.ident };
  }
  return findFlight(flight.ident, localDate(flight.scheduledOut, flight.originTimeZone), now);
}
