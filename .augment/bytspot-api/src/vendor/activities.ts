import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { db } from '../lib/db';
import { LAUNCH_TIME_ZONE } from '../services/areaTimeZone';
import {
  currentRun, dropPromoPhoto, notOver, PROMO_ACTIONS, PROMO_KINDS, promoFields, promoInput, promoPhotoUrl, promoPlaceProblem, storePromoPhoto,
} from '../services/venuePromos';
import { MEDIA_REFUSALS, parseVendorMediaDataUri } from './media';
import { ticketTimes } from './tickets';

/**
 * What a venue posts for itself: one photo, what is on and when, once or every
 * week. Guests see it only after Bytspot approves it, and every change goes
 * back for approval. It is a promo like the team's own, so it reaches Home, the
 * Map, Bytspot TV and the traveler page the same way.
 */

/** Enough for a full month, and few enough that one place can't fill the list. */
export const ACTIVITY_LIMIT = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

const NOT_CONNECTED = "Bytspot hasn't connected this place to its listing yet. Ask Bytspot to connect it, then try again.";

export class ActivityRefused extends Error {
  constructor(readonly blockers: string[], readonly status: 400 | 404 | 409 = 400) {
    super(blockers.join('; '));
  }
}

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const activityInput = z.object({
  locationId: z.string().trim().min(1).max(64),
  kind: z.enum(PROMO_KINDS),
  title: z.string().max(200),
  details: z.string().max(1000).optional(),
  /** The date and times at the place. An end at or before the start is the next day. */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startTime: clock,
  endTime: clock,
  repeats: z.boolean().default(false),
  action: z.enum(PROMO_ACTIONS).default('none'),
  actionUrl: z.string().max(1000).optional(),
  /** A data URI. Needed the first time; a change may keep the photo it has. */
  photo: z.string().min(32).max(4_000_000).optional(),
}).strict();
export type ActivityInput = z.infer<typeof activityInput>;

/** A business's places it may post for: active, and linked by Bytspot to a listed place guests can visit. */
const postable = (sellerId: string) => ({
  sellerId, state: 'ACTIVE', menuVenue: { discoverable: true, onlineOnly: false },
}) satisfies Prisma.VendorLocationWhereInput;

const INCLUDE = { photo: { select: { id: true, storageKey: true } }, venue: { select: { name: true, menuLocation: { select: { id: true, sellerId: true } } } } } as const;
type Row = Prisma.VenuePromoGetPayload<{ include: typeof INCLUDE }>;

