import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Prisma } from '@prisma/client';
import { config } from '../config';
import { db } from '../lib/db';
import { openPlate, plateCode } from '../services/travelerPlates';
import { manualPlaceGeocoder } from './adminPlacesRouter';
import type { Context } from './context';
import { appRouter } from './router';
import { createCallerFactory, resetLocalRateLimitForTests } from './trpc';

const plate = db.travelerPlate as any;
const promo = db.venuePromo as any;
const venue = db.venue as any;
const saved = [plate, promo, venue].map((model) => [model, {
  findMany: model.findMany, findFirst: model.findFirst, findUnique: model.findUnique, create: model.create, updateMany: model.updateMany,
}] as const);
const call = createCallerFactory(appRouter);
const guest = () => call({ user: null, clientRateLimitKey: 'plate-guest' } as Context).plates;
const as = (userId: string) => call({ user: { userId, email: `${userId}@example.test`, adminVerified: true }, clientRateLimitKey: 'plate-admin' } as Context).admin.plates;
const realFetch = globalThis.fetch;
const realGeocode = manualPlaceGeocoder.geocode;
const previous = { adminUserIds: config.adminUserIds, ticketmasterApiKey: config.ticketmasterApiKey };

const CODE = 'ABCD2345';
const midtown = { lat: 33.784, lng: -84.383 };
const now = new Date('2026-12-28T23:00:00Z');
const at = (hours: number) => new Date(now.getTime() + hours * 3_600_000);
const row = { area: 'Midtown', ...midtown, timeZone: 'America/New_York' };

beforeEach(() => {
  resetLocalRateLimitForTests();
  Object.assign(config as any, { adminUserIds: 'plate-admin:BYTSPOT_ADMIN', ticketmasterApiKey: undefined });
  plate.findFirst = async () => row;
  promo.findMany = async () => [];
  venue.findMany = async () => [];
});
afterEach(() => {
  Object.assign(config as any, previous);
  globalThis.fetch = realFetch;
  manualPlaceGeocoder.geocode = realGeocode;
  for (const [model, original] of saved) Object.assign(model, original);
});

const bar = { id: 'v1', name: 'Bar One', slug: 'bar-one', address: '1 Main St', lat: 33.785, lng: -84.384, category: 'bar', googlePlaceId: null, bookingProvider: null, bookingUrl: null, bookingCheckedAt: null, bookingExpiresAt: null };
const posted = (over = {}) => ({ id: 'p1', kind: 'dj', title: 'DJ Kay', details: null, startsAt: at(-1), endsAt: at(3), action: 'none', actionUrl: null, photo: { id: 'ph1' }, venue: bar, ...over });
const listedPlace = (over = {}) => ({
  id: 'r1', name: 'Lazy Betty', listedAt: now, discoverable: true, onlineOnly: false, address: '999 Peachtree St', lat: 33.786, lng: -84.383, googlePlaceId: null,
  bookingProvider: null, bookingUrl: null, bookingCheckedAt: null, bookingExpiresAt: null, category: 'restaurant', website: null, controlledAt: null,
  imageUrl: 'https://photos.example.com/borrowed.jpg', photoProvenance: 'borrowed', media: [], menuLocation: null, ...over,
});
const ticket = (id: string, name: string, hours: number, over: object = {}) => ({
  id, name, url: `https://www.ticketmaster.com/${id}`, dates: { start: { dateTime: at(hours).toISOString() }, timezone: 'America/New_York' },
  classifications: [{ segment: { name: 'Arts & Theatre' }, genre: { name: 'Comedy' } }],
  _embedded: { venues: [{ name: 'Fox Theatre', address: { line1: '660 Peachtree St' }, city: { name: 'Atlanta' }, state: { stateCode: 'GA' }, location: { latitude: '33.7725', longitude: '-84.3856' } }] }, ...over,
});
function ticketmaster(events: object[]) {
  (config as any).ticketmasterApiKey = 'key';
  globalThis.fetch = (async () => new Response(JSON.stringify({ _embedded: { events } }), { status: 200 })) as typeof fetch;
}

test('a guest gets the neighborhood, and never the plate\'s label or position', async () => {
  let args: any;
  plate.findFirst = async (query: any) => { args = query; return row; };
  const page = await guest().open({ code: 'abcd2345' });
  assert.deepEqual(page, { area: 'Midtown', timeZone: 'America/New_York', activities: [], places: [] });
  assert.deepEqual(args.where, { code: CODE, removedAt: null });
  assert.equal('label' in args.select, false);
});

