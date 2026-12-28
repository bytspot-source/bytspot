import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, test } from 'node:test';
import express from 'express';
import { db } from '../lib/db';
import { signVendorAccessToken } from '../vendor/accessToken';
import { ACTIVITY_LIMIT } from '../vendor/activities';
import vendorActivitiesRouter from './vendorActivities';

const promo = db.venuePromo as any;
const seat = db.vendorSeat as any;
const location = db.vendorLocation as any;
const venue = db.venue as any;
const saved = [promo, seat, location, venue].map((model) => [model, {
  findMany: model.findMany, findFirst: model.findFirst, create: model.create, update: model.update, updateMany: model.updateMany, count: model.count,
}] as const);

/** What the API wrote, and who is signed in. */
let writes: { create?: any; update?: any; updateMany?: any };
let role = 'owner';
let sellerState = 'ACTIVE';
let stored: any;

const PHOTO = `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]).toString('base64')}`;
const day = (days: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(Date.now() + days * 86_400_000));
const input = { locationId: 'loc_1', kind: 'dj', title: 'DJ Kay', date: day(5), startTime: '22:00', endTime: '02:00', photo: PHOTO };
const INCLUDED = { photo: { id: 'ph1', storageKey: null }, venue: { name: 'Bar One', menuLocation: { id: 'loc_1', sellerId: 'sel_1' } } };
const activity = (over = {}) => ({
  id: 'act_1', sellerId: 'sel_1', venueId: 'v1', kind: 'dj', title: 'DJ Kay', details: null, startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 90_000_000),
  repeatsUntil: null, action: 'none', actionUrl: null, state: 'live', reviewNote: null, ...INCLUDED, ...over,
});

beforeEach(() => {
  writes = {}; role = 'owner'; sellerState = 'ACTIVE'; stored = activity();
  seat.findMany = async () => [{ id: 'seat_1', userId: 'usr_1', sellerId: 'sel_1', role, state: 'ACTIVE', locationIds: [], bookableIds: [], seller: { id: 'sel_1', state: sellerState, locations: [] } }];
  location.findFirst = async ({ where }: any) => (where.id === 'loc_1' && where.sellerId === 'sel_1' ? { menuVenueId: 'v1' } : null);
  location.findMany = async () => [{ id: 'loc_1', menuVenue: { name: 'Bar One' } }];
  venue.findFirst = async () => ({ bookingProvider: null, bookingUrl: null, bookingCheckedAt: null, bookingExpiresAt: null });
  promo.count = async () => 0;
  promo.findMany = async () => [stored];
  promo.findFirst = async ({ where }: any) => (where.id === stored.id && where.sellerId === stored.sellerId ? stored : null);
  promo.create = async (args: any) => { writes.create = args.data; return { ...args.data, id: 'act_new', reviewNote: null, ...INCLUDED }; };
  promo.update = async (args: any) => { writes.update = args; return { ...stored, ...args.data, ...INCLUDED }; };
  promo.updateMany = async (args: any) => { writes.updateMany = args; return { count: args.where.id === stored.id && args.where.sellerId === stored.sellerId ? 1 : 0 }; };
});
afterEach(() => { for (const [model, original] of saved) Object.assign(model, original); });

async function call(path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const app = express();
  app.use(express.json({ limit: '4mb' }), vendorActivitiesRouter);
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${signVendorAccessToken({ userId: 'usr_1', email: 'owner@example.test' })}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  } finally { server.close(); }
}
const refused = async (over: object, status: number, pattern: RegExp) => {
  const reply = await call('/vendor/activities', { ...input, ...over });
  assert.equal(reply.status, status, JSON.stringify(reply.body));
  assert.match(reply.body.blockers.join(' '), pattern);
  assert.equal(writes.create, undefined, 'nothing is saved');
};

test('a new activity waits for approval, at the venue\'s own place and clock', async () => {
  const reply = await call('/vendor/activities', { ...input, title: ' DJ Kay ', details: ' Doors at 9 ', repeats: true, action: 'rsvp', actionUrl: 'https://bar.example/rsvp' });
  assert.equal(reply.status, 201);
  const { startsAt, endsAt, repeatsUntil, photo, ...rest } = writes.create;
  assert.deepEqual(rest, {
    venueId: 'v1', kind: 'dj', title: 'DJ Kay', details: 'Doors at 9', action: 'rsvp', actionUrl: 'https://bar.example/rsvp', sellerId: 'sel_1', createdByUserId: 'usr_1', state: 'pending',
  });
  assert.equal(endsAt - startsAt, 4 * 3_600_000, 'an end before the start is the next day');
  assert.ok(repeatsUntil > endsAt);
  assert.equal(photo.create.mimeType, 'image/jpeg');
  assert.deepEqual([reply.body.activity.state, reply.body.activity.date, reply.body.activity.startTime, reply.body.activity.endTime], ['pending', input.date, '22:00', '02:00']);
  assert.equal('sellerId' in reply.body.activity, false);
});

