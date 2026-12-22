import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { isPhotoName, photoProxyUrl } from '../routes/placesPhoto';
import { db } from '../lib/db';
import { nearbySearchCore, textSearchCore, type MappedPlace } from '../trpc/placesRouter';
import { AVIATION_BOOKING_PROVIDERS, BOOKING_PROVIDERS, bookingUrlError, providerForUrl } from './bookingProviders';
import { listedStopCategoryTerms, listedStopNeed } from './discoveryTaxonomy';
import { conciergeWebsiteURL, googleIdentity } from './conciergeDiscovery';
import { EARTH_RADIUS_MILES } from './geoBox';
import { tableBookingLinkFrom } from './tableBookingLinks';
import { curatedVenueMedia, linkedVendorFacts, linkedVendorMedia } from './venueMedia';
import { pinPhotoUrl } from './venuePhotoProvenance';

export const publicListingWhere = { listedAt: { not: null }, discoverable: true } as const;
export const publicListing = (v: { listedAt: Date | null; discoverable: boolean } | null | undefined) => Boolean(v?.listedAt && v.discoverable);
const photoSelect = { id: true, kind: true, position: true } as const;
// A vendor is optional. Read only fields that can contribute to public contact
// or the first approved cover/gallery image, never a seller's account details.
const firstPhoto = { select: photoSelect, orderBy: [{ kind: 'asc' }, { position: 'asc' }, { id: 'asc' }], take: 1 } satisfies Prisma.VenueMediaFindManyArgs;
// Ordinary Plan reads and transactional writes need no media or vendor joins.
export const planVenueSelect = {
  id: true, name: true, listedAt: true, discoverable: true, onlineOnly: true,
  address: true, lat: true, lng: true, googlePlaceId: true,
  bookingProvider: true, bookingUrl: true, bookingCheckedAt: true, bookingExpiresAt: true,
} satisfies Prisma.VenueSelect;
export const listedVenueSelect = {
  ...planVenueSelect, category: true, website: true, controlledAt: true, imageUrl: true, photoProvenance: true,
  media: { ...firstPhoto, where: { kind: { in: ['cover', 'gallery'] } } },
  menuLocation: { select: {
    state: true, website: true, phone: true, seller: { select: { state: true, videoHostingAt: true } },
    media: { ...firstPhoto, where: { kind: { in: ['cover', 'gallery'] }, reviewStatus: 'approved' } },
  } },
} satisfies Prisma.VenueSelect;
export type ListedVenue = Prisma.VenueGetPayload<{ select: typeof listedVenueSelect }>;

export function listedBooking(venue: Pick<ListedVenue, 'bookingProvider' | 'bookingUrl' | 'bookingCheckedAt' | 'bookingExpiresAt'>) {
  if (!conciergeWebsiteURL(venue.bookingUrl)) return null;
  return tableBookingLinkFrom(venue.bookingProvider, venue.bookingUrl, venue.bookingCheckedAt ?? null, venue.bookingExpiresAt);
}

export function listedCover(venue: ListedVenue) {
  const curated = curatedVenueMedia(venue, venue.media, linkedVendorMedia(venue.menuLocation));
  return conciergeWebsiteURL(curated?.imageUrl ?? pinPhotoUrl(venue));
}

// Google supplies a sanitized contact, but a manually listed venue can have
// only its own website, or the controlled location's public business phone.
export function stopContact(venue: ListedVenue | null, google: { website: string | null; phone: string | null } | null) {
  const linked = venue && linkedVendorFacts(venue, venue.menuLocation);
  const websites = [venue?.website, linked?.websiteUrl, google?.website];
  let website: string | null = null;
  for (const raw of websites) {
    const url = conciergeWebsiteURL(raw);
    if (!url) continue;
    const host = new URL(url).hostname;
    if (AVIATION_BOOKING_PROVIDERS.some(id => (BOOKING_PROVIDERS[id].hosts as readonly string[]).includes(host))) continue;
    const provider = providerForUrl(url);
    // A stale/expired admin handoff cannot come back as a provider website.
    if (provider && bookingUrlError(provider, url)) continue;
    if (venue?.bookingUrl && !listedBooking(venue) && (provider || conciergeWebsiteURL(venue.bookingUrl) === url)) continue;
    website = url;
    break;
  }
  const phone = [linked?.phone, google?.phone].map(p => (p ?? '').replace(/[()\s.\-]/g, ''))
    .find(p => /^\+?\d{7,15}$/.test(p)) ?? null;
  return { website, phone };
}

