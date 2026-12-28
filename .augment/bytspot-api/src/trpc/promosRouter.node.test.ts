import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { config } from '../config';
import { db } from '../lib/db';
import { handlePromoPhotoUpload } from '../routes/promoPhotos';
import { currentRun, namesDrinkDeal, promoFields, promoInput, promoNumbers, promosBetween, tonightPromos } from '../services/venuePromos';
import type { Context } from './context';
import { appRouter } from './router';
import { createCallerFactory, resetLocalRateLimitForTests } from './trpc';

const promo = db.venuePromo as any;
const event = db.venuePromoEvent as any;
const venue = db.venue as any;
const checkIn = db.checkIn as any;
const saved = [promo, event, venue, checkIn, db.tvPlay as any].map((model) => [model, {
  findMany: model.findMany, findFirst: model.findFirst, create: model.create, createMany: model.createMany, updateMany: model.updateMany, groupBy: model.groupBy,
}] as const);
const call = createCallerFactory(appRouter);
const guest = () => call({ user: null, clientRateLimitKey: 'promo-guest' } as Context);
const as = (userId: string) => call({ user: { userId, email: `${userId}@example.test`, adminVerified: true }, clientRateLimitKey: 'promo-admin' } as Context);
let previousAdmins: string;

beforeEach(() => {
  resetLocalRateLimitForTests();
  previousAdmins = config.adminUserIds;
  (config as any).adminUserIds = 'promo-admin:BYTSPOT_ADMIN';
});
afterEach(() => {
  (config as any).adminUserIds = previousAdmins;
  for (const [model, original] of saved) Object.assign(model, original);
});

const booking = { bookingProvider: 'resy', bookingUrl: 'https://resy.com/cities/atlanta-ga/venues/bar', bookingCheckedAt: new Date(), bookingExpiresAt: null };
const place = { id: 'v1', name: 'Bar One', slug: 'bar-one', address: '1 Main St', lat: 33.78, lng: -84.38, category: 'bar', googlePlaceId: 'g1', ...booking };
const row = (over = {}) => ({
  id: 'p1', kind: 'dj', title: 'DJ Kay', details: null, startsAt: new Date('2027-01-16T03:00:00Z'), endsAt: new Date('2027-01-16T07:00:00Z'),
  action: 'none', actionUrl: null, photo: null, venue: place, ...over,
});
const start = new Date(Date.now() + 3_600_000);
const input = {
  venueId: 'v1', kind: 'dj' as const, title: 'DJ Kay', startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 4 * 3_600_000).toISOString(), action: 'none' as const,
};

test('tonight shows one live promo per venue, soonest first, until 5 AM in Atlanta', async () => {
  let where: any;
  promo.findMany = async (args: any) => { where = args.where; return [row(), row({ id: 'p2' }), row({ id: 'p3', venue: { ...place, id: 'v2' } })]; };
  const now = new Date('2027-01-15T20:00:00Z');
  assert.deepEqual((await tonightPromos(now)).map((p) => p.id), ['p1', 'p3']);
  assert.equal(where.state, 'live');
  assert.deepEqual(where.AND, [
    { OR: [{ endsAt: { gt: now } }, { repeatsUntil: { gt: now } }] },
    { OR: [{ sellerId: null }, { seller: { state: { notIn: ['SUSPENDED', 'CLOSED'] } } }] },
  ]);
  assert.deepEqual(where.startsAt, { lt: new Date('2027-01-16T10:00:00Z') });
  assert.deepEqual(where.venue, { discoverable: true, onlineOnly: false });
});

test('the button follows the promo, and a table needs a current booking link', async () => {
  const action = async (over: object) => { promo.findFirst = async () => row(over); return (await guest().promos.get({ id: 'p1' })).action; };
  assert.equal(await action({}), null);
  assert.deepEqual(await action({ action: 'tickets', actionUrl: 'https://tix.example/1' }), { kind: 'tickets', label: 'Get tickets', url: 'https://tix.example/1' });
  assert.equal((await action({ action: 'table' }))?.url, booking.bookingUrl);
  assert.equal(await action({ action: 'table', venue: { ...place, bookingCheckedAt: new Date('2020-01-01') } }), null);
  promo.findFirst = async () => null;
  await assert.rejects(guest().promos.get({ id: 'gone' }), { code: 'NOT_FOUND' });
});

