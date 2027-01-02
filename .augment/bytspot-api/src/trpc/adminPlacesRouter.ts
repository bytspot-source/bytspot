/**
 * Admin Places: a Bytspot admin lists a Google place with its hand-checked
 * OpenTable or Resy link. The place becomes a discoverable venue, so guests
 * see the link, get directions and can check in for points, and every tap,
 * check-in and Plan add is counted for pitching the restaurant later.
 */
import { randomBytes } from 'crypto';
import { TRPCError } from '@trpc/server';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { router, protectedProcedure, rateLimitMiddleware } from './trpc';
import {
  BOOKING_EXPIRY_MAX_MS, BOOKING_URL_PASTE_MAX, bookingLinkCheck, bookingLinkExpired, bookingLinkFresh, cleanBookingUrl,
} from '../services/bookingProviders';
import { bookingLinksToRecheck } from '../services/bookingRecheck';
import { cleanOrderingUrl, orderingLinkFrom, orderingUrlError } from '../services/orderingLinks';
import { db } from '../lib/db';
import { getRedis } from '../lib/redis';
import { assertBytspotAdmin, auditAdminAction } from '../services/adminRbac';
import {
  refreshTableBookingLinks,
  TABLE_BOOKING_PROVIDERS,
  tableBookingLinkFrom,
  tableBookingUrlError,
} from '../services/tableBookingLinks';
import { resolvePlaceCore, textSearchCore } from './placesRouter';
import { placeVenueSlug } from './partyRouter';
import { placeBotDecide, type PlaceBotCandidate, type PlaceBotEntry } from '../services/placeBot';
import { geocode } from '../vendor/geocode';
import { venueControl } from '../services/venueControl';
import { linkMenuVenue, MenuEvidenceError } from '../services/menuEvidence';
import { pitchUrl, signPitchCode } from '../services/pitchLink';
import type { DiscoveryRail } from '../services/discoveryTaxonomy';
import { placesListInput, queryPlaces, type PlaceRow } from '../services/adminLists';
import { VENUE_CAPACITY_MAX, resolveVenueCapacity } from '../services/venueCapacity';

/**
 * What a listed place is filed under, grouped by the Discover rail it lands on.
 * Every id is an alias in contracts/discovery-taxonomy.json, so web, iOS and
 * the server put it on the same pill.
 */
export const LISTED_CATEGORY_RAILS = {
  eat_drink: ['restaurant', 'cafe', 'coffee', 'market', 'catering'],
  nightlife: ['bar', 'club'],
  events: ['event', 'music', 'entertainment'],
  experience: ['attraction', 'museum', 'tour', 'park', 'outdoor', 'sports'],
  wellness: ['spa', 'gym', 'fitness', 'recovery'],
  shop_style: ['retail', 'fashion', 'styling'],
  create_learn: ['class', 'workshop', 'studio'],
  social: ['community', 'meetup'],
  stay: ['hotel', 'lodging', 'cabin', 'retreat'],
  move: ['transport', 'parking', 'automotive'],
  celebrate: ['celebration', 'wedding'],
  services: ['service'],
} as const satisfies Partial<Record<DiscoveryRail, readonly string[]>>;
export const LISTED_CATEGORIES = Object.values(LISTED_CATEGORY_RAILS).flat() as [ListedCategory, ...ListedCategory[]];
export type ListedCategory = (typeof LISTED_CATEGORY_RAILS)[keyof typeof LISTED_CATEGORY_RAILS][number];

const PLACE_ID = /^[A-Za-z0-9_-]{1,255}$/;
const PITCH_WINDOW_DAYS = 30;

/** Google's primary type to a listed category, when it names one more specific than its rail. */
const GOOGLE_TYPE_CATEGORY: Readonly<Record<string, ListedCategory>> = {
  night_club: 'club', bakery: 'cafe', tea_house: 'cafe', food_court: 'market', market: 'market',
  museum: 'museum', art_gallery: 'museum', tourist_attraction: 'attraction', amusement_park: 'attraction',
  zoo: 'attraction', aquarium: 'attraction', park: 'park', national_park: 'park', botanical_garden: 'park',
  hiking_area: 'outdoor', stadium: 'sports', sports_complex: 'sports', golf_course: 'sports', bowling_alley: 'sports',
  event_venue: 'event', concert_hall: 'music', live_music_venue: 'music',
  performing_arts_theater: 'entertainment', movie_theater: 'entertainment', comedy_club: 'entertainment',
  spa: 'spa', massage: 'spa', sauna: 'spa', gym: 'gym', fitness_center: 'gym', yoga_studio: 'fitness',
  clothing_store: 'fashion', shoe_store: 'fashion', jewelry_store: 'fashion', store: 'retail', shopping_mall: 'retail',
  book_store: 'retail', beauty_salon: 'styling', hair_salon: 'styling', hair_care: 'styling', nail_salon: 'styling', barber_shop: 'styling',
  art_studio: 'studio', community_center: 'community', cultural_center: 'community',
  hotel: 'hotel', resort_hotel: 'hotel', motel: 'lodging', bed_and_breakfast: 'lodging', lodging: 'lodging', hostel: 'lodging',
  cottage: 'cabin', campground: 'cabin', camping_cabin: 'cabin', rv_park: 'cabin',
  airport: 'transport', transit_station: 'transport', train_station: 'transport', bus_station: 'transport',
  parking: 'parking', parking_lot: 'parking', parking_garage: 'parking', car_rental: 'automotive',
  wedding_venue: 'wedding', banquet_hall: 'celebration',
  laundry: 'service', car_repair: 'service', car_wash: 'service', plumber: 'service', electrician: 'service',
};

