import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { db } from '../lib/db';
import { deriveSlots, sellableSlots, type Commitment } from './availability';
import { distanceMiles } from './demand';
import { mediaUrl } from './media';
import { windowTemplate } from './windows';

/**
 * Live vendor inventory as a guest sees it.
 *
 * A card exists only for a window that is published, at an ACTIVE place, of
 * an ACTIVE business, with a slot that can actually be sold. Its imagery is
 * the seller's own: the window's cover, then the place's, and otherwise none.
 * Nothing here borrows a stock or Places photo, because a card that looks
 * sellable but shows someone else's picture is the failure this replaces.
 */

export const inventoryInput = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  radiusMiles: z.number().min(0.5).max(50).default(15),
  domain: z.string().min(1).max(40).optional(),
  limit: z.number().int().min(1).max(50).default(24),
});
export type InventoryInput = z.infer<typeof inventoryInput>;

/** One listed place, by any of the ids a guest screen holds for it. */
export const venueInventoryInput = z.object({
  venueId: z.string().min(1).max(64).optional(),
  googlePlaceId: z.string().min(1).max(300).optional(),
  slug: z.string().min(1).max(200).optional(),
}).refine((input) => Boolean(input.venueId || input.googlePlaceId || input.slug), { message: 'Name the place.' });

export interface InventoryCard {
  windowId: string;
  sellerId: string;
  sellerName: string;
  skuTemplateId: string;
  title: string;
  domain: string;
  category: string;
  discoverType: string;
  priceCents: number;
  maxGuests: number;
  durationMins: number;
  intent: string;
  /** The listed place a Bytspot admin attached this business's location to. */
  venueId: string | null;
  place: { label: string; address: string | null; lat: number; lng: number; phone: string | null; website: string | null };
  /** This bookable's own website, else the place's. */
  website: string | null;
  /** This bookable's video, else the place's. Approved files only. */
  videoUrl: string | null;
  distanceMiles: number;
  coverUrl: string | null;
  galleryUrls: string[];
  /** The place's menu files in the seller's order. Display only: nothing on a menu is sold. */
  menus: InventoryMenu[];
  nextSlot: { startsAt: string; remaining: number };
  /** The times a guest can ask for, soonest first. */
  upcomingSlots: { startsAt: string; remaining: number }[];
}

export interface InventoryMenu {
  url: string;
  format: 'pdf' | 'image';
}

const UPCOMING_SLOTS = 6;

interface MediaRow {
  id: string;
  kind: string;
  position: number;
  mimeType?: string;
}

/** Window imagery first, then the place's. Positions keep the seller's order. */
export function pickImagery(windowMedia: MediaRow[], placeMedia: MediaRow[]): { coverUrl: string | null; galleryUrls: string[] } {
  const byPosition = (a: MediaRow, b: MediaRow) => a.position - b.position;
  const cover = windowMedia.find((row) => row.kind === 'cover') ?? placeMedia.find((row) => row.kind === 'cover');
  const gallery = [
    ...windowMedia.filter((row) => row.kind === 'gallery').sort(byPosition),
    ...placeMedia.filter((row) => row.kind === 'gallery').sort(byPosition),
  ];
  return { coverUrl: cover ? mediaUrl(cover.id) : null, galleryUrls: gallery.slice(0, 6).map((row) => mediaUrl(row.id)) };
}

/** The window's own video first, then the place's. */
export function pickVideo(windowMedia: MediaRow[], placeMedia: MediaRow[]): string | null {
  const video = windowMedia.find((row) => row.kind === 'video') ?? placeMedia.find((row) => row.kind === 'video');
  return video ? mediaUrl(video.id) : null;
}

/** Menus hang off the place only, so a window's own media is never read here. */
export function pickMenus(placeMedia: MediaRow[]): InventoryMenu[] {
  return placeMedia
    .filter((row) => row.kind === 'menu')
    .sort((a, b) => a.position - b.position)
    .map((row) => ({ url: mediaUrl(row.id), format: row.mimeType === 'application/pdf' ? 'pdf' : 'image' }));
}

/** A rough box so the database can use an index; exact distance is applied after. */
export function boundingBox(lat: number, lng: number, radiusMiles: number) {
  const latDelta = radiusMiles / 69;
  const lngDelta = radiusMiles / Math.max(1, 69 * Math.cos((lat * Math.PI) / 180));
  return { minLat: lat - latDelta, maxLat: lat + latDelta, minLng: lng - lngDelta, maxLng: lng + lngDelta };
}

