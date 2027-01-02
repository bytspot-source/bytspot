import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adminGroupFor, assertBytspotAdmin, logAdminBootstrapIds, ADMIN_GROUPS } from './adminRbac';
import { config } from '../config';
import { db } from '../lib/db';
import { createCallerFactory, resetLocalRateLimitForTests } from '../trpc/trpc';
import { appRouter } from '../trpc/router';
import { categoryForPlaceType, LISTED_CATEGORIES, LISTED_CATEGORY_RAILS, manualPlaceGeocoder, pitchNumbersFor, placeRemovalBlockers } from '../trpc/adminPlacesRouter';
import { discoveryRail } from './discoveryTaxonomy';
import { vendorConsoleOrigin } from '../trpc/adminVendorsRouter';
import { tableBookingLinkFor } from './tableBookingLinks';

async function captureBootstrap(emails: string, rows: Array<{ id: string; email: string }>): Promise<string> {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
  try {
    await logAdminBootstrapIds(async () => rows, emails);
  } finally {
    console.log = original;
  }
  return lines.join('\n');
}

const allowlist = 'usr_ops:BYTSPOT_ADMIN,usr_oncall:INTERNAL_OPS,usr_bare';

test('allowlist maps user ids to their declared admin group', () => {
  assert.equal(adminGroupFor('usr_ops', allowlist), 'BYTSPOT_ADMIN');
  assert.equal(adminGroupFor('usr_oncall', allowlist), 'INTERNAL_OPS');
});

test('a bare allowlist entry never implicitly grants the stronger group', () => {
  assert.equal(adminGroupFor('usr_bare', allowlist), 'INTERNAL_OPS');
});

test('non-members and empty identities are refused', () => {
  assert.equal(adminGroupFor('usr_guest', allowlist), null);
  assert.equal(adminGroupFor(undefined, allowlist), null);
  assert.equal(adminGroupFor('', allowlist), null);
  // An empty allowlist must not turn into an open door.
  assert.equal(adminGroupFor('usr_ops', ''), null);
});

test('a substring of an allowlisted id is not a member', () => {
  assert.equal(adminGroupFor('usr_ops_evil', allowlist), null);
  assert.equal(adminGroupFor('xusr_ops', allowlist), null);
});

test('admin membership cannot be claimed by registering an email', () => {
  // auth.signup is public and performs no email verification, so an
  // attacker-chosen email must never resolve to a group.
  assert.equal(adminGroupFor('admin@bytspot.app', allowlist), null);
  assert.equal(
    adminGroupFor('admin@bytspot.app', 'admin@bytspot.app:BYTSPOT_ADMIN'),
    'BYTSPOT_ADMIN',
    'the parser is id-agnostic; safety comes from operators configuring ids, which the deploy check enforces',
  );
  assert.throws(
    () => assertBytspotAdmin({ userId: 'usr_attacker', email: 'admin@bytspot.app' }),
    { code: 'FORBIDDEN' },
    'an attacker who registers an admin-looking address gets no group',
  );
});

test('the gate separates unauthenticated from forbidden', () => {
  assert.throws(() => assertBytspotAdmin(null), { code: 'UNAUTHORIZED' });
  assert.throws(
    () => assertBytspotAdmin({ userId: 'usr_guest', email: 'guest@bytspot.com' }),
    { code: 'FORBIDDEN' },
  );
});

test('bootstrap resolution prints ids and a ready-to-paste allowlist', async () => {
  const out = await captureBootstrap('kojo@bytspot.com', [{ id: 'usr_kojo', email: 'kojo@bytspot.com' }]);
  assert.match(out, /kojo@bytspot\.com → usr_kojo/);
  assert.match(out, /ADMIN_USER_IDS=usr_kojo:BYTSPOT_ADMIN/);
});

test('bootstrap flags unregistered addresses as squattable', async () => {
  const out = await captureBootstrap('admin@bytspot.app', []);
  assert.match(out, /NOT REGISTERED/);
  assert.doesNotMatch(out, /ADMIN_USER_IDS=/);
});

test('bootstrap resolution grants nothing on its own', async () => {
  await captureBootstrap('kojo@bytspot.com', [{ id: 'usr_kojo', email: 'kojo@bytspot.com' }]);
  assert.equal(adminGroupFor('usr_kojo', ''), null);
  assert.throws(
    () => assertBytspotAdmin({ userId: 'usr_kojo', email: 'kojo@bytspot.com' }),
    { code: 'FORBIDDEN' },
  );
});

test('an empty bootstrap list prints nothing', async () => {
  assert.equal(await captureBootstrap('', []), '');
});

test('only the two documented groups exist', () => {
  assert.deepEqual([...ADMIN_GROUPS], ['BYTSPOT_ADMIN', 'INTERNAL_OPS']);
});

// ─── Admin Places and Vendors ────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
const adminCaller = () => createCallerFactory(appRouter)({ user: { userId: 'usr_admin', email: 'ops@bytspot.com', adminVerified: true }, clientRateLimitKey: 'test-admin' });
const guestCaller = () => createCallerFactory(appRouter)({ user: { userId: 'usr_guest', email: 'guest@bytspot.com' }, clientRateLimitKey: 'test-admin-guest' });

