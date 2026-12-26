import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConciergeDiscovery, type ConciergeDependencies } from './conciergeDiscovery';
import { eventConversation, eventWindow, matchEvents, otherWords, requestFromReading, zonedInstant, type EventCandidate } from './conciergeEvents';
import { geohash, ticketmasterCandidate, ticketmasterEvents } from './conciergeEventSources';

const midtown = { lat: 33.7838, lng: -84.383 };
const christmasNight = new Date('2026-12-26T02:00:00Z');
const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000);
const event = (over: Partial<EventCandidate> = {}): EventCandidate => ({
  id: 'tm:1', source: 'ticketmaster', title: 'The Nutcracker', venueName: 'Cobb Energy Centre', address: 'Atlanta, GA', lat: 33.79, lng: -84.39,
  startsAt: soon(24), timeKnown: true, timeZone: 'America/New_York', price: null, imageUrl: null, url: 'https://www.ticketmaster.com/event/1',
  tags: 'Arts & Theatre Dance', family: false, ...over,
});
function ask(turns: string[], over: Partial<ConciergeDependencies> = {}, input: object = {}) {
  const run = createConciergeDiscovery({ venues: async () => [], places: async () => ({ places: [], source: 'google' }), events: [async () => [event()]], ...over });
  return run({ messages: turns.map((content) => ({ role: 'user' as const, content })), location: midtown, showsEvents: true, ...input });
}

test('asking for something to go to reads as events, however it is said', () => {
  const read = (text: string) => { const r = eventConversation([text]); return r && [r.holiday, r.when, r.audience]; };
  assert.deepEqual(read('chrismas event happening around'), ['christmas', 'any', 'any']);
  assert.deepEqual(read('Christmas events near me'), ['christmas', 'any', 'any']);
  assert.deepEqual(read('anything fun for kids near me'), [null, 'any', 'kids']);
  assert.deepEqual(read('fun spot for adults tonight'), [null, 'tonight', 'adults']);
  assert.deepEqual(read("what's going on this weekend"), [null, 'this_weekend', 'any']);
  assert.deepEqual(read('family things to do'), [null, 'any', 'kids']);
  assert.deepEqual(read('where can I take my kids'), [null, 'any', 'kids']);
  assert.deepEqual(read('hawks game tomorrow'), [null, 'tomorrow', 'any']);
  assert.deepEqual(read("what's the move tonight"), [null, 'tonight', 'any']);
  assert.deepEqual(read('my 6 year old is bored'), [null, 'any', 'kids']);
});

test('a kind of place, a named place or a venue to hire keeps its own search', () => {
  for (const text of ['Dinner nearby', 'christmas dinner', 'restaurants with live music', 'fun bars', 'kids clothing store', 'coffee nearby', 'parks',
    'show me sushi', 'event venue for my wedding', '"Kids Club"', 'board games store']) assert.equal(eventConversation([text]), null, text);
});

test('a short follow-up narrows the last event search, and a new ask replaces it', () => {
  const kids = eventConversation(['christmas events near me', 'for kids']);
  assert.deepEqual([kids?.holiday, kids?.audience], ['christmas', 'kids']);
  assert.equal(eventConversation(['christmas events near me', 'what about this weekend?'])?.when, 'this_weekend');
  assert.deepEqual(eventConversation(['events tonight', 'no comedy'])?.excluded, ['comedy']);
  assert.equal(eventConversation(['christmas events near me', 'coffee nearby']), null);
  assert.equal(eventConversation(['coffee nearby', 'tonight']), null);
});