test('only events on promos guests can see are counted', async () => {
  let data: any;
  promo.findMany = async () => [{ id: 'p1' }];
  event.createMany = async (args: any) => { data = args.data; return {}; };
  const reply = await guest().promos.note({ events: [{ promoId: 'p1', event: 'view', surface: 'home' }, { promoId: 'ended', event: 'open', surface: 'tv' }] });
  assert.deepEqual(reply, { counted: 1 });
  assert.deepEqual(data, [{ promoId: 'p1', event: 'view', surface: 'home' }]);
});

test('drink deals are refused, and ordinary promos are not', () => {
  for (const bad of [
    '$8 margaritas', 'Half off cocktails', 'Happy hour 5-7', '2 for 1 beers', 'Free shots at midnight',
    // The two in the traveler preview, and the other ways people write them.
    'MC live on the mic \u2014 two-for-one cocktail promo running until 11 PM.', 'Big game on the 20-ft screen \u2014 wing & pitcher promo for tables of 4.',
    '2-for-1 margaritas', '2\u2011for\u20111 margaritas', '2for1 margs', '2 4 1 beers', 'Two for one cocktails', 'Buy one get one cocktails', 'BOGO wine', 'half-price wine',
    'Ladies drink free', 'Champagne on the house', 'Ticket includes a cocktail', 'Five dollar beers', 'Drink specials all night', 'Open bar until 9', 'Bottomless brunch', '$5 wells',
  ]) assert.equal(namesDrinkDeal(bad), true, bad);
  for (const fine of [
    'DJ Kay at 10', 'Trivia night, win a $50 gift card', '$2 wings', 'Wine and jazz', 'Free entry before 11', 'free entry before 10 PM with Bytspot pass',
    'Kick-off at 8, beer garden open', 'Half-time show, cold beer', 'A well-known DJ, free entry', 'Wine bar at 149 Main St', 'Craft cocktails by Ama',
  ]) assert.equal(namesDrinkDeal(fine), false, fine);
  assert.equal(promoInput.safeParse({ ...input, details: '$5 beers' }).success, false);
});

test('times and links are checked', () => {
  const ok = (over: object) => promoInput.safeParse({ ...input, ...over }).success;
  assert.equal(ok({}), true);
  assert.equal(ok({ endsAt: input.startsAt }), false);
  assert.equal(ok({ endsAt: new Date(start.getTime() + 17 * 3_600_000).toISOString() }), false);
  assert.equal(ok({ action: 'tickets' }), false);
  assert.equal(ok({ action: 'tickets', actionUrl: 'http://tix.example' }), false);
  assert.equal(ok({ action: 'tickets', actionUrl: 'javascript:alert(1)' }), false);
  assert.equal(ok({ action: 'rsvp', actionUrl: 'https://tix.example' }), true);
  assert.equal(ok({ actionUrl: 'https://tix.example' }), false);
});

test('only an admin can read or change promos', async () => {
  const member = as('someone-else').admin.promos;
  await assert.rejects(member.list(), { code: 'FORBIDDEN' });
  await assert.rejects(member.venues({ query: 'bar' }), { code: 'FORBIDDEN' });
  await assert.rejects(member.save(input), { code: 'FORBIDDEN' });
  await assert.rejects(member.setLive({ promoId: 'p1', live: true }), { code: 'FORBIDDEN' });
  await assert.rejects(member.remove({ promoId: 'p1' }), { code: 'FORBIDDEN' });
  let status = 0;
  const res: any = { status: (code: number) => { status = code; return res; }, json: () => res };
  await handlePromoPhotoUpload({ user: { userId: 'someone-else' }, params: { id: 'p1' }, body: {} } as any, res);
  assert.equal(status, 403);
});

test('a new promo is a draft, and a table button needs the venue to take bookings', async () => {
  let data: any;
  venue.findFirst = async () => place;
  promo.create = async (args: any) => { data = args.data; return { id: 'p1' }; };
  const admin = as('promo-admin').admin.promos;
  assert.deepEqual(await admin.save(input), { id: 'p1' });
  assert.equal(data.state, undefined, 'the column default keeps it a draft');
  assert.equal(data.createdByUserId, 'promo-admin');
  venue.findFirst = async () => ({ ...place, bookingUrl: null });
  await assert.rejects(admin.save({ ...input, action: 'table' }), { code: 'BAD_REQUEST' });
  venue.findFirst = async () => null;
  await assert.rejects(admin.save(input), { code: 'BAD_REQUEST' });
});

