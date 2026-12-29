import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, test } from 'node:test';
import express from 'express';
import helmet from 'helmet';
import { db } from '../lib/db';
import { signVendorAccessToken } from '../vendor/accessToken';
import hostPayoutLandingRouter from './hostPayoutLanding';
import vendorBandsRouter from './vendorBands';
import vendorWelcomePagesRouter from './vendorWelcomePages';
import welcomeLandingRouter from './welcomeLanding';

const page = db.vendorWelcomePage as any;
const seat = db.vendorSeat as any;
const location = db.vendorLocation as any;
const venue = db.venue as any;
const band = db.vendorBand as any;
const raw = db as any;
const saved = [page, seat, location, venue, band].map((model) => [model, {
  findMany: model.findMany, findFirst: model.findFirst, upsert: model.upsert, update: model.update,
}] as const);
const queryRaw = raw.$queryRaw;

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15) Chrome/130';
const input = {
  locationId: 'loc_1', title: 'Peach House', welcome: 'Hi!\nMake yourself at home.', checkIn: 'After 3 PM', houseRules: 'No smoking', checkOut: 'By 11 AM',
  phone: '(404) 555-0123', favorites: [{ name: 'Corner Café', note: 'Best biscuits' }], published: true,
};
const row = (over = {}) => ({
  id: 'wp_1', sellerId: 'sel_1', ...input, code: 'ABCD2345', views: 4, createdAt: new Date(), updatedAt: new Date(),
  location: { lat: 33.7866, lng: -84.3833 }, ...over,
});

let role: string; let sellerState: string; let approval: { approvedAt: Date | null; pausedAt: Date | null }; let upserted: any; let where: any; let views: number; let stored: any;

beforeEach(() => {
  approval = { approvedAt: null, pausedAt: null };
  band.findMany = async () => [];
  role = 'owner'; sellerState = 'ACTIVE'; upserted = undefined; where = undefined; views = 0; stored = row();
  seat.findMany = async () => [{ id: 'seat_1', userId: 'usr_1', sellerId: 'sel_1', role, state: 'ACTIVE', locationIds: [], bookableIds: [], seller: { id: 'sel_1', state: sellerState, ...approval, locations: [] } }];
  location.findFirst = async (args: any) => (args.where.id === 'loc_1' && args.where.sellerId === 'sel_1' ? { id: 'loc_1' } : null);
  page.findMany = async (args: any) => { where = args.where; return [stored]; };
  page.findFirst = async (args: any) => { where = args.where; return stored; };
  page.upsert = async (args: any) => { upserted = args; return row({ ...args.create, views: 0 }); };
  page.update = async () => { views += 1; };
  raw.$queryRaw = async () => [];
  venue.findMany = async () => [];
});
afterEach(() => { for (const [model, original] of saved) Object.assign(model, original); raw.$queryRaw = queryRaw; });