test('a code that is wrong, removed or malformed opens nothing', async () => {
  plate.findFirst = async () => null;
  await assert.rejects(guest().open({ code: CODE }), { code: 'NOT_FOUND' });
  plate.findFirst = async () => assert.fail('a malformed code is never looked up');
  for (const code of ['', 'ABC', 'ABCD234O', '../../admin', 'ABCD23456']) await assert.rejects(guest().open({ code }), { code: 'NOT_FOUND' }, code);
  assert.equal(plateCode(' abcd2345 '), CODE);
});

test('activities are soonest first, each show once, with nothing over, far away or not an event', async () => {
  promo.findMany = async () => [posted(), posted({ id: 'p2', kind: 'food', title: 'Wing night', startsAt: at(2), endsAt: at(5) })];
  ticketmaster([
    ticket('a', 'John Oliver', 1), ticket('b', 'John Oliver Live', 1), ticket('c', 'John Oliver', 25),
    ticket('over', 'Matinee', -0.1), ticket('tour', 'Tours: Fox Theatre', 1.5), ticket('pass', 'Season Pass', 1.5),
    ticket('far', 'Athens Show', 1.5, { _embedded: { venues: [{ name: 'Georgia Theatre', location: { latitude: '33.9581', longitude: '-83.3773' } }] } }),
    ticket('unplaced', 'Mystery Show', 1.5, { _embedded: { venues: [{ name: 'Somewhere' }] } }),
  ]);
  const { activities } = (await openPlate(CODE, now))!;
  assert.deepEqual(activities.map((a) => [a.id, a.moreDates]), [['p1', 0], ['tm:a', 1], ['p2', 0]]);
  assert.deepEqual(activities.map((a) => a.groups), [['events', 'drinks', 'night'], ['events', 'night'], ['eat', 'drinks', 'night']]);
  assert.equal(activities[0].photoUrl?.endsWith('/media/promo/ph1'), true);
  assert.deepEqual(activities[1].action, { label: 'Get tickets', url: 'https://www.ticketmaster.com/a' });
  assert.equal(activities[1].kind, 'comedy');
  assert.deepEqual([activities[1].miles, activities[1].minutes, activities[1].mode], [0.8, 5, 'drive']);
});

test('an activity is under what it is, the kind of place it is at, and day or night by when it starts', async () => {
  const under = async (kind: string, category: string, startsAt = at(1)) => {
    promo.findMany = async () => [posted({ kind, startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000), venue: { ...bar, category } })];
    return (await openPlate(CODE, new Date(startsAt.getTime() - 60_000)))!.activities[0].groups;
  };
  assert.deepEqual(await under('live_music', 'restaurant'), ['events', 'eat', 'night']);
  assert.deepEqual(await under('event', 'museum'), ['events', 'night'], 'a late opening is for tonight, though a museum is a day spot');
  assert.deepEqual(await under('dj', 'club'), ['events', 'drinks', 'night']);
  assert.deepEqual(await under('food', 'hotel'), ['eat', 'night']);
  assert.deepEqual(await under('food', 'bar', new Date('2026-12-29T16:00:00Z')), ['eat', 'drinks', 'day'], 'brunch at a bar is for the day');
  // 4:59 and 5 PM, then 4:59 and 5 AM, on the stay's clock in winter and in summer.
  for (const [time, part] of [['2026-12-29T21:59:00Z', 'day'], ['2026-12-29T22:00:00Z', 'night'], ['2026-12-30T09:59:00Z', 'night'], ['2026-12-30T10:00:00Z', 'day'],
    ['2027-07-10T20:59:00Z', 'day'], ['2027-07-10T21:00:00Z', 'night']]) assert.equal((await under('event', 'hotel', new Date(time))).at(-1), part, time);
});

test('a matinee doesn\'t hide tonight\'s performance, and an unlisted time is neither day nor night', async () => {
  const morning = new Date('2026-12-28T15:00:00Z');
  ticketmaster([
    ticket('matinee', 'The Nutcracker', -4), ticket('evening', 'The Nutcracker', 1.5), ticket('tomorrow', 'The Nutcracker', 25.5),
    ticket('tba', 'Mystery Guest', 2, { dates: { start: { dateTime: at(2).toISOString(), timeTBA: true }, timezone: 'America/New_York' } }),
    ticket('known', 'Mystery Guest', 27),
  ]);
  const { activities } = (await openPlate(CODE, morning))!;
  assert.deepEqual(activities.map((a) => [a.id, a.groups, a.moreDates]), [['tm:matinee', ['events', 'day'], 0], ['tm:evening', ['events', 'night'], 1], ['tm:tba', ['events'], 0], ['tm:known', ['events', 'night'], 0]]);
});

