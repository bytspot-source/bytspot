import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { config } from '../config';
import { db } from '../lib/db';
import { LAUNCH_TIME_ZONE } from './areaTimeZone';
import { tonightWindow } from './conciergeSuggestions';
import { tableBookingLinkFrom } from './tableBookingLinks';

/** Promos for listed bars and restaurants, posted by the Bytspot team. */

export const PROMO_KINDS = ['dj', 'live_music', 'food', 'game_night', 'theme_night'] as const;
export const PROMO_ACTIONS = ['none', 'rsvp', 'tickets', 'table'] as const;
export const PROMO_EVENTS = ['view', 'open', 'action'] as const;
export const PROMO_SURFACES = ['home', 'map', 'link', 'tv'] as const;
export type PromoEvent = (typeof PROMO_EVENTS)[number];
export type PromoSurface = (typeof PROMO_SURFACES)[number];

const HOUR_MS = 60 * 60 * 1000;
export const PROMO_MAX_HOURS = 16;

const DRINK = /\b(drinks?|cocktails?|margaritas?|mimosas?|beers?|wines?|shots?|liquor|vodka|tequila|whiske?y|rum|champagne|bottles?|pitchers?|sangria|well)\b/i;
const DEAL = /\$|%|\b(free|half|off|deals?|specials?|discount(ed)?|cheap|bogo|bottomless|unlimited|all you can|\d+\s*(for|4)\s*\d+)\b/i;

/** Drink discounts stay out until a Georgia alcohol lawyer confirms the rules. */
export function namesDrinkDeal(text: string): boolean {
  return /\bhappy hours?\b/i.test(text) || (DRINK.test(text) && DEAL.test(text));
}

const httpsUrl = z.string().trim().max(500).refine((raw) => {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && url.hostname.includes('.') && !url.username && !url.password;
  } catch { return false; }
}, 'Paste a full https link.');

export const promoInput = z.object({
  id: z.string().min(1).max(64).optional(),
  venueId: z.string().min(1).max(64),
  kind: z.enum(PROMO_KINDS),
  title: z.string().trim().min(3).max(60),
  details: z.string().trim().max(240).optional(),
  startsAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value)),
  endsAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value)),
  action: z.enum(PROMO_ACTIONS),
  actionUrl: httpsUrl.optional(),
}).strict().superRefine((promo, ctx) => {
  const refuse = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  const length = promo.endsAt.getTime() - promo.startsAt.getTime();
  if (length <= 0) refuse('endsAt', 'The end must be after the start.');
  if (length > PROMO_MAX_HOURS * HOUR_MS) refuse('endsAt', `A promo can run up to ${PROMO_MAX_HOURS} hours. Add one for each night.`);
  const needsLink = promo.action === 'rsvp' || promo.action === 'tickets';
  if (needsLink && !promo.actionUrl) refuse('actionUrl', 'Paste the link this button opens.');
  if (!needsLink && promo.actionUrl) refuse('actionUrl', 'This button does not use a link.');
  if (namesDrinkDeal(`${promo.title} ${promo.details ?? ''}`)) refuse('title', 'Leave out drink prices and discounts for now.');
});

export function promoPhotoUrl(id: string): string {
  return `${config.publicApiUrl}/media/promo/${encodeURIComponent(id)}`;
}

/** Live, not ended, and at a place guests can visit. */
export function visiblePromoWhere(now: Date) {
  return { state: 'live', endsAt: { gt: now }, venue: { discoverable: true, onlineOnly: false } } satisfies Prisma.VenuePromoWhereInput;
}

const GUEST_SELECT = {
  id: true, kind: true, title: true, details: true, startsAt: true, endsAt: true, action: true, actionUrl: true,
  photo: { select: { id: true } },
  venue: { select: {
    id: true, name: true, slug: true, address: true, lat: true, lng: true, category: true, googlePlaceId: true,
    bookingProvider: true, bookingUrl: true, bookingCheckedAt: true, bookingExpiresAt: true,
  } },
} satisfies Prisma.VenuePromoSelect;
type GuestRow = Prisma.VenuePromoGetPayload<{ select: typeof GUEST_SELECT }>;

/** The button a guest may tap, or null. A table button goes away with the venue's booking link. */
function actionFor(row: GuestRow): { kind: string; label: string; url: string } | null {
  if (row.action === 'table') {
    const { venue } = row;
    const link = tableBookingLinkFrom(venue.bookingProvider, venue.bookingUrl, venue.bookingCheckedAt, venue.bookingExpiresAt);
    return link && { kind: 'table', label: 'Request a table', url: link.url };
  }
  if (!row.actionUrl) return null;
  if (row.action === 'rsvp') return { kind: 'rsvp', label: 'RSVP', url: row.actionUrl };
  return row.action === 'tickets' ? { kind: 'tickets', label: 'Get tickets', url: row.actionUrl } : null;
}

