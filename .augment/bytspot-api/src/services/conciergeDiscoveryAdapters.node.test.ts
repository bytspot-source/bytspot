import assert from 'node:assert/strict';
import test from 'node:test';
import { db } from '../lib/db';
import { conciergeCosts, conciergeReconcilePlaces, conciergeTravelOptions, conciergeVenues } from './conciergeDiscoveryAdapters';
import { createConciergeDiscovery, type ConciergeSearch } from './conciergeDiscovery';
import type { RecommendPlace, RecommendVenue } from './recommendations';

const delegate = db.venue as unknown as { findMany: (args: unknown) => Promise<unknown[]> };
const search: ConciergeSearch = { query: 'dumplings', mode: 'category', rail: 'eat_drink', location: { lat: 40, lng: -75 }, radius: 2000 };
function place(placeId: string): RecommendPlace {
  return { placeId, name: 'Dumplings nearby', address: '1 Test Street', lat: 40, lng: -75,
    rating: null, ratingCount: 0, priceLevel: null, types: ['restaurant'], primaryType: 'restaurant',
    photoUrls: [], photoAttributions: [], isOpen: null, websiteUri: null };
}
function row(over: Partial<Omit<RecommendVenue, 'imageUrl' | 'crowd'> & { discoverable: boolean }> = {}) {
  return { id: 'canonical-venue', slug: 'golden-house', name: 'Golden House', address: '1 Test Street',
    lat: 40, lng: -75, category: 'restaurant', googlePlaceId: 'visible-google', discoverable: true, ...over };
}

// Match the existing adapter-test convention: restore the Prisma delegate even on failure.
async function withFindMany(stub: typeof delegate.findMany, run: () => Promise<void>) {
  const original = delegate.findMany;
  delegate.findMany = stub;
  try { await run(); } finally { delegate.findMany = original; }
}

test('budget quotes use sellable linked inventory and eligible public tickets only', async () => {
  const windows = db.vendorAvailabilityWindow as unknown as typeof delegate;
  const commitments = db.vendorSlotCommitment as unknown as typeof delegate;
  const parties = db.party as unknown as typeof delegate;
  const blocks = db.userBlock as unknown as typeof delegate;
  const users = db.user as unknown as { findUnique: () => Promise<unknown> };
  const original = [windows.findMany, commitments.findMany, parties.findMany, blocks.findMany];
  const findUser = users.findUnique;
  const startsAt = new Date(Date.now() + 86400000);
  const party = { id: 'party', title: 'Show', capacity: 5, admissionPaused: false, status: 'published', closedAt: null,
    startsAt, endsAt: null, accessMode: 'paid-ticket', requiredMembershipTier: 'green', audienceCircleIds: [],
    templateId: 'concert', locationDisclosure: 'public', shareLinkExpiresAt: null, arrivalVenueId: 'stage',
    ticketTiers: [{ priceCents: 3100, requiredMembershipTier: 'green' }, { priceCents: 1000, requiredMembershipTier: 'black' },
      { priceCents: 2500, requiredMembershipTier: 'green' }], lat: 40, lng: -75 };
  const window = { id: 'menu', domain: 'dining', skuTemplateId: 'dining.table-for-4', title: 'Dinner special', maxGuests: 4,
    priceCents: 1800, weekdays: [0, 1, 2, 3, 4, 5, 6], openMins: 600, closeMins: 1200, quantity: 5,
    slotKind: 'rolling', slotMinutes: 60, leadTimeMins: 60, horizonDays: 7, seller: { id: 'seller' }, media: [],
    location: { timezone: 'UTC', menuVenueId: 'kitchen', media: [] } };
  let gate: any;
  try {
    blocks.findMany = async () => [{ blockerId: 'guest', blockedId: 'blocked' }];
    users.findUnique = async () => ({ membershipTier: 'green' });
    parties.findMany = async args => {
      gate = args;
      return [party, { ...party, accessMode: 'free-rsvp', templateId: 'private-party' },
        { ...party, accessMode: 'free-rsvp', audienceCircleIds: ['circle'] }, { ...party, accessMode: 'free-rsvp', lat: 41 }];
    };
    windows.findMany = async () => [window, { ...window, maxGuests: 1, priceCents: 1 }, { ...window, domain: 'stay', priceCents: 2 }];
    commitments.findMany = async () => [];
    const discover = createConciergeDiscovery({
      venues: async s => [{ ...row({ id: s.query === 'restaurant' ? 'kitchen' : 'stage', googlePlaceId: null,
        category: s.query === 'restaurant' ? 'restaurant' : 'event' }), imageUrl: null, crowd: null }],
      places: async () => ({ source: 'none', places: [] }), costs: (cards, size) => conciergeCosts(cards, size, 'guest'),
    });
    const response = await discover({ location: search.location, messages: [{ role: 'user', content: 'Plan dinner and a show for 4 with $300 total' }] });
    assert.deepEqual(response.cards.map(c => c.cost?.unitCents), [1800, 2500]);
    assert.deepEqual(response.cards.map(c => c.cost?.source), ['listing', 'ticket']);
    users.findUnique = async () => ({ membershipTier: 'black' });
    const member = await discover({ location: search.location, messages: [{ role: 'user', content: 'Plan dinner and a show for 4 with $300 total' }] });
    assert.equal(member.cards[1].cost?.unitCents, 1000, 'a black member can buy the black-only tier');
    assert.deepEqual(gate.where.hostUserId, { notIn: ['blocked'] });
    assert.deepEqual(gate.where.audienceCircleIds, { isEmpty: true });
    assert.equal(gate.where.locationDisclosure, 'public');
  } finally {
    [windows.findMany, commitments.findMany, parties.findMany, blocks.findMany] = original;
    users.findUnique = findUser;
  }
});