const MEDIA_SELECT = { select: { id: true, kind: true, position: true, mimeType: true } } satisfies Prisma.VendorMediaFindManyArgs;

const CARD_INCLUDE = {
  seller: { select: { id: true, legalName: true, videoHostingAt: true } },
  location: { include: { media: { where: { kind: { in: ['cover', 'gallery', 'menu', 'video'] }, reviewStatus: 'approved' }, ...MEDIA_SELECT } } },
  media: { where: { kind: { in: ['cover', 'gallery', 'video'] }, reviewStatus: 'approved' }, ...MEDIA_SELECT },
} satisfies Prisma.VendorAvailabilityWindowInclude;

/** Only what a guest may see: published, at an ACTIVE place, of an ACTIVE business. */
const LIVE_WINDOW = {
  active: true,
  seller: { state: 'ACTIVE' },
  location: { state: 'ACTIVE' },
} satisfies Prisma.VendorAvailabilityWindowWhereInput;

type CardWindow = Prisma.VendorAvailabilityWindowGetPayload<{ include: typeof CARD_INCLUDE }>;

/**
 * Windows with a sellable slot, as cards. Distance is from `origin` when there
 * is one; a card opened from a patch has no origin and reads as 0 miles away.
 */
async function toCards(windows: CardWindow[], now: Date, origin?: { lat: number; lng: number }): Promise<InventoryCard[]> {
  if (!windows.length) return [];

  const commitments = await db.vendorSlotCommitment.findMany({
    where: { windowId: { in: windows.map((window) => window.id) }, startsAt: { gte: now } },
  });
  const byWindow = new Map<string, Commitment[]>();
  for (const row of commitments) {
    const list = byWindow.get(row.windowId) ?? [];
    list.push({ startsAt: row.startsAt, committed: row.committed, blocked: row.blocked, closed: row.closed });
    byWindow.set(row.windowId, list);
  }

  const cards: InventoryCard[] = [];
  for (const window of windows) {
    const template = windowTemplate(window);
    if (!template) continue;

    const distance = origin
      ? distanceMiles(
          { latitude: origin.lat, longitude: origin.lng },
          { latitude: window.location.lat, longitude: window.location.lng },
        )
      : 0;

    const slots = deriveSlots({
      window,
      timeZone: window.location.timezone,
      commitments: byWindow.get(window.id),
      now,
    });
    const open = sellableSlots(slots, window.domain, now);
    const next = open[0];
    // A published window with nothing to sell is not a card: it would promise a door that is shut.
    if (!next) continue;

    cards.push({
      windowId: window.id,
      sellerId: window.seller.id,
      sellerName: window.seller.legalName ?? window.location.label,
      skuTemplateId: template.id,
      title: template.title,
      domain: window.domain,
      category: template.category,
      discoverType: template.discoverType,
      priceCents: window.priceCents,
      maxGuests: window.maxGuests,
      durationMins: template.durationMins,
      intent: window.intent,
      venueId: window.location.menuVenueId ?? null,
      place: {
        label: window.location.label,
        address: window.location.address,
        lat: window.location.lat,
        lng: window.location.lng,
        phone: window.location.phone,
        website: window.location.website,
      },
      website: window.website ?? window.location.website,
      // Video is a paid hosting service; without it a business's video is not shown.
      videoUrl: window.seller.videoHostingAt ? pickVideo(window.media, window.location.media) : null,
      distanceMiles: Math.round(distance * 10) / 10,
      ...pickImagery(window.media, window.location.media),
      menus: pickMenus(window.location.media),
      nextSlot: { startsAt: next.startsAt.toISOString(), remaining: next.remaining },
      upcomingSlots: open
        .slice(0, UPCOMING_SLOTS)
        .map((slot) => ({ startsAt: slot.startsAt.toISOString(), remaining: slot.remaining })),
    });
  }
  return cards;
}