test('every venue is reachable with 200 of them, and of two that start together the nearer leads', async () => {
  let take = 0;
  const many = Array.from({ length: 200 }, (_, i) => posted({ id: `p${i}`, title: `Night ${i}`, startsAt: at(1), venue: { ...bar, id: `v${i}`, name: `Bar ${i}`, lat: 33.88 - i * 0.0004 } }));
  promo.findMany = async (args: any) => { take = args.take; return many; };
  venue.findMany = async () => Array.from({ length: 200 }, (_, i) => listedPlace({ id: `r${i}`, name: `Place ${i}` }));
  const { activities, places } = (await openPlate(CODE, now))!;
  assert.equal(activities.length, 200);
  assert.equal(places.length, 200);
  assert.ok(take >= 200);
  assert.deepEqual(activities.map((a) => a.miles), activities.map((a) => a.miles).sort((a, b) => a - b));
  assert.ok(activities[0].miles < activities[199].miles);
});

test('only live promos at open, listed places near the plate are read', async () => {
  let where: any;
  promo.findMany = async (args: any) => { where = args.where; return []; };
  await openPlate(CODE, now);
  assert.equal(where.state, 'live');
  assert.deepEqual(where.AND[0], { OR: [{ endsAt: { gt: now } }, { repeatsUntil: { gt: now } }] });
  assert.equal(where.venue.discoverable, true);
  assert.equal(where.venue.onlineOnly, false);
  assert.ok(where.venue.AND[0].lat.gte < midtown.lat && where.venue.AND[0].lat.lte > midtown.lat);
});

test('places are nearest first, one per name, and show only a photo Bytspot may use', async () => {
  let where: any;
  venue.findMany = async (args: any) => {
    where = args.where;
    return [
      listedPlace({ id: 'far', name: 'Ponce City Market', category: 'market', lat: 33.8, lng: -84.37 }),
      listedPlace({ id: 'near', name: 'Ponce City  Market', category: 'market', lat: 33.79, lng: -84.38 }),
      listedPlace({ bookingProvider: 'resy', bookingUrl: 'https://resy.com/cities/atlanta-ga/venues/lazy-betty', bookingCheckedAt: new Date() }),
      listedPlace({ id: 'corner', name: 'Corner Bar', category: 'bar', lat: 33.799, lng: -84.4, photoProvenance: 'bytspot_owned', imageUrl: 'https://photos.example.com/ours.jpg' }),
      listedPlace({ id: 'outside', name: 'Just outside', lat: 33.86, lng: -84.383 }),
    ];
  };
  const { places } = (await openPlate(CODE, now))!;
  assert.deepEqual(places.map((p) => p.id), ['r1', 'near', 'corner']);
  assert.deepEqual(places.map((p) => p.photoUrl), [null, null, 'https://photos.example.com/ours.jpg']);
  assert.deepEqual(places[0].action, { label: 'Book on Resy', url: 'https://resy.com/cities/atlanta-ga/venues/lazy-betty' });
  assert.deepEqual([places[0].miles, places[0].minutes, places[0].mode], [0.1, 4, 'walk']);
  assert.deepEqual(places.map((p) => p.groups), [['eat'], ['eat', 'day'], ['drinks', 'night']]);
  for (const left of ['hotel', 'lodging', 'parking', 'transport', 'celebration', 'service']) assert.equal(where.category.in.includes(left), false, left);
  assert.equal(where.discoverable, true);
  assert.equal(where.onlineOnly, false);
});

test('the page still opens when Ticketmaster is down', async () => {
  (config as any).ticketmasterApiKey = 'key';
  globalThis.fetch = (async () => new Response('', { status: 503 })) as typeof fetch;
  promo.findMany = async () => [posted()];
  const errors = console.error; console.error = () => {};
  try {
    assert.deepEqual((await openPlate(CODE, now))!.activities.map((a) => a.id), ['p1']);
  } finally { console.error = errors; }
});

test('a visit and a tap are counted apart, on a live plate only', async () => {
  const calls: any[] = [];
  plate.updateMany = async (args: any) => { calls.push(args); return { count: 1 }; };
  assert.deepEqual(await guest().note({ code: CODE, event: 'scan' }), { counted: true });
  assert.deepEqual(await guest().note({ code: CODE, event: 'tap' }), { counted: true });
  assert.deepEqual(calls.map((c) => c.where), [{ code: CODE, removedAt: null }, { code: CODE, removedAt: null }]);
  assert.deepEqual(calls[0].data.scans, { increment: 1 });
  assert.ok(calls[0].data.lastScannedAt instanceof Date);
  assert.deepEqual(calls[1].data, { taps: { increment: 1 } });
  assert.deepEqual(await guest().note({ code: 'nope', event: 'scan' }), { counted: false });
  assert.equal(calls.length, 2);
});