/** A starting guess from Google's type; the admin can change it before saving. */
export function categoryForPlaceType(primaryType: string | null | undefined): ListedCategory {
  const type = (primaryType ?? '').toLowerCase();
  if (Object.hasOwn(GOOGLE_TYPE_CATEGORY, type)) return GOOGLE_TYPE_CATEGORY[type];
  if (type.includes('cafe') || type.includes('coffee')) return 'cafe';
  if (type === 'bar' || type.endsWith('_bar') || type === 'pub' || type === 'wine_bar') return 'bar';
  return 'restaurant';
}

export type PitchCount = { total: number; last30: number };
export type PitchNumbers = { checkIns: PitchCount; bookingTaps: PitchCount; planAdds: PitchCount; bookedByGuests: PitchCount };

type Grouped = { key: string | null; count: number }[];

/** Folds all-time and last-30-day group counts into one card per place. */
export function pitchNumbersFor(
  venues: { id: string; googlePlaceId: string | null }[],
  counts: {
    checkIns: [Grouped, Grouped];
    bookingTaps: [Grouped, Grouped];
    planAdds: [Grouped, Grouped];
    bookedByGuests: [Grouped, Grouped];
  },
): Map<string, PitchNumbers> {
  const lookup = (groups: Grouped) => new Map(groups.filter((g) => g.key).map((g) => [g.key as string, g.count]));
  const pair = ([total, last30]: [Grouped, Grouped]) => ({ total: lookup(total), last30: lookup(last30) });
  const byVenue = { checkIns: pair(counts.checkIns), bookingTaps: pair(counts.bookingTaps) };
  const byPlace = { planAdds: pair(counts.planAdds), bookedByGuests: pair(counts.bookedByGuests) };
  const read = (maps: { total: Map<string, number>; last30: Map<string, number> }, key: string | null): PitchCount =>
    key ? { total: maps.total.get(key) ?? 0, last30: maps.last30.get(key) ?? 0 } : { total: 0, last30: 0 };
  return new Map(venues.map((venue) => [venue.id, {
    checkIns: read(byVenue.checkIns, venue.id),
    bookingTaps: read(byVenue.bookingTaps, venue.id),
    planAdds: read(byPlace.planAdds, venue.googlePlaceId),
    bookedByGuests: read(byPlace.bookedByGuests, venue.googlePlaceId),
  }]));
}