test('only an ended promo can be removed, and it leaves the list with its row kept', async () => {
  const admin = as('promo-admin').admin.promos;
  let change: any;
  promo.updateMany = async (args: any) => { change = args; return { count: 1 }; };
  assert.deepEqual(await admin.remove({ promoId: 'p1' }), { ok: true });
  assert.equal(change.where.id, 'p1');
  assert.deepEqual(change.where.NOT.OR.map((clause: object) => Object.keys(clause)[0]), ['endsAt', 'repeatsUntil']);
  assert.deepEqual(change.data, { state: 'removed' });
  promo.updateMany = async () => ({ count: 0 });
  await assert.rejects(admin.remove({ promoId: 'p1' }), { code: 'BAD_REQUEST' });
  let where: any;
  promo.findMany = async (args: any) => { where = args.where; return []; };
  assert.deepEqual(await admin.list(), { promos: [] });
  assert.deepEqual(where.state, { not: 'removed' });
});

test('numbers split TV scans from app opens and count each member at the place once', async () => {
  const p = { id: 'p1', venueId: 'v1', startsAt: new Date('2027-01-16T03:00:00Z'), endsAt: new Date('2027-01-16T07:00:00Z'), repeatsUntil: null };
  const count = (name: string, surface: string, n: number) => ({ promoId: 'p1', event: name, surface, _count: { _all: n } });
  event.groupBy = async () => [count('view', 'home', 9), count('open', 'home', 3), count('open', 'map', 1), count('open', 'tv', 5), count('action', 'home', 2)];
  (db.tvPlay as any).groupBy = async () => [{ promoId: 'p1', _count: { _all: 40 } }];
  let where: any;
  const at = (userId: string, time: string, venueId = 'v1') => ({ userId, venueId, createdAt: new Date(time) });
  checkIn.findMany = async (args: any) => { where = args.where; return [at('a', '2027-01-16T04:00:00Z'), at('a', '2027-01-16T05:00:00Z'), at('b', '2027-01-16T07:00:00Z'), at('c', '2027-01-16T04:00:00Z', 'v2')]; };
  assert.deepEqual((await promoNumbers([p])).get('p1'), { views: 9, opens: 4, scans: 5, actions: 2, checkIns: 1, plays: 40 });
  assert.deepEqual(where.proof, { not: 'self_reported' });
});

// Fridays at 10 PM in Atlanta, from February 26. Clocks go forward on March 14.
const friday = { startsAt: new Date('2027-02-27T03:00:00Z'), endsAt: new Date('2027-02-27T07:00:00Z') };
const weekly = { ...friday, repeatsUntil: promoFields({ ...input, details: undefined, actionUrl: undefined, ...friday, repeats: true }).repeatsUntil };

test('a weekly promo comes round at the same time in Atlanta, and stops after 12 weeks', () => {
  const next = (iso: string) => currentRun(weekly, new Date(iso)).startsAt.toISOString();
  assert.equal(next('2027-02-20T00:00:00Z'), '2027-02-27T03:00:00.000Z', 'the first is still to come');
  assert.equal(next('2027-02-27T06:59:00Z'), '2027-02-27T03:00:00.000Z', 'it is on');
  assert.equal(next('2027-02-27T07:00:00Z'), '2027-03-06T03:00:00.000Z');
  assert.equal(next('2027-03-15T00:00:00Z'), '2027-03-20T02:00:00.000Z', 'still 10 PM once the clocks change');
  assert.equal(weekly.repeatsUntil?.toISOString(), '2027-05-22T06:00:00.000Z');
  assert.equal(next('2027-05-22T05:59:00Z'), '2027-05-22T02:00:00.000Z', 'the last one');
  const over = currentRun(weekly, new Date('2027-06-30T00:00:00Z'));
  assert.equal(over.endsAt.toISOString(), '2027-05-22T06:00:00.000Z', 'over: it keeps its last time');
  assert.equal(promoFields({ ...input, details: undefined, actionUrl: undefined, ...friday, repeats: false }).repeatsUntil, null);
});