export async function liveInventory(input: InventoryInput, now: Date = new Date()): Promise<InventoryCard[]> {
  const box = boundingBox(input.lat, input.lng, input.radiusMiles);

  const windows = await db.vendorAvailabilityWindow.findMany({
    where: {
      ...LIVE_WINDOW,
      ...(input.domain ? { domain: input.domain } : {}),
      location: {
        state: 'ACTIVE',
        lat: { gte: box.minLat, lte: box.maxLat },
        lng: { gte: box.minLng, lte: box.maxLng },
      },
    },
    include: CARD_INCLUDE,
    take: 200,
  });

  const cards = await toCards(windows, now, { lat: input.lat, lng: input.lng });
  return cards
    .filter((card) => card.distanceMiles <= input.radiusMiles)
    .sort((a, b) => a.distanceMiles - b.distanceMiles || a.nextSlot.startsAt.localeCompare(b.nextSlot.startsAt))
    .slice(0, input.limit);
}

/** The kinds of business a Plan can file a booking under. Same pairs as planDemand's CATEGORY_FOR_NEED. */
export const PLAN_REQUEST_DOMAINS = ['coffee', 'dining', 'nightlife', 'shopping', 'fitness', 'events', 'stay'] as const;

export const inventoryTypesInput = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  radiusMiles: z.number().min(0.5).max(50).default(25),
});

/**
 * The kinds of business that take requests near a point, with how many live
 * Bytspot offerings each has. Only kinds a Plan can hold, and only offerings
 * with a time a guest could ask for now.
 */
export async function liveRequestTypes(input: z.infer<typeof inventoryTypesInput>, now: Date = new Date()): Promise<{ domain: string; count: number }[]> {
  const box = boundingBox(input.lat, input.lng, input.radiusMiles);
  const windows = await db.vendorAvailabilityWindow.findMany({
    where: {
      ...LIVE_WINDOW,
      intent: 'request',
      domain: { in: [...PLAN_REQUEST_DOMAINS] },
      location: { state: 'ACTIVE', lat: { gte: box.minLat, lte: box.maxLat }, lng: { gte: box.minLng, lte: box.maxLng } },
    },
    include: CARD_INCLUDE,
    take: 200,
  });
  const cards = (await toCards(windows, now, { lat: input.lat, lng: input.lng }))
    .filter((card) => card.distanceMiles <= input.radiusMiles);
  const counts = new Map<string, number>();
  for (const card of cards) counts.set(card.domain, (counts.get(card.domain) ?? 0) + 1);
  return PLAN_REQUEST_DOMAINS.filter((domain) => counts.has(domain)).map((domain) => ({ domain, count: counts.get(domain)! }));
}

/** One live offering's card, or null when it no longer takes requests. */
export async function liveCard(windowId: string, now: Date = new Date()): Promise<InventoryCard | null> {
  const windows = await db.vendorAvailabilityWindow.findMany({
    where: { ...LIVE_WINDOW, id: windowId },
    include: CARD_INCLUDE,
    take: 1,
  });
  return (await toCards(windows, now))[0] ?? null;
}

/** Every sellable card at one place, soonest first. */
export async function liveCardsAt(locationId: string, now: Date = new Date()): Promise<InventoryCard[]> {
  const windows = await db.vendorAvailabilityWindow.findMany({
    where: { ...LIVE_WINDOW, locationId },
    include: CARD_INCLUDE,
    take: 50,
  });
  const cards = await toCards(windows, now);
  return cards.sort((a, b) => a.nextSlot.startsAt.localeCompare(b.nextSlot.startsAt));
}

/** Every sellable card at the locations attached to one listed place. */
export async function liveCardsAtVenue(input: z.infer<typeof venueInventoryInput>, now: Date = new Date()): Promise<InventoryCard[]> {
  const venue = await db.venue.findFirst({
    where: { discoverable: true, OR: [
      ...(input.venueId ? [{ id: input.venueId }] : []),
      ...(input.googlePlaceId ? [{ googlePlaceId: input.googlePlaceId }] : []),
      ...(input.slug ? [{ slug: input.slug }] : []),
    ] },
    select: { id: true },
  });
  if (!venue) return [];
  return liveCardsForVenues([venue.id], now);
}

export async function liveCardsForVenues(venueIds: string[], now: Date): Promise<InventoryCard[]> {
  const windows = await db.vendorAvailabilityWindow.findMany({
    where: { ...LIVE_WINDOW, location: { state: 'ACTIVE', menuVenueId: { in: venueIds } } },
    include: CARD_INCLUDE,
    take: Math.min(200, venueIds.length * 50),
  });
  const cards = await toCards(windows, now);
  return cards.sort((a, b) => a.nextSlot.startsAt.localeCompare(b.nextSlot.startsAt));
}