async function withAdmin<T>(run: () => Promise<T>): Promise<T> {
  const previous = config.adminUserIds;
  (config as any).adminUserIds = 'usr_admin:BYTSPOT_ADMIN';
  resetLocalRateLimitForTests();
  const quiet = console.log;
  console.log = () => {};
  try {
    return await run();
  } finally {
    console.log = quiet;
    (config as any).adminUserIds = previous;
  }
}

function stub(target: any, name: string, fn: unknown): () => void {
  const original = target[name];
  target[name] = fn;
  return () => { target[name] = original; };
}

test('only an admin reaches Admin Places and Vendors', async () => {
  await withAdmin(async () => {
    await assert.rejects(() => guestCaller().admin.places.list(), { code: 'FORBIDDEN' });
    await assert.rejects(() => guestCaller().admin.vendors.list(), { code: 'FORBIDDEN' });
    await assert.rejects(
      () => guestCaller().admin.places.save({ placeId: 'ChIJ_x', provider: 'resy', url: 'https://resy.com/x', category: 'restaurant' }),
      { code: 'FORBIDDEN' },
    );
    await assert.rejects(() => guestCaller().admin.vendors.approve({ sellerId: 'sel_1' }), { code: 'FORBIDDEN' });
    await assert.rejects(() => guestCaller().admin.places.venues(), { code: 'FORBIDDEN' });
    await assert.rejects(() => guestCaller().admin.places.setOrdering({ venueId: 'ven_1', url: null }), { code: 'FORBIDDEN' });
    await assert.rejects(() => guestCaller().admin.places.setControlled({ venueId: 'ven_1', controlled: true }), { code: 'FORBIDDEN' });
    await assert.rejects(() => guestCaller().admin.places.linkGoogle({ venueId: 'ven_1', placeId: 'ChIJ_x' }), { code: 'FORBIDDEN' });
    await assert.rejects(() => guestCaller().admin.places.vendorLocations(), { code: 'FORBIDDEN' });
    await assert.rejects(() => guestCaller().admin.places.linkVendorLocation({ venueId: 'ven_1', locationId: 'loc_1' }), { code: 'FORBIDDEN' });
    await assert.rejects(() => guestCaller().admin.vendors.mediaQueue(), { code: 'FORBIDDEN' });
    await assert.rejects(() => guestCaller().admin.vendors.reviewMedia({ mediaId: 'med_1', approve: true }), { code: 'FORBIDDEN' });
    await assert.rejects(() => guestCaller().admin.vendors.setVideoHosting({ sellerId: 'sel_1', enabled: true }), { code: 'FORBIDDEN' });
    await assert.rejects(() => guestCaller().admin.vendors.assignBands({ sellerId: 'sel_1', from: 'BYT424-0301', to: 'BYT424-0400' }), { code: 'FORBIDDEN' });
    await assert.rejects(() => guestCaller().admin.vendors.releaseBands({ sellerId: 'sel_1', from: 'BYT424-0301', to: 'BYT424-0400' }), { code: 'FORBIDDEN' });
  });
});

test('search names the Bytspot venue a Google place is already tied to', async () => {
  await withAdmin(async () => {
    const restores = [
      stub(config, 'googlePlacesApiKey', 'test-key'),
      stub(globalThis, 'fetch', async () => new Response(JSON.stringify({ places: [
        { id: 'ChIJ_tied', displayName: { text: 'Vidash Taste' }, formattedAddress: '185 Veterans Memorial Hwy SE', location: { latitude: 33.81, longitude: -84.56 }, primaryType: 'restaurant' },
        { id: 'ChIJ_free', displayName: { text: 'Free Grill' }, formattedAddress: '2 Main St', location: { latitude: 33.8, longitude: -84.5 }, primaryType: 'restaurant' },
      ] }), { status: 200 })),
      stub(db.venue, 'findMany', async () => [{ id: 'ven_cs', name: 'Colony Square', googlePlaceId: 'ChIJ_tied', listedAt: new Date(), discoverable: true }]),
    ];
    try {
      const { places } = await adminCaller().admin.places.search({ query: 'vidash search names tied venue' });
      const tied = places.find((p: any) => p.placeId === 'ChIJ_tied');
      const free = places.find((p: any) => p.placeId === 'ChIJ_free');
      assert.equal(tied?.venueName, 'Colony Square');
      assert.equal(tied?.listed, true);
      assert.equal(free?.venueName, null);
    } finally {
      restores.reverse().forEach((restore) => restore());
    }
  });
});

