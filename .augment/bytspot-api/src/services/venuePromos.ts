import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { config } from '../config';
import { db } from '../lib/db';
import { zoneOffsetMinutes } from '../vendor/availability';
import { deleteVendorObject, nextMediaId, objectStoreConfigured, writeVendorObject } from '../vendor/mediaStore';
import { LAUNCH_TIME_ZONE } from './areaTimeZone';
import { tonightWindow } from './conciergeSuggestions';
import { tableBookingLinkFrom } from './tableBookingLinks';

/** What is on at listed places, posted by the Bytspot team or by the venue once Bytspot approves it. */

export const PROMO_KINDS = ['dj', 'live_music', 'food', 'game_night', 'theme_night', 'event'] as const;
export const PROMO_ACTIONS = ['none', 'rsvp', 'tickets', 'table'] as const;
export const PROMO_EVENTS = ['view', 'open', 'action'] as const;
export const PROMO_SURFACES = ['home', 'map', 'discover', 'link', 'tv'] as const;
export type PromoEvent = (typeof PROMO_EVENTS)[number];
export type PromoSurface = (typeof PROMO_SURFACES)[number];

const HOUR_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;
export const PROMO_MAX_HOURS = 16;
/** How many times a weekly one comes round again before it has to be saved again, so a night that stopped doesn't stay listed. */
export const REPEAT_WEEKS = 12;
/** More than a few hundred venues post in a week. */
const READ_LIMIT = 1000;

const DRINK = /\b(?:drinks?|drinking|booze|alcohol|liquors?|cocktails?|martinis?|margaritas?|margs?|mimosas?|mojitos?|daiquiris?|palomas?|negronis?|mules?|highballs?|spritz(?:es)?|sangrias?|shots?|beers?|brews?|lagers?|ipas?|pints?|drafts|draughts?|kegs?|pitchers?|seltzers?|ciders?|wines?|vino|champagne|prosecco|bubbly|sake|soju|vodka|tequila|mezcal|whiske?ys?|bourbon|scotch|rum|gin|cognac|hennessy|bottles?|wells|bar tabs?)\b/;
const COUNT = '(?:\\d+|one|two|three|four|five|six)';
const DEAL = new RegExp(`[$%\u00a2]|\\b(?:free|comped|complimentary|on the house|on us|half(?! time)|(?<!kick )off|deals?|specials?|promo(?:s|tions?)?|discount(?:s|ed)?|cheap(?:er|est)?|reduced|bogo|b1g1|buy (?:one|two|1|2)|get one|bottomless|endless|unlimited|all you can|includ(?:es|ed|ing)|pric(?:e|es|ed|ing)|dollars?|bucks?|cents?|penny|${COUNT} ?(?:for|x) ?${COUNT}|${COUNT} 4 ${COUNT})\\b`);
/** Drink deals whichever words are around them. */
const ALWAYS = /\b(?:happy hours?|open bar|drink tickets?|bottomless brunch)\b/;
export const DRINK_DEAL_MESSAGE = "Leave out drink prices and deals for now. If a price or the word free is about entry or food, don't mention drinks in the same post.";

/** Drink discounts stay out until a Georgia alcohol lawyer confirms the rules. A hyphen reads as a space, so "2-for-1" is "2 for 1". */
export function namesDrinkDeal(text: string): boolean {
  const said = text.toLowerCase().replace(/[\s\-\u2010-\u2015\u2212]+/g, ' ');
  return ALWAYS.test(said) || (DRINK.test(said) && DEAL.test(said));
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
  /** On again every week at the same time, for REPEAT_WEEKS. */
  repeats: z.boolean().default(false),
}).strict().superRefine((promo, ctx) => {
  const refuse = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  const length = promo.endsAt.getTime() - promo.startsAt.getTime();
  if (length <= 0) refuse('endsAt', 'The end must be after the start.');
  if (length > PROMO_MAX_HOURS * HOUR_MS) refuse('endsAt', `Each one can run up to ${PROMO_MAX_HOURS} hours. Add one for each night.`);
  const needsLink = promo.action === 'rsvp' || promo.action === 'tickets';
  if (needsLink && !promo.actionUrl) refuse('actionUrl', 'Paste the link this button opens.');
  if (!needsLink && promo.actionUrl) refuse('actionUrl', 'This button does not use a link.');
  if (namesDrinkDeal(`${promo.title} ${promo.details ?? ''}`)) refuse('title', DRINK_DEAL_MESSAGE);
});

