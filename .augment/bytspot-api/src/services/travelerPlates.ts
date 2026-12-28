import { randomInt } from 'crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { distanceMeters, METERS_PER_MILE, travelModeFor } from '../bytt-si/core/geo';
import { db } from '../lib/db';
import type { ListedCategory } from '../trpc/adminPlacesRouter';
import { zoneOffsetMinutes } from '../vendor/availability';
import { eventWindow } from './conciergeEvents';
import { ticketmasterEvents } from './conciergeEventSources';
import { eventCategory, NOT_AN_EVENT, plainName, withoutRepeats } from './eventListings';
import { boundingBoxWhere } from './geoBox';
import { listedBooking, listedCover, listedVenueSelect } from './planListedStops';
import { livePromos } from './venuePromos';

/** Traveler plates: a printed code at a guest's stay that opens what is on nearby, with no sign-in. */

export const ACTIVITY_MILES = 10;
export const PLACE_MILES = 5;
/** Room for a week from a few hundred venues: See all has to reach every one. */
const LIST_LIMIT = 300;

// No 0/O, 1/I/L, in case someone types it.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;

/** The code as stored, from any case, or null when it can't be one. */
export function plateCode(raw: string): string | null {
  const code = raw.trim().toUpperCase();
  return code.length === CODE_LENGTH && [...code].every((char) => ALPHABET.includes(char)) ? code : null;
}

export const plateInput = z.object({
  id: z.string().min(1).max(64).optional(),
  label: z.string().trim().min(2).max(60),
  area: z.string().trim().min(2).max(40).regex(/^\D+$/, 'Use a neighborhood, not an address.'),
  /** Finds the spot and is not kept. Needed for a new plate, or one that moved. */
  address: z.string().trim().min(5).max(300).optional(),
}).strict();

type Point = { lat: number; lng: number };
/** About a block, so the distances guests see can't lead back to a door. */
const nearly = (degrees: number): number => Math.round(degrees * 1000) / 1000;

