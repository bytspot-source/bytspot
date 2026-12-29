import { Prisma, type VendorWelcomePage } from '@prisma/client';
import { z } from 'zod';
import { config } from '../config';
import { db } from '../lib/db';
import { captureError } from '../lib/observability';
import { listPlanStops } from '../services/planListedStops';
import { newPassCode } from './bookings';
import { distanceMiles } from './demand';
import { normalizePatchCode } from './patches';

/**
 * A host's welcome page: what a guest staying there needs, opened from a
 * printed QR code. One per place, and its code never changes, so a printed
 * card keeps working after every edit.
 *
 * The Wi-Fi password is not here on purpose. The console makes the Wi-Fi code
 * in the host's browser and never sends the password.
 */

export const FAVORITE_LIMIT = 8;
const NEARBY_MILES = 5;
const NEARBY_LIMIT = 6;
const NEARBY_CATEGORIES = new Set(['coffee', 'dining', 'nightlife', 'events', 'shopping', 'wellness', 'fitness']);

const favorite = z.object({
  name: z.string().trim().min(1).max(80),
  note: z.string().trim().max(160).default(''),
});
export type Favorite = z.infer<typeof favorite>;

const text = z.string().trim().max(2000).default('');

export const welcomePageInput = z.object({
  locationId: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(80),
  welcome: text,
  checkIn: text,
  houseRules: text,
  checkOut: text,
  phone: z.string().trim().max(40).default(''),
  favorites: z.array(favorite).max(FAVORITE_LIMIT).default([]),
  published: z.boolean(),
});
export type WelcomePageInput = z.infer<typeof welcomePageInput>;

export class WelcomePageRefused extends Error {
  constructor(readonly blockers: string[]) {
    super(blockers.join('; '));
  }
}

/** What is printed on the page's QR code. */
export function welcomePageUrl(code: string): string {
  return `${config.welcomePageBaseUrl}/welcome/${code}`;
}

function favoritesFrom(value: Prisma.JsonValue): Favorite[] {
  const parsed = z.array(favorite).safeParse(value);
  return parsed.success ? parsed.data : [];
}

function toDto(row: VendorWelcomePage) {
  return {
    locationId: row.locationId,
    url: welcomePageUrl(row.code),
    title: row.title,
    welcome: row.welcome ?? '',
    checkIn: row.checkIn ?? '',
    houseRules: row.houseRules ?? '',
    checkOut: row.checkOut ?? '',
    phone: row.phone ?? '',
    favorites: favoritesFrom(row.favorites),
    published: row.published,
    views: row.views,
  };
}
export type WelcomePageDto = ReturnType<typeof toDto>;

export async function listWelcomePages(sellerId: string): Promise<WelcomePageDto[]> {
  const rows = await db.vendorWelcomePage.findMany({ where: { sellerId }, orderBy: { createdAt: 'asc' } });
  return rows.map(toDto);
}

/** Digits a phone can dial, or undefined. */
function dialable(raw: string): string | undefined {
  const digits = raw.replace(/[()\s.-]/g, '');
  return /^\+?\d{7,15}$/.test(digits) ? digits : undefined;
}

export async function saveWelcomePage(sellerId: string, input: WelcomePageInput): Promise<WelcomePageDto> {
  if (input.phone && !dialable(input.phone)) throw new WelcomePageRefused(['That phone number does not look right']);
  const location = await db.vendorLocation.findFirst({
    where: { id: input.locationId, sellerId, state: { not: 'CLOSED' } },
    select: { id: true },
  });
  if (!location) throw new WelcomePageRefused(['Choose one of your places']);

  const data = {
    title: input.title,
    welcome: input.welcome || null,
    checkIn: input.checkIn || null,
    houseRules: input.houseRules || null,
    checkOut: input.checkOut || null,
    phone: input.phone || null,
    favorites: input.favorites,
    published: input.published,
  };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const row = await db.vendorWelcomePage.upsert({
        where: { locationId: location.id },
        create: { ...data, sellerId, locationId: location.id, code: newPassCode() },
        update: data,
      });
      return toDto(row);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') continue;
      throw err;
    }
  }
  throw new Error('Could not issue a unique welcome page code');
}

export interface OpenedWelcomePage extends Omit<WelcomePageDto, 'locationId' | 'published' | 'views' | 'url'> {
  phoneHref: string | null;
  lat: number;
  lng: number;
  nearby: { name: string; miles: number; lat: number; lng: number }[];
}

/** Places on Bytspot close to the stay. The page still opens when this fails. */
async function nearbyPlaces(at: { lat: number; lng: number }): Promise<OpenedWelcomePage['nearby']> {
  try {
    const { offerings } = await listPlanStops({ latitude: at.lat, longitude: at.lng });
    return offerings
      .flatMap((stop) => {
        if (stop.latitude === undefined || stop.longitude === undefined || !NEARBY_CATEGORIES.has(stop.category)) return [];
        const point = { lat: stop.latitude, lng: stop.longitude };
        const miles = distanceMiles({ latitude: at.lat, longitude: at.lng }, { latitude: stop.latitude, longitude: stop.longitude });
        return miles <= NEARBY_MILES ? [{ name: stop.title, miles, ...point }] : [];
      })
      .slice(0, NEARBY_LIMIT);
  } catch (err) {
    captureError(err, { route: 'welcome-page:nearby' });
    return [];
  }
}

/**
 * What a guest sees after scanning. Undefined for an unknown code, a page the
 * host turned off, or a business Bytspot has not approved or has paused. A
 * place paused for new bookings still shows it: guests may be staying there.
 */
export async function openWelcomePage(rawCode: unknown): Promise<OpenedWelcomePage | undefined> {
  const code = normalizePatchCode(rawCode);
  if (!code) return undefined;
  const row = await db.vendorWelcomePage.findFirst({
    where: {
      code,
      published: true,
      seller: { approvedAt: { not: null }, pausedAt: null, state: { notIn: ['SUSPENDED', 'CLOSED'] } },
      location: { state: { not: 'CLOSED' } },
    },
    include: { location: { select: { lat: true, lng: true } } },
  });
  if (!row) return undefined;
  await db.vendorWelcomePage
    .update({ where: { id: row.id }, data: { views: { increment: 1 } } })
    .catch((err: unknown) => captureError(err, { route: 'welcome-page:views' }));

  const { title, welcome, checkIn, houseRules, checkOut, phone, favorites } = toDto(row);
  return {
    title, welcome, checkIn, houseRules, checkOut, phone, favorites,
    phoneHref: dialable(phone) ?? null,
    ...row.location,
    nearby: await nearbyPlaces(row.location),
  };
}