export function guestPromo(row: GuestRow) {
  const { id, name, slug, address, lat, lng, category, googlePlaceId } = row.venue;
  return {
    id: row.id, kind: row.kind, title: row.title, details: row.details,
    startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(), timeZone: LAUNCH_TIME_ZONE,
    photoUrl: row.photo ? promoPhotoUrl(row.photo.id) : null,
    action: actionFor(row),
    venue: { id, name, slug, address, lat, lng, category, googlePlaceId },
  };
}
export type GuestPromo = ReturnType<typeof guestPromo>;

/** Tonight's promos, soonest first, one for each venue so no place fills the row. */
export async function tonightPromos(now: Date = new Date()): Promise<GuestPromo[]> {
  return promosBetween(tonightWindow(now).endsAt, now);
}

/** Promos on now or starting before `until`, soonest first, one for each venue. */
export async function promosBetween(until: Date, now: Date = new Date()): Promise<GuestPromo[]> {
  const seen = new Set<string>();
  return (await livePromos(until, now)).filter(({ venue }) => !seen.has(venue.id) && seen.add(venue.id));
}

/** Promos on now or starting before `until`, soonest first, at the venues `where` allows. */
export async function livePromos(until: Date, now: Date, where: Prisma.VenueWhereInput = {}, take = 200): Promise<GuestPromo[]> {
  const visible = visiblePromoWhere(now);
  const rows = await db.venuePromo.findMany({
    where: { ...visible, venue: { ...where, ...visible.venue }, startsAt: { lt: until } },
    select: GUEST_SELECT,
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    take,
  });
  return rows.map(guestPromo);
}

export async function promoById(id: string, now: Date = new Date()): Promise<GuestPromo | null> {
  const row = await db.venuePromo.findFirst({ where: { ...visiblePromoWhere(now), id }, select: GUEST_SELECT });
  return row && guestPromo(row);
}

/** One venue's promos for its own screen, soonest first. */
export async function venuePromos(venueId: string, until: Date, now: Date = new Date()): Promise<GuestPromo[]> {
  const rows = await db.venuePromo.findMany({
    where: { ...visiblePromoWhere(now), venueId, startsAt: { lt: until } },
    select: GUEST_SELECT, orderBy: [{ startsAt: 'asc' }, { id: 'asc' }], take: 12,
  });
  return rows.map(guestPromo);
}

/** Counts events on promos guests can see now; anything else is dropped. */
export async function notePromoEvents(events: { promoId: string; event: PromoEvent; surface: PromoSurface }[], now: Date = new Date()): Promise<number> {
  const known = await db.venuePromo.findMany({
    where: { ...visiblePromoWhere(now), id: { in: [...new Set(events.map((e) => e.promoId))] } }, select: { id: true },
  });
  const ids = new Set(known.map((row) => row.id));
  const data = events.filter((e) => ids.has(e.promoId));
  if (data.length) await db.venuePromoEvent.createMany({ data });
  return data.length;
}

export interface PromoNumbers { views: number; opens: number; scans: number; actions: number; checkIns: number; plays: number }

/**
 * Counts for Admin. Check-ins are different members proven to be at the venue
 * while the promo ran. They show who came, not that the promo brought them.
 */
export async function promoNumbers(promos: { id: string; venueId: string; startsAt: Date; endsAt: Date }[]): Promise<Map<string, PromoNumbers>> {
  if (!promos.length) return new Map();
  const [events, checkIns, plays] = await Promise.all([
    db.venuePromoEvent.groupBy({ by: ['promoId', 'event', 'surface'], where: { promoId: { in: promos.map((p) => p.id) } }, _count: { _all: true } }),
    db.checkIn.findMany({
      where: { proof: { not: 'self_reported' }, OR: promos.map((p) => ({ venueId: p.venueId, createdAt: { gte: p.startsAt, lt: p.endsAt } })) },
      select: { venueId: true, userId: true, createdAt: true },
    }),
    db.tvPlay.groupBy({ by: ['promoId'], where: { promoId: { in: promos.map((p) => p.id) } }, _count: { _all: true } }),
  ]);
  return new Map(promos.map((promo) => {
    const mine = events.filter((e) => e.promoId === promo.id);
    const sum = (rows: typeof mine) => rows.reduce((total, row) => total + row._count._all, 0);
    const came = checkIns.filter((c) => c.venueId === promo.venueId && c.createdAt >= promo.startsAt && c.createdAt < promo.endsAt);
    return [promo.id, {
      views: sum(mine.filter((e) => e.event === 'view')),
      opens: sum(mine.filter((e) => e.event === 'open' && e.surface !== 'tv')),
      scans: sum(mine.filter((e) => e.event === 'open' && e.surface === 'tv')),
      actions: sum(mine.filter((e) => e.event === 'action')),
      checkIns: new Set(came.map((c) => c.userId)).size,
      plays: plays.find((row) => row.promoId === promo.id)?._count._all ?? 0,
    }];
  }));
}