test('dates follow the clock where the event is, and a night runs to 5 AM', () => {
  const span = (when: any, holiday: any = null, now = christmasNight) => { const w = eventWindow({ when, holiday }, now); return [w.startsAt.toISOString(), w.endsAt.toISOString()]; };
  assert.deepEqual(span('tonight'), ['2026-12-26T02:00:00.000Z', '2026-12-26T10:00:00.000Z']);
  assert.deepEqual(span('this_weekend'), ['2026-12-26T02:00:00.000Z', '2026-12-28T10:00:00.000Z']);
  assert.deepEqual(span('this_weekend', null, new Date('2026-12-27T18:00:00Z')), ['2026-12-27T18:00:00.000Z', '2026-12-28T10:00:00.000Z']);
  assert.deepEqual(span({ monthDay: [12, 31] }), ['2026-12-31T10:00:00.000Z', '2027-01-01T10:00:00.000Z']);
  assert.deepEqual(span('any', 'christmas'), ['2026-12-26T02:00:00.000Z', '2027-01-03T10:00:00.000Z']);
  assert.deepEqual(span('any', 'christmas', new Date('2027-06-01T12:00:00Z')), ['2027-11-15T10:00:00.000Z', '2028-01-03T10:00:00.000Z']);
  // 1 AM Saturday is still Friday night.
  assert.deepEqual(span('tonight', null, new Date('2026-12-26T06:00:00Z')), ['2026-12-26T06:00:00.000Z', '2026-12-26T10:00:00.000Z']);
  assert.equal(zonedInstant(2027, 7, 4, 5, 'America/New_York').toISOString(), '2027-07-04T09:00:00.000Z');
});

test('listings that are not events, are over or are for the wrong crowd are left out', () => {
  const request = (text: string) => eventConversation([text])!;
  const titles = (text: string, list: EventCandidate[]) => {
    const r = request(text);
    return matchEvents(list, r, eventWindow(r, new Date()), otherWords(r, null), 'America/New_York').events.map((e) => e.title);
  };
  const list = [event({ id: 'a' }), event({ id: 'tm:2', title: 'Tours: Truist Park' }), event({ id: 'tm:3', title: 'Season Pass' }), event({ id: 'tm:4', title: 'Late Show', startsAt: soon(25), tags: 'Arts Comedy' }),
    event({ id: 'tm:5', title: 'Over', startsAt: soon(-2) }), event({ id: 'party', title: 'House Party', startsAt: soon(26), source: 'bytspot_party', tags: 'Party' })];
  assert.deepEqual(titles('events near me', list), ['The Nutcracker', 'Late Show', 'House Party']);
  assert.deepEqual(titles('events for kids', list), ['The Nutcracker']);
  assert.deepEqual(titles('comedy shows', list), ['Late Show']);
  assert.deepEqual(titles('events, no comedy', list), ['The Nutcracker', 'House Party']);
});

test('a run of the same show is one card that counts its other dates', () => {
  const r = eventConversation(['christmas events'])!;
  const { events } = matchEvents([event({ startsAt: soon(48) }), event({ id: 'tm:9', startsAt: soon(24) })], { ...r, holiday: null }, eventWindow({ when: 'any', holiday: null }, new Date()), [], 'America/New_York');
  assert.deepEqual(events.map((e) => [e.id, e.moreDates]), [['tm:9', 1]]);
});

test('the app gets event cards; an older app gets the same events as text and a status it accepts', async () => {
  const response = await ask(['events happening around']);
  assert.equal(response.status, 'ready');
  assert.equal(response.events[0].title, 'The Nutcracker');
  assert.match(response.events[0].distance!, /mi$/);
  assert.equal('tags' in response.events[0], false);
  const older = await ask(['events happening around'], {}, { showsEvents: undefined });
  assert.equal(older.status, 'empty', 'older apps refuse a ready reply with no place cards');
  assert.deepEqual(older.events, []);
  assert.match(older.reply, /• The Nutcracker, .*Cobb Energy Centre/);
});

test('nothing listed is said plainly, a failed listing is named, and no event is made up', async () => {
  const none = await ask(['events near me'], { events: [async () => []] });
  assert.deepEqual([none.status, none.events.length], ['empty', 0]);
  assert.match(none.reply, /didn’t find any events/);
  const down = await ask(['events near me'], { events: [async () => { throw new Error('down'); }, async () => []] });
  assert.match(down.reply, /couldn’t check every event listing/);
  const other = await ask(['jazz concerts'], { events: [async () => [event()]] });
  assert.match(other.reply, /didn’t find jazz music events/);
  assert.equal(other.events.length, 1);
});