test('saving a place lists it with its link, and a foreign link is refused', async () => {
  await withAdmin(async () => {
    let created: any = null;
    let updated: any = null;
    const restores = [
      stub(db.venue, 'findUnique', async () => null),
      stub(db.venue, 'create', async ({ data }: any) => { created = data; return { id: 'ven_1', listedAt: data.listedAt }; }),
      stub(db.venue, 'update', async (args: any) => { updated = args; return { id: 'ven_1' }; }),
      stub(db.venue, 'findMany', async () => [{ googlePlaceId: 'ChIJ_new', bookingProvider: 'resy', bookingUrl: 'https://resy.com/cities/atl/new' }]),
      stub(db, '$executeRawUnsafe', async () => 1),
      stub(config, 'googlePlacesApiKey', 'test-key'),
      stub(globalThis, 'fetch', async () => new Response(JSON.stringify({
        id: 'ChIJ_new', displayName: { text: 'New Grill' }, formattedAddress: '1 Peachtree St NE, Atlanta, GA',
        location: { latitude: 33.78, longitude: -84.38 }, primaryType: 'restaurant',
      }), { status: 200 })),
    ];
    try {
      await assert.rejects(
        () => adminCaller().admin.places.save({ placeId: 'ChIJ_new', provider: 'resy', url: 'https://resy.com.evil.example/x', category: 'restaurant' }),
        { code: 'BAD_REQUEST' },
      );
      assert.equal(created as unknown, null);

      const saved = await adminCaller().admin.places.save({ placeId: 'ChIJ_new', provider: 'resy', url: 'https://resy.com/cities/atl/new', category: 'restaurant' });
      assert.equal(saved.venueId, 'ven_1');
      assert.equal(created.googlePlaceId, 'ChIJ_new');
      assert.equal(created.discoverable, true);
      assert.equal(created.bookingProvider, 'resy');
      assert.ok(created.bookingCheckedAt instanceof Date);
      assert.equal(created.listedByUserId, 'usr_admin');
      // A place listed before keeps the date it was first listed.
      assert.equal('listedAt' in updated.data, false);
      assert.equal(tableBookingLinkFor('ChIJ_new')?.label, 'Resy');

      // A place with no OpenTable or Resy page is still listed, and loses any link it had.
      await assert.rejects(
        () => adminCaller().admin.places.save({ placeId: 'ChIJ_new', provider: 'resy', category: 'restaurant' }),
        { code: 'BAD_REQUEST' },
      );
      await adminCaller().admin.places.save({ placeId: 'ChIJ_new', category: 'restaurant' });
      assert.equal(updated.data.discoverable, true);
      assert.equal(updated.data.bookingProvider, null);
      assert.equal(updated.data.bookingUrl, null);
      assert.equal(updated.data.bookingCheckedAt, null);
      assert.equal(updated.data.bookingExpiresAt, null);

      // An event link carries its end; a past or far-off end is refused, and no link means no end.
      const event = { placeId: 'ChIJ_new', provider: 'eventbrite', url: 'https://www.eventbrite.com/e/show-123', category: 'restaurant' } as const;
      const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      await adminCaller().admin.places.save({ ...event, expiresAt: nextWeek });
      assert.equal(updated.data.bookingExpiresAt.toISOString(), nextWeek);
      await assert.rejects(() => adminCaller().admin.places.save({ ...event, expiresAt: new Date(Date.now() - 60_000).toISOString() }),
        { code: 'BAD_REQUEST', message: /already passed/ });
      await assert.rejects(() => adminCaller().admin.places.save({ ...event, expiresAt: new Date(Date.now() + 3 * 365 * 24 * 60 * 60 * 1000).toISOString() }),
        { code: 'BAD_REQUEST', message: /two years/ });
      await adminCaller().admin.places.save({ placeId: 'ChIJ_new', category: 'restaurant', expiresAt: nextWeek });
      assert.equal(updated.data.bookingExpiresAt, null);
    } finally {
      restores.reverse().forEach((restore) => restore());
    }
  });
});

test('a place no one has listed cannot be hidden', async () => {
  await withAdmin(async () => {
    const restore = stub(db.venue, 'updateMany', async () => ({ count: 0 }));
    try {
      await assert.rejects(() => adminCaller().admin.places.setHidden({ venueId: 'ven_host', hidden: true }), { code: 'NOT_FOUND' });
    } finally {
      restore();
    }
  });
});

test('the Bytspot team approves a venue as controlled and can return it to listed', async () => {
  await withAdmin(async () => {
    const writes: any[] = [];
    const restore = stub(db.venue, 'updateMany', async (args: any) => { writes.push(args); return { count: 1 }; });
    try {
      assert.deepEqual(await adminCaller().admin.places.setControlled({ venueId: 'ven_1', controlled: true }), { control: 'bytspot' });
      assert.ok(writes[0].data.controlledAt instanceof Date);
      assert.equal(writes[0].data.controlledByUserId, 'usr_admin');
      assert.deepEqual(await adminCaller().admin.places.setControlled({ venueId: 'ven_1', controlled: false }), { control: 'listed' });
      assert.deepEqual(writes[1].data, { controlledAt: null, controlledByUserId: null });
    } finally {
      restore();
    }
    const missing = stub(db.venue, 'updateMany', async () => ({ count: 0 }));
    try {
      await assert.rejects(() => adminCaller().admin.places.setControlled({ venueId: 'ven_gone', controlled: true }), { code: 'NOT_FOUND' });
    } finally {
      missing();
    }
  });
});