async function call(path: string, body?: unknown, userAgent = IPHONE) {
  const app = express();
  app.use(helmet(), express.json(), vendorWelcomePagesRouter, vendorBandsRouter, hostPayoutLandingRouter, welcomeLandingRouter);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'user-agent': userAgent, 'Content-Type': 'application/json', Authorization: `Bearer ${signVendorAccessToken({ userId: 'usr_1', email: 'owner@example.test' })}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, text, json: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : undefined, headers: res.headers };
  } finally { server.close(); }
}

test('a host saves one page per place, and an edit never changes the printed code', async () => {
  const { status, json } = await call('/vendor/welcome-pages', input);
  assert.equal(status, 200);
  assert.match(json.page.url, /^https:\/\/api\.bytspot\.app\/welcome\/[2-9A-HJ-NP-Z]{12}$/);
  assert.deepEqual(upserted.where, { locationId: 'loc_1' });
  assert.equal(upserted.create.sellerId, 'sel_1');
  assert.equal('code' in upserted.update, false);
  assert.equal('sellerId' in json.page, false);
});

test('a Wi-Fi password sent by mistake is never stored', async () => {
  await call('/vendor/welcome-pages', { ...input, wifiPassword: 'hunter22', wifiName: 'Peach' });
  assert.doesNotMatch(JSON.stringify(upserted), /hunter22|wifi/i);
});

test('a bad page is refused before anything is saved', async () => {
  for (const [over, status] of [
    [{ title: ' ' }, 400], [{ welcome: 'x'.repeat(2001) }, 400], [{ favorites: Array(9).fill({ name: 'A' }) }, 400],
    [{ phone: 'call me' }, 409], [{ locationId: 'someone_elses' }, 409],
  ] as const) {
    const reply = await call('/vendor/welcome-pages', { ...input, ...over });
    assert.equal(reply.status, status, JSON.stringify(over));
    assert.ok(reply.json.blockers.length);
  }
  assert.equal(upserted, undefined);
});

test('owners and managers edit, in setup too, and nobody else does', async () => {
  for (const [who, state, status] of [
    ['owner', 'ACTIVE', 200], ['manager', 'DRAFT', 200], ['staff', 'ACTIVE', 403], ['door', 'ACTIVE', 403], ['owner', 'SUSPENDED', 403],
  ] as const) {
    role = who; sellerState = state;
    assert.equal((await call('/vendor/welcome-pages', input)).status, status, `${who} at a ${state} business`);
    assert.equal((await call('/vendor/welcome-pages')).status, status);
  }
});

test('the list is this business\'s own and says whether Bytspot approved it', async () => {
  const { json } = await call('/vendor/welcome-pages');
  assert.deepEqual(where, { sellerId: 'sel_1' });
  assert.equal(json.approved, false);
  assert.equal(json.pages[0].views, 4);
});

test('a guest sees the host\'s words, places nearby and a call button', async () => {
  raw.$queryRaw = async () => [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }];
  const listed = { onlineOnly: false, address: '1 Main St', listedAt: new Date(), discoverable: true, googlePlaceId: null, bookingProvider: null, bookingUrl: null };
  venue.findMany = async () => [
    { ...listed, id: 'v1', name: 'Near Coffee', category: 'coffee', lat: 33.787, lng: -84.384 },
    { ...listed, id: 'v2', name: 'Rival Hotel', category: 'hotel', lat: 33.787, lng: -84.384 },
    { ...listed, id: 'v3', name: 'Far Diner', category: 'restaurant', lat: 34.2, lng: -84.384 },
  ];
  const { status, text, headers } = await call('/welcome/abcd-2345');
  assert.equal(status, 200);
  assert.equal(where.code, 'ABCD2345');
  for (const words of ['Peach House', 'After 3 PM', 'No smoking', 'By 11 AM', 'Corner Café', 'Best biscuits', 'Near Coffee', 'href="tel:4045550123"']) assert.ok(text.includes(words), words);
  assert.doesNotMatch(text, /Rival Hotel|Far Diner|<script|<img/);
  assert.match(text, /https:\/\/maps\.apple\.com/);
  assert.match(text, /name="robots" content="noindex"/);
  assert.match(headers.get('content-security-policy') ?? '', /^default-src 'none'/);
  assert.equal(headers.get('cache-control'), 'private, no-store');
  assert.equal(views, 1);

  const android = (await call('/welcome/ABCD2345', undefined, ANDROID)).text;
  assert.match(android, /https:\/\/www\.google\.com\/maps/);
  assert.doesNotMatch(android, /maps\.apple\.com|App Store/);
});

test('only a published page of an approved business that is not paused opens', async () => {
  await call('/welcome/ABCD2345');
  assert.equal(where.published, true);
  assert.deepEqual(where.seller, { approvedAt: { not: null }, pausedAt: null, state: { notIn: ['SUSPENDED', 'CLOSED'] } });
  stored = null;
  const gone = await call('/welcome/ABCD2345');
  assert.equal(gone.status, 404);
  assert.match(gone.text, /Ask your host/);
  assert.equal((await call('/welcome/nope')).status, 404);
});

test('host text is escaped, empty sections are left out, and nearby failing keeps the page', async () => {
  raw.$queryRaw = async () => { throw new Error('down'); };
  stored = row({ title: '<img src=x>', welcome: null, houseRules: null, phone: null, favorites: [{ name: '"><script>x</script>', note: '' }] });
  const { status, text } = await call('/welcome/ABCD2345');
  assert.equal(status, 200);
  assert.doesNotMatch(text, /<img|<script|House rules<\/h2>|Need help|Nearby on Bytspot/);
});

test('a database failure is not reported as a missing page', async () => {
  page.findFirst = async () => { throw new Error('db down'); };
  assert.equal((await call('/welcome/ABCD2345')).status, 500);
});

test('an approved host sets up bands before payouts are on, and nobody else does', async () => {
  const now = new Date();
  for (const [who, state, seller, status] of [
    ['owner', 'PENDING', { approvedAt: now, pausedAt: null }, 200], ['manager', 'DRAFT', { approvedAt: now, pausedAt: null }, 200],
    ['owner', 'PENDING', { approvedAt: null, pausedAt: null }, 403], ['owner', 'PENDING', { approvedAt: now, pausedAt: now }, 403],
    ['staff', 'PENDING', { approvedAt: now, pausedAt: null }, 403], ['owner', 'SUSPENDED', { approvedAt: now, pausedAt: null }, 403],
    ['owner', 'ACTIVE', { approvedAt: null, pausedAt: null }, 200], ['door', 'ACTIVE', { approvedAt: now, pausedAt: null }, 403],
  ] as const) {
    role = who; sellerState = state; approval = seller;
    assert.equal((await call('/vendor/bands')).status, status, `${who} at a ${state} business`);
  }
});

test('a tapped item with no fresh code opens no page, in the app or in a browser', async () => {
  band.findFirst = async () => { throw new Error('must not be looked up'); };
  for (const link of ['https://bytspot.app/BYT424-0301', '', 42, 'x'.repeat(700)]) assert.equal((await call('/welcome/tag', { link })).status, 404);
  const browser = await call('/welcome/tag/BYT424-0301');
  assert.equal(browser.status, 404);
  assert.match(browser.text, /Show it to staff/);
});

test('Stripe sends a host who started in the app back to the app', async () => {
  for (const path of ['/payouts/business/return', '/payouts/business/refresh']) {
    const { status, text } = await call(path);
    assert.equal(status, 200);
    assert.match(text, /href="bytspot:\/\/payouts\/business"/);
  }
});