export const listedStopsInput = z.object({
  query: z.string().trim().max(200).optional(),
  category: z.string().trim().max(40).optional(),
  latitude: z.number().min(-90).max(90).optional(), longitude: z.number().min(-180).max(180).optional(),
  /** Also return Google places near the Plan, or matching a typed name. Older apps never ask. */
  includePlaces: z.boolean().optional(),
}).strict().refine(i => (i.latitude === undefined) === (i.longitude === undefined), 'Send latitude and longitude together.');

const LISTED_STOP_CATEGORIES = ['all', 'coffee', 'dining', 'stay', 'parking', 'nightlife'];

/** How far "near the Plan" reaches. A stay is worth a longer drive than a coffee. */
export function listedStopRadiusMiles(category?: string): number {
  return category === 'stay' ? 50 : 25;
}

const GOOGLE_STOP_TYPES: Record<string, string[]> = {
  all: ['bar', 'cafe', 'night_club', 'restaurant', 'tourist_attraction'],
  dining: ['restaurant'], coffee: ['cafe', 'coffee_shop'], nightlife: ['bar', 'night_club'],
  stay: ['lodging'], parking: ['parking'],
};
const GOOGLE_STOP_RESULTS = 20;
const GOOGLE_RADIUS_LIMIT_METERS = 50_000;

type PlaceSearch = { nearby: typeof nearbySearchCore; text: typeof textSearchCore };
let placeSearchOverride: Partial<PlaceSearch> | null = null;
const placeSearch = (): PlaceSearch => ({ nearby: nearbySearchCore, text: textSearchCore, ...placeSearchOverride });
/** Tests only: answer Google searches without the network. Returns a restore function. */
export function usePlanStopPlaceSearchForTest(fake: Partial<PlaceSearch>): () => void {
  const previous = placeSearchOverride;
  placeSearchOverride = fake;
  return () => { placeSearchOverride = previous; };
}

function googleStop(place: MappedPlace) {
  const id = googleIdentity(place.placeId);
  if (id !== place.placeId || !place.name || !Number.isFinite(place.lat) || !Number.isFinite(place.lng)
    || Math.abs(place.lat) > 90 || Math.abs(place.lng) > 180 || (place.lat === 0 && place.lng === 0)) return [];
  const photo = place.photoUrls?.[0];
  const name = photo && URL.canParse(photo) ? new URL(photo).searchParams.get('name') : null;
  return [{ id: `googlePlace:${id}`, sourceKind: 'googlePlace' as const, sourceId: id,
    category: listedStopNeed(place.primaryType ?? place.types[0] ?? ''), title: place.name.slice(0, 120),
    subtitle: place.address || undefined, capability: 'details' as const,
    coverURL: isPhotoName(name) ? photoProxyUrl(name, 200) : undefined,
    photoAttribution: isPhotoName(name) ? place.photoAttributions?.[0] || undefined : undefined,
    bookingProviderLabel: place.booking?.label, latitude: place.lat, longitude: place.lng }];
}