test('an admin sets a venue capacity and can clear it back to the category estimate', async () => {
  await withAdmin(async () => {
    const writes: any[] = [];
    const restores = [
      stub(db.venue, 'findUnique', async ({ where }: any) => (
        where.id === 'ven_1' ? { id: 'ven_1', category: 'bar' } : null
      )),
      stub(db.venue, 'update', async (args: any) => { writes.push(args); return args.data; }),
    ];
    try {
      assert.deepEqual(await adminCaller().admin.places.setCapacity({ venueId: 'ven_1', capacity: 90 }), {
        people: 90, source: 'venue',
      });
      assert.deepEqual(writes[0].data, { capacity: 90 });
      const cleared = await adminCaller().admin.places.setCapacity({ venueId: 'ven_1', capacity: null });
      assert.equal(cleared.source, 'category-estimate');
      assert.equal(typeof cleared.people, 'number');
      assert.deepEqual(writes[1].data, { capacity: null });
      await assert.rejects(() => adminCaller().admin.places.setCapacity({ venueId: 'ven_gone', capacity: 40 }), { code: 'NOT_FOUND' });
      await assert.rejects(() => adminCaller().admin.places.setCapacity({ venueId: 'ven_1', capacity: 0 }), { code: 'BAD_REQUEST' });
    } finally {
      restores.reverse().forEach((restore) => restore());
    }
  });
});

test('an admin sets a listed place ordering page, stamped as checked, and can remove it', async () => {
  await withAdmin(async () => {
    const writes: any[] = [];
    const restores = [
      stub(db.venue, 'findFirst', async ({ where }: any) => {
        assert.deepEqual(where.listedAt, { not: null });
        return where.id === 'ven_1' ? { id: 'ven_1' } : null;
      }),
      stub(db.venue, 'update', async (args: any) => { writes.push(args); return args.data; }),
    ];
    try {
      const set = (url: string | null, venueId = 'ven_1') => adminCaller().admin.places.setOrdering({ venueId, url });
      assert.deepEqual(await set('https://order.toasttab.com/online/example?utm_source=x'),
        { ordering: { label: 'Toast', url: 'https://order.toasttab.com/online/example' } });
      assert.equal(writes[0].data.orderingUrl, 'https://order.toasttab.com/online/example');
      assert.ok(writes[0].data.orderingCheckedAt instanceof Date);
      assert.deepEqual(await set(null), { ordering: null });
      assert.deepEqual(writes[1].data, { orderingUrl: null, orderingCheckedAt: null });
      for (const bad of ['http://example.com/order', 'https://www.doordash.com/store/x', 'https://resy.com/cities/atl/x', 'nope']) {
        await assert.rejects(() => set(bad), { code: 'BAD_REQUEST' }, bad);
      }
      await assert.rejects(() => set('https://example.com/order', 'ven_gone'), { code: 'NOT_FOUND' });
      assert.equal(writes.length, 2);
    } finally {
      restores.reverse().forEach((restore) => restore());
    }
  });
});

test('an admin approves or rejects vendor media and switches premium video hosting', async () => {
  await withAdmin(async () => {
    const media: any[] = [];
    const sellers: any[] = [];
    const restores = [
      stub(db.vendorMedia, 'updateMany', async (args: any) => { media.push(args); return { count: args.where.id === 'gone' ? 0 : 1 }; }),
      stub(db.vendorSeller, 'findUnique', async ({ where }: any) => ({ id: where.id })),
      stub(db.vendorSeller, 'update', async (args: any) => { sellers.push(args); return { id: args.where.id }; }),
    ];
    try {
      assert.deepEqual(await adminCaller().admin.vendors.reviewMedia({ mediaId: 'med_1', approve: true, note: 'ignored' }), { reviewStatus: 'approved' });
      assert.equal(media[0].data.reviewStatus, 'approved');
      assert.equal(media[0].data.reviewNote, null);
      assert.equal(media[0].data.reviewedByUserId, 'usr_admin');
      await adminCaller().admin.vendors.reviewMedia({ mediaId: 'med_2', approve: false, note: 'Blurry' });
      assert.deepEqual([media[1].data.reviewStatus, media[1].data.reviewNote], ['rejected', 'Blurry']);
      await assert.rejects(() => adminCaller().admin.vendors.reviewMedia({ mediaId: 'gone', approve: true }), { code: 'NOT_FOUND' });

      await adminCaller().admin.vendors.setVideoHosting({ sellerId: 'sel_1', enabled: true });
      assert.ok(sellers[0].data.videoHostingAt instanceof Date);
      await adminCaller().admin.vendors.setVideoHosting({ sellerId: 'sel_1', enabled: false });
      assert.deepEqual(sellers[1].data, { videoHostingAt: null, videoHostingByUserId: null });
    } finally {
      restores.reverse().forEach((restore) => restore());
    }
  });
});

