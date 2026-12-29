import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { db } from '../lib/db';
import { createCallerFactory, resetLocalRateLimitForTests } from '../trpc/trpc';
import { appRouter } from '../trpc/router';
import { DISCOVER_RAILS, discoverTapCounts, noteDiscoverTap } from './discoverTaps';

const model = db.discoverTap as any;
const saved = { create: model.create, groupBy: model.groupBy };
afterEach(() => { Object.assign(model, saved); });

test('a Discover tap stores the pill and kind only, and anyone may send one', async () => {
  resetLocalRateLimitForTests();
  const rows: unknown[] = [];
  model.create = async (args: unknown) => { rows.push(args); return {}; };
  const caller = createCallerFactory(appRouter)({ user: null, clientRateLimitKey: 'discover-tap-test' } as never);
  assert.deepEqual(await caller.discover.tap({ rail: 'shop_style', kind: 'open' }), { ok: true });
  assert.deepEqual(await caller.discover.tap({ rail: 'explore', kind: 'card' }), { ok: true });
  assert.deepEqual(rows, [{ data: { rail: 'shop_style', kind: 'open' } }, { data: { rail: 'explore', kind: 'card' } }]);
  for (const bad of [{ rail: 'host', kind: 'open' }, { rail: 'stay', kind: 'view' }, { rail: 'stay', kind: 'open', venueId: 'v1' }]) {
    await assert.rejects(() => caller.discover.tap(bad as never), { code: 'BAD_REQUEST' });
  }
});

test('a failed write never reaches the app', async () => {
  await noteDiscoverTap({ rail: 'stay', kind: 'open' }, async () => { throw new Error('db down'); });
});

test('counts list every pill, zero when untapped', async () => {
  model.groupBy = async () => [{ rail: 'events', kind: 'open', _count: { _all: 7 } }, { rail: 'events', kind: 'card', _count: { _all: 3 } }, { rail: 'retired', kind: 'open', _count: { _all: 2 } }];
  const counts = await discoverTapCounts(new Date('2026-12-28'), new Date('2027-01-04'));
  assert.deepEqual(counts.events, { open: 7, card: 3 });
  assert.deepEqual(counts.services, { open: 0, card: 0 });
  assert.deepEqual(Object.keys(counts), [...DISCOVER_RAILS]);
});