/** Adds a plate, or changes one. Null when there is none to change. */
export async function savePlate(
  input: { id?: string; label: string; area: string; spot: (Point & { timeZone: string }) | null; adminId: string },
): Promise<{ id: string; code: string } | null> {
  const { id, label, area, spot, adminId } = input;
  const place = spot && { lat: nearly(spot.lat), lng: nearly(spot.lng), timeZone: spot.timeZone };
  if (id) {
    const { count } = await db.travelerPlate.updateMany({ where: { id, removedAt: null }, data: { label, area, ...place } });
    return count ? db.travelerPlate.findUnique({ where: { id }, select: { id: true, code: true } }) : null;
  }
  if (!place) return null;
  for (let attempt = 0; ; attempt++) {
    const code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    try {
      return await db.travelerPlate.create({ data: { code, label, area, ...place, createdByUserId: adminId }, select: { id: true, code: true } });
    } catch (err) {
      if (attempt >= 4 || !(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
    }
  }
}

/** Turns a plate's code off. Its counts are kept. */
export async function removePlate(id: string, now: Date = new Date()): Promise<boolean> {
  const { count } = await db.travelerPlate.updateMany({ where: { id, removedAt: null }, data: { removedAt: now } });
  return count === 1;
}

export async function plateList() {
  const rows = await db.travelerPlate.findMany({ where: { removedAt: null }, orderBy: { createdAt: 'desc' }, take: 500 });
  return rows.map((row) => ({
    id: row.id, code: row.code, label: row.label, area: row.area, scans: row.scans, taps: row.taps,
    lastScannedAt: row.lastScannedAt?.toISOString() ?? null,
  }));
}

/** Counts a visit or a tap, with nothing about the guest. */
export async function notePlate(code: string, event: 'scan' | 'tap', now: Date = new Date()): Promise<boolean> {
  const { count } = await db.travelerPlate.updateMany({
    where: { code, removedAt: null },
    data: event === 'scan' ? { scans: { increment: 1 }, lastScannedAt: now } : { taps: { increment: 1 } },
  });
  return count === 1;
}

// ─── What is near ───────────────────────────────────────────────────

/** The page's filters. Something can be under more than one. */
export type PlateGroup = 'eat' | 'drinks' | 'events' | 'day' | 'night';

/** The listed categories a traveler can walk into. Stays, parking, party halls and services are left out. */
const CATEGORY_GROUPS: Partial<Record<ListedCategory, PlateGroup[]>> = {
  restaurant: ['eat'], cafe: ['eat'], coffee: ['eat'], market: ['eat', 'day'],
  bar: ['drinks', 'night'], club: ['drinks', 'events', 'night'],
  music: ['events', 'night'], entertainment: ['events', 'night'], event: ['events'],
  attraction: ['day'], museum: ['day'], tour: ['day'], park: ['day'], outdoor: ['day'], sports: ['day'], retail: ['day'],
};

/** Day until 5 PM and night until 5 AM, by the clock at the stay. */
function dayOrNight(startsAt: Date, zone: string): PlateGroup {
  const hour = new Date(startsAt.getTime() + zoneOffsetMinutes(startsAt, zone) * 60_000).getUTCHours();
  return hour >= 5 && hour < 17 ? 'day' : 'night';
}

/** An activity is under what it is, the kind of place it is at, and day or night by when it starts: a late opening at a museum is for tonight. */
function activityGroups(what: 'eat' | 'events', category: string | null, startsAt: Date | null, zone: string): PlateGroup[] {
  const place = (CATEGORY_GROUPS[category as ListedCategory] ?? []).filter((group) => group !== 'day' && group !== 'night');
  return [...new Set<PlateGroup>([what, ...place, ...(startsAt ? [dayOrNight(startsAt, zone)] : [])])];
}

/** Straight-line miles, and the minutes to walk or drive them by street. Always shown as an estimate. */
function travelFrom(from: Point, to: Point) {
  const [a, b] = [from, to].map(({ lat, lng }) => ({ latitude: lat, longitude: lng }));
  const meters = distanceMeters(a, b);
  const byStreet = meters * 1.3;
  const mode = travelModeFor(byStreet);
  return { miles: Math.round((meters / METERS_PER_MILE) * 10) / 10, minutes: Math.max(1, Math.ceil(byStreet / (mode === 'walk' ? 80 : 400))), mode };
}

/** Venue promos and ticketed events in the next week, soonest first and then nearest. A show is there once, or once by day and once by night. */
async function activitiesNear(at: Point, zone: string, now: Date) {
  const window = eventWindow({ when: 'this_week', holiday: null }, now, zone);
  const [promos, ticketed] = await Promise.all([
    livePromos(window.endsAt, now, { area: boundingBoxWhere(at.lat, at.lng, ACTIVITY_MILES) }),
    // Promos and places still show when Ticketmaster is down.
    ticketmasterEvents(at, window, []).catch(() => []),
  ]);
  const posted = promos.map((promo) => ({
    id: promo.id, source: 'promo' as const, kind: promo.kind as string, title: promo.title, details: promo.details,
    venueName: promo.venue.name, address: promo.venue.address as string | null, lat: promo.venue.lat, lng: promo.venue.lng,
    startsAt: promo.startsAt, endsAt: promo.endsAt as string | null, timeKnown: true, timeZone: promo.timeZone,
    price: null as string | null, photoUrl: promo.photoUrl, action: promo.action && { label: promo.action.label, url: promo.action.url },
    groups: activityGroups(promo.kind === 'food' ? 'eat' : 'events', promo.venue.category, new Date(promo.startsAt), zone),
  }));
  const listed = ticketed.flatMap((event) => {
    if (event.lat === null || event.lng === null || !event.venueName || event.startsAt <= now || NOT_AN_EVENT.test(event.title)) return [];
    return [{
      id: event.id, source: 'ticketmaster' as const, kind: eventCategory(event.tags) as string, title: event.title, details: null,
      venueName: event.venueName, address: event.address, lat: event.lat, lng: event.lng,
      startsAt: event.startsAt.toISOString(), endsAt: null, timeKnown: event.timeKnown, timeZone: event.timeZone ?? zone,
      price: event.price, photoUrl: event.imageUrl, action: event.url ? { label: 'Get tickets', url: event.url } : null,
      groups: activityGroups('events', null, event.timeKnown ? event.startsAt : null, zone),
    }];
  });
  const soonest = [...posted, ...listed].map((activity) => ({ ...activity, ...travelFrom(at, activity) }))
    .filter((activity) => activity.miles <= ACTIVITY_MILES)
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.miles - b.miles);
  const shows = new Map<string, (typeof soonest)[number] & { moreDates: number }>();
  for (const activity of withoutRepeats(soonest, ({ title, venueName, startsAt }) => ({ title, venue: venueName, start: startsAt }))) {
    const show = `${plainName(activity.title)}|${plainName(activity.venueName)}|${activity.groups.find((group) => group === 'day' || group === 'night')}`;
    const first = shows.get(show);
    if (first) first.moreDates += 1;
    else shows.set(show, { ...activity, moreDates: 0 });
  }
  return [...shows.values()].slice(0, LIST_LIMIT);
}

/** Listed places to walk into, nearest first, each name once. */
async function placesNear(at: Point) {
  const rows = await db.venue.findMany({
    where: { discoverable: true, onlineOnly: false, category: { in: Object.keys(CATEGORY_GROUPS) }, ...boundingBoxWhere(at.lat, at.lng, PLACE_MILES) },
    select: listedVenueSelect,
  });
  const names = new Set<string>();
  return rows.map((row) => {
    const booking = listedBooking(row);
    return {
      id: row.id, name: row.name, category: row.category, address: row.address, lat: row.lat, lng: row.lng,
      groups: CATEGORY_GROUPS[row.category as ListedCategory] ?? [], photoUrl: listedCover(row),
      action: booking && { label: `Book on ${booking.label}`, url: booking.url }, ...travelFrom(at, row),
    };
  }).filter((place) => place.miles <= PLACE_MILES)
    .sort((a, b) => a.miles - b.miles || a.name.localeCompare(b.name))
    .filter((place) => !names.has(plainName(place.name)) && names.add(plainName(place.name)))
    .slice(0, LIST_LIMIT);
}

/** The page a plate opens, or null when its code is not in use. Never its label or position. */
export async function openPlate(code: string, now: Date = new Date()) {
  const plate = await db.travelerPlate.findFirst({
    where: { code, removedAt: null }, select: { area: true, lat: true, lng: true, timeZone: true },
  });
  if (!plate) return null;
  const [activities, places] = await Promise.all([activitiesNear(plate, plate.timeZone, now), placesNear(plate)]);
  return { area: plate.area, timeZone: plate.timeZone, activities, places };
}