export async function loadPitchNumbers(venues: { id: string; googlePlaceId: string | null }[], now: Date): Promise<Map<string, PitchNumbers>> {
  const since = new Date(now.getTime() - PITCH_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const venueIds = venues.map((v) => v.id);
  const placeIds = venues.map((v) => v.googlePlaceId).filter((id): id is string => Boolean(id));
  // Only a check-in made at the place counts: a self-reported tap from home
  // is not a guest Bytspot sent there.
  const checkIn = (after?: Date) => db.checkIn.groupBy({
    by: ['venueId'],
    where: { venueId: { in: venueIds }, proof: { not: 'self_reported' }, ...(after ? { createdAt: { gte: after } } : {}) },
    _count: { _all: true },
  }).then((rows) => rows.map((r) => ({ key: r.venueId, count: r._count._all })));
  const tap = (after?: Date) => db.bookingLinkTap.groupBy({
    by: ['venueId'],
    where: { venueId: { in: venueIds }, ...(after ? { createdAt: { gte: after } } : {}) },
    _count: { _all: true },
  }).then((rows) => rows.map((r) => ({ key: r.venueId, count: r._count._all })));
  const planItem = (booked: boolean, after?: Date) => db.planItem.groupBy({
    by: ['placeId'],
    where: {
      placeId: { in: placeIds },
      ...(booked ? { guestBookedAt: after ? { gte: after } : { not: null } } : after ? { createdAt: { gte: after } } : {}),
    },
    _count: { _all: true },
  }).then((rows) => rows.map((r) => ({ key: r.placeId, count: r._count._all })));

  const [c0, c30, t0, t30, p0, p30, b0, b30] = await Promise.all([
    checkIn(), checkIn(since), tap(), tap(since),
    planItem(false), planItem(false, since), planItem(true), planItem(true, since),
  ]);
  return pitchNumbersFor(venues, {
    checkIns: [c0, c30], bookingTaps: [t0, t30], planAdds: [p0, p30], bookedByGuests: [b0, b30],
  });
}

/** Why a listed place cannot be removed outright, in words an admin reads; empty when it can. */
export function placeRemovalBlockers(venue: {
  controlledAt: Date | null; menuLocation: { id: string } | null;
  _count: { checkIns: number; reviews: number; savedBy: number; planItems: number; bookingTaps: number; arrivalParties: number; mobilityQuotes: number; mapReports: number };
}): string[] {
  const c = venue._count;
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  return [
    venue.controlledAt ? 'It is a Bytspot-controlled business.' : null,
    venue.menuLocation ? 'A business location is linked to it.' : null,
    c.checkIns ? `${plural(c.checkIns, 'check-in')}.` : null,
    c.reviews ? `${plural(c.reviews, 'review')}.` : null,
    c.savedBy ? `Saved by ${plural(c.savedBy, 'guest')}.` : null,
    c.planItems ? `In ${plural(c.planItems, 'plan')}.` : null,
    c.bookingTaps ? `${plural(c.bookingTaps, 'booking tap')}.` : null,
    c.arrivalParties ? `${c.arrivalParties} ${c.arrivalParties === 1 ? 'party meets' : 'parties meet'} here.` : null,
    c.mobilityQuotes ? `${plural(c.mobilityQuotes, 'ride quote')}.` : null,
    c.mapReports ? `${plural(c.mapReports, 'map report')}.` : null,
  ].filter((line): line is string => line !== null);
}

/** venues.list caches for 30 seconds; a change an admin just made should show now. */
async function forgetVenueLists(): Promise<void> {
  const redis = getRedis();
  if (redis) await redis.del('venues:all', 'venues:all:free', 'venues:all:paid', 'venues:all:online', 'venues:all:free:online', 'venues:all:paid:online').catch(() => undefined);
}

const listedSelect = {
  id: true, name: true, slug: true, address: true, category: true, googlePlaceId: true, discoverable: true,
  bookingProvider: true, bookingUrl: true, bookingCheckedAt: true, bookingExpiresAt: true, listedAt: true,
  orderingUrl: true, orderingCheckedAt: true,
  onlineOnly: true, website: true, verificationNote: true, verifiedAt: true, capacity: true,
} satisfies Prisma.VenueSelect;

/** Indirection so tests can substitute the geocoder, same pattern as objectStoreHandle. */
export const manualPlaceGeocoder = { geocode };

export const VERIFICATION_NOTE_MIN = 10;
export const VERIFICATION_NOTE_MAX = 1000;

/** A listing Google has no record of, checked by hand. */
export const manualPlaceInput = z.object({
  name: z.string().trim().min(2).max(120),
  address: z.string().trim().min(5).max(300),
  website: z.string().trim().max(500).refine((value) => {
    try { return new URL(value).protocol === 'https:'; } catch { return false; }
  }, { message: 'Enter the full https:// website.' }),
  category: z.enum(LISTED_CATEGORIES),
  online: z.boolean(),
  note: z.string().trim().min(VERIFICATION_NOTE_MIN, { message: 'Say what you checked.' }).max(VERIFICATION_NOTE_MAX),
  verified: z.literal(true, { message: 'Confirm you verified this business.' }),
  /** A booking site for a stay or business Google has no listing for, such as an Airbnb. */
  provider: z.enum(TABLE_BOOKING_PROVIDERS as [string, ...string[]]).nullable().optional(),
  url: z.string().trim().min(1).max(BOOKING_URL_PASTE_MAX).nullable().optional(),
});

export const adminPlacesRouter = router({
  /** Google matches for a name, each marked when it is already listed or tied to another Bytspot venue. */
  search: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-places-search' }))
    .input(z.object({ query: z.string().trim().min(2).max(200) }))
    .query(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.search' });
      const found = await textSearchCore(input.query, 5);
      const placeIds = found.places.map((p) => p.placeId).filter(Boolean);
      const existing = await db.venue.findMany({
        where: { googlePlaceId: { in: placeIds } },
        select: { id: true, name: true, googlePlaceId: true, listedAt: true, discoverable: true },
      });
      const byPlace = new Map(existing.map((v) => [v.googlePlaceId, v]));
      return {
        source: found.source,
        places: found.places.map((p) => {
          const venue = byPlace.get(p.placeId);
          return {
            placeId: p.placeId, name: p.name, address: p.address, primaryType: p.primaryType,
            suggestedCategory: categoryForPlaceType(p.primaryType),
            listed: Boolean(venue?.listedAt && venue.discoverable),
            venueId: venue?.id ?? null,
            venueName: venue?.name ?? null,
          };
        }),
      };
    }),

  /**
   * Listed places, one page at a time: searched, filtered and sorted on the
   * server, with A-Z letters that have places and the "Needs attention" counts.
   */
  list: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'admin-places-list' }))
    .input(placesListInput.optional())
    .query(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.list' });
      const now = new Date();
      const since = new Date(now.getTime() - PITCH_WINDOW_DAYS * 24 * 60 * 60 * 1000);
      const [rows, tapRows, checkInRows] = await Promise.all([
        db.venue.findMany({
          where: { listedAt: { not: null } },
          select: {
            id: true, name: true, address: true, category: true, discoverable: true, bookingProvider: true, bookingUrl: true,
            bookingCheckedAt: true, bookingExpiresAt: true, listedAt: true, controlledAt: true,
          },
          take: 10_000,
        }),
        db.bookingLinkTap.groupBy({ by: ['venueId'], where: { createdAt: { gte: since } }, _count: { _all: true } }),
        db.checkIn.groupBy({ by: ['venueId'], where: { createdAt: { gte: since }, proof: { not: 'self_reported' } }, _count: { _all: true } }),
      ]);
      const last30 = {
        taps: new Map(tapRows.map((r) => [r.venueId, r._count._all])),
        checkIns: new Map(checkInRows.map((r) => [r.venueId, r._count._all])),
      };
      const found = queryPlaces(rows.map((r) => ({ ...r, address: r.address ?? '' }) as PlaceRow), last30, input ?? {}, now);
      const pageRows = await db.venue.findMany({ where: { id: { in: found.ids } }, select: listedSelect });
      const order = new Map(found.ids.map((id, i) => [id, i]));
      const venues = pageRows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      const [numbers, recheck] = await Promise.all([loadPitchNumbers(venues, now), bookingLinksToRecheck(now)]);
      const parsed = placesListInput.parse(input ?? {});
      return {
        total: found.total, offset: parsed.offset, limit: parsed.limit, letters: found.letters, attention: found.attention,
        pitchWindowDays: PITCH_WINDOW_DAYS,
        // Links to open again: hidden from guests first, then the ones that soon will be.
        recheck: recheck.map(({ venueId, status, dueAt }) => ({ venueId, status, dueAt })),
        places: venues.map((v) => ({
          venueId: v.id, name: v.name, slug: v.slug, address: v.address, category: v.category,
          placeId: v.googlePlaceId, hidden: !v.discoverable,
          booking: tableBookingLinkFrom(v.bookingProvider, v.bookingUrl),
          checkedAt: v.bookingCheckedAt, listedAt: v.listedAt,
          online: v.onlineOnly, website: v.website,
          manual: !v.googlePlaceId && Boolean(v.verifiedAt),
          verificationNote: v.verificationNote, verifiedAt: v.verifiedAt,
          expiresAt: v.bookingExpiresAt,
          bookingExpired: Boolean(v.bookingUrl) && bookingLinkExpired(v.bookingExpiresAt, now.getTime()),
          // Guests stop seeing a link nobody has checked in 90 days; the admin re-saves it to check it again.
          bookingStale: Boolean(v.bookingUrl) && !bookingLinkFresh(v.bookingCheckedAt, now.getTime()),
          bookingDueAt: v.bookingUrl && v.bookingCheckedAt ? bookingLinkCheck(v.bookingCheckedAt, now.getTime()).dueAt : null,
          ordering: orderingLinkFrom(v.orderingUrl), orderingCheckedAt: v.orderingCheckedAt,
          orderingStale: Boolean(v.orderingUrl) && !bookingLinkFresh(v.orderingCheckedAt, now.getTime()),
          numbers: numbers.get(v.id)!,
          // The venue's own number, or null when the category estimate applies.
          capacity: v.capacity,
          capacitySource: resolveVenueCapacity({ capacity: v.capacity, category: v.category }).source,
        })),
      };
    }),

  /**
   * Lists a place, or updates its link and category. The admin has opened the
   * link, so saving stamps today as its check date. A place with no OpenTable or
   * Resy page is listed without one, which clears any link it had. Listing makes
   * the venue discoverable even if it already existed as a hidden Party arrival point.
   */
  save: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-places-save' }))
    .input(z.object({
      placeId: z.string().trim().regex(PLACE_ID),
      provider: z.enum(TABLE_BOOKING_PROVIDERS as [string, ...string[]]).nullable().optional(),
      url: z.string().trim().min(1).max(BOOKING_URL_PASTE_MAX).nullable().optional(),
      /** When the link stops showing (an event's date). Null or omitted: no end. */
      expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
      category: z.enum(LISTED_CATEGORIES),
    }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const provider = input.provider ?? null;
      const url = provider && input.url ? cleanBookingUrl(provider, input.url) : input.url ?? null;
      if (Boolean(provider) !== Boolean(url)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: provider ? 'Paste the booking link.' : 'Pick a booking provider.' });
      }
      const problem = provider && url ? tableBookingUrlError(provider, url) : null;
      if (problem) throw new TRPCError({ code: 'BAD_REQUEST', message: problem });
      const now = new Date();
      const expiresAt = provider && input.expiresAt ? new Date(input.expiresAt) : null;
      if (expiresAt && expiresAt.getTime() <= now.getTime()) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'That end date has already passed.' });
      }
      if (expiresAt && expiresAt.getTime() - now.getTime() > BOOKING_EXPIRY_MAX_MS) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Pick an end date within two years.' });
      }
      const listing = {
        discoverable: true, category: input.category,
        bookingProvider: provider, bookingUrl: url, bookingCheckedAt: provider ? now : null, bookingExpiresAt: expiresAt,
      };

      let venue = await db.venue.findUnique({ where: { googlePlaceId: input.placeId }, select: { id: true, listedAt: true } });
      if (!venue) {
        const place = await resolvePlaceCore(input.placeId);
        if (!place || !place.name || (place.lat === 0 && place.lng === 0)) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Google could not find that place. Search again.' });
        }
        // Google may canonicalize the id; dedupe on what it actually returned.
        if (place.placeId !== input.placeId) {
          venue = await db.venue.findUnique({ where: { googlePlaceId: place.placeId }, select: { id: true, listedAt: true } });
        }
        for (let attempt = 0; !venue && attempt < 2; attempt++) {
          const slug = attempt === 0 ? placeVenueSlug(place.name, place.placeId) : `${placeVenueSlug(place.name, place.placeId)}-${randomBytes(3).toString('hex')}`;
          try {
            venue = await db.venue.create({
              data: {
                name: place.name, slug, googlePlaceId: place.placeId,
                address: place.address || place.name, lat: place.lat, lng: place.lng,
                ...listing, listedAt: now, listedByUserId: ctx.user.userId,
              },
              select: { id: true, listedAt: true },
            });
            // Match seed.ts: populate the PostGIS point so venues.nearby finds it.
            try {
              await db.$executeRawUnsafe('UPDATE "venues" SET "location" = ST_SetSRID(ST_MakePoint($1, $2), 4326) WHERE id = $3', place.lng, place.lat, venue.id);
            } catch { /* PostGIS optional */ }
          } catch (err) {
            if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
            venue = await db.venue.findUnique({ where: { googlePlaceId: place.placeId }, select: { id: true, listedAt: true } });
          }
        }
        if (!venue) throw new TRPCError({ code: 'CONFLICT', message: 'That place could not be saved. Try again.' });
      }
      await db.venue.update({
        where: { id: venue.id },
        data: { ...listing, ...(venue.listedAt ? {} : { listedAt: now, listedByUserId: ctx.user.userId }) },
      });

      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.save',
        detail: { venueId: venue.id, provider: provider ?? 'none' },
      });
      await Promise.all([refreshTableBookingLinks(), forgetVenueLists()]);
      return { venueId: venue.id, url };
    }),

  /**
   * Lists a business Google has no record of, after an admin checked it by hand
   * and said how. The address is geocoded to scope it to an area; an online
   * business shows no address, pin, directions or check-in to guests.
   */
  saveManual: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'admin-places-save-manual' }))
    .input(manualPlaceInput)
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const provider = input.provider ?? null;
      const bookingUrl = provider && input.url ? cleanBookingUrl(provider, input.url) : null;
      if (Boolean(provider) !== Boolean(bookingUrl)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: provider ? 'Paste the booking link.' : 'Pick a booking provider.' });
      }
      const linkProblem = provider && bookingUrl ? tableBookingUrlError(provider, bookingUrl) : null;
      if (linkProblem) throw new TRPCError({ code: 'BAD_REQUEST', message: linkProblem });
      const found = await manualPlaceGeocoder.geocode(input.address);
      if (!found.ok) throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Could not check the address right now. Try again in a minute.' });
      const spot = found.candidates[0];
      if (!spot) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Google could not find that address. Check the street, city and ZIP.' });
      const duplicate = await db.venue.findFirst({
        where: { name: { equals: input.name, mode: 'insensitive' }, listedAt: { not: null } },
        select: { id: true },
      });
      if (duplicate) throw new TRPCError({ code: 'CONFLICT', message: 'A listed place already has that name. Search for it and edit it instead.' });
      const now = new Date();
      let venue: { id: string } | null = null;
      for (let attempt = 0; !venue && attempt < 2; attempt++) {
        const slug = placeVenueSlug(input.name, randomBytes(4).toString('hex'));
        try {
          venue = await db.venue.create({
            data: {
              name: input.name, slug, address: input.online ? spot.formatted : input.address,
              lat: spot.lat, lng: spot.lng, category: input.category, discoverable: true,
              onlineOnly: input.online, website: input.website,
              verificationNote: input.note, verifiedAt: now, verifiedByUserId: ctx.user.userId,
              listedAt: now, listedByUserId: ctx.user.userId,
              bookingProvider: provider, bookingUrl, bookingCheckedAt: provider ? now : null,
            },
            select: { id: true },
          });
        } catch (err) {
          if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
        }
      }
      if (!venue) throw new TRPCError({ code: 'CONFLICT', message: 'That place could not be saved. Try again.' });
      // An online business has no walk-in spot, so it stays out of the PostGIS "nearby" search.
      if (!input.online) {
        try {
          await db.$executeRawUnsafe('UPDATE "venues" SET "location" = ST_SetSRID(ST_MakePoint($1, $2), 4326) WHERE id = $3', spot.lng, spot.lat, venue.id);
        } catch { /* PostGIS optional */ }
      }
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.saveManual',
        detail: { venueId: venue.id, online: input.online, provider: provider ?? 'none' },
      });
      await Promise.all([refreshTableBookingLinks(), forgetVenueLists()]);
      return { venueId: venue.id };
    }),

  /** Every venue guests can see, each marked Bytspot-controlled or listed. */
  venues: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-places-venues' }))
    .query(async ({ ctx }) => {
      const group = assertBytspotAdmin(ctx.user);
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.venues' });
      const venues = await db.venue.findMany({
        where: { discoverable: true },
        select: {
          id: true, name: true, address: true, category: true, controlledAt: true, googlePlaceId: true,
          menuLocation: { select: { id: true, label: true, seller: { select: { legalName: true } } } },
        },
        orderBy: [{ controlledAt: { sort: 'desc', nulls: 'last' } }, { name: 'asc' }],
        take: 500,
      });
      return {
        venues: venues.map((v) => ({
          venueId: v.id, name: v.name, address: v.address, category: v.category,
          control: venueControl(v), controlledAt: v.controlledAt, placeId: v.googlePlaceId,
          // The business location whose offerings, photos and menu this place shows. Null: none yet.
          vendorLocation: v.menuLocation
            ? { locationId: v.menuLocation.id, label: v.menuLocation.label, sellerName: v.menuLocation.seller.legalName ?? v.menuLocation.label }
            : null,
        })),
      };
    }),

  /** Live business locations an admin can link a place to, each with the place it is linked to now. */
  vendorLocations: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-places-vendor-locations' }))
    .query(async ({ ctx }) => {
      const group = assertBytspotAdmin(ctx.user);
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.vendorLocations' });
      const rows = await db.vendorLocation.findMany({
        where: { state: 'ACTIVE', seller: { state: { not: 'CLOSED' } } },
        select: { id: true, label: true, address: true, menuVenueId: true, seller: { select: { legalName: true } } },
        orderBy: [{ seller: { legalName: 'asc' } }, { label: 'asc' }],
        take: 500,
      });
      return {
        locations: rows.map((row) => ({
          locationId: row.id, label: row.label, address: row.address,
          sellerName: row.seller.legalName ?? row.label, linkedVenueId: row.menuVenueId,
        })),
      };
    }),

  /**
   * Links a place to the business location that runs it, so the place shows
   * that business's offerings, approved photos and menu; null unlinks it. One
   * place has at most one location, and one location one place.
   */
  linkVendorLocation: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-places-link-vendor' }))
    .input(z.object({ venueId: z.string().min(1).max(64), locationId: z.string().min(1).max(64).nullable() }).strict())
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const venue = await db.venue.findFirst({
        where: { id: input.venueId, discoverable: true },
        select: { id: true, menuLocation: { select: { id: true, label: true } } },
      });
      if (!venue) throw new TRPCError({ code: 'NOT_FOUND', message: 'That place does not exist.' });
      try {
        if (input.locationId === null) {
          if (venue.menuLocation) await linkMenuVenue({ locationId: venue.menuLocation.id, venueId: null, expectedVenueId: venue.id });
        } else if (venue.menuLocation?.id !== input.locationId) {
          if (venue.menuLocation) {
            throw new TRPCError({ code: 'CONFLICT', message: `This place is already linked to ${venue.menuLocation.label}. Unlink it first.` });
          }
          const location = await db.vendorLocation.findUnique({ where: { id: input.locationId }, select: { menuVenueId: true } });
          if (!location) throw new TRPCError({ code: 'NOT_FOUND', message: 'That business location does not exist.' });
          if (location.menuVenueId) {
            throw new TRPCError({ code: 'CONFLICT', message: 'That business location is already linked to another place. Unlink it there first.' });
          }
          await linkMenuVenue({ locationId: input.locationId, venueId: venue.id, expectedVenueId: null });
        }
      } catch (error) {
        if (error instanceof MenuEvidenceError) throw new TRPCError({ code: error.status === 404 ? 'NOT_FOUND' : 'CONFLICT', message: error.message });
        throw error;
      }
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.linkVendorLocation',
        detail: { venueId: venue.id, locationId: input.locationId ?? 'unlinked' },
      });
      await forgetVenueLists();
      return { venueId: venue.id, locationId: input.locationId };
    }),

  /**
   * The Bytspot team approves a venue as Bytspot-controlled, or returns it to
   * listed. Only a controlled venue gets the Bytspot display and curated media.
   */
  setControlled: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-places-control' }))
    .input(z.object({ venueId: z.string().min(1).max(64), controlled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const updated = await db.venue.updateMany({
        where: { id: input.venueId },
        data: input.controlled
          ? { controlledAt: new Date(), controlledByUserId: ctx.user.userId }
          : { controlledAt: null, controlledByUserId: null },
      });
      if (updated.count === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'That venue does not exist.' });
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.setControlled',
        detail: { venueId: input.venueId, controlled: input.controlled },
      });
      await forgetVenueLists();
      return { control: input.controlled ? 'bytspot' as const : 'listed' as const };
    }),

  /**
   * Links a venue to the Google place the admin confirmed, so guests see its
   * Google photos and details, or unlinks it with null. The venue keeps its
   * own name, address and pin.
   */
  linkGoogle: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-places-link-google' }))
    .input(z.object({ venueId: z.string().min(1).max(64), placeId: z.string().trim().regex(PLACE_ID).nullable() }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const venue = await db.venue.findUnique({ where: { id: input.venueId }, select: { id: true } });
      if (!venue) throw new TRPCError({ code: 'NOT_FOUND', message: 'That venue does not exist.' });
      let placeId: string | null = null;
      if (input.placeId) {
        const place = await resolvePlaceCore(input.placeId);
        if (!place) throw new TRPCError({ code: 'NOT_FOUND', message: 'Google could not find that place. Search again.' });
        // Google may canonicalize the id; link what it actually returned.
        placeId = place.placeId;
        const other = await db.venue.findUnique({ where: { googlePlaceId: placeId }, select: { id: true, name: true } });
        if (other && other.id !== venue.id) {
          throw new TRPCError({ code: 'CONFLICT', message: `That Google place is already linked to ${other.name}.` });
        }
      }
      try {
        await db.venue.update({ where: { id: venue.id }, data: { googlePlaceId: placeId } });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new TRPCError({ code: 'CONFLICT', message: 'That Google place is already linked to another venue.' });
        }
        throw err;
      }
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.linkGoogle',
        detail: { venueId: venue.id, placeId: placeId ?? 'unlinked' },
      });
      await Promise.all([refreshTableBookingLinks(), forgetVenueLists()]);
      return { placeId };
    }),

  /**
   * Corrects a listed place's name or address. A new address is geocoded and
   * moves the place's pin; an online business keeps no pin.
   */
  updateDetails: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-places-update' }))
    .input(z.object({
      venueId: z.string().min(1).max(64),
      name: z.string().trim().min(2).max(120),
      address: z.string().trim().min(5).max(300),
    }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const venue = await db.venue.findFirst({
        where: { id: input.venueId, listedAt: { not: null } },
        select: { id: true, name: true, address: true, onlineOnly: true },
      });
      if (!venue) throw new TRPCError({ code: 'NOT_FOUND', message: 'That place is not listed.' });
      const data: Prisma.VenueUpdateInput = { name: input.name };
      let point: { lat: number; lng: number } | null = null;
      const moved = input.address !== venue.address;
      if (moved) {
        const found = await manualPlaceGeocoder.geocode(input.address);
        if (!found.ok) throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Could not check the address right now. Try again in a minute.' });
        const spot = found.candidates[0];
        if (!spot) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Google could not find that address. Check the street, city and ZIP.' });
        data.address = input.address;
        data.lat = spot.lat;
        data.lng = spot.lng;
        point = { lat: spot.lat, lng: spot.lng };
      }
      await db.venue.update({ where: { id: venue.id }, data });
      if (point && !venue.onlineOnly) {
        try {
          await db.$executeRawUnsafe('UPDATE "venues" SET "location" = ST_SetSRID(ST_MakePoint($1, $2), 4326) WHERE id = $3', point.lng, point.lat, venue.id);
        } catch { /* PostGIS optional */ }
      }
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.updateDetails',
        detail: { venueId: venue.id, renamed: input.name !== venue.name, moved },
      });
      await Promise.all([refreshTableBookingLinks(), forgetVenueLists()]);
      return { venueId: venue.id, name: input.name, address: moved ? input.address : venue.address };
    }),

  /**
   * Removes a listed place added by mistake. Only a place no guest has used and
   * no business runs can go; anything else is hidden instead, so its history stays.
   */
  remove: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'admin-places-remove' }))
    .input(z.object({ venueId: z.string().min(1).max(64), confirmName: z.string().max(200) }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const venue = await db.venue.findFirst({
        where: { id: input.venueId, listedAt: { not: null } },
        select: {
          id: true, name: true, controlledAt: true, menuLocation: { select: { id: true } },
          _count: { select: { checkIns: true, reviews: true, savedBy: true, planItems: true, bookingTaps: true, arrivalParties: true, mobilityQuotes: true, mapReports: true } },
        },
      });
      if (!venue) throw new TRPCError({ code: 'NOT_FOUND', message: 'That place is not listed.' });
      if (input.confirmName.trim().toLowerCase() !== venue.name.trim().toLowerCase()) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Type the place name exactly to remove it.' });
      }
      const blockers = placeRemovalBlockers(venue);
      if (blockers.length > 0) return { deleted: false as const, blockers };
      await db.venue.delete({ where: { id: venue.id } });
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.remove',
        detail: { venueId: venue.id, name: venue.name },
      });
      await Promise.all([refreshTableBookingLinks(), forgetVenueLists()]);
      return { deleted: true as const, blockers: [] as string[] };
    }),

  /** Hides a listed place from guests, or shows it again. Its numbers are kept. */
  setHidden: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-places-hide' }))
    .input(z.object({ venueId: z.string().min(1).max(64), hidden: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const updated = await db.venue.updateMany({
        where: { id: input.venueId, listedAt: { not: null } },
        data: { discoverable: !input.hidden },
      });
      if (updated.count === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'That place is not listed.' });
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.setHidden',
        detail: { venueId: input.venueId, hidden: input.hidden },
      });
      await Promise.all([refreshTableBookingLinks(), forgetVenueLists()]);
      return { hidden: input.hidden };
    }),

  /**
   * A link to send a listed place that is not on Bytspot yet: a page with what
   * Bytspot guests did there and a way to join. Expires after PITCH_LINK_DAYS.
   */
  pitchLink: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-places-pitch' }))
    .input(z.object({ venueId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const venue = await db.venue.findFirst({
        where: { id: input.venueId, listedAt: { not: null } },
        select: { id: true, googlePlaceId: true, controlledAt: true },
      });
      if (!venue) throw new TRPCError({ code: 'NOT_FOUND', message: 'That place is not listed.' });
      if (venueControl(venue) === 'bytspot') throw new TRPCError({ code: 'BAD_REQUEST', message: 'This place is already a Bytspot business.' });
      const { code, expiresAt } = signPitchCode(venue.id);
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.pitchLink', detail: { venueId: venue.id } });
      return { url: pitchUrl(code), expiresAt, numbers: (await loadPitchNumbers([venue], new Date())).get(venue.id)! };
    }),

  /**
   * Sets a listed place's own online ordering page, or removes it with null.
   * The admin has opened the link, so saving stamps now as its check date.
   */
  setOrdering: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-places-ordering' }))
    .input(z.object({
      venueId: z.string().min(1).max(64),
      url: z.string().trim().min(1).max(BOOKING_URL_PASTE_MAX).nullable(),
    }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const url = input.url ? cleanOrderingUrl(input.url) : null;
      const problem = url ? orderingUrlError(url) : null;
      if (problem) throw new TRPCError({ code: 'BAD_REQUEST', message: problem });
      const venue = await db.venue.findFirst({ where: { id: input.venueId, listedAt: { not: null } }, select: { id: true } });
      if (!venue) throw new TRPCError({ code: 'NOT_FOUND', message: 'That place is not listed.' });
      await db.venue.update({ where: { id: venue.id }, data: { orderingUrl: url, orderingCheckedAt: url ? new Date() : null } });
      const ordering = orderingLinkFrom(url);
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.setOrdering',
        detail: { venueId: venue.id, ordering: ordering ? ordering.label ?? 'website' : 'none' },
      });
      await forgetVenueLists();
      return { ordering };
    }),

  /**
   * The headcount this venue states, or null to clear it and use the proposed
   * category estimate again. Neither number is a live crowd.
   */
  setCapacity: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-places-capacity' }))
    .input(z.object({
      venueId: z.string().min(1).max(64),
      capacity: z.number().int().min(1).max(VENUE_CAPACITY_MAX).nullable(),
    }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const venue = await db.venue.findUnique({
        where: { id: input.venueId },
        select: { id: true, category: true },
      });
      if (!venue) throw new TRPCError({ code: 'NOT_FOUND', message: 'That venue does not exist.' });
      await db.venue.update({ where: { id: venue.id }, data: { capacity: input.capacity } });
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.setCapacity',
        detail: { venueId: venue.id, capacity: input.capacity ?? 'cleared' },
      });
      await forgetVenueLists();
      return resolveVenueCapacity({ capacity: input.capacity, category: venue.category });
    }),
  /**
   * Lists many places from a spreadsheet in one pass. Each row is matched to
   * Google and saved only when exactly one result is the same place; anything
   * unclear is skipped and reported for a person to check. Nothing is guessed.
   */
  importBatch: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'admin-places-import' }))
    .input(z.object({
      entries: z.array(z.object({
        name: z.string().trim().min(2).max(120),
        address: z.string().trim().min(5).max(300),
        provider: z.enum(TABLE_BOOKING_PROVIDERS as [string, ...string[]]).nullable().optional(),
        url: z.string().trim().min(1).max(BOOKING_URL_PASTE_MAX).nullable().optional(),
      })).min(1).max(25),
      /** Match and report only; save nothing. */
      dryRun: z.boolean().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.places.importBatch', detail: { rows: input.entries.length } });
      const results: { name: string; outcome: string; detail?: string }[] = [];
      let saved = 0;
      for (const entry of input.entries) {
        const provider = entry.provider ?? null;
        const url = provider && entry.url ? cleanBookingUrl(provider, entry.url) : null;
        if (Boolean(provider) !== Boolean(url)) {
          results.push({ name: entry.name, outcome: 'skipped', detail: provider ? 'missing booking link' : 'missing booking provider' });
          continue;
        }
        const linkProblem = provider && url ? tableBookingUrlError(provider, url) : null;
        if (linkProblem) { results.push({ name: entry.name, outcome: 'skipped', detail: linkProblem }); continue; }

        const found = await textSearchCore(`${entry.name} ${entry.address}`, 5);
        if (found.source === 'unavailable') throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Google search is unavailable. Try again in a minute.' });
        const placeIds = found.places.map((p) => p.placeId).filter(Boolean);
        const existing = await db.venue.findMany({
          where: { googlePlaceId: { in: placeIds } },
          select: { googlePlaceId: true, listedAt: true, discoverable: true },
        });
        const listed = new Set(existing.filter((v) => v.listedAt && v.discoverable).map((v) => v.googlePlaceId));
        const candidates: PlaceBotCandidate[] = found.places.map((p) => ({
          placeId: p.placeId, name: p.name, address: p.address, primaryType: p.primaryType, listed: listed.has(p.placeId),
        }));
        const decision = placeBotDecide(entry as PlaceBotEntry, candidates);
        if (decision.status === 'skip') { results.push({ name: entry.name, outcome: 'skipped', detail: decision.reason }); continue; }
        if (input.dryRun) { results.push({ name: entry.name, outcome: 'matched', detail: decision.matchedName }); continue; }

        const now = new Date();
        const listing = {
          discoverable: true, category: decision.category,
          bookingProvider: provider, bookingUrl: url, bookingCheckedAt: provider ? now : null,
        };
        let venue = await db.venue.findUnique({ where: { googlePlaceId: decision.placeId }, select: { id: true, listedAt: true } });
        if (!venue) {
          const place = await resolvePlaceCore(decision.placeId);
          if (!place || !place.name || (place.lat === 0 && place.lng === 0)) { results.push({ name: entry.name, outcome: 'skipped', detail: 'google-lookup-failed' }); continue; }
          for (let attempt = 0; !venue && attempt < 2; attempt++) {
            const slug = attempt === 0 ? placeVenueSlug(place.name, place.placeId) : `${placeVenueSlug(place.name, place.placeId)}-${randomBytes(3).toString('hex')}`;
            try {
              venue = await db.venue.create({
                data: { name: place.name, slug, googlePlaceId: place.placeId, address: place.address || place.name, lat: place.lat, lng: place.lng, ...listing, listedAt: now, listedByUserId: ctx.user.userId },
                select: { id: true, listedAt: true },
              });
              try { await db.$executeRawUnsafe('UPDATE "venues" SET "location" = ST_SetSRID(ST_MakePoint($1, $2), 4326) WHERE id = $3', place.lng, place.lat, venue.id); } catch { /* PostGIS optional */ }
            } catch (err) {
              if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
              venue = await db.venue.findUnique({ where: { googlePlaceId: place.placeId }, select: { id: true, listedAt: true } });
            }
          }
          if (!venue) { results.push({ name: entry.name, outcome: 'skipped', detail: 'could-not-save' }); continue; }
        }
        await db.venue.update({ where: { id: venue.id }, data: { ...listing, ...(venue.listedAt ? {} : { listedAt: now, listedByUserId: ctx.user.userId }) } });
        saved++;
        results.push({ name: entry.name, outcome: 'saved', detail: decision.matchedName });
      }
      if (saved > 0) await Promise.all([refreshTableBookingLinks(), forgetVenueLists()]);
      return { saved, results };
    }),

});