test('a weekly promo is listed on its own day only, once, in time order', async () => {
  promo.findMany = async () => [row({ id: 'weekly', ...weekly }), row({ id: 'early', startsAt: new Date('2027-03-20T00:00:00Z'), endsAt: new Date('2027-03-20T03:00:00Z'), venue: { ...place, id: 'v2' } })];
  assert.deepEqual((await tonightPromos(new Date('2027-03-19T20:00:00Z'))).map((p) => [p.id, p.startsAt]), [['early', '2027-03-20T00:00:00.000Z'], ['weekly', '2027-03-20T02:00:00.000Z']]);
  assert.deepEqual((await tonightPromos(new Date('2027-03-17T20:00:00Z'))).map((p) => p.id), [], 'not on a Wednesday');
  const nextWeekend = await promosBetween(new Date('2027-03-29T09:00:00Z'), new Date('2027-03-26T21:00:00Z'));
  assert.deepEqual(nextWeekend.map((p) => [p.id, p.startsAt]), [['weekly', '2027-03-27T02:00:00.000Z']], 'asked about a later weekend, it gives that one');
});

test('check-ins count on each week a weekly promo ran', async () => {
  event.groupBy = async () => [];
  (db.tvPlay as any).groupBy = async () => [];
  const at = (userId: string, time: string) => ({ userId, venueId: 'v1', createdAt: new Date(time) });
  let read: any;
  checkIn.findMany = async (args: any) => { read = args.where.OR; return [at('a', '2027-02-27T04:00:00Z'), at('b', '2027-03-06T04:00:00Z'), at('c', '2027-03-20T02:30:00Z'), at('d', '2027-03-04T04:00:00Z')]; };
  assert.equal((await promoNumbers([{ id: 'p1', venueId: 'v1', ...weekly }])).get('p1')?.checkIns, 3);
  assert.deepEqual(read, [{ venueId: 'v1', createdAt: { gte: weekly.startsAt, lt: weekly.repeatsUntil } }], 'one condition per promo, however many weeks it runs');
});

test('a venue\'s activity goes live only when an admin approves the version they saw', async () => {
  const admin = as('promo-admin').admin.promos;
  const changes: any[] = [];
  promo.updateMany = async (args: any) => { changes.push(args); return { count: 1 }; };
  const version = '2027-01-10T12:00:00.000Z';
  assert.deepEqual(await admin.review({ promoId: 'p1', approve: true, version }), { ok: true });
  assert.deepEqual(changes[0], { where: { id: 'p1', state: 'pending', updatedAt: new Date(version) }, data: { state: 'live', reviewNote: null } });
  await admin.review({ promoId: 'p1', approve: false, note: ' Use a photo of the event. ', version });
  assert.deepEqual(changes[1].data, { state: 'rejected', reviewNote: 'Use a photo of the event.' });
  await admin.setLive({ promoId: 'p1', live: true });
  assert.deepEqual(changes[2].where.state, { in: ['draft', 'live', 'paused'] }, 'Make live is not a way round approval');
  promo.updateMany = async () => ({ count: 0 });
  await assert.rejects(admin.review({ promoId: 'p1', approve: true, version }), { code: 'CONFLICT' });
  await assert.rejects(as('someone-else').admin.promos.review({ promoId: 'p1', approve: true, version }), { code: 'FORBIDDEN' });
  await assert.rejects(as('someone-else').admin.promos.waiting(), { code: 'FORBIDDEN' });
});

test('what venues sent leads the list, with who sent it', async () => {
  event.groupBy = async () => []; (db.tvPlay as any).groupBy = async () => []; checkIn.findMany = async () => [];
  const stored = (id: string, state: string, hours: number, over = {}) => ({
    ...row(), id, state, venueId: 'v1', startsAt: new Date(Date.now() + hours * 3_600_000), endsAt: new Date(Date.now() + (hours + 2) * 3_600_000), repeatsUntil: null,
    sellerId: null, seller: null, reviewNote: null, updatedAt: new Date('2027-01-10T12:00:00Z'), ...over,
  });
  promo.findMany = async () => [
    stored('ours', 'live', 1), stored('ended', 'live', -9), stored('sent', 'pending', 30, { sellerId: 's1', seller: { legalName: 'Bar One LLC' } }), stored('late', 'pending', -9, { sellerId: 's1' }),
  ];
  const { promos } = await as('promo-admin').admin.promos.list();
  assert.deepEqual(promos.map((p) => [p.id, p.state, p.postedBy]), [['sent', 'pending', 'Bar One LLC'], ['ours', 'live', null], ['late', 'ended', 'Bar One'], ['ended', 'ended', null]]);
  assert.equal(promos[0].version, '2027-01-10T12:00:00.000Z');
});