const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: LAUNCH_TIME_ZONE });
const CLOCK = new Intl.DateTimeFormat('en-GB', { timeZone: LAUNCH_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function activityDto(stored: Row, now: Date) {
  const row = currentRun(stored, now);
  const location = row.venue.menuLocation;
  return {
    id: row.id, locationId: location && location.sellerId === row.sellerId ? location.id : null, place: row.venue.name, kind: row.kind, title: row.title, details: row.details,
    date: DAY.format(row.startsAt), startTime: CLOCK.format(row.startsAt), endTime: CLOCK.format(row.endsAt),
    startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(), timezone: LAUNCH_TIME_ZONE,
    repeatsUntil: row.repeatsUntil?.toISOString() ?? null, action: row.action, actionUrl: row.actionUrl,
    photoUrl: row.photo ? promoPhotoUrl(row.photo.id) : null, state: row.endsAt <= now ? 'ended' : row.state, reviewNote: row.reviewNote,
  };
}
export type ActivityDto = ReturnType<typeof activityDto>;

/** A business's activities, soonest first with ended ones last, and the places it can post for. */
export async function listActivities(sellerId: string, now: Date = new Date()) {
  const [rows, places] = await Promise.all([
    db.venuePromo.findMany({
      where: { sellerId, state: { not: 'removed' }, ...notOver(new Date(now.getTime() - 30 * DAY_MS)) }, include: INCLUDE, take: 500,
    }),
    db.vendorLocation.findMany({ where: postable(sellerId), select: { id: true, menuVenue: { select: { name: true } } }, orderBy: { createdAt: 'asc' } }),
  ]);
  const activities = rows.map((row) => activityDto(row, now)).sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  return {
    activities: [...activities.filter((a) => a.state !== 'ended'), ...activities.filter((a) => a.state === 'ended').reverse()],
    places: places.map((place) => ({ id: place.id, name: place.menuVenue!.name })),
  };
}

/** Checks everything that needs no write. The rules are the team's own. `id` is the one being changed, so it isn't counted twice. */
async function checked(sellerId: string, input: ActivityInput, now: Date, id?: string) {
  const place = await db.vendorLocation.findFirst({ where: { ...postable(sellerId), id: input.locationId }, select: { menuVenueId: true } });
  if (!place?.menuVenueId) throw new ActivityRefused([NOT_CONNECTED], 409);
  const { startsAt, endsAt } = ticketTimes(input, LAUNCH_TIME_ZONE);
  const parsed = promoInput.safeParse({
    venueId: place.menuVenueId, kind: input.kind, title: input.title, ...(input.details?.trim() ? { details: input.details } : {}),
    startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), action: input.action, repeats: input.repeats,
    ...(input.actionUrl?.trim() ? { actionUrl: input.actionUrl } : {}),
  });
  if (!parsed.success) {
    const said = parsed.error.issues.map((issue) => (issue.path[0] === 'title' && issue.code !== 'custom' ? 'Give it a name of 3 to 60 characters.'
      : issue.path[0] === 'details' ? 'Keep the details under 240 characters.' : issue.message));
    throw new ActivityRefused([...new Set(said)]);
  }
  if (endsAt <= now) throw new ActivityRefused(['That time has passed. Pick a later date.']);
  const problem = await promoPlaceProblem(place.menuVenueId, input.action);
  if (problem) throw new ActivityRefused([problem === 'not-listed' ? NOT_CONNECTED : 'Bytspot has no booking link for this place yet. Pick another button.'], 409);
  const photo = input.photo === undefined ? null : parseVendorMediaDataUri('cover', input.photo);
  if (photo && !photo.ok) throw new ActivityRefused([MEDIA_REFUSALS[photo.reason]]);
  const open = await db.venuePromo.count({
    where: { sellerId, venueId: place.menuVenueId, state: { in: ['pending', 'live', 'paused'] }, ...(id ? { id: { not: id } } : {}), ...notOver(now) },
  });
  if (open >= ACTIVITY_LIMIT) throw new ActivityRefused([`You can have ${ACTIVITY_LIMIT} at a time. Remove one first.`], 409);
  return { fields: promoFields(parsed.data), photo };
}

/** Sends a new activity for approval. */
export async function createActivity(sellerId: string, userId: string, input: ActivityInput, now: Date = new Date()): Promise<ActivityDto> {
  const { fields, photo } = await checked(sellerId, input, now);
  if (!photo) throw new ActivityRefused(['Add a photo.']);
  const file = await storePromoPhoto(photo);
  try {
    return activityDto(await db.venuePromo.create({
      data: { ...fields, sellerId, createdByUserId: userId, state: 'pending', photo: { create: file } }, include: INCLUDE,
    }), now);
  } catch (err) {
    await dropPromoPhoto(file.storageKey);
    throw err;
  }
}

/** Changes an activity and sends it for approval again. Guests don't see it until then. */
export async function editActivity(sellerId: string, id: string, input: ActivityInput, now: Date = new Date()): Promise<ActivityDto> {
  const mine = { id, sellerId, state: { not: 'removed' } };
  const before = await db.venuePromo.findFirst({ where: mine, include: INCLUDE });
  if (!before) throw new ActivityRefused(['That activity is not here.'], 404);
  const { fields, photo } = await checked(sellerId, input, now, id);
  const file = photo && await storePromoPhoto(photo);
  let saved: Row;
  try {
    saved = await db.venuePromo.update({
      where: mine, include: INCLUDE,
      data: { ...fields, state: 'pending', reviewNote: null, ...(file ? { photo: { upsert: { create: file, update: file } } } : {}) },
    });
  } catch (err) {
    await dropPromoPhoto(file?.storageKey);
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') throw new ActivityRefused(['That activity is not here.'], 404);
    throw err;
  }
  if (file) await dropPromoPhoto(before.photo?.storageKey);
  return activityDto(saved, now);
}

/** Takes an activity down at once. False when it is not this business's. */
export async function removeActivity(sellerId: string, id: string): Promise<boolean> {
  const { count } = await db.venuePromo.updateMany({ where: { id, sellerId, state: { not: 'removed' } }, data: { state: 'removed' } });
  return count === 1;
}
