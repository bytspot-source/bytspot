import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { config } from '../config';
import { db } from '../lib/db';

/**
 * Taste of home: cultural food sellers a guest calls to order from. The guest
 * pays the seller in person, so nothing here is a booking or a payment.
 */

/** A listing the seller has not reconfirmed for this long is hidden. */
export const FOOD_FRESH_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The wording Georgia requires for food made in a home kitchen (O.C.G.A. 26-2-473). */
export const HOME_KITCHEN_NOTICE =
  'This product was produced at a residential property that is exempt from state inspection. This product may contain allergens.';

export const FOOD_CALL_SURFACES = ['home', 'discover', 'search'] as const;
export type FoodCallSurface = (typeof FOOD_CALL_SURFACES)[number];

const foodItem = z.object({
  name: z.string().trim().min(1).max(60),
  priceCents: z.number().int().min(0).max(1_000_000).nullable(),
}).strict();
export type FoodItem = z.infer<typeof foodItem>;
const foodItems = z.array(foodItem).min(1).max(20);

export const foodListingInput = z.object({
  id: z.string().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(80),
  cultureId: z.string().min(1).max(64),
  kind: z.enum(['home', 'licensed']),
  items: foodItems,
  orderDays: z.array(z.number().int().min(1).max(7)).min(1).max(7)
    .transform((days) => [...new Set(days)].sort((a, b) => a - b)),
  noticeHours: z.number().int().min(0).max(336),
  area: z.string().trim().min(2).max(60).refine((area) => !/\d/.test(area), 'Use a neighborhood, not an address.'),
  phone: z.string().trim().max(40),
  permitNumber: z.string().trim().max(60).optional(),
}).strict();
export type FoodListingInput = z.infer<typeof foodListingInput>;

export function foodPhotoUrl(id: string): string {
  return `${config.publicApiUrl}/media/food/${encodeURIComponent(id)}`;
}

function freshSince(now: Date): Date {
  return new Date(now.getTime() - FOOD_FRESH_DAYS * DAY_MS);
}

/** What a guest may see: approved, not paused, and confirmed by the seller recently. */
export function visibleFoodWhere(now: Date) {
  return { state: 'active', confirmedAt: { gt: freshSince(now) }, culture: { active: true } } satisfies Prisma.FoodListingWhereInput;
}

/** Why a listing is or is not on guest screens, for Admin. */
export function foodStatus(
  row: { state: string; confirmedAt: Date | null; culture: { active: boolean } }, now: Date,
): 'draft' | 'paused' | 'live' | 'needs_confirming' | 'culture_hidden' {
  if (row.state === 'draft' || row.state === 'paused') return row.state;
  if (!row.confirmedAt || row.confirmedAt <= freshSince(now)) return 'needs_confirming';
  return row.culture.active ? 'live' : 'culture_hidden';
}

/** An edit that changes what the admin checked needs approving again. */
export function needsNewCheck(
  before: { kind: string; permitNumber: string | null; items: unknown },
  after: { kind: string; permitNumber: string | null; items: FoodItem[] },
): boolean {
  if (before.kind !== after.kind || before.permitNumber !== after.permitNumber) return true;
  const known = new Set(readItems(before.items).map((item) => item.name.toLowerCase()));
  return after.items.some((item) => !known.has(item.name.toLowerCase()));
}

export function readItems(value: unknown): FoodItem[] {
  const parsed = foodItems.safeParse(value);
  return parsed.success ? parsed.data : [];
}

/** Listings for guests. The phone number is left out: food.callToOrder sends it. */
export async function guestFoodListings(now: Date = new Date()) {
  const rows = await db.foodListing.findMany({
    where: visibleFoodWhere(now),
    select: {
      id: true, name: true, kind: true, items: true, orderDays: true, noticeHours: true, area: true,
      culture: { select: { id: true, name: true } }, photo: { select: { id: true } },
    },
    orderBy: [{ confirmedAt: 'desc' }, { id: 'asc' }],
    take: 200,
  });
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    culture: row.culture,
    kind: row.kind,
    items: readItems(row.items),
    orderDays: row.orderDays,
    noticeHours: row.noticeHours,
    area: row.area,
    photoUrl: row.photo ? foodPhotoUrl(row.photo.id) : null,
    notice: row.kind === 'home' ? HOME_KITCHEN_NOTICE : null,
  }));
}

/** The seller's number for one tap on Call to order, counted; null once the listing is hidden. */
export async function callFoodSeller(listingId: string, surface: FoodCallSurface, now: Date = new Date()): Promise<string | null> {
  const listing = await db.foodListing.findFirst({ where: { ...visibleFoodWhere(now), id: listingId }, select: { id: true, phone: true } });
  if (!listing) return null;
  await db.foodCallTap.create({ data: { listingId: listing.id, surface } });
  return listing.phone;
}
