/**
 * Places sub-router — Phase 3: Google Places (New) API proxy
 * Proxies Nearby Search, Text Search, Place Details, and Photo URLs
 * with Redis caching to stay within free-tier limits.
 */
import { z } from 'zod';
import { router, publicProcedure, rateLimitMiddleware } from './trpc';
import { TRPCError } from '@trpc/server';
import { cached, getRedis } from '../lib/redis';
import { captureError } from '../lib/observability';
import { config } from '../config';
import { db } from '../lib/db';
import { isPhotoName, photoProxyUrl } from '../routes/placesPhoto';
import { indexedVenueToFindResult, mergeFindResults, resolvedPlaceToFindResult, type FindResult } from '../services/findResults';
import { orderingLinkForPlace } from '../services/orderingLinks';
import { ensureTableBookingLinks, tableBookingLinkFor, type TableBookingLink } from '../services/tableBookingLinks';
import { withLatestCrowd } from '../services/latestCrowd';
import { normalizePreferences, preferenceFilterInput } from '../services/preferenceFit';
import { DISCOVER_RANK_MAX, discoverCandidateInput, rankDiscover } from '../services/discoverRank';
import type { OpeningPeriod } from '../services/itinerary';
import {
  RECOMMEND_POOLS, rankRecommendations, radiusForWalk, recommendCell, searchRadiusFor, vibeProfile,
  type RecommendPlace, type RecommendPool, type RecommendVenue,
} from '../services/recommendations';

const GP_BASE = 'https://places.googleapis.com/v1';

/**
 * Bumped when the cached shape changes in a way that must not be served from
 * before the bump. v2 abandons every entry written while photo URLs carried
 * the API key: those objects are still readable for their TTL, and the stale
 * copies for a week, so changing the mapper alone would keep leaking. v3 adds
 * photo author attributions, which Google requires wherever a photo is shown.
 */
const CACHE_VERSION = 'v3';

export const SEARCH_FIELDS = [
  'places.id', 'places.displayName', 'places.formattedAddress', 'places.location',
  'places.rating', 'places.userRatingCount', 'places.priceLevel', 'places.types',
  'places.photos', 'places.currentOpeningHours', 'places.primaryType', 'places.websiteUri',
].join(',');

const DETAIL_FIELDS = [
  'id', 'displayName', 'formattedAddress', 'location', 'rating', 'userRatingCount',
  'priceLevel', 'types', 'photos', 'currentOpeningHours', 'regularOpeningHours',
  'primaryType', 'websiteUri', 'nationalPhoneNumber', 'googleMapsUri',
  'editorialSummary', 'reviews',
].join(',');

export interface MappedPlace {
  placeId: string; name: string; address: string; lat: number; lng: number;
  rating: number | null; ratingCount: number; priceLevel: string | null;
  types: string[]; primaryType: string | null; photoUrls: string[];
  /** The photographer credit for each entry in photoUrls, same order. */
  photoAttributions: string[];
  isOpen: boolean | null; websiteUri: string | null;
  /** An admin-listed OpenTable or Resy link, added after the cache. */
  booking?: TableBookingLink | null;
}

/**
 * Joined on every read rather than cached with Google's answer, so adding or
 * pulling a link takes effect on the next request, not a cache lifetime later.
 */