test('an admin links a venue to the Google place they confirmed, once per place', async () => {
  await withAdmin(async () => {
    const updates: any[] = [];
    let owner: any = null;
    const restores = [
      stub(db.venue, 'findUnique', async ({ where }: any) => (where.id ? { id: where.id } : owner)),
      stub(db.venue, 'update', async (args: any) => { updates.push(args); return { id: args.where.id }; }),
      stub(db.venue, 'findMany', async () => []),
      stub(config, 'googlePlacesApiKey', 'test-key'),
      stub(globalThis, 'fetch', async () => new Response(JSON.stringify({
        id: 'ChIJ_krog', displayName: { text: 'Krog Street Market' }, formattedAddress: '99 Krog St NE',
        location: { latitude: 33.757, longitude: -84.364 },
      }), { status: 200 })),
    ];
    try {
      assert.deepEqual(await adminCaller().admin.places.linkGoogle({ venueId: 'ven_krog', placeId: 'ChIJ_krog' }), { placeId: 'ChIJ_krog' });
      assert.deepEqual(updates[0], { where: { id: 'ven_krog' }, data: { googlePlaceId: 'ChIJ_krog' } });

      owner = { id: 'ven_other', name: 'Other Venue' };
      await assert.rejects(() => adminCaller().admin.places.linkGoogle({ venueId: 'ven_krog', placeId: 'ChIJ_krog' }), { code: 'CONFLICT' });
      assert.equal(updates.length, 1);

      assert.deepEqual(await adminCaller().admin.places.linkGoogle({ venueId: 'ven_krog', placeId: null }), { placeId: null });
      assert.deepEqual(updates[1].data, { googlePlaceId: null });
    } finally {
      restores.reverse().forEach((restore) => restore());
    }
  });
});

test('pitch numbers fold all-time and last-30-day counts per place', () => {
  const numbers = pitchNumbersFor(
    [{ id: 'ven_1', googlePlaceId: 'ChIJ_1' }, { id: 'ven_2', googlePlaceId: null }],
    {
      checkIns: [[{ key: 'ven_1', count: 9 }], [{ key: 'ven_1', count: 4 }]],
      bookingTaps: [[{ key: 'ven_1', count: 20 }, { key: 'ven_2', count: 1 }], []],
      planAdds: [[{ key: 'ChIJ_1', count: 3 }], [{ key: 'ChIJ_1', count: 3 }]],
      bookedByGuests: [[{ key: null, count: 5 }], []],
    },
  );
  assert.deepEqual(numbers.get('ven_1'), {
    checkIns: { total: 9, last30: 4 }, bookingTaps: { total: 20, last30: 0 },
    planAdds: { total: 3, last30: 3 }, bookedByGuests: { total: 0, last30: 0 },
  });
  assert.deepEqual(numbers.get('ven_2')?.planAdds, { total: 0, last30: 0 });
  assert.equal(numbers.get('ven_2')?.bookingTaps.total, 1);
});

test('a first guess at the category comes from Google, and the admin can change it', () => {
  assert.equal(categoryForPlaceType('italian_restaurant'), 'restaurant');
  assert.equal(categoryForPlaceType('wine_bar'), 'bar');
  assert.equal(categoryForPlaceType('night_club'), 'club');
  assert.equal(categoryForPlaceType('coffee_shop'), 'cafe');
  assert.equal(categoryForPlaceType(null), 'restaurant');
  assert.equal(categoryForPlaceType('spa'), 'spa');
  assert.equal(categoryForPlaceType('museum'), 'museum');
  assert.equal(categoryForPlaceType('airport'), 'transport');
  assert.equal(categoryForPlaceType('hotel'), 'hotel');
  assert.equal(categoryForPlaceType('live_music_venue'), 'music');
  assert.equal(categoryForPlaceType('campground'), 'cabin');
  assert.equal(discoveryRail('retreat'), 'stay');
});

test('every Filed under choice lands on the Discover pill it is grouped under', () => {
  for (const [rail, categories] of Object.entries(LISTED_CATEGORY_RAILS)) {
    for (const category of categories) assert.equal(discoveryRail(category), rail, category);
  }
  assert.equal(new Set(LISTED_CATEGORIES).size, LISTED_CATEGORIES.length);
  for (const type of ['night_club', 'spa', 'airport', 'wedding_venue', 'parking_lot', 'italian_restaurant', 'yoga_studio']) {
    assert.ok(LISTED_CATEGORIES.includes(categoryForPlaceType(type)), type);
  }
});

test('approving a finished business puts it live once, and records who approved it', async () => {
  await withAdmin(async () => {
    const finished = {
      id: 'sel_1', legalName: 'Midtown Table', contactEmail: 'owner@midtown.example', state: 'PENDING', businessMode: 'standard',
      payoutReference: 'acct_1', payoutStatus: 'active', approvedAt: null as Date | null, verifiedAt: null,
      locations: [{ id: 'loc_1', kind: 'fixed', state: 'ACTIVE', address: '1 Peachtree St NE', lat: 33.78, lng: -84.38 }],
    };
    const writes: any[] = [];
    const restores = [
      stub(db.vendorSeller, 'findUnique', async () => finished),
      stub(db.vendorSeller, 'updateMany', async (args: any) => { writes.push(args); return { count: 1 }; }),
      stub(db.vendorSeller, 'findUniqueOrThrow', async () => ({ ...finished, approvedAt: new Date() })),
      stub(db.vendorSeller, 'update', async ({ data }: any) => ({ ...finished, approvedAt: new Date(), ...data })),
    ];
    try {
      const result = await adminCaller().admin.vendors.approve({ sellerId: 'sel_1' });
      assert.deepEqual(result, { state: 'ACTIVE', live: true });
      assert.deepEqual(writes[0].where, { id: 'sel_1', approvedAt: null });
      assert.equal(writes[0].data.approvedByUserId, 'usr_admin');
    } finally {
      restores.reverse().forEach((restore) => restore());
    }
  });
});