test('reconciliation looks up visible and hidden Google identities across the entire catalog', async () => {
  let calls = 0;
  await withFindMany(async (request) => {
    calls++;
    assert.deepEqual(request, {
      where: { googlePlaceId: { in: ['visible-google', 'places/visible-google', 'hidden-google', 'places/hidden-google'] } },
      select: { id: true, slug: true, name: true, address: true, lat: true, lng: true, category: true, googlePlaceId: true, discoverable: true },
    });
    return [row(), row({ id: 'hidden-venue', googlePlaceId: 'places/hidden-google', discoverable: false })];
  }, async () => {
    const result = await conciergeReconcilePlaces([place('places/visible-google'), place('hidden-google'), place('visible-google')]);
    assert.equal(calls, 1);
    assert.deepEqual(result.hiddenPlaceIds, ['hidden-google']);
    assert.deepEqual(result.venues, [{ id: 'canonical-venue', slug: 'golden-house', name: 'Golden House',
      address: '1 Test Street', lat: 40, lng: -75, category: 'restaurant', googlePlaceId: 'visible-google', imageUrl: null, crowd: null }]);
  });
});

test('a canonical venue is recovered by ID even when its name does not match dumplings', async () => {
  let calls = 0;
  await withFindMany(async (request) => {
    calls++;
    const args = request as { where: { googlePlaceId?: { in: string[] }; AND?: unknown[] } };
    if (args.where.AND) return []; // The ordinary text search cannot find Golden House.
    assert.deepEqual(args.where, { googlePlaceId: { in: ['visible-google', 'places/visible-google'] } });
    return [row({ googlePlaceId: 'places/visible-google' })];
  }, async () => {
    assert.deepEqual(await conciergeVenues(search), []);
    const result = await conciergeReconcilePlaces([place('visible-google')]);
    assert.equal(calls, 2);
    assert.equal(result.venues[0].id, 'canonical-venue');
    assert.equal(result.venues[0].googlePlaceId, 'visible-google');
    assert.doesNotMatch(result.venues[0].name, /dumplings/i);
  });
});

test('empty or invalid identities do not access the database', async () => {
  await withFindMany(async () => { assert.fail('no database lookup expected'); }, async () => {
    assert.deepEqual(await conciergeReconcilePlaces([]), { venues: [], hiddenPlaceIds: [] });
    assert.deepEqual(await conciergeReconcilePlaces([place(''), place('https://invalid.test'), place('places/'), place('bad id')]),
      { venues: [], hiddenPlaceIds: [] });
  });
});

test('reconciliation validates and deduplicates at most twenty identities without truncating', async () => {
  let calls = 0;
  await withFindMany(async (request) => {
    calls++;
    const args = request as { where: { googlePlaceId: { in: string[] } } };
    assert.equal(args.where.googlePlaceId.in.length, 40); // Twenty identities, two storage forms each.
    assert.ok(args.where.googlePlaceId.in.every((id) => /^(?:places\/)?google-\d+$/.test(id)));
    return [];
  }, async () => {
    const places = Array.from({ length: 20 }, (_, index) => place(`google-${index}`));
    await conciergeReconcilePlaces([...places, place('places/google-0'), place('invalid/id')]);
    assert.equal(calls, 1);
    await assert.rejects(() => conciergeReconcilePlaces([...places, place('google-20')]), RangeError);
    assert.equal(calls, 1);
  });
});