/** Places Bytspot hasn't listed: around the Plan, or matching a typed name anywhere. */
async function googleStops({ query, category, latitude, longitude }: z.infer<typeof listedStopsInput>, radiusMiles: number) {
  const anchor = latitude !== undefined && longitude !== undefined ? { lat: latitude, lng: longitude } : null;
  const typed = query && query.length >= 2 ? query : null;
  if (!typed && !anchor) return { places: [], placesSource: 'skipped' as const };
  const search = placeSearch();
  const found = typed
    ? await search.text(typed, GOOGLE_STOP_RESULTS, anchor ?? 'none')
    : await search.nearby({ lat: anchor!.lat, lng: anchor!.lng, radius: Math.min(GOOGLE_RADIUS_LIMIT_METERS, Math.round(radiusMiles * 1609.344)),
      includedTypes: [...(GOOGLE_STOP_TYPES[category ?? 'all'] ?? GOOGLE_STOP_TYPES.all)].sort(), maxResults: GOOGLE_STOP_RESULTS });
  const seen = new Set<string>();
  const rows = found.places.flatMap(googleStop)
    .filter(row => (!category || category === 'all' || row.category === category) && !seen.has(row.sourceId) && seen.add(row.sourceId));
  // A place Bytspot lists appears once, as the listing with its own booking link.
  const listed = rows.length ? await db.venue.findMany({ where: { ...publicListingWhere, googlePlaceId: { in: rows.map(r => r.sourceId) } },
    select: { googlePlaceId: true } }) : [];
  const listedIds = new Set(listed.map(v => v.googlePlaceId));
  return { places: rows.filter(row => !listedIds.has(row.sourceId)), placesSource: found.source };
}

export async function listPlanStops(input: z.infer<typeof listedStopsInput>) {
  const { query, category, latitude, longitude, includePlaces } = input;
  const anchored = latitude !== undefined && longitude !== undefined;
  const scope = query ? 'search' as const : anchored ? 'nearby' as const : 'all' as const;
  const radiusMiles = listedStopRadiusMiles(category);
  const area = { scope, radiusMiles: scope === 'nearby' ? radiusMiles : null };
  if (category && !LISTED_STOP_CATEGORIES.includes(category)) return { offerings: [], ...area };
  const text = query ? Prisma.sql`AND (strpos(lower(name), lower(${query})) > 0
    OR (NOT online_only AND strpos(lower(address), lower(${query})) > 0))` : Prisma.empty;
  const filter = category && category !== 'all' ? Prisma.sql`AND (lower(trim(category)) IN (${Prisma.join(listedStopCategoryTerms(category))})
    ${category === 'dining' ? Prisma.sql`OR right(lower(trim(category)), 11) = '_restaurant'` : Prisma.empty})` : Prisma.empty;
  // Cosine of angular distance decreases from nearest to farthest, including
  // across the date line. Order every matching walk-in *before* applying the
  // limit; online businesses have no public point and tie on name instead.
  const nearness = anchored ? Prisma.sql`sin(radians(lat)) * sin(radians(${latitude}::float8)) + cos(radians(lat))
    * cos(radians(${latitude}::float8)) * cos(radians(lng - ${longitude}::float8))` : null;
  // Browsing reaches only walk-in places near the Plan. A typed name searches everywhere.
  const within = nearness && scope === 'nearby'
    ? Prisma.sql`AND NOT online_only AND ${nearness} >= ${Math.cos(radiusMiles / EARTH_RADIUS_MILES)}::float8` : Prisma.empty;
  const distance = nearness ? Prisma.sql`CASE WHEN NOT online_only THEN ${nearness} END DESC NULLS LAST,` : Prisma.empty;
  const ids = await db.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM venues WHERE listed_at IS NOT NULL AND discoverable
    ${text} ${filter} ${within} ORDER BY ${distance} lower(name), id LIMIT 50`);
  const rows = ids.length ? await db.venue.findMany({ where: { ...publicListingWhere, id: { in: ids.map(v => v.id) } }, select: listedVenueSelect }) : [];
  const byId = new Map(rows.map(row => [row.id, row]));
  const offerings = ids.flatMap(({ id }) => {
    const v = byId.get(id);
    if (!v || !publicListing(v)) return [];
    return [{ id: `listedPlace:${id}`, sourceKind: 'listedPlace' as const, sourceId: id, category: listedStopNeed(v.category),
      title: v.name, subtitle: v.onlineOnly ? undefined : v.address || undefined, capability: 'details' as const,
      bookingProviderLabel: listedBooking(v)?.label, coverURL: listedCover(v) ?? undefined,
      googlePlaceId: googleIdentity(v.googlePlaceId) ?? undefined,
      latitude: v.onlineOnly ? undefined : v.lat, longitude: v.onlineOnly ? undefined : v.lng }];
  });
  if (!includePlaces) return { offerings, ...area };
  return { offerings, ...area, ...await googleStops(input, radiusMiles) };
}