test('the verified email links to the vendor console', () => {
  assert.equal(vendorConsoleOrigin(['https://bytspot.app', 'https://vendor.bytspot.app']), 'https://vendor.bytspot.app');
  assert.equal(vendorConsoleOrigin(['http://localhost:5173']), 'https://vendor.bytspot.app');
});

const manualPlace = {
  name: 'TryBuzzCall', address: '8735 Dunwoody Place #13893, Atlanta, GA 30350', website: 'https://trybuzzcall.com/',
  category: 'service' as const, online: true, note: 'Georgia SOS registration active; website live; owner confirmed by phone.', verified: true as const,
};

test('only an admin can list a place by hand', async () => {
  await withAdmin(async () => {
    await assert.rejects(() => guestCaller().admin.places.saveManual(manualPlace), { code: 'FORBIDDEN' });
  });
});

test('a place Google cannot find is listed by hand with the note, the admin and no map point when online', async () => {
  await withAdmin(async () => {
    const seen: { data?: any } = {};
    const raw: unknown[] = [];
    const restores = [
      stub(manualPlaceGeocoder, 'geocode', async () => ({ ok: true, candidates: [
        { formatted: '8735 Dunwoody Pl, Atlanta, GA 30350, USA', lat: 33.9959, lng: -84.3489, precision: 'rooftop' },
      ] })),
      stub(db.venue, 'findFirst', async () => null),
      stub(db.venue, 'create', async ({ data }: any) => { seen.data = data; return { id: 'ven_buzz' }; }),
      stub(db, '$executeRawUnsafe', async (...args: unknown[]) => { raw.push(args); return 1; }),
      stub(db.venue, 'findMany', async () => []),
    ];
    try {
      await assert.rejects(() => adminCaller().admin.places.saveManual({ ...manualPlace, note: 'ok' }), { code: 'BAD_REQUEST' });
      await assert.rejects(() => adminCaller().admin.places.saveManual({ ...manualPlace, website: 'http://trybuzzcall.com' }), { code: 'BAD_REQUEST' });
      await assert.rejects(() => adminCaller().admin.places.saveManual({ ...manualPlace, verified: false } as never), { code: 'BAD_REQUEST' });
      assert.ok(!('data' in seen), 'nothing is created for a refused listing');

      const saved = await adminCaller().admin.places.saveManual(manualPlace);
      assert.equal(saved.venueId, 'ven_buzz');
      assert.equal(seen.data.googlePlaceId, undefined);
      assert.equal(seen.data.onlineOnly, true);
      assert.equal(seen.data.website, 'https://trybuzzcall.com/');
      assert.equal(seen.data.verificationNote, manualPlace.note);
      assert.equal(seen.data.verifiedByUserId, 'usr_admin');
      assert.equal(seen.data.listedByUserId, 'usr_admin');
      assert.equal(seen.data.discoverable, true);
      assert.equal(seen.data.lat, 33.9959);
      assert.equal(raw.length, 0, 'an online business gets no PostGIS point, so venues.nearby never returns it');

      assert.equal(seen.data.bookingProvider, null, 'no booking link unless one is given');

      await assert.rejects(() => adminCaller().admin.places.saveManual({ ...manualPlace, provider: 'airbnb' }), { code: 'BAD_REQUEST' });
      await assert.rejects(() => adminCaller().admin.places.saveManual({ ...manualPlace, provider: 'airbnb', url: 'https://evil.example/rooms/1' }), { code: 'BAD_REQUEST' });
      await adminCaller().admin.places.saveManual({ ...manualPlace, name: 'Designed by Dom', provider: 'airbnb', url: 'https://www.airbnb.com/rooms/12345?check_in=2026-12-24&utm_source=x' });
      assert.equal(seen.data.bookingProvider, 'airbnb');
      assert.equal(seen.data.bookingUrl, 'https://www.airbnb.com/rooms/12345', 'dates and trackers are dropped');
      assert.ok(seen.data.bookingCheckedAt instanceof Date);

      await adminCaller().admin.places.saveManual({ ...manualPlace, name: 'Walk-in Shop', online: false, address: '1 Peachtree St, Atlanta, GA' });
      assert.equal(seen.data.onlineOnly, false);
      assert.equal(seen.data.address, '1 Peachtree St, Atlanta, GA');
      assert.equal(raw.length, 1);
    } finally {
      restores.reverse().forEach((restore) => restore());
    }
  });
});

