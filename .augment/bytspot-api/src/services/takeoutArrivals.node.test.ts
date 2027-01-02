import assert from 'node:assert/strict';
import test from 'node:test';
import { db } from '../lib/db';
import { appRouter } from '../trpc/router';
import { createCallerFactory, resetLocalRateLimitForTests } from '../trpc/trpc';
import { pushPresentation } from './pushPresentation';
import { arrivalText, takeoutSenders } from './takeoutArrivals';

const caller = (userId: string | null = 'guest') => createCallerFactory(appRouter)({
  user: userId ? { userId, email: 'g@bytspot.com' } : null, clientRateLimitKey: 'takeout-test',
} as never);
const going = { venueId: 'ven_1', orderName: 'Ama', driveMinutes: 18 };

async function withRestaurant(run: (state: any) => Promise<void>) {
  resetLocalRateLimitForTests();
  const state: any = { location: 'ACTIVE', seller: 'ACTIVE', linked: true, rows: [], push: [], email: [], pushSent: 1, emailOk: true };
  const tables = db as any;
  const saved = { venue: tables.venue.findFirst, tx: tables.$transaction, del: tables.takeoutArrival.deleteMany, ...takeoutSenders };
  tables.venue.findFirst = async ({ where }: any) => {
    state.where = where;
    return { id: 'ven_1', name: 'Example Grill', menuLocation: state.linked ? {
      state: state.location, timezone: 'America/New_York',
      seller: { state: state.seller, contactEmail: null, seats: [
        { role: 'owner', state: 'ACTIVE', userId: 'owner', user: { email: 'o@example.com' } },
        { role: 'staff', state: 'ACTIVE', userId: 'staff', user: { email: 's@example.com' } },
      ] },
    } : null };
  };
  tables.$transaction = async (work: any) => work({ takeoutArrival: {
    findFirst: async ({ where }: any) => state.rows.find((r: any) => r.userId === where.userId && r.createdAt > where.createdAt.gt) ?? null,
    create: async ({ data }: any) => { const row = { id: `a${state.rows.length}`, ...data }; state.rows.push(row); return row; },
  } });
  tables.takeoutArrival.deleteMany = async ({ where }: any) => { state.rows = state.rows.filter((r: any) => r.id !== where.id); return { count: 1 }; };
  takeoutSenders.push = (async (p: any) => { state.push.push(p); return { sent: state.pushSent }; }) as never;
  takeoutSenders.email = async (to, arrival) => { state.email.push({ to, ...arrival }); return state.emailOk; };
  try { await run(state); } finally {
    tables.venue.findFirst = saved.venue; tables.$transaction = saved.tx; tables.takeoutArrival.deleteMany = saved.del;
    takeoutSenders.push = saved.push; takeoutSenders.email = saved.email;
  }
}

test('a joined restaurant hears once per trip, with the name and time and no location', async () => {
  await withRestaurant(async (state) => {
    assert.deepEqual(await caller(null).takeout.recipient({ venueId: 'ven_1' }), { reachable: true, name: 'Example Grill' });
    assert.deepEqual(await caller().takeout.headingOut(going), { notified: true });
    assert.deepEqual(state.push[0].userIds, ['owner'], 'owners and managers, as for bookings');
    assert.match(state.push[0].body, /^Ama is on the way to pick up a takeout order\. About 18 min away, around \d+:\d\d\s[AP]M\.$/);
    assert.deepEqual(state.email[0].to, ['o@example.com']);
    assert.deepEqual(Object.keys(state.rows[0]).sort(), ['createdAt', 'driveMinutes', 'id', 'userId', 'venueId']);
    assert.deepEqual(await caller().takeout.headingOut(going), { notified: true });
    assert.equal(state.push.length, 1, 'a second tap sends nothing');
    state.rows[0].createdAt = new Date(Date.now() - 21 * 60_000);
    await caller().takeout.headingOut(going);
    assert.equal(state.push.length, 2, 'a later trip is a new message');
  });
});

test('nobody is told when the restaurant has not joined or is not live', async () => {
  await withRestaurant(async (state) => {
    for (const change of [{ linked: false }, { linked: true, seller: 'SUSPENDED' }, { seller: 'ACTIVE', location: 'PAUSED' }]) {
      Object.assign(state, change);
      assert.deepEqual(await caller().takeout.recipient({ placeId: 'places/ChIJ_1' }), { reachable: false, name: null });
      assert.equal(state.where.googlePlaceId, 'ChIJ_1');
      assert.deepEqual(await caller().takeout.headingOut(going), { notified: false });
    }
    assert.equal(state.push.length + state.email.length + state.rows.length, 0);
  });
});

test('a failed send says so and can be tried again; either channel is enough', async () => {
  await withRestaurant(async (state) => {
    Object.assign(state, { pushSent: 0, emailOk: false });
    assert.deepEqual(await caller().takeout.headingOut(going), { notified: false });
    assert.equal(state.rows.length, 0);
    state.emailOk = true;
    assert.deepEqual(await caller().takeout.headingOut(going), { notified: true });
  });
});

test('it takes a signed-in guest, a place, a plain name and a real drive time', async () => {
  await withRestaurant(async (state) => {
    await assert.rejects(() => caller(null).takeout.headingOut(going), { code: 'UNAUTHORIZED' });
    for (const bad of [{ venueId: undefined }, { orderName: '  ' }, { orderName: 'A\nB' }, { orderName: 'x'.repeat(41) }, { driveMinutes: 0 }, { driveMinutes: 181 }]) {
      resetLocalRateLimitForTests();
      await assert.rejects(() => caller().takeout.headingOut({ ...going, ...bad } as never), { code: 'BAD_REQUEST' }, JSON.stringify(bad));
    }
    assert.equal(state.push.length, 0);
  });
  assert.equal(arrivalText('Ama', 5, new Date(), null), 'Ama is on the way to pick up a takeout order. About 5 min away.');
  assert.equal(pushPresentation('takeout-arrival').interruptionLevel, 'time-sensitive');
});