/** What is stored for a checked promo. */
export function promoFields({ venueId, kind, title, details, startsAt, endsAt, action, actionUrl, repeats }: z.infer<typeof promoInput>) {
  return {
    venueId, kind, title, details: details || null, startsAt, endsAt, action, actionUrl: actionUrl ?? null,
    repeatsUntil: repeats ? weeksLater(endsAt, REPEAT_WEEKS) : null,
  };
}

/** Why a promo can't go on this place, or null when it can. */
export async function promoPlaceProblem(venueId: string, action: string): Promise<'not-listed' | 'no-booking-link' | null> {
  const venue = await db.venue.findFirst({
    where: { id: venueId, discoverable: true, onlineOnly: false },
    select: { bookingProvider: true, bookingUrl: true, bookingCheckedAt: true, bookingExpiresAt: true },
  });
  if (!venue) return 'not-listed';
  return action === 'table' && !tableBookingLinkFrom(venue.bookingProvider, venue.bookingUrl, venue.bookingCheckedAt, venue.bookingExpiresAt)
    ? 'no-booking-link' : null;
}

// ─── Weekly promos ──────────────────────────────────────────────────

/** The same clock time some weeks on at the venue, across a daylight-saving change. */
function weeksLater(at: Date, weeks: number): Date {
  const moved = new Date(at.getTime() + weeks * WEEK_MS);
  return new Date(moved.getTime() + (zoneOffsetMinutes(at, LAUNCH_TIME_ZONE) - zoneOffsetMinutes(moved, LAUNCH_TIME_ZONE)) * 60_000);
}

type Timed = { startsAt: Date; endsAt: Date; repeatsUntil: Date | null };

/** How many weeks it comes round again for, and the time it is on some weeks after its first. */
const weeksOf = ({ endsAt, repeatsUntil }: Timed) => (repeatsUntil ? Math.round((repeatsUntil.getTime() - endsAt.getTime()) / WEEK_MS) : 0);
const runAfter = ({ startsAt, endsAt }: Timed, weeks: number) => ({ startsAt: weeksLater(startsAt, weeks), endsAt: weeksLater(endsAt, weeks) });

/** Each time a promo is on, first to last. One that doesn't repeat is on once. */
const runsOf = (promo: Timed) => Array.from({ length: weeksOf(promo) + 1 }, (_, week) => runAfter(promo, week));

/** A promo at the time it is on now or next. Once it is over, at the last time it was on. */
export function currentRun<T extends Timed>(promo: T, now: Date): T {
  if (!promo.repeatsUntil || promo.endsAt > now) return promo;
  const last = weeksOf(promo);
  // Straight to this week: every guest's Home reads this for every weekly promo.
  let week = Math.floor((now.getTime() - promo.endsAt.getTime()) / WEEK_MS);
  while (week < last && runAfter(promo, week).endsAt <= now) week += 1;
  return { ...promo, ...runAfter(promo, Math.min(week, last)) };
}

/** Still to come or on now, this week or a later one. */
export const notOver = (now: Date) => ({ OR: [{ endsAt: { gt: now } }, { repeatsUntil: { gt: now } }] }) satisfies Prisma.VenuePromoWhereInput;

export function promoPhotoUrl(id: string): string {
  return `${config.publicApiUrl}/media/promo/${encodeURIComponent(id)}`;
}