const unusedCounts = { checkIns: 0, reviews: 0, savedBy: 0, planItems: 0, bookingTaps: 0, arrivalParties: 0, mobilityQuotes: 0, mapReports: 0 };

test('a place added by mistake is removed only when nobody has used it and the name is typed', async () => {
  await withAdmin(async () => {
    let row: any = { id: 'ven_airbnb', name: 'Airbnb.com /p /DesignedByDom - Over 425 Reviews', controlledAt: null, menuLocation: null, _count: { ...unusedCounts } };
    const deleted: string[] = [];
    const restores = [
      stub(db.venue, 'findFirst', async () => row),
      stub(db.venue, 'delete', async ({ where }: any) => { deleted.push(where.id); return { id: where.id }; }),
      stub(db.venue, 'findMany', async () => []),
    ];
    try {
      await assert.rejects(() => guestCaller().admin.places.remove({ venueId: 'ven_airbnb', confirmName: row.name }), { code: 'FORBIDDEN' });
      await assert.rejects(() => adminCaller().admin.places.remove({ venueId: 'ven_airbnb', confirmName: 'Airbnb' }), { code: 'BAD_REQUEST' });
      assert.deepEqual(deleted, []);
      const done = await adminCaller().admin.places.remove({ venueId: 'ven_airbnb', confirmName: ' airbnb.com /p /designedbydom - over 425 reviews ' });
      assert.equal(done.deleted, true);
      assert.deepEqual(deleted, ['ven_airbnb']);

      row = { ...row, _count: { ...unusedCounts, checkIns: 2 } };
      const kept = await adminCaller().admin.places.remove({ venueId: 'ven_airbnb', confirmName: row.name });
      assert.equal(kept.deleted, false);
      assert.deepEqual(kept.blockers, ['2 check-ins.']);
      assert.deepEqual(deleted, ['ven_airbnb'], 'a place guests used is never deleted');
    } finally {
      restores.reverse().forEach((restore) => restore());
    }
  });
});

test('removal names every reason a place must be hidden instead', () => {
  assert.deepEqual(placeRemovalBlockers({ controlledAt: null, menuLocation: null, _count: unusedCounts }), []);
  assert.deepEqual(placeRemovalBlockers({
    controlledAt: new Date(), menuLocation: { id: 'loc' },
    _count: { ...unusedCounts, reviews: 1, savedBy: 3, planItems: 1, arrivalParties: 2 },
  }), ['It is a Bytspot-controlled business.', 'A business location is linked to it.', '1 review.', 'Saved by 3 guests.', 'In 1 plan.', '2 parties meet here.']);
});

test('an admin corrects a name, and a new address moves the pin', async () => {
  await withAdmin(async () => {
    const updates: any[] = [];
    const raw: unknown[] = [];
    let geocoded = 0;
    const restores = [
      stub(db.venue, 'findFirst', async () => ({ id: 'ven_dom', name: 'Airbnb.com /p /DesignedByDom', address: 'Atlanta, GA 30317, USA', onlineOnly: false })),
      stub(db.venue, 'update', async ({ data }: any) => { updates.push(data); return { id: 'ven_dom' }; }),
      stub(db.venue, 'findMany', async () => []),
      stub(db, '$executeRawUnsafe', async (...args: unknown[]) => { raw.push(args); return 1; }),
      stub(manualPlaceGeocoder, 'geocode', async () => { geocoded++; return { ok: true, candidates: [{ formatted: 'Kirkwood, Atlanta, GA 30317, USA', lat: 33.752, lng: -84.32, precision: 'approximate' }] }; }),
    ];
    try {
      await assert.rejects(() => guestCaller().admin.places.updateDetails({ venueId: 'ven_dom', name: 'Designed by Dom', address: 'Atlanta, GA 30317, USA' }), { code: 'FORBIDDEN' });
      await adminCaller().admin.places.updateDetails({ venueId: 'ven_dom', name: 'Designed by Dom', address: 'Atlanta, GA 30317, USA' });
      assert.deepEqual(updates[0], { name: 'Designed by Dom' });
      assert.equal(geocoded, 0, 'an unchanged address is not looked up again');
      await adminCaller().admin.places.updateDetails({ venueId: 'ven_dom', name: 'Designed by Dom', address: 'Kirkwood, Atlanta, GA 30317' });
      assert.equal(updates[1].address, 'Kirkwood, Atlanta, GA 30317');
      assert.equal(updates[1].lat, 33.752);
      assert.equal(raw.length, 1);
    } finally {
      restores.reverse().forEach((restore) => restore());
    }
  });
});

test('a hand listing is refused when the address does not exist or the name is already listed', async () => {
  await withAdmin(async () => {
    let duplicate: any = null;
    let candidates: unknown[] = [];
    const restores = [
      stub(manualPlaceGeocoder, 'geocode', async () => ({ ok: true, candidates })),
      stub(db.venue, 'findFirst', async () => duplicate),
      stub(db.venue, 'create', async () => assert.fail('nothing should be created')),
    ];
    try {
      await assert.rejects(() => adminCaller().admin.places.saveManual(manualPlace), { code: 'BAD_REQUEST' });
      candidates = [{ formatted: '8735 Dunwoody Pl, Atlanta, GA 30350, USA', lat: 34, lng: -84.3, precision: 'rooftop' }];
      duplicate = { id: 'ven_existing' };
      await assert.rejects(() => adminCaller().admin.places.saveManual(manualPlace), { code: 'CONFLICT' });
    } finally {
      restores.reverse().forEach((restore) => restore());
    }
  });
});

