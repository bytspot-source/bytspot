import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { db } from '../lib/db';
import { AVIATION_BOOKING_PROVIDERS, BOOKING_PROVIDERS, bookingUrlError, providerForUrl } from './bookingProviders';
import { listedStopCategoryTerms, listedStopNeed } from './discoveryTaxonomy';
import { conciergeWebsiteURL } from './conciergeDiscovery';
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
}).strict().refine(i => (i.latitude === undefined) === (i.longitude === undefined), 'Send latitude and longitude together.');

export async function listPlanStops({ query, category, latitude, longitude }: z.infer<typeof listedStopsInput>) {
  if (category && !['all', 'coffee', 'dining', 'stay', 'parking', 'nightlife'].includes(category)) return { offerings: [] };
  const text = query ? Prisma.sql`AND (strpos(lower(name), lower(${query})) > 0
    OR (NOT online_only AND strpos(lower(address), lower(${query})) > 0))` : Prisma.empty;
  const filter = category && category !== 'all' ? Prisma.sql`AND (lower(trim(category)) IN (${Prisma.join(listedStopCategoryTerms(category))})
    ${category === 'dining' ? Prisma.sql`OR right(lower(trim(category)), 11) = '_restaurant'` : Prisma.empty})` : Prisma.empty;
  // Cosine of angular distance decreases from nearest to farthest, including
  // across the date line. Order every matching walk-in *before* applying the
  // limit; online businesses have no public point and tie on name instead.
  const distance = latitude !== undefined && longitude !== undefined ? Prisma.sql`CASE WHEN NOT online_only THEN
    sin(radians(lat)) * sin(radians(${latitude}::float8)) + cos(radians(lat)) * cos(radians(${latitude}::float8))
    * cos(radians(lng - ${longitude}::float8)) END DESC NULLS LAST,` : Prisma.empty;
  const ids = await db.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM venues WHERE listed_at IS NOT NULL AND discoverable
    ${text} ${filter} ORDER BY ${distance} lower(name), id LIMIT 50`);
  const rows = ids.length ? await db.venue.findMany({ where: { ...publicListingWhere, id: { in: ids.map(v => v.id) } }, select: listedVenueSelect }) : [];
  const byId = new Map(rows.map(row => [row.id, row]));
  return { offerings: ids.flatMap(({ id }) => {
    const v = byId.get(id);
    if (!v || !publicListing(v)) return [];
    return [{ id: `listedPlace:${id}`, sourceKind: 'listedPlace' as const, sourceId: id, category: listedStopNeed(v.category),
      title: v.name, subtitle: v.onlineOnly ? undefined : v.address || undefined, capability: 'details' as const,
      bookingProviderLabel: listedBooking(v)?.label, coverURL: listedCover(v) ?? undefined,
      latitude: v.onlineOnly ? undefined : v.lat, longitude: v.onlineOnly ? undefined : v.lng }];
  }) };
}