const found = (over = {}) => ({ ok: true as const, candidates: [{ formatted: '999 Peachtree St NE, Atlanta, GA 30309, USA', lat: 33.78123456, lng: -84.38345678, precision: 'rooftop' as const, ...over }] });
const input = { label: 'Peachtree Lofts, kitchen', area: 'Midtown', address: '999 Peachtree St NE, Atlanta' };

test('only an admin can read or change plates', async () => {
  const member = as('someone-else');
  await assert.rejects(member.list(), { code: 'FORBIDDEN' });
  await assert.rejects(member.save(input), { code: 'FORBIDDEN' });
  await assert.rejects(member.remove({ plateId: 'x' }), { code: 'FORBIDDEN' });
});

test('a new plate gets a readable code and keeps its spot only to about a block', async () => {
  const writes: any[] = [];
  manualPlaceGeocoder.geocode = async () => found();
  plate.create = async ({ data }: any) => {
    writes.push(data);
    if (writes.length === 1) throw new Prisma.PrismaClientKnownRequestError('taken', { code: 'P2002', clientVersion: 'test' });
    return { id: 'pl1', code: data.code };
  };
  const reply = await as('plate-admin').save(input);
  assert.equal(reply.address, '999 Peachtree St NE, Atlanta, GA 30309, USA');
  assert.match(reply.code, /^[A-HJKMNP-Z2-9]{8}$/);
  assert.notEqual(writes[0].code, writes[1].code, 'a taken code is not tried again');
  const { code, ...rest } = writes[1];
  assert.equal(plateCode(code), code);
  assert.deepEqual(rest, { label: input.label, area: 'Midtown', lat: 33.781, lng: -84.383, timeZone: 'America/New_York', createdByUserId: 'plate-admin' });
});

test('a plate needs a street address and a neighborhood, not a town or an address', async () => {
  const admin = as('plate-admin');
  plate.create = async () => assert.fail('nothing is saved');
  await assert.rejects(admin.save({ label: input.label, area: 'Midtown' }), { code: 'BAD_REQUEST' });
  await assert.rejects(admin.save({ ...input, area: 'Unit 1016' }), { code: 'BAD_REQUEST' });
  manualPlaceGeocoder.geocode = async () => found({ precision: 'locality' });
  await assert.rejects(admin.save(input), { code: 'BAD_REQUEST' });
  manualPlaceGeocoder.geocode = async () => ({ ok: true, candidates: [] });
  await assert.rejects(admin.save(input), { code: 'BAD_REQUEST' });
  manualPlaceGeocoder.geocode = async () => ({ ok: false, reason: 'upstream' });
  await assert.rejects(admin.save(input), { code: 'SERVICE_UNAVAILABLE' });
});

test('a plate can be renamed where it is, moved, or turned off', async () => {
  const admin = as('plate-admin');
  const changes: any[] = [];
  plate.updateMany = async (args: any) => { changes.push(args); return { count: 1 }; };
  plate.findUnique = async () => ({ id: 'pl1', code: CODE });
  assert.deepEqual(await admin.save({ id: 'pl1', label: 'Bedroom', area: 'Midtown' }), { id: 'pl1', code: CODE, address: null });
  assert.deepEqual(changes[0].data, { label: 'Bedroom', area: 'Midtown' });
  manualPlaceGeocoder.geocode = async () => found();
  await admin.save({ ...input, id: 'pl1' });
  assert.deepEqual([changes[1].data.lat, changes[1].data.lng], [33.781, -84.383]);
  assert.deepEqual(await admin.remove({ plateId: 'pl1' }), { ok: true });
  assert.ok(changes[2].data.removedAt instanceof Date);
  assert.ok(changes.every((change) => change.where.removedAt === null));
  plate.updateMany = async () => ({ count: 0 });
  await assert.rejects(admin.save({ id: 'gone', label: 'Bedroom', area: 'Midtown' }), { code: 'NOT_FOUND' });
  await assert.rejects(admin.remove({ plateId: 'gone' }), { code: 'NOT_FOUND' });
});

test('the address on printed codes may call the API', () => {
  assert.ok(config.corsOrigins.includes('https://go.bytspot.app'));
});
