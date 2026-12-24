import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import { config } from '../config';
import { tripProblem, tripUrl, useFlightSearchFetchForTest } from '../services/flightSearch';
import { appRouter } from './router';
import { createCallerFactory, resetLocalRateLimitForTests } from './trpc';

const caller = createCallerFactory(appRouter)({ user: { userId: 'me' }, clientRateLimitKey: 'flight-search' } as never);
const guest = createCallerFactory(appRouter)({ user: null, clientRateLimitKey: 'flight-search-guest' } as never);
const settings = config as { travelpayoutsToken: string; travelpayoutsMarker: string };
const original = { ...settings };
const later = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

let calls: { url: URL; headers: Record<string, string> }[] = [];
let answer: (url: URL) => Response;
let restore = () => {};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  resetLocalRateLimitForTests();
  settings.travelpayoutsToken = 'test-key';
  settings.travelpayoutsMarker = '827993';
  calls = [];
  answer = () => json({ currency: 'usd', data: [] });
  restore = useFlightSearchFetchForTest(async (raw, init) => {
    const url = new URL(raw);
    calls.push({ url, headers: init.headers });
    return answer(url);
  });
});
afterEach(() => { restore(); Object.assign(settings, { travelpayoutsToken: original.travelpayoutsToken, travelpayoutsMarker: original.travelpayoutsMarker }); });

test('the live search link carries the trip, the travelers and the partner ID', () => {
  const link = (returnOn?: string, travelers = 2) => new URL(tripUrl({ from: 'ATL', to: 'MIA', departOn: '2027-01-05', returnOn, travelers }));
  const url = link('2027-01-18');
  assert.equal(url.origin + url.pathname, 'https://tp.media/r');
  assert.equal(url.searchParams.get('marker'), '827993.plan');
  assert.equal(url.searchParams.get('p'), '4114');
  assert.equal(url.searchParams.get('u'), 'https://www.aviasales.com/search/ATL0501MIA18012');
  assert.equal(link(undefined, 1).searchParams.get('u'), 'https://www.aviasales.com/search/ATL0501MIA1');
  assert.doesNotMatch(url.href, /test-key/);
});

test('clicks are labelled by where the search started, and older apps stay under Plan', async () => {
  const trip = { from: 'ATL', to: 'MIA', departOn: later(20), travelers: 1 };
  const marker = async (surface?: 'plan' | 'discover' | 'home') => new URL((await caller.flightSearch.trip({ ...trip, ...(surface && { surface }) })).url).searchParams.get('marker');
  assert.equal(await marker(), '827993.plan');
  assert.equal(await marker('discover'), '827993.discover');
  assert.equal(await marker('home'), '827993.home');
  await assert.rejects(() => caller.flightSearch.trip({ ...trip, surface: 'x.y' as never }), { code: 'BAD_REQUEST' });
});

test('a guest can tell whether search is on, without a call to Travelpayouts', async () => {
  assert.deepEqual(await guest.flightSearch.status(), { search: true });
  settings.travelpayoutsToken = '';
  assert.deepEqual(await guest.flightSearch.status(), { search: false });
  assert.equal(calls.length, 0);
});

test('a trip is refused for the same place, past, far-off, reversed or impossible dates', () => {
  const now = new Date('2026-12-23T03:00:00Z');
  const trip = { from: 'ATL', to: 'MIA', departOn: '2027-01-15', returnOn: '2027-01-18', travelers: 2 };
  assert.equal(tripProblem(trip, now), null);
  assert.equal(tripProblem({ ...trip, returnOn: undefined }, now), null);
  assert.equal(tripProblem({ ...trip, returnOn: '2027-01-15' }, now), null, 'a day trip is fine');
  assert.equal(tripProblem({ ...trip, departOn: '2026-12-22' }, now), null, 'still the 22nd in Atlanta');
  assert.match(tripProblem({ ...trip, to: 'ATL' }, now)!, /different/);
  assert.match(tripProblem({ ...trip, departOn: '2026-12-20' }, now)!, /passed/);
  assert.match(tripProblem({ ...trip, returnOn: '2027-01-14' }, now)!, /return/);
  assert.match(tripProblem({ ...trip, departOn: '2027-02-30', returnOn: undefined }, now)!, /real/);
  assert.match(tripProblem({ ...trip, departOn: '2027-13-01', returnOn: undefined }, now)!, /real/);
  assert.match(tripProblem({ ...trip, returnOn: '2027-12-20' }, now)!, /11 months/);
});