/** Stores a checked photo and returns its row. A new id each time, so a replaced photo is never served from a cache. */
export async function storePromoPhoto({ bytes, mimeType }: { bytes: Buffer; mimeType: string }) {
  const id = nextMediaId();
  const storageKey = objectStoreConfigured() ? `promo/${id}` : null;
  if (storageKey) await writeVendorObject({ key: storageKey, bytes, mimeType });
  return { id, mimeType, bytes: storageKey ? null : Uint8Array.from(bytes), byteSize: bytes.length, storageKey };
}
export const dropPromoPhoto = deleteVendorObject;

/** Live, not over, at a place guests can visit, and not from a business Bytspot has paused or closed. */
export function visiblePromoWhere(now: Date) {
  return {
    state: 'live', AND: [notOver(now), { OR: [{ sellerId: null }, { seller: { state: { notIn: ['SUSPENDED', 'CLOSED'] } } }] }],
    venue: { discoverable: true, onlineOnly: false },
  } satisfies Prisma.VenuePromoWhereInput;
}

const GUEST_SELECT = {
  id: true, kind: true, title: true, details: true, startsAt: true, endsAt: true, repeatsUntil: true, action: true, actionUrl: true,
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

/** Promos on now or starting before `until`, soonest first, at one venue or those in an area. A weekly one is there once, at its next time. */
export async function livePromos(until: Date, now: Date, at: { venueId?: string; area?: Prisma.VenueWhereInput } = {}): Promise<GuestPromo[]> {
  const visible = visiblePromoWhere(now);
  const rows = await db.venuePromo.findMany({
    where: { ...visible, ...(at.venueId ? { venueId: at.venueId } : {}), venue: { ...at.area, ...visible.venue }, startsAt: { lt: until } },
    select: GUEST_SELECT,
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    take: READ_LIMIT,
  });
  return rows.map((row) => currentRun(row, now)).filter((row) => row.endsAt > now && row.startsAt < until)
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime()).map(guestPromo);
}

export async function promoById(id: string, now: Date = new Date()): Promise<GuestPromo | null> {
  const row = await db.venuePromo.findFirst({ where: { ...visiblePromoWhere(now), id }, select: GUEST_SELECT });
  return row && guestPromo(currentRun(row, now));
}

/** One venue's promos for its own screen, soonest first. */
export async function venuePromos(venueId: string, until: Date, now: Date = new Date()): Promise<GuestPromo[]> {
  return (await livePromos(until, now, { venueId })).slice(0, 12);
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
export async function promoNumbers(promos: ({ id: string; venueId: string } & Timed)[]): Promise<Map<string, PromoNumbers>> {
  if (!promos.length) return new Map();
  const runs = new Map(promos.map((promo) => [promo.id, runsOf(promo)]));
  const [events, checkIns, plays] = await Promise.all([
    db.venuePromoEvent.groupBy({ by: ['promoId', 'event', 'surface'], where: { promoId: { in: promos.map((p) => p.id) } }, _count: { _all: true } }),
    db.checkIn.findMany({
      where: { proof: { not: 'self_reported' }, OR: promos.map((p) => ({ venueId: p.venueId, createdAt: { gte: p.startsAt, lt: p.repeatsUntil ?? p.endsAt } })) },
      select: { venueId: true, userId: true, createdAt: true },
    }),
    db.tvPlay.groupBy({ by: ['promoId'], where: { promoId: { in: promos.map((p) => p.id) } }, _count: { _all: true } }),
  ]);
  return new Map(promos.map((promo) => {
    const mine = events.filter((e) => e.promoId === promo.id);
    const sum = (rows: typeof mine) => rows.reduce((total, row) => total + row._count._all, 0);
    const came = checkIns.filter((c) => c.venueId === promo.venueId && runs.get(promo.id)!.some((run) => c.createdAt >= run.startsAt && c.createdAt < run.endsAt));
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
