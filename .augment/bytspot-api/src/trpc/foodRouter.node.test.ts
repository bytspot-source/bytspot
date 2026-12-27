import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { config } from '../config';
import { db } from '../lib/db';
import { handleFoodPhotoUpload } from '../routes/foodPhotos';
import { FOOD_FRESH_DAYS, foodListingInput, foodStatus, guestFoodListings, HOME_KITCHEN_NOTICE, needsNewCheck, visibleFoodWhere } from '../services/tasteOfHome';
import type { Context } from './context';
import { appRouter } from './router';
import { createCallerFactory, resetLocalRateLimitForTests } from './trpc';

const listing = db.foodListing as any;
const tap = db.foodCallTap as any;
const culture = db.foodCulture as any;
const saved = {
  findMany: listing.findMany, findFirst: listing.findFirst, findUnique: listing.findUnique, create: listing.create,
  update: listing.update, updateMany: listing.updateMany, tapCreate: tap.create, cultureFind: culture.findUnique,
};
const call = createCallerFactory(appRouter);
const guest = () => call({ user: null, clientRateLimitKey: 'food-guest' } as Context);
const as = (userId: string) => call({ user: { userId, email: `${userId}@example.test`, adminVerified: true }, clientRateLimitKey: 'food-admin' } as Context);
let adminId: string;
let previousAdmins: string;

beforeEach(() => {
  resetLocalRateLimitForTests();
  adminId = 'food-admin';
  previousAdmins = config.adminUserIds;
  (config as any).adminUserIds = `${adminId}:BYTSPOT_ADMIN`;
  culture.findUnique = async () => ({ id: 'ghanaian' });
});
afterEach(() => {
  (config as any).adminUserIds = previousAdmins;
  Object.assign(listing, { findMany: saved.findMany, findFirst: saved.findFirst, findUnique: saved.findUnique, create: saved.create, update: saved.update, updateMany: saved.updateMany });
  tap.create = saved.tapCreate;
  culture.findUnique = saved.cultureFind;
});

const input = {
  name: "Ama's Kitchen", cultureId: 'ghanaian', kind: 'home' as const, items: [{ name: 'Chin chin', priceCents: 800 }],
  orderDays: [6, 5, 5], noticeHours: 24, area: 'West End, Atlanta', phone: '(404) 555-0142',
};
const row = {
  id: 'food_1', name: "Ama's Kitchen", kind: 'home', items: input.items, orderDays: [5, 6], noticeHours: 24, area: 'West End',
  phone: '4045550142', culture: { id: 'ghanaian', name: 'Ghanaian' }, photo: null,
};

test('guests get the home-kitchen notice and never the phone number', async () => {
  let query: any;
  listing.findMany = async (args: any) => { query = args; return [row, { ...row, id: 'food_2', kind: 'licensed' }]; };
  const { listings } = await guest().food.list();
  assert.equal(query.select.phone, undefined);
  assert.equal(JSON.stringify(listings).includes('4045550142'), false);
  assert.deepEqual(listings.map((l) => l.notice), [HOME_KITCHEN_NOTICE, null]);
});

test('only approved listings confirmed within 14 days, in a shown culture, are visible', async () => {
  const now = new Date('2027-01-20T12:00:00Z');
  assert.deepEqual(visibleFoodWhere(now), { state: 'active', confirmedAt: { gt: new Date('2027-01-06T12:00:00Z') }, culture: { active: true } });
  const at = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const status = (state: string, days: number | null, active = true) =>
    foodStatus({ state, confirmedAt: days === null ? null : at(days), culture: { active } }, now);
  assert.equal(status('active', 13), 'live');
  assert.equal(status('active', FOOD_FRESH_DAYS), 'needs_confirming');
  assert.equal(status('active', 1, false), 'culture_hidden');
  assert.equal(status('draft', null), 'draft');
  assert.equal(status('paused', 1), 'paused');
  listing.findMany = async () => [];
  assert.deepEqual(await guestFoodListings(now), []);
});

test('a signed-out tap gets the number and is counted without the guest', async () => {
  const taps: unknown[] = [];
  listing.findFirst = async (args: any) => (args.where.id === 'food_1' && args.where.state === 'active' ? { id: 'food_1', phone: '4045550142' } : null);
  tap.create = async (args: any) => { taps.push(args.data); return {}; };
  assert.deepEqual(await guest().food.callToOrder({ listingId: 'food_1', surface: 'home' }), { phone: '4045550142' });
  assert.deepEqual(taps, [{ listingId: 'food_1', surface: 'home' }]);
  await assert.rejects(guest().food.callToOrder({ listingId: 'hidden', surface: 'search' }), { code: 'NOT_FOUND' });
  assert.equal(taps.length, 1);
});