test('lookup failures propagate so the caller can drop Google results', async () => {
  const failure = new Error('lookup unavailable');
  await withFindMany(async () => { throw failure; }, async () => {
    await assert.rejects(() => conciergeReconcilePlaces([place('visible-google')]), (error) => error === failure);
  });
});

test('hidden identities are never emitted as venues, even with a visible duplicate storage form', async () => {
  await withFindMany(async () => [row(), row({ id: 'hidden', googlePlaceId: 'places/visible-google', discoverable: false }),
    row({ id: 'hidden-duplicate', discoverable: false })], async () => {
    assert.deepEqual(await conciergeReconcilePlaces([place('visible-google')]), { venues: [], hiddenPlaceIds: ['visible-google'] });
  });
});

test('generic bar search uses exact category aliases, never unbounded names or category substrings', async () => {
  await withFindMany(async (request) => {
    const args = request as { where: { discoverable: boolean; AND: [unknown, { OR: unknown[] }] } };
    assert.equal(args.where.discoverable, true);
    const filters = args.where.AND[1].OR;
    const categories = filters.map((filter) => {
      const value = filter as { category: { equals: string; mode: string } };
      assert.deepEqual(filter, { category: { equals: value.category.equals, mode: 'insensitive' } });
      return value.category.equals;
    });
    for (const alias of ['bar', 'pub', 'cocktail', 'cocktail_bar', 'wine_bar', 'sports_bar']) assert.ok(categories.includes(alias));
    assert.ok(!categories.includes('barber'));
    assert.ok(!categories.includes('barber_shop'));
    return [];
  }, async () => {
    await conciergeVenues({ ...search, query: 'bar', rail: 'nightlife' });
    await conciergeVenues({ ...search, query: 'Pub', rail: 'nightlife' });
  });
});

test('coffee aliases use exact categories while dish and explicit name searches retain specific text', async () => {
  let filters: unknown[] = [];
  await withFindMany(async (request) => {
    const args = request as { where: { AND: [unknown, { OR: unknown[] }] } };
    filters = args.where.AND[1].OR;
    return [];
  }, async () => {
    await conciergeVenues({ ...search, query: 'coffee' });
    for (const category of ['coffee', 'cafe', 'café', 'coffee_shop']) {
      assert.ok(filters.some((filter) => JSON.stringify(filter) === JSON.stringify({ category: { equals: category, mode: 'insensitive' } })));
    }
    assert.ok(filters.every((filter) => !Object.hasOwn(filter as object, 'name')));
    await conciergeVenues(search);
    assert.deepEqual(filters, [{ name: { contains: 'dumplings', mode: 'insensitive' } }, { category: { contains: 'dumplings', mode: 'insensitive' } }]);
    await conciergeVenues({ ...search, mode: 'name', query: "Joe's Coffee" });
    assert.deepEqual(filters, [{ name: { contains: "Joe's Coffee", mode: 'insensitive' } }]);
  });
});

test('flight options are fresh, hand-checked flight links near the origin, nearest first', async () => {
  const venue = db.venue as unknown as { findMany: unknown };
  const original = venue.findMany;
  let where: any;
  const now = new Date();
  const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
  const row = (over: Record<string, unknown>) => ({ name: 'Airport', googlePlaceId: 'places/ChIJa', lat: 33.64, lng: -84.43,
    bookingProvider: 'blade', bookingUrl: 'https://www.blade.com/airports/atl', bookingCheckedAt: now, bookingExpiresAt: null, ...over });
  venue.findMany = async (args: any) => {
    where = args.where;
    return [
      row({ name: 'Far Field', lat: 34.6, googlePlaceId: 'ChIJfar' }),
      row({ name: 'Hartsfield-Jackson' }),
      row({ name: 'PDK', lat: 33.875, lng: -84.302, bookingProvider: 'wheelsup', bookingUrl: 'https://wheelsup.com/', googlePlaceId: 'ChIJpdk' }),
      row({ name: 'Unchecked', bookingCheckedAt: old }),
      row({ name: 'Foreign', bookingUrl: 'https://evil.example/blade' }),
      row({ name: 'Ended', bookingExpiresAt: new Date(Date.now() - 1000) }),
    ];
  };
  try {
    const options = await conciergeTravelOptions({ lat: 33.749, lng: -84.388 });
    assert.deepEqual(where.bookingProvider, { in: ['blade', 'wheelsup'] });
    assert.equal(where.discoverable, true);
    assert.deepEqual(options.map((o) => [o.name, o.label, o.placeId]), [
      ['Hartsfield-Jackson', 'Blade', 'ChIJa'],
      ['PDK', 'Wheels Up', 'ChIJpdk'],
    ]);
  } finally {
    venue.findMany = original;
  }
});
