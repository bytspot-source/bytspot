import { config } from '../config';
import { cached } from '../lib/redis';

/**
 * Finding a flight to book, through Travelpayouts' Aviasales program. The
 * search itself happens on Aviasales, opened with the trip filled in and
 * Bytspot's partner ID. Prices here are fares other people were shown
 * recently, never an offer, and most exact dates have none.
 * Nothing here runs without TRAVELPAYOUTS_TOKEN.
 */

const PLACES_URL = 'https://autocomplete.travelpayouts.com/places2';
const PRICES_URL = 'https://api.travelpayouts.com/aviasales/v3/prices_for_dates';
const TIMEOUT_MS = 4_000;
/** The Aviasales program on Travelpayouts. */
const AVIASALES_PROGRAM = '4114';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Aviasales links carry a day and month but no year, so a trip must fall within the next one. */
export const FLIGHT_SEARCH_DAYS = 330;
export const MAX_TRAVELERS = 9;

type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;
let fetchImpl: FetchLike = (url, init) => fetch(url, init);
/** Tests only: answer Travelpayouts calls without the network. Returns a restore function. */
export function useFlightSearchFetchForTest(fake: FetchLike): () => void {
  const previous = fetchImpl;
  fetchImpl = fake;
  return () => { fetchImpl = previous; };
}

export function flightSearchConfigured(): boolean {
  return Boolean(config.travelpayoutsToken && config.travelpayoutsMarker);
}

async function get(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await fetchImpl(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Travelpayouts answered ${res.status}`);
  return res.json();
}

export interface FlightPlace {
  code: string;
  kind: 'city' | 'airport';
  name: string;
  /** The city an airport serves. Null for a city itself. */
  city: string | null;
  country: string | null;
  lat: number | null;
  lng: number | null;
}

/** Cities and airports matching what the member typed. A city code covers all of its airports. */
export async function flightPlaces(term: string): Promise<FlightPlace[]> {
  const query = term.trim().toLowerCase();
  return cached(`flights:places:v2:${query}`, 7 * 24 * 60 * 60, async () => {
    const params = new URLSearchParams([['term', query], ['locale', 'en'], ['types[]', 'city'], ['types[]', 'airport']]);
    const raw = await get(`${PLACES_URL}?${params}`);
    const places: FlightPlace[] = [];
    for (const row of Array.isArray(raw) ? raw as Record<string, unknown>[] : []) {
      const { type, code, name, city_name: city, country_name: country } = row;
      if ((type !== 'city' && type !== 'airport') || typeof code !== 'string' || !/^[A-Z]{3}$/.test(code)) continue;
      // Atlanta and its main airport share a code, and search the same flights.
      if (typeof name !== 'string' || !name.trim() || places.some((place) => place.code === code)) continue;
      const at = row.coordinates as { lat?: unknown; lon?: unknown } | null | undefined;
      places.push({
        code, kind: type, name: name.trim(), city: type === 'airport' && typeof city === 'string' && city.trim() ? city.trim() : null,
        country: typeof country === 'string' ? country : null,
        lat: typeof at?.lat === 'number' ? at.lat : null, lng: typeof at?.lon === 'number' ? at.lon : null,
      });
      if (places.length === 8) break;
    }
    return places;
  });
}

/** Where in the app a search started. Travelpayouts reports clicks and bookings by it. */
export const FLIGHT_SURFACES = ['plan', 'discover', 'home'] as const;
export type FlightSurface = (typeof FLIGHT_SURFACES)[number];

export interface FlightTrip {
  from: string;
  to: string;
  /** YYYY-MM-DD, as the member picked it. */
  departOn: string;
  returnOn?: string;
  travelers: number;
}

const realDay = (day: string) => new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);

/** Why a trip cannot be searched, or null when it can. */
export function tripProblem(trip: FlightTrip, now: Date): string | null {
  if (trip.from === trip.to) return 'Choose two different places.';
  for (const day of [trip.departOn, trip.returnOn]) {
    if (day === undefined) continue;
    const at = Date.parse(`${day}T00:00:00Z`);
    if (Number.isNaN(at) || !realDay(day)) return 'Choose a real date.';
    // A day of slack: it can still be yesterday where the member is.
    if (at < now.getTime() - 2 * DAY_MS) return 'Choose a date that has not passed.';
    if (at > now.getTime() + FLIGHT_SEARCH_DAYS * DAY_MS) return 'Choose dates within the next 11 months.';
  }
  if (trip.returnOn && trip.returnOn < trip.departOn) return 'Choose a return on or after the day you leave.';
  return null;
}

/** Aviasales' results page for the trip, as a partner link: ATL1501MIA18012 is ATL to MIA, 15 to 18 January, two adults. */
export function tripUrl(trip: FlightTrip, surface: FlightSurface = 'plan'): string {
  const ddmm = (day: string) => day.slice(8, 10) + day.slice(5, 7);
  const search = `${trip.from}${ddmm(trip.departOn)}${trip.to}${trip.returnOn ? ddmm(trip.returnOn) : ''}${trip.travelers}`;
  const params = new URLSearchParams({
    marker: `${config.travelpayoutsMarker}.${surface}`, p: AVIASALES_PROGRAM, u: `https://www.aviasales.com/search/${search}`,
  });
  return `https://tp.media/r?${params}`;
}

/** The lowest recent fare per person, in whole dollars, or null when none was seen. */
async function lowestFare(trip: FlightTrip, departAt: string, returnAt: string | undefined): Promise<number | null> {
  const { fare } = await cached(`flights:fare:v1:${trip.from}:${trip.to}:${departAt}:${returnAt ?? 'oneway'}`, 6 * 60 * 60, async () => {
    const params = new URLSearchParams({
      origin: trip.from, destination: trip.to, departure_at: departAt, ...(returnAt && { return_at: returnAt }),
      one_way: String(!returnAt), currency: 'usd', market: 'us', sorting: 'price', limit: '30',
    });
    const raw = await get(`${PRICES_URL}?${params}`, { 'X-Access-Token': config.travelpayoutsToken }) as { currency?: unknown; data?: unknown } | null;
    if (raw?.currency !== undefined && String(raw.currency).toLowerCase() !== 'usd') return { fare: null };
    const prices = (Array.isArray(raw?.data) ? raw.data as { price?: unknown }[] : [])
      .map((row) => row?.price).filter((price): price is number => typeof price === 'number' && Number.isFinite(price) && price > 0);
    return { fare: prices.length ? Math.ceil(Math.min(...prices)) : null };
  });
  return fare;
}

export interface FareHint {
  /** `dates` is the member's own dates; `month` is any day in the same month, so their dates may cost more. */
  scope: 'dates' | 'month';
  fromUsd: number;
}

/** A recent fare to set expectations. A failed lookup is no hint, never an error: the live search still works. */
export async function fareHint(trip: FlightTrip): Promise<FareHint | null> {
  const [exact, month] = await Promise.all([
    lowestFare(trip, trip.departOn, trip.returnOn).catch(() => null),
    lowestFare(trip, trip.departOn.slice(0, 7), trip.returnOn?.slice(0, 7)).catch(() => null),
  ]);
  if (exact !== null) return { scope: 'dates', fromUsd: exact };
  return month !== null ? { scope: 'month', fromUsd: month } : null;
}