test('calls are rate limited', async () => {
  listing.findFirst = async () => ({ id: 'food_1', phone: '4045550142' });
  tap.create = async () => ({});
  for (let i = 0; i < 10; i++) await guest().food.callToOrder({ listingId: 'food_1', surface: 'home' });
  await assert.rejects(guest().food.callToOrder({ listingId: 'food_1', surface: 'home' }), { code: 'TOO_MANY_REQUESTS' });
});

test('a street address, no food or no order day is refused', () => {
  assert.equal(foodListingInput.safeParse(input).success, true);
  for (const bad of [{ area: '123 Peachtree St' }, { items: [] }, { orderDays: [] }, { orderDays: [8] }, { address: '1 Main' }]) {
    assert.equal(foodListingInput.safeParse({ ...input, ...bad }).success, false, JSON.stringify(bad));
  }
});

test('a member who is not an admin cannot read or change sellers', async () => {
  const member = as('someone-else').admin.food;
  await assert.rejects(member.list(), { code: 'FORBIDDEN' });
  await assert.rejects(member.save(input), { code: 'FORBIDDEN' });
  await assert.rejects(member.approve({ listingId: 'food_1', checked: true }), { code: 'FORBIDDEN' });
  await assert.rejects(member.pause({ listingId: 'food_1' }), { code: 'FORBIDDEN' });
  await assert.rejects(member.confirm({ listingId: 'food_1' }), { code: 'FORBIDDEN' });
  await assert.rejects(member.saveCulture({ name: 'Haitian' }), { code: 'FORBIDDEN' });
});

test('a new seller is saved hidden, and a hot-food kitchen needs a permit', async () => {
  let data: any;
  listing.create = async (args: any) => { data = args.data; return { id: 'food_1' }; };
  const admin = as(adminId).admin.food;
  assert.deepEqual(await admin.save(input), { id: 'food_1', needsApproval: true });
  assert.equal(data.phone, '+14045550142');
  assert.deepEqual(data.orderDays, [5, 6]);
  assert.equal(data.state, undefined, 'the column default keeps it a draft');
  await assert.rejects(admin.save({ ...input, kind: 'licensed' }), { code: 'BAD_REQUEST' });
  await assert.rejects(admin.save({ ...input, phone: '555-0142' }), { code: 'BAD_REQUEST' });
});

test('changing what was checked sends a seller back for approval; a price change does not', async () => {
  const before = { kind: 'home', permitNumber: null, items: input.items };
  assert.equal(needsNewCheck(before, { ...before, items: [{ name: 'Chin Chin', priceCents: 900 }] }), false);
  assert.equal(needsNewCheck(before, { ...before, items: [...input.items, { name: 'Jollof', priceCents: null }] }), true);
  assert.equal(needsNewCheck(before, { ...before, kind: 'licensed', permitNumber: 'P-1' }), true);

  let data: any;
  listing.findUnique = async () => ({ ...before, state: 'active' });
  listing.update = async (args: any) => { data = args.data; return {}; };
  const admin = as(adminId).admin.food;
  assert.equal((await admin.save({ ...input, id: 'food_1' })).needsApproval, false);
  assert.equal(data.state, undefined);
  assert.equal((await admin.save({ ...input, id: 'food_1', items: [{ name: 'Waakye', priceCents: null }] })).needsApproval, true);
  assert.equal(data.state, 'draft');
  assert.equal(data.checkedAt, null);
});

test('approving needs the admin to say it was checked, and records who and when', async () => {
  let args: any;
  listing.updateMany = async (a: any) => { args = a; return { count: 1 }; };
  const admin = as(adminId).admin.food;
  await assert.rejects(admin.approve({ listingId: 'food_1', checked: false as true }), { code: 'BAD_REQUEST' });
  await admin.approve({ listingId: 'food_1', checked: true });
  assert.equal(args.data.state, 'active');
  assert.equal(args.data.checkedByUserId, adminId);
  assert.ok(args.data.confirmedAt instanceof Date);
  listing.updateMany = async () => ({ count: 0 });
  await assert.rejects(admin.confirm({ listingId: 'gone' }), { code: 'NOT_FOUND' });
});

test('only an admin can upload a photo', async () => {
  let status = 0;
  const res: any = { status: (code: number) => { status = code; return res; }, json: () => res };
  await handleFoodPhotoUpload({ user: { userId: 'someone-else' }, params: { id: 'food_1' }, body: {} } as any, res);
  assert.equal(status, 403);
});