test('owners and managers post, before the business can sell too, and nobody else does', async () => {
  for (const [who, state, status] of [
    ['owner', 'ACTIVE', 201], ['manager', 'ACTIVE', 201], ['owner', 'DRAFT', 201], ['manager', 'PENDING', 201],
    ['staff', 'ACTIVE', 403], ['door', 'ACTIVE', 403], ['serviceProvider', 'ACTIVE', 403], ['owner', 'SUSPENDED', 403], ['owner', 'CLOSED', 403],
  ] as const) {
    role = who; sellerState = state;
    assert.equal((await call('/vendor/activities', input)).status, status, `${who} at a ${state} business`);
  }
  role = 'door'; sellerState = 'ACTIVE';
  assert.equal((await call('/vendor/activities')).status, 403);
  assert.equal((await call('/vendor/activities/act_1', input)).status, 403);
  assert.equal((await call('/vendor/activities/act_1/remove', {})).status, 403);
  assert.equal(writes.updateMany, undefined);
});

test('a place Bytspot has not linked, or that is another business\'s, can\'t be posted for', async () => {
  await refused({ locationId: 'someone-elses' }, 409, /connected this place/);
  let where: any;
  location.findFirst = async (args: any) => { where = args.where; return null; };
  await refused({}, 409, /connected this place/);
  assert.deepEqual(where, { sellerId: 'sel_1', state: 'ACTIVE', menuVenue: { discoverable: true, onlineOnly: false }, id: 'loc_1' });
});

test('what a venue sends is checked by the team\'s own rules', async () => {
  await refused({ photo: undefined }, 400, /Add a photo/);
  await refused({ photo: `data:image/svg+xml;base64,${'A'.repeat(40)}` }, 400, /./);
  await refused({ title: 'DJ' }, 400, /3 to 60/);
  await refused({ details: '2-for-1 margaritas' }, 400, /drink prices and deals/);
  await refused({ date: day(-3) }, 400, /has passed/);
  await refused({ startTime: '10:00', endTime: '09:00' }, 400, /16 hours/);
  await refused({ action: 'tickets' }, 400, /Paste the link/);
  await refused({ action: 'tickets', actionUrl: 'javascript:alert(1)' }, 400, /https/);
  await refused({ action: 'table' }, 409, /no booking link/);
  await refused({ date: 'Friday' }, 400, /date and times/);
  await refused({ sellerId: 'sel_2' }, 400, /./);
  promo.count = async () => ACTIVITY_LIMIT;
  await refused({}, 409, /Remove one first/);
});

test('a change goes back for approval, and keeps its photo unless a new one is sent', async () => {
  stored = activity({ state: 'rejected', reviewNote: 'Blurry' });
  const { photo, ...words } = input;
  const reply = await call('/vendor/activities/act_1', { ...words, title: 'DJ Kay and friends' });
  assert.equal(reply.status, 200);
  assert.equal(writes.update.data.state, 'pending');
  assert.equal(writes.update.data.reviewNote, null);
  assert.equal('photo' in writes.update.data, false);
  assert.deepEqual(writes.update.where, { id: 'act_1', sellerId: 'sel_1', state: { not: 'removed' } });
  await call('/vendor/activities/act_1', { ...words, photo });
  assert.equal(writes.update.data.photo.upsert.update.mimeType, 'image/jpeg');
});

test('sending an old one again can\'t pass the limit, and a change doesn\'t count itself', async () => {
  stored = activity({ state: 'rejected' });
  let where: any;
  promo.count = async (args: any) => { where = args.where; return ACTIVITY_LIMIT - 1; };
  assert.equal((await call('/vendor/activities/act_1', input)).status, 200);
  assert.deepEqual(where.id, { not: 'act_1' });
  promo.count = async () => ACTIVITY_LIMIT;
  writes.update = undefined;
  const reply = await call('/vendor/activities/act_1', input);
  assert.equal(reply.status, 409);
  assert.match(reply.body.blockers.join(' '), /Remove one first/);
  assert.equal(writes.update, undefined);
});

test('another business\'s activity can\'t be changed or taken down', async () => {
  stored = activity({ sellerId: 'sel_2' });
  assert.equal((await call('/vendor/activities/act_1', input)).status, 404);
  assert.equal(writes.update, undefined);
  assert.equal((await call('/vendor/activities/act_1/remove', {})).status, 404);
});

test('a venue takes its own activity down at once', async () => {
  assert.deepEqual(await call('/vendor/activities/act_1/remove', {}), { status: 200, body: { removed: true } });
  assert.deepEqual(writes.updateMany, { where: { id: 'act_1', sellerId: 'sel_1', state: { not: 'removed' } }, data: { state: 'removed' } });
});

test('the list has this business\'s activities, ended ones last, and where it can post', async () => {
  let where: any;
  promo.findMany = async (args: any) => {
    where = args.where;
    return [activity({ id: 'over', startsAt: new Date(Date.now() - 9e6), endsAt: new Date(Date.now() - 5e6) }), activity({ id: 'later' }), activity({ id: 'moved', state: 'rejected', reviewNote: 'Blurry', venue: { name: 'Bar One', menuLocation: { id: 'loc_9', sellerId: 'sel_2' } } })];
  };
  const { body } = await call('/vendor/activities');
  assert.equal(where.sellerId, 'sel_1');
  assert.deepEqual(where.state, { not: 'removed' });
  assert.deepEqual(body.activities.map((a: any) => [a.id, a.state, a.locationId, a.reviewNote]), [['later', 'live', 'loc_1', null], ['moved', 'rejected', null, 'Blurry'], ['over', 'ended', 'loc_1', null]]);
  assert.deepEqual(body.places, [{ id: 'loc_1', name: 'Bar One' }]);
});