test('kids also get places to go, and far events are left out', async () => {
  const searched: string[] = [];
  const response = await ask(['anything fun for kids near me'], {
    events: [async () => [event(), event({ id: 'far', title: 'Disney On Ice', lat: 40.7, lng: -74 })]],
    places: async (search) => { searched.push(search.query); return { source: 'google', places: [{ placeId: search.query, name: `The ${search.query}`, address: 'x', lat: midtown.lat, lng: midtown.lng, primaryType: search.query } as any] }; },
  });
  assert.deepEqual(searched.sort(), ['museum', 'park', 'zoo']);
  assert.equal(response.cards.length, 3);
  assert.deepEqual(response.events.map((e) => e.title), ['The Nutcracker']);
  assert.match(response.reply, /age limits/);
});

test('a named area is searched there, and no location asks where', async () => {
  let near: unknown;
  const decatur = { lat: 33.7748, lng: -84.2963 };
  await ask(['events in Decatur this weekend'], { area: async () => decatur, events: [async (point) => { near = point; return []; }] });
  assert.deepEqual(near, decatur);
  const nowhere = await ask(['christmas events near me'], {}, { location: undefined });
  assert.equal(nowhere.status, 'needs_location');
});

test('the AI reader runs only with Smarter answers, only when needed, and can only pick fixed choices', async () => {
  let calls = 0;
  const readEvent = async () => { calls += 1; return { wantsEvents: true, audience: 'any', when: 'any', holiday: 'none' }; };
  assert.equal((await ask(['get us out of the house'], { readEvent })).events.length, 0);
  assert.equal(calls, 0);
  assert.equal((await ask(['get us out of the house'], { readEvent }, { smarter: true })).events.length, 1);
  await ask(['christmas events'], { readEvent }, { smarter: true });
  await ask(['Dinner nearby'], { readEvent }, { smarter: true });
  assert.equal(calls, 1);
  assert.equal(requestFromReading({ wantsEvents: true, audience: 'any', when: 'any', holiday: 'none', title: 'Fake Fest' }, 'x'), null);
  assert.equal(requestFromReading({ wantsEvents: false, audience: 'any', when: 'any', holiday: 'none' }, 'x'), null);
});

test('Ticketmaster gets a rough area and fixed words, never the exact position', async () => {
  assert.equal(geohash({ lat: 57.64911, lng: 10.40744 }), 'u4pru');
  const urls: URL[] = [];
  const row = { id: '1', name: 'Nutcracker', url: 'http://www.ticketmaster.com/event/1', dates: { start: { dateTime: '2026-12-27T00:00:00Z' }, timezone: 'America/New_York' } };
  const events = await ticketmasterEvents(midtown, { startsAt: christmasNight, endsAt: new Date('2027-01-03T10:00:00Z'), label: '' }, ['christmas'], {
    apiKey: 'key', cache: (_key, _ttl, load) => load(),
    fetch: (async (url: string) => { urls.push(new URL(url)); return urls.length === 1 ? new Response(JSON.stringify({ _embedded: { events: [row] } })) : new Response('', { status: 500 }); }) as typeof fetch,
  });
  assert.deepEqual(events.map((e) => [e.id, e.url]), [['tm:1', 'https://www.ticketmaster.com/event/1']]);
  assert.deepEqual(urls.map((u) => u.searchParams.get('keyword')), [null, 'christmas']);
  assert.equal(urls[0].searchParams.get('geoPoint'), geohash(midtown));
  assert.equal(urls.some((u) => u.search.includes('33.78')), false);
  assert.equal(urls[0].searchParams.get('startDateTime'), '2026-12-26T02:00:00Z');
});

test('cancelled, undated and unlinked Ticketmaster rows are dropped, and an unknown time is not guessed', () => {
  const row = { id: '1', name: 'Show', url: 'https://www.ticketmaster.com/event/1', dates: { start: { dateTime: '2026-12-27T00:00:00Z' } } };
  assert.equal(ticketmasterCandidate({ ...row, dates: { ...row.dates, status: { code: 'canceled' } } }), null);
  assert.equal(ticketmasterCandidate({ ...row, dates: { start: { dateTBA: true } } }), null);
  assert.equal(ticketmasterCandidate({ ...row, url: 'javascript:alert(1)' }), null);
  assert.equal(ticketmasterCandidate({ ...row, dates: { start: { localDate: '2026-12-27', timeTBA: true } } })?.timeKnown, false);
  assert.equal(ticketmasterCandidate(row)?.lat, null);
});