test('a fare for the exact dates wins; otherwise the month is used and says so', async () => {
  const trip = { from: 'ATL', to: 'MIA', departOn: later(40), returnOn: later(43), travelers: 2 };
  const exact = (url: URL) => url.searchParams.get('departure_at')!.length === 10;
  answer = (url) => json({ currency: 'usd', data: exact(url) ? [{ price: 209 }, { price: 180.2 }] : [{ price: 46 }] });
  assert.deepEqual((await caller.flightSearch.trip(trip)).hint, { scope: 'dates', fromUsd: 181 });
  assert.equal(calls.length, 2);
  for (const { url, headers } of calls) {
    assert.equal(headers['X-Access-Token'], 'test-key');
    assert.doesNotMatch(url.href, /test-key/, 'the key never travels in a URL');
    assert.equal(url.searchParams.get('currency'), 'usd');
    assert.equal(url.searchParams.get('market'), 'us');
    assert.equal(url.searchParams.get('one_way'), 'false');
  }
  answer = (url) => json({ currency: 'usd', data: exact(url) ? [] : [{ price: 0 }, { price: '12' }, { price: 46 }] });
  assert.deepEqual((await caller.flightSearch.trip(trip)).hint, { scope: 'month', fromUsd: 46 });
  calls = [];
  await caller.flightSearch.trip({ ...trip, returnOn: undefined });
  assert.ok(calls.every(({ url }) => url.searchParams.get('one_way') === 'true' && !url.searchParams.has('return_at')));
});

test('no fare, another currency or a failed lookup still gives the live search', async () => {
  const trip = { from: 'ATL', to: 'LOS', departOn: later(20), travelers: 1 };
  for (const reply of [() => json({ data: [] }), () => json({ currency: 'rub', data: [{ price: 4000 }] }), () => json({}, 401), () => json(null), (): Response => { throw new Error('down'); }]) {
    answer = reply;
    const found = await caller.flightSearch.trip(trip);
    assert.equal(found.hint, null);
    assert.match(found.url, /^https:\/\/tp\.media\/r\?/);
  }
});

test('places keep cities and airports once each, and drop anything malformed', async () => {
  answer = () => json([
    { type: 'city', code: 'ATL', name: 'Atlanta', country_name: 'United States', coordinates: { lat: 33.7, lon: -84.4 } },
    { type: 'airport', code: 'ATL', name: 'Hartsfield-Jackson', country_name: 'United States' },
    { type: 'airport', code: 'PDK', name: 'DeKalb Peachtree Airport', city_name: 'Atlanta' },
    { type: 'country', code: 'US', name: 'United States' }, { type: 'city', code: 'bad!', name: 'X' }, { type: 'city', code: 'AAA', name: ' ' },
  ]);
  const { places } = await caller.flightSearch.places({ term: ' Atlanta ' });
  assert.deepEqual(places, [
    { code: 'ATL', kind: 'city', name: 'Atlanta', city: null, country: 'United States', lat: 33.7, lng: -84.4 },
    { code: 'PDK', kind: 'airport', name: 'DeKalb Peachtree Airport', city: 'Atlanta', country: null, lat: null, lng: null },
  ]);
  assert.equal(calls[0].url.searchParams.get('term'), 'atlanta');
  assert.deepEqual(calls[0].url.searchParams.getAll('types[]'), ['city', 'airport']);
  answer = () => json({}, 500);
  await assert.rejects(() => caller.flightSearch.places({ term: 'miami' }), { code: 'SERVICE_UNAVAILABLE' });
});

test('search needs a member and the key, and refuses bad trips before calling out', async () => {
  const trip = { from: 'ATL', to: 'MIA', departOn: later(20), travelers: 1 };
  await assert.rejects(() => guest.flightSearch.trip(trip), { code: 'UNAUTHORIZED' });
  await assert.rejects(() => caller.flightSearch.trip({ ...trip, to: 'ATL' }), { code: 'BAD_REQUEST' });
  await assert.rejects(() => caller.flightSearch.trip({ ...trip, travelers: 10 }), { code: 'BAD_REQUEST' });
  await assert.rejects(() => caller.flightSearch.trip({ ...trip, from: 'atl/' }), { code: 'BAD_REQUEST' });
  settings.travelpayoutsToken = '';
  await assert.rejects(() => caller.flightSearch.trip(trip), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(() => caller.flightSearch.places({ term: 'miami' }), { code: 'PRECONDITION_FAILED' });
  assert.equal(calls.length, 0);
});
