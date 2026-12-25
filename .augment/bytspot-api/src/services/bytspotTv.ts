import { createHash, randomBytes, randomInt } from 'crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { db } from '../lib/db';
import { venuePromos } from './venuePromos';

/** Bytspot TV: a web page on a venue's TV that plays that venue's promos. */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
export const PAIRING_MINUTES = 30;
/** The TV syncs every minute, so three missed calls read as offline. */
export const ONLINE_MS = 3 * MINUTE_MS;
/** How far ahead a TV shows its venue's promos. */
export const TV_AHEAD_DAYS = 14;
/** Plays a TV kept while offline are taken for this long. */
const PLAY_AGE_MS = 7 * DAY_MS;

// No 0/O, 1/I/L: the code is read off a TV across a bar.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;

export const tvPlayInput = z.object({
  playId: z.uuid(),
  promoId: z.string().min(1).max(64),
  startedAt: z.iso.datetime().transform((value) => new Date(value)),
  durationMs: z.number().int().min(1_000).max(120_000),
}).strict();
export type TvPlayInput = z.infer<typeof tvPlayInput>;

export function hashScreenToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function newCode(): string {
  return Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
}

/** A new TV: its secret, and the code to type in Admin. Codes nobody used are cleared here. */
export async function startScreen(now: Date = new Date()) {
  await db.tvScreen.deleteMany({ where: { pairedAt: null, pairingExpiresAt: { lt: now } } });
  const token = randomBytes(32).toString('base64url');
  const pairingExpiresAt = new Date(now.getTime() + PAIRING_MINUTES * MINUTE_MS);
  for (let attempt = 0; ; attempt++) {
    const code = newCode();
    try {
      await db.tvScreen.create({ data: { tokenHash: hashScreenToken(token), pairingCode: code, pairingExpiresAt } });
      return { token, code };
    } catch (err) {
      if (attempt >= 4 || !(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
    }
  }
}

/** Gives the TV showing `code` a venue. False when the code is wrong or has expired. */
export async function pairScreen(input: { code: string; venueId: string; label: string; adminId: string }, now: Date = new Date()): Promise<boolean> {
  const { count } = await db.tvScreen.updateMany({
    where: { pairingCode: input.code, pairedAt: null, pairingExpiresAt: { gt: now } },
    data: { venueId: input.venueId, label: input.label, pairedAt: now, pairedByUserId: input.adminId, pairingCode: null, pairingExpiresAt: null },
  });
  return count === 1;
}

/** Stops a TV. Its secret no longer works, and what it played is kept. */
export async function removeScreen(id: string, now: Date = new Date()): Promise<boolean> {
  const { count } = await db.tvScreen.updateMany({ where: { id, pairedAt: { not: null }, removedAt: null }, data: { removedAt: now, tokenHash: null } });
  return count === 1;
}

/** Keeps plays of this venue's own promos from the last week, each once. */
async function savePlays(screen: { id: string; venueId: string }, plays: TvPlayInput[], now: Date): Promise<void> {
  const timely = plays.filter((p) => {
    const age = now.getTime() - p.startedAt.getTime();
    return age > -5 * MINUTE_MS && age < PLAY_AGE_MS;
  });
  if (!timely.length) return;
  const own = await db.venuePromo.findMany({
    where: { venueId: screen.venueId, id: { in: [...new Set(timely.map((p) => p.promoId))] } }, select: { id: true },
  });
  const ids = new Set(own.map((row) => row.id));
  const data = timely.filter((p) => ids.has(p.promoId)).map((p) => ({ ...p, screenId: screen.id }));
  if (data.length) await db.tvPlay.createMany({ data, skipDuplicates: true });
}

/** A TV's minute call: it reports what played and gets what to play. */
export async function syncScreen(token: string, plays: TvPlayInput[], now: Date = new Date()) {
  const screen = await db.tvScreen.findUnique({
    where: { tokenHash: hashScreenToken(token) },
    select: { id: true, venueId: true, pairingCode: true, pairingExpiresAt: true, removedAt: true, venue: { select: { name: true } } },
  });
  if (!screen || screen.removedAt) return { state: 'unknown' as const };
  if (!screen.venueId || !screen.venue) {
    if (!screen.pairingCode || !screen.pairingExpiresAt || screen.pairingExpiresAt <= now) return { state: 'unknown' as const };
    return { state: 'waiting' as const, code: screen.pairingCode };
  }
  await savePlays({ id: screen.id, venueId: screen.venueId }, plays, now);
  await db.tvScreen.updateMany({ where: { id: screen.id }, data: { lastSeenAt: now } });
  const promos = await venuePromos(screen.venueId, new Date(now.getTime() + TV_AHEAD_DAYS * DAY_MS), now);
  return {
    state: 'playing' as const,
    venueName: screen.venue.name,
    promos: promos.map(({ id, kind, title, details, startsAt, endsAt, timeZone, photoUrl, action }) => (
      { id, kind, title, details, startsAt, endsAt, timeZone, photoUrl, actionLabel: action?.label ?? null }
    )),
  };
}

export async function screenList(now: Date = new Date()) {
  const [screens, plays] = await Promise.all([
    db.tvScreen.findMany({
      where: { pairedAt: { not: null }, removedAt: null },
      select: { id: true, label: true, lastSeenAt: true, pairedAt: true, venue: { select: { name: true } } },
      orderBy: { pairedAt: 'desc' }, take: 500,
    }),
    db.tvPlay.groupBy({ by: ['screenId'], where: { startedAt: { gte: new Date(now.getTime() - DAY_MS) } }, _count: { _all: true } }),
  ]);
  const last24h = new Map(plays.map((row) => [row.screenId, row._count._all]));
  return screens.map((s) => ({
    id: s.id, label: s.label, venueName: s.venue?.name ?? '',
    online: s.lastSeenAt !== null && now.getTime() - s.lastSeenAt.getTime() < ONLINE_MS,
    lastSeenAt: s.lastSeenAt?.toISOString() ?? null, plays24h: last24h.get(s.id) ?? 0,
  }));
}