test('the bot saves only a single clear match and files it under the right pill', async () => {
  const { placeBotDecide } = await import('./placeBot');
  const entry = { name: 'Sunrise Caribbean Fish', address: '1234 Memorial Dr, Atlanta, GA' };
  const one = { placeId: 'ChIJ_sun', name: 'Sunrise Caribbean Fish & Grocery', address: '1234 Memorial Dr SE, Atlanta, GA', primaryType: 'market', listed: false };
  const saved = placeBotDecide(entry, [one]);
  assert.equal(saved.status, 'save');
  if (saved.status === 'save') assert.equal(saved.category, 'market', 'a grocery files under Eat & drink');

  assert.deepEqual(placeBotDecide(entry, []), { status: 'skip', reason: 'no-match' });
  assert.deepEqual(placeBotDecide(entry, [{ ...one, name: 'Sunrise Bakery', address: '50 Other St' }]), { status: 'skip', reason: 'no-match' }, 'a different place is not a match');
  assert.deepEqual(placeBotDecide(entry, [{ ...one, address: '99 Memorial Dr' }]), { status: 'skip', reason: 'no-match' }, 'a different street number is not a match');
  assert.deepEqual(placeBotDecide(entry, [one, { ...one, placeId: 'ChIJ_sun2' }]), { status: 'skip', reason: 'ambiguous' });
  assert.deepEqual(placeBotDecide(entry, [{ ...one, listed: true }]), { status: 'skip', reason: 'already-listed' });
  assert.deepEqual(placeBotDecide({ name: 'Bar', address: '1 Main St' }, [one]), { status: 'skip', reason: 'no-match' }, 'a generic name is never guessed');
});

test('importing a list saves the clear match and reports the rest', async () => {
  await withAdmin(async () => {
    const created: any[] = [];
    const restores = [
      stub(config, 'googlePlacesApiKey', 'test-key'),
      stub(globalThis, 'fetch', async (url: any, init: any) => {
        // A search returns candidates; the per-place lookup confirms the one match.
        if (!init?.body) return new Response(JSON.stringify({ id: 'ChIJ_clear', displayName: { text: 'Clear Grill' }, formattedAddress: '10 Peachtree St NE, Atlanta, GA', location: { latitude: 33.78, longitude: -84.38 }, primaryType: 'bar' }), { status: 200 });
        const query = JSON.parse(init.body).textQuery as string;
        const places = query.startsWith('Clear Grill')
          ? [{ id: 'ChIJ_clear', displayName: { text: 'Clear Grill' }, formattedAddress: '10 Peachtree St NE, Atlanta, GA', location: { latitude: 33.78, longitude: -84.38 }, primaryType: 'bar' }]
          : [{ id: 'ChIJ_a', displayName: { text: 'Murky Place' }, formattedAddress: '5 Nowhere Rd', location: { latitude: 33.7, longitude: -84.3 }, primaryType: 'restaurant' },
             { id: 'ChIJ_b', displayName: { text: 'Murky Place' }, formattedAddress: '5 Nowhere Rd', location: { latitude: 33.7, longitude: -84.3 }, primaryType: 'restaurant' }];
        return new Response(JSON.stringify({ places }), { status: 200 });
      }),
      stub(db.venue, 'findMany', async () => []),
      stub(db.venue, 'findUnique', async () => null),
      stub(db.venue, 'create', async ({ data }: any) => { created.push(data); return { id: 'ven_imp', listedAt: data.listedAt }; }),
      stub(db.venue, 'update', async () => ({ id: 'ven_imp' })),
      stub(db, '$executeRawUnsafe', async () => 1),
    ];
    try {
      const report = await adminCaller().admin.places.importBatch({ entries: [
        { name: 'Clear Grill', address: '10 Peachtree St NE, Atlanta' },
        { name: 'Murky Place', address: '5 Nowhere Rd, Atlanta' },
        { name: 'Bad Link', address: '10 Peachtree St NE, Atlanta', provider: 'eventbrite', url: 'https://not-eventbrite.example/e/x' },
      ] });
      assert.equal(report.saved, 1);
      assert.equal(created.length, 1);
      assert.equal(created[0].googlePlaceId, 'ChIJ_clear');
      assert.equal(created[0].category, 'bar', 'filed under Nightlife from Google type');
      assert.equal(created[0].discoverable, true);
      const skipped = report.results.filter((r: any) => r.outcome === 'skipped').map((r: any) => r.detail);
      assert.deepEqual(skipped.sort(), ['ambiguous', 'That link is not on eventbrite.com.'].sort());
    } finally {
      restores.reverse().forEach((restore) => restore());
    }
  });
});