export function withTableBooking<T extends { placeId: string }>(place: T): T & { booking: TableBookingLink | null } {
  return { ...place, booking: tableBookingLinkFor(place.placeId) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mapPlace(p: any): MappedPlace {
  // Proxied, never signed. Google's media endpoint takes the API key only as
  // a query parameter, so a directly-fetchable URL would ship the key to every
  // caller of this public procedure.
  const shown = (p.photos ?? [])
    .slice(0, 4)
    .filter((ph: any) => isPhotoName(ph?.name));
  const photos: string[] = shown.map((ph: any) => photoProxyUrl(ph.name));
  const photoAttributions: string[] = shown.map((ph: any) =>
    (ph.authorAttributions ?? [])
      .map((a: any) => (typeof a?.displayName === 'string' ? a.displayName.trim() : ''))
      .filter(Boolean)
      .join(', '));
  return {
    placeId: p.id ?? '', name: p.displayName?.text ?? '',
    address: p.formattedAddress ?? '',
    lat: p.location?.latitude ?? 0, lng: p.location?.longitude ?? 0,
    rating: p.rating ?? null, ratingCount: p.userRatingCount ?? 0,
    priceLevel: p.priceLevel ?? null, types: p.types ?? [],
    primaryType: p.primaryType ?? null, photoUrls: photos, photoAttributions,
    isOpen: p.currentOpeningHours?.openNow ?? null, websiteUri: p.websiteUri ?? null,
  };
}

/**
 * Server-side place lookup for binding a Party's arrival destination. Returns
 * only the fields a Venue needs, or null when the key is unset or Google is
 * unreachable — the caller turns null into a NOT_FOUND so an outage degrades to
 * "pick another", never a 500.
 */
export async function resolvePlaceCore(
  placeId: string,
): Promise<Pick<MappedPlace, 'placeId' | 'name' | 'address' | 'lat' | 'lng' | 'primaryType'> | null> {
  if (!config.googlePlacesApiKey) return null;
  // Accept either a bare Places id or a `places/<id>` resource name, then
  // constrain to the Google id alphabet so a malformed input can never shape
  // the outbound path.
  const id = placeId.replace(/^places\//, '');
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
  try {
    const data = await gpGet<Record<string, unknown>>(`/places/${encodeURIComponent(id)}`, DETAIL_FIELDS);
    const m = mapPlace(data);
    if (!m.placeId || !m.name) return null;
    return { placeId: m.placeId, name: m.name, address: m.address, lat: m.lat, lng: m.lng, primaryType: m.primaryType };
  } catch (err) {
    captureError(err, { provider: 'google-places', operation: 'resolvePlaceCore' });
    return null;
  }
}

/** The point a Plan's place reference leads to. Location fields only, a short
 * deadline, and null on any failure so an attach never waits on or fails with Google. */
export async function resolvePlaceLocation(
  placeId: string,
): Promise<{ name: string; address: string; lat: number; lng: number; primaryType?: string | null } | null> {
  if (!config.googlePlacesApiKey || !/^[A-Za-z0-9_-]{1,255}$/.test(placeId)) return null;
  try {
    const data = await gpGet<Record<string, unknown>>(`/places/${encodeURIComponent(placeId)}`,
      'id,displayName,formattedAddress,location,primaryType', 2500);
    const m = mapPlace(data);
    const valid = m.placeId === placeId && m.name && typeof (data.location as { latitude?: unknown } | undefined)?.latitude === 'number'
      && typeof (data.location as { longitude?: unknown } | undefined)?.longitude === 'number'
      && Math.abs(m.lat) <= 90 && Math.abs(m.lng) <= 180;
    return valid ? { name: m.name.slice(0, 120), address: m.address.slice(0, 240), lat: m.lat, lng: m.lng, primaryType: m.primaryType } : null;
  } catch (err) {
    captureError(err, { provider: 'google-places', operation: 'resolvePlaceLocation' });
    return null;
  }
}

/**
 * Google's weekly opening periods for a place, cached for a day. Null when
 * Google lists no hours, the id is malformed, or the lookup fails.
 */
export async function resolvePlaceHours(placeId: string): Promise<OpeningPeriod[] | null> {
  if (!config.googlePlacesApiKey || !/^[A-Za-z0-9_-]{1,255}$/.test(placeId)) return null;
  try {
    const hours = await cached(`gp:${CACHE_VERSION}:hours:${placeId}`, 86_400, async () => {
      const data = await gpGet<Record<string, unknown>>(`/places/${encodeURIComponent(placeId)}`,
        'id,regularOpeningHours.periods', 2500);
      const parsed = openingPeriodsSchema.safeParse((data.regularOpeningHours as { periods?: unknown } | undefined)?.periods);
      return { periods: parsed.success && parsed.data.length > 0 ? parsed.data : null };
    });
    return hours.periods;
  } catch (err) {
    captureError(err, { provider: 'google-places', operation: 'resolvePlaceHours' });
    return null;
  }
}

export interface PlaceOpenStatus {
  placeId: string;
  /** Null when Google lists no hours for the place. */
  isOpen: boolean | null;
  closesAt: string | null;
  opensAt: string | null;
  /** The place's own UTC offset, so times read in its local clock. */
  utcOffsetMinutes: number | null;
}

const OPEN_STATUS_FIELDS = 'id,utcOffsetMinutes,currentOpeningHours.openNow,currentOpeningHours.nextOpenTime,currentOpeningHours.nextCloseTime';

export function openStatusFrom(placeId: string, data: Record<string, unknown>): PlaceOpenStatus {
  const hours = (data.currentOpeningHours ?? null) as { openNow?: unknown; nextOpenTime?: unknown; nextCloseTime?: unknown } | null;
  const time = (value: unknown) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null);
  const offset = typeof data.utcOffsetMinutes === 'number' && Math.abs(data.utcOffsetMinutes) <= 14 * 60 ? data.utcOffsetMinutes : null;
  if (!hours || typeof hours.openNow !== 'boolean') return { placeId, isOpen: null, closesAt: null, opensAt: null, utcOffsetMinutes: offset };
  return {
    placeId,
    isOpen: hours.openNow,
    closesAt: hours.openNow ? time(hours.nextCloseTime) : null,
    opensAt: hours.openNow ? null : time(hours.nextOpenTime),
    utcOffsetMinutes: offset,
  };
}

/**
 * Whether a place is open now and when that changes. Cached ten minutes, and
 * never past the next change, so a place does not read open after it closes.
 */
export async function resolveOpenStatus(placeId: string): Promise<PlaceOpenStatus> {
  const unknown: PlaceOpenStatus = { placeId, isOpen: null, closesAt: null, opensAt: null, utcOffsetMinutes: null };
  if (!config.googlePlacesApiKey || !/^[A-Za-z0-9_-]{1,255}$/.test(placeId)) return unknown;
  try {
    const status = await cached(`gp:${CACHE_VERSION}:open:${placeId}`, 600, async () =>
      openStatusFrom(placeId, await gpGet<Record<string, unknown>>(`/places/${encodeURIComponent(placeId)}`, OPEN_STATUS_FIELDS, 2500)));
    const change = Date.parse(status.closesAt ?? status.opensAt ?? '');
    return Number.isFinite(change) && change <= Date.now() ? { ...unknown, utcOffsetMinutes: status.utcOffsetMinutes } : status;
  } catch (err) {
    captureError(err, { provider: 'google-places', operation: 'resolveOpenStatus' });
    return unknown;
  }
}

export interface PlaceCardFacts {
  placeId: string;
  /** A proxied, freshly signed photo URL, or null when Google has none. */
  photoUrl: string | null;
  photoAttribution?: string;
  /** Google's price level as "$" to "$$$$", or null when unlisted or free. */
  price: string | null;
  rating: number | null;
}

const CARD_FACTS_FIELDS = 'id,photos,priceLevel,rating';
const PRICE_SIGNS: Record<string, string> = {
  PRICE_LEVEL_INEXPENSIVE: '$', PRICE_LEVEL_MODERATE: '$$',
  PRICE_LEVEL_EXPENSIVE: '$$$', PRICE_LEVEL_VERY_EXPENSIVE: '$$$$',
};

interface CachedCardFacts { photoAttribution?: string; photoName: string | null; price: string | null; rating: number | null }

export function cardFactsFrom(data: Record<string, unknown>): CachedCardFacts {
  const photos = Array.isArray(data.photos) ? data.photos : [];
  const first = photos.find((ph) => isPhotoName((ph as { name?: unknown })?.name)) as { name: string; authorAttributions?: { displayName?: string }[] } | undefined;
  const credit = first?.authorAttributions?.map(a => a.displayName?.trim()).filter(Boolean).join(', ');
  const rating = typeof data.rating === 'number' && data.rating >= 0 && data.rating <= 5 ? data.rating : null;
  const price = typeof data.priceLevel === 'string' ? PRICE_SIGNS[data.priceLevel] ?? null : null;
  return { photoName: first?.name ?? null, ...(credit ? { photoAttribution: credit } : {}), price, rating };
}

/**
 * The photo, price and rating a browse card shows for a listed place. Cached a
 * day; the photo name is kept and signed on each read, so a link never expires
 * inside the cache.
 */
export async function resolveCardFacts(placeId: string, width?: number): Promise<PlaceCardFacts> {
  const none: PlaceCardFacts = { placeId, photoUrl: null, price: null, rating: null };
  if (!config.googlePlacesApiKey || !/^[A-Za-z0-9_-]{1,255}$/.test(placeId)) return none;
  try {
    const facts = await cached(`gp:${CACHE_VERSION}:card-credit:${placeId}`, 24 * 60 * 60, async () =>
      cardFactsFrom(await gpGet<Record<string, unknown>>(`/places/${encodeURIComponent(placeId)}`, CARD_FACTS_FIELDS, 2500)));
    return { placeId, photoUrl: facts.photoName ? photoProxyUrl(facts.photoName, width) : null, photoAttribution: facts.photoAttribution, price: facts.price, rating: facts.rating };
  } catch (err) {
    captureError(err, { provider: 'google-places', operation: 'resolveCardFacts' });
    return none;
  }
}

export interface PlaceContact {
  /** https only; anything else is dropped. */
  website: string | null;
  /** E.164 where Google has it, else the national form. */
  phone: string | null;
}

const CONTACT_FIELDS = 'id,websiteUri,internationalPhoneNumber,nationalPhoneNumber';

export function placeContactFrom(data: Record<string, unknown>): PlaceContact {
  let website: string | null = null;
  if (typeof data.websiteUri === 'string') {
    try {
      const url = new URL(data.websiteUri);
      if (url.protocol === 'https:' && url.hostname) website = url.toString().slice(0, 2_000);
    } catch { website = null; }
  }
  const raw = typeof data.internationalPhoneNumber === 'string' ? data.internationalPhoneNumber
    : typeof data.nationalPhoneNumber === 'string' ? data.nationalPhoneNumber : '';
  const digits = raw.replace(/[^\d+]/g, '');
  const phone = /^\+?\d{7,15}$/.test(digits) ? digits : null;
  return { website, phone };
}

/** A place's website and phone, for a Plan stop that has no listed booking link. Cached a day. */
export async function resolvePlaceContact(placeId: string): Promise<PlaceContact> {
  const none: PlaceContact = { website: null, phone: null };
  if (!config.googlePlacesApiKey || !/^[A-Za-z0-9_-]{1,255}$/.test(placeId)) return none;
  try {
    return await cached(`gp:${CACHE_VERSION}:contact:${placeId}`, 24 * 60 * 60, async () =>
      placeContactFrom(await gpGet<Record<string, unknown>>(`/places/${encodeURIComponent(placeId)}`, CONTACT_FIELDS, 2500)));
  } catch (err) {
    captureError(err, { provider: 'google-places', operation: 'resolvePlaceContact' });
    return none;
  }
}

const openingPointSchema = z.object({
  day: z.number().int().min(0).max(6),
  hour: z.number().int().min(0).max(24),
  minute: z.number().int().min(0).max(59),
});
const openingPeriodsSchema = z.array(z.object({
  open: openingPointSchema,
  close: openingPointSchema.nullish(),
})).max(28);

export async function gpPost<T>(path: string, body: object, fieldMask: string): Promise<T> {
  const res = await fetch(`${GP_BASE}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': config.googlePlacesApiKey,
      'X-Goog-FieldMask': fieldMask,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    console.error(`[places] Google request failed (${res.status})`);
    throw new Error(`Google Places API error ${res.status}`);
  }
  return res.json() as Promise<T>;
}

async function gpGet<T>(path: string, fieldMask: string, timeoutMs = 8000): Promise<T> {
  // Header, not query string, matching gpPost: a key in a URL rides along
  // into logs and error traces.
  const res = await fetch(`${GP_BASE}${path}`, {
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': config.googlePlacesApiKey,
      'X-Goog-FieldMask': fieldMask,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    console.error(`[places] Google ${res.status}: ${await res.text().catch(() => '')}`);
    throw new Error(`Google Places API error ${res.status}`);
  }
  return res.json() as Promise<T>;
}

/**
 * Google's free tier allows 100 nearby searches per day for the whole
 * project. Keying the cache on a four-decimal coordinate (~11m) gave every
 * device position its own entry, so two people on the same block shared
 * nothing and the day's quota went in minutes.
 *
 * Snapping to ~350m buckets means a corridor costs a handful of calls a day
 * instead of one per user. The bucket is smaller than the smallest search
 * radius, so results stay local to the caller.
 */
export function locationBucket(lat: number, lng: number): string {
  const grid = 0.0032;
  return `${Math.round(lat / grid)}:${Math.round(lng / grid)}`;
}

/**
 * De-duplicated and sorted, so the same set of types asked for in a different
 * order is one cache entry and therefore one billed Google call.
 */
export function mergeIncludedTypes(type: string | undefined, types: string[] | undefined): string[] {
  return [...new Set([...(types ?? []), ...(type ? [type] : [])])].sort();
}

export function nearbySearchCacheKey(
  lat: number,
  lng: number,
  radius: number,
  includedTypes: string[],
  maxResults: number,
): string {
  return `gp:${CACHE_VERSION}:nearby:${locationBucket(lat, lng)}:${radius}:${includedTypes.join('+') || 'all'}:${maxResults}`;
}

/** Shared by `nearbySearch` and Plan stops, so both spend one cached call per area. */
export async function nearbySearchCore(input: {
  lat: number; lng: number; radius: number; includedTypes: string[]; maxResults: number;
}): Promise<{ places: (MappedPlace & { booking: TableBookingLink | null })[]; source: 'none' | 'google' | 'google-stale' | 'unavailable' }> {
  const { lat, lng, radius, includedTypes, maxResults } = input;
  if (!config.googlePlacesApiKey) return { places: [], source: 'none' };
  const cacheKey = nearbySearchCacheKey(lat, lng, radius, includedTypes, maxResults);
  try {
    const { data: places, stale } = await cachedWithStale(cacheKey, 900, async () => {
      const body: Record<string, unknown> = {
        locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius } },
        maxResultCount: maxResults, rankPreference: 'DISTANCE',
      };
      if (includedTypes.length > 0) body.includedTypes = includedTypes;
      const data = await gpPost<{ places?: unknown[] }>('/places:searchNearby', body, SEARCH_FIELDS);
      return (data.places ?? []).map(mapPlace);
    });
    await ensureTableBookingLinks();
    return { places: places.map(withTableBooking), source: stale ? 'google-stale' : 'google' };
  } catch (err) {
    // Google being unreachable is not this server malfunctioning, and an
    // empty list is not the same claim as "there is nothing here".
    // 'unavailable' lets the client say it does not know, instead of
    // erroring the tab or implying the area is empty. Reported explicitly
    // because a handled provider outage is invisible to Sentry otherwise.
    captureError(err, { provider: 'google-places', operation: 'nearbySearch' });
    return { places: [], source: 'unavailable' };
  }
}

/**
 * Google failing must not empty the app.
 *
 * A quota exhaustion or outage used to throw, and Home lost its places
 * entirely. A day-old list of restaurants is still true — they have not moved
 * — so the last good answer is kept well past its freshness window and served
 * when the live call fails. The caller is told the result is stale rather
 * than being allowed to present it as current.
 */
/** Minimal surface used for the stale copy, so tests can supply a fake. */
export interface StaleStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', ttl: number): Promise<unknown>;
}

export async function cachedWithStale<T>(
  key: string,
  ttlSeconds: number,
  fetcher: () => Promise<T>,
  store?: StaleStore | null,
): Promise<{ data: T; stale: boolean }> {
  const staleKey = `${key}:stale`;
  const redis = store ?? (getRedis() as StaleStore | null);
  try {
    const fresh = await cached(key, ttlSeconds, async () => {
      const data = await fetcher();
      if (redis) await Promise.resolve(redis.set(staleKey, JSON.stringify(data), 'EX', STALE_TTL_SECONDS)).catch(() => undefined);
      return data;
    });
    return { data: fresh, stale: false };
  } catch (err) {
    if (redis) {
      const hit = await Promise.resolve(redis.get(staleKey)).catch(() => null);
      if (hit) {
        console.warn('[places] serving stale cached results');
        return { data: JSON.parse(hit) as T, stale: true };
      }
    }
    throw err;
  }
}

const STALE_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Where a text search leans. `launch` keeps the Midtown lean that Home's Find
 * and Admin were built on; `none` lets a city typed anywhere win on its own;
 * a point leans toward the place the caller is planning around.
 */
export type TextSearchBias = 'launch' | 'none' | { lat: number; lng: number };
const POINT_BIAS_METERS = 20_000;

export function textSearchCacheKey(query: string, maxResults: number, bias: TextSearchBias = 'launch'): string {
  const key = `gp:${CACHE_VERSION}:text:${query.toLowerCase().trim()}:${maxResults}`;
  if (bias === 'launch') return key;
  return `${key}:${bias === 'none' ? 'anywhere' : `near:${locationBucket(bias.lat, bias.lng)}`}`;
}

function textSearchLocationBias(bias: TextSearchBias) {
  if (bias === 'none') return undefined;
  const center = bias === 'launch' ? { latitude: 33.7756, longitude: -84.3963 } : { latitude: bias.lat, longitude: bias.lng };
  return { circle: { center, radius: bias === 'launch' ? 10000 : POINT_BIAS_METERS } };
}

/**
 * Shared Google text-search core. `textSearch` exposes it directly and `find`
 * uses it to fill a short index page, so both stay on one cache key and one
 * honest degradation path (none / google / google-stale / unavailable).
 */
export async function textSearchCore(
  query: string,
  maxResults: number,
  bias: TextSearchBias = 'launch',
): Promise<{ places: MappedPlace[]; source: 'none' | 'google' | 'google-stale' | 'unavailable' }> {
  if (!config.googlePlacesApiKey) return { places: [], source: 'none' };
  const cacheKey = textSearchCacheKey(query, maxResults, bias);
  try {
    const { data: places, stale } = await cachedWithStale(cacheKey, 900, async () => {
      const locationBias = textSearchLocationBias(bias);
      const body = { textQuery: query, maxResultCount: maxResults, ...(locationBias ? { locationBias } : {}) };
      const data = await gpPost<{ places?: unknown[] }>('/places:searchText', body, SEARCH_FIELDS);
      return (data.places ?? []).map(mapPlace);
    });
    await ensureTableBookingLinks();
    return { places: places.map(withTableBooking), source: stale ? 'google-stale' : 'google' };
  } catch (err) {
    captureError(err, { provider: 'google-places', operation: 'textSearch' });
    return { places: [], source: 'unavailable' };
  }
}

export function recommendPoolCacheKey(pool: RecommendPool, cellKey: string, radius: number): string {
  return `gp:${CACHE_VERSION}:rec:${pool}:${cellKey}:${radius}`;
}

/**
 * One popularity-ranked search per pool, cell and radius, shared by every
 * guest in the cell and every vibe, so recommendations cost a handful of
 * Google calls per neighbourhood rather than one per guest.
 */
async function fetchRecommendPool(pool: RecommendPool, lat: number, lng: number, radius: number) {
  const cell = recommendCell(lat, lng);
  return cachedWithStale(recommendPoolCacheKey(pool, cell.key, radius), 1800, async () => {
    const body = {
      includedTypes: [...RECOMMEND_POOLS[pool]],
      maxResultCount: 20,
      rankPreference: 'POPULARITY',
      locationRestriction: { circle: { center: { latitude: cell.lat, longitude: cell.lng }, radius } },
    };
    const data = await gpPost<{ places?: unknown[] }>('/places:searchNearby', body, SEARCH_FIELDS);
    return (data.places ?? []).map(mapPlace);
  });
}

const CROWD_FRESH_MS = 2 * 60 * 60 * 1000;

async function recommendVenues(lat: number, lng: number, radius: number): Promise<RecommendVenue[]> {
  const dLat = radius / 111_320;
  const dLng = radius / (111_320 * Math.max(0.1, Math.cos((lat * Math.PI) / 180)));
  try {
    const rows = await withLatestCrowd(await db.venue.findMany({
      where: { discoverable: true, lat: { gte: lat - dLat, lte: lat + dLat }, lng: { gte: lng - dLng, lte: lng + dLng } },
      select: { id: true, slug: true, name: true, address: true, lat: true, lng: true, category: true, imageUrl: true, googlePlaceId: true },
    }));
    const now = Date.now();
    return rows.map((v) => {
      const c = v.crowdLevels[0];
      const fresh = c && now - new Date(c.recordedAt).getTime() <= CROWD_FRESH_MS;
      return {
        id: v.id, slug: v.slug, name: v.name, address: v.address, lat: v.lat, lng: v.lng,
        category: v.category, imageUrl: v.imageUrl, googlePlaceId: v.googlePlaceId,
        crowd: fresh ? { level: c.level, label: c.label, source: c.source ?? null } : null,
      };
    });
  } catch (err) {
    captureError(err, { operation: 'recommendVenues' });
    return [];
  }
}

/**
 * REA review 2026-11-10 (concierge/places). The Google-billed proxies were
 * open to anyone with the URL. They now need a signed-in member unless
 * PLACES_REQUIRE_AUTH=false (an escape hatch if a signed-out surface turns
 * out to need them), and every caller is rate-limited either way.
 */
const placesProxy = (label: string, max = 60) => publicProcedure
  .use(async ({ ctx, next }) => {
    if (config.placesRequireAuth && !ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Sign in to search places.' });
    return next();
  })
  .use(rateLimitMiddleware({ windowMs: 60_000, max, label }));

export const placesRouter = router({
  /**
   * Places picked for a guest from their onboarding answers (vibe, how far
   * they will go, who they are with) and their position. `forYou` matches the
   * vibe; `explore` is the best-rated culture, parks and attractions nearby.
   */
  recommend: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'places-recommend' }))
    .input(z.object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      vibe: z.string().max(40).optional(),
      walk: z.string().max(40).optional(),
      group: z.string().max(40).optional(),
      /** The guest's local hour, for intents with no place type of their own. */
      hour: z.number().int().min(0).max(23).optional(),
      /** Saved avoid list and price ceiling, sent by the client. */
      preferences: preferenceFilterInput.optional(),
    }))
    .query(async ({ input }) => {
      const profile = vibeProfile(input.vibe, input.hour);
      const radius = radiusForWalk(input.walk);
      const exploreRadius = Math.max(radius, 3000);
      const wanted = [...new Set<RecommendPool>([...profile.pools, 'explore'])];

      let placesSource: 'none' | 'google' | 'google-stale' | 'unavailable' = 'none';
      const pools: Partial<Record<RecommendPool, RecommendPlace[]>> = {};
      const venuesPromise = recommendVenues(input.lat, input.lng, radius);
      if (config.googlePlacesApiKey) {
        const results = await Promise.all(wanted.map(async (pool) => {
          const searchRadius = searchRadiusFor(pool === 'explore' ? exploreRadius : radius);
          try {
            const { data, stale } = await fetchRecommendPool(pool, input.lat, input.lng, searchRadius);
            return { pool, places: data, stale, ok: true };
          } catch (err) {
            captureError(err, { provider: 'google-places', operation: 'recommend' });
            return { pool, places: [] as MappedPlace[], stale: false, ok: false };
          }
        }));
        for (const r of results) {
          // A stale copy is still the right list of places, but "open now" may no longer be true.
          pools[r.pool] = r.stale ? r.places.map((p) => ({ ...p, isOpen: null })) : r.places;
        }
        placesSource = results.every((r) => !r.ok) ? 'unavailable' : results.some((r) => r.stale) ? 'google-stale' : 'google';
      }
      const venues = await venuesPromise;
      const preferences = normalizePreferences(input.preferences);
      return { ...rankRecommendations({ ...input, preferences }, pools, venues), placesSource };
    }),

  /**
   * The order of the Discover deck, from the cards the client is about to
   * show and the facts it already has. Preference-avoided and over-ceiling
   * cards come back as `hidden`.
   */
  rankDiscover: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'places-rank-discover' }))
    .input(z.object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      vibe: z.string().max(40).optional(),
      walk: z.string().max(40).optional(),
      group: z.string().max(40).optional(),
      hour: z.number().int().min(0).max(23).optional(),
      preferences: preferenceFilterInput.optional(),
      candidates: z.array(discoverCandidateInput).max(DISCOVER_RANK_MAX),
    }))
    .query(({ input }) => {
      const { candidates, preferences, ...rest } = input;
      return rankDiscover({ ...rest, preferences: normalizePreferences(preferences) }, candidates);
    }),

  nearbySearch: placesProxy('places-nearby')
    .input(z.object({
      lat: z.number(), lng: z.number(),
      radius: z.number().min(100).max(50000).optional().default(2000),
      type: z.string().optional(),
      /// Several types in one call rather than one call per type: Google bills
      /// per request, and a category like coffee spans `coffee_shop` and the
      /// broader `cafe`. Merged with `type` so existing callers are untouched.
      types: z.array(z.string().min(1).max(60)).min(1).max(5).optional(),
      maxResults: z.number().min(1).max(20).optional().default(10),
    }))
    .query(({ input }) => nearbySearchCore({
      lat: input.lat, lng: input.lng, radius: input.radius,
      includedTypes: mergeIncludedTypes(input.type, input.types), maxResults: input.maxResults,
    })),

  textSearch: placesProxy('places-text')
    .input(z.object({
      query: z.string().min(2).max(200),
      maxResults: z.number().min(1).max(20).optional().default(10),
      /// Lean toward this point. Without one a typed city wins on its own,
      /// rather than a same-named place near Atlanta.
      lat: z.number().min(-90).max(90).optional(),
      lng: z.number().min(-180).max(180).optional(),
    }))
    .query(async ({ input }) => textSearchCore(input.query, input.maxResults,
      input.lat !== undefined && input.lng !== undefined ? { lat: input.lat, lng: input.lng } : 'none')),

  /**
   * Find — the Home search bar. Index-first: our own discoverable venues lead,
   * carrying their slug so a tap deep-links into the Bytspot place. An external
   * provider is consulted only to fill a short page, and a resolved-only place
   * is locked to DETAILS (no supply, so never Book/Request). `source` reports
   * where the page came from; `provider` carries the external outcome so an
   * outage degrades honestly instead of masquerading as an empty index.
   */
  find: placesProxy('places-find')
    .input(z.object({
      query: z.string().min(2).max(200),
      maxResults: z.number().min(1).max(20).optional().default(10),
    }))
    .query(async ({ input }) => {
      const { query, maxResults } = input;
      const venues = await db.venue.findMany({
        where: { discoverable: true, name: { contains: query, mode: 'insensitive' } },
        select: { id: true, name: true, slug: true, googlePlaceId: true, address: true, lat: true, lng: true, category: true, imageUrl: true },
        orderBy: { name: 'asc' },
        take: maxResults,
      });
      const indexed = venues.map(indexedVenueToFindResult);

      // Reach for external resolution only to fill what the index left empty.
      let resolved: FindResult[] = [];
      let provider: Awaited<ReturnType<typeof textSearchCore>>['source'] | null = null;
      if (indexed.length < maxResults) {
        const found = await textSearchCore(query, maxResults);
        provider = found.source;
        resolved = found.places.map(resolvedPlaceToFindResult);
      }

      const results = mergeFindResults(indexed, resolved, maxResults);
      const source = indexed.length === 0
        ? (results.length === 0 ? ('empty' as const) : ('resolved' as const))
        : (resolved.length === 0 ? ('index' as const) : ('index+resolved' as const));
      return { results, source, provider };
    }),

  details: placesProxy('places-details')
    .input(z.object({ placeId: z.string() }))
    .query(async ({ input }) => {
      if (!config.googlePlacesApiKey) return { place: null };
      const cacheKey = `gp:${CACHE_VERSION}:detail:${input.placeId}`;
      const place = await cached(cacheKey, 3600, async () => {
        const data = await gpGet<Record<string, unknown>>(`/places/${input.placeId}`, DETAIL_FIELDS);
        const mapped = mapPlace(data);
        return {
          ...mapped,
          phone: (data.nationalPhoneNumber as string) ?? null,
          googleMapsUrl: (data.googleMapsUri as string) ?? null,
          editorialSummary: (data.editorialSummary as { text?: string })?.text ?? null,
          openingHours: (data.regularOpeningHours as { weekdayDescriptions?: string[] })?.weekdayDescriptions ?? [],
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          reviews: ((data.reviews as Array<any>) ?? []).slice(0, 5).map((r: any) => ({
            rating: r.rating ?? 0, text: r.text?.text ?? '',
            author: r.authorAttribution?.displayName ?? 'Anonymous',
            timeAgo: r.relativePublishTimeDescription ?? '',
          })),
        };
      });
      if (!place) return { place: null };
      const [ordering] = await Promise.all([orderingLinkForPlace(input.placeId), ensureTableBookingLinks()]);
      return { place: { ...withTableBooking(place), ordering } };
    }),

  /** Open or closed now, for the places a screen is showing. Unknown is said, never guessed. */
  openStatus: placesProxy('places-open-status', 120)
    .input(z.object({ placeIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,255}$/)).min(1).max(25) }))
    .query(async ({ input }) => {
      const ids = [...new Set(input.placeIds)];
      return { statuses: await Promise.all(ids.map(resolveOpenStatus)) };
    }),

  /** Photo, price and rating for the places a browse screen is showing. Unknown stays null. */
  cardFacts: placesProxy('places-card-facts', 120)
    .input(z.object({ placeIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,255}$/)).min(1).max(25), thumbnail: z.boolean().optional() }))
    .query(async ({ input }) => {
      const ids = [...new Set(input.placeIds)];
      return { places: await Promise.all(ids.map(id => resolveCardFacts(id, input.thumbnail ? 200 : undefined))) };
    }),

  /**
   * Counts a tap on a listed place's OpenTable or Resy link, for the numbers
   * an admin shows the restaurant. Anonymous taps count too; a place that is
   * not listed records nothing and says so without an error.
   */
  bookingTap: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'places-booking-tap' }))
    .input(z.object({
      placeId: z.string().trim().regex(/^(places\/)?[A-Za-z0-9_-]{1,255}$/),
      surface: z.enum(['venue', 'plan', 'concierge', 'party']),
    }))
    .mutation(async ({ ctx, input }) => {
      const venue = await db.venue.findFirst({
        where: { googlePlaceId: input.placeId.replace(/^places\//, ''), discoverable: true, bookingUrl: { not: null } },
        select: { id: true },
      });
      if (!venue) return { counted: false };
      await db.bookingLinkTap.create({ data: { venueId: venue.id, userId: ctx.user?.userId ?? null, surface: input.surface } });
      return { counted: true };
    }),

  photoUrl: placesProxy('places-photo-url', 120)
    .input(z.object({ photoName: z.string(), maxWidth: z.number().min(100).max(4800).optional().default(800) }))
    .query(({ input }) => {
      if (!config.googlePlacesApiKey) return { url: null };
      if (!isPhotoName(input.photoName)) return { url: null };
      return { url: photoProxyUrl(input.photoName, input.maxWidth) };
    }),
});