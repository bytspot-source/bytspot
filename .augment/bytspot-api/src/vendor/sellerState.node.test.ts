import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { VendorLocation, VendorSeat, VendorSeller } from '@prisma/client';
import { requirementsForState, effectiveCapabilities, sellerCanTransition } from './contract';
import * as dbModule from '../lib/db';
import {
  advanceSeller,
  awaitingApproval,
  markVerified,
  outstandingRequirements,
  satisfiedRequirements,
  takesPayments,
  toSeatDto,
  toSellerDto,
} from './sellerState';

const seller = (over: Partial<VendorSeller> = {}): VendorSeller =>
  ({
    id: 'sel_1',
    legalName: 'Midtown Table',
    contactEmail: 'owner@midtown.example',
    state: 'ACTIVE',
    businessMode: 'standard',
    payoutReference: 'acct_1',
    payoutStatus: 'active',
    payoutLast4: '4242',
    payoutDetail: null,
    approvedAt: new Date('2026-09-30T12:00:00Z'),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  }) as VendorSeller;

const location = (over: Partial<VendorLocation> = {}): VendorLocation =>
  ({
    id: 'loc_1',
    sellerId: 'sel_1',
    label: 'Main',
    kind: 'fixed',
    state: 'ACTIVE',
    address: '1 Peachtree St NE, Atlanta, GA 30303',
    lat: 33.7866,
    lng: -84.3833,
    radiusMiles: null,
    timezone: 'America/New_York',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  }) as VendorLocation;

test('a fully set-up business satisfies every requirement', () => {
  assert.deepEqual(satisfiedRequirements(seller(), [location()]), ['legalName', 'contactEmail', 'activeLocation']);
});

test('a pending payout account is not a payout account', () => {
  // The processor parks an account here while it decides. Money taken then
  // could not be paid out.
  assert.equal(takesPayments(seller()), true);
  assert.equal(takesPayments(seller({ payoutStatus: 'pending' })), false);
  assert.equal(takesPayments(seller({ payoutStatus: 'restricted' })), false);
  assert.equal(takesPayments(seller({ payoutReference: null })), false);
  assert.equal(takesPayments(null), false);
});

test('a place only counts while it is active, pinned and addressed', () => {
  const cases: [string, VendorLocation][] = [
    ['paused', location({ state: 'PAUSED' })],
    ['draft', location({ state: 'DRAFT' })],
    ['unaddressed', location({ address: null })],
    ['null island', location({ lat: 0, lng: 0 })],
    ['off the globe', location({ lat: 91 })],
  ];
  for (const [why, item] of cases) {
    assert.ok(
      !satisfiedRequirements(seller(), [item]).includes('activeLocation'),
      `a ${why} place must not satisfy activeLocation`,
    );
  }
});

test('a visiting provider needs no address, because it publishes none', () => {
  const visiting = location({ kind: 'visiting', address: null, radiusMiles: 10 });
  assert.ok(satisfiedRequirements(seller(), [visiting]).includes('activeLocation'));
});

test('satisfied is recomputed, so pausing the only place unsets the tick', () => {
  const live = seller();
  assert.ok(satisfiedRequirements(live, [location()]).includes('activeLocation'));
  // Same seller row, different records. A stored list would still say yes here,
  // which is the whole reason this is derived.
  assert.ok(!satisfiedRequirements(live, [location({ state: 'PAUSED' })]).includes('activeLocation'));
});

test('a live business missing a requirement is outstanding, not merely incomplete', () => {
  // Reached ACTIVE, then the place was paused. It keeps its console and is told
  // what broke rather than being dropped back into setup.
  const lapsed = outstandingRequirements(seller(), [location({ state: 'PAUSED' })]);
  assert.deepEqual(lapsed, ['activeLocation']);
});

test('a draft owes only what draft requires', () => {
  assert.deepEqual(requirementsForState('DRAFT'), []);
  assert.deepEqual(requirementsForState('PENDING'), ['legalName', 'contactEmail']);
  assert.deepEqual(requirementsForState('ACTIVE'), [
    'legalName',
    'contactEmail',
    'activeLocation',
  ]);
});

test('an unnamed draft still renders a heading', () => {
  const dto = toSellerDto(seller({ legalName: null, state: 'DRAFT' }), []);
  assert.equal(dto.legalName, 'Unnamed business');
  // The placeholder is display text only. It must not satisfy the requirement,
  // or a draft would tick its own name off by having none.
  assert.ok(!dto.satisfied.includes('legalName'));
  // No places, so no active location either — the rest still derive normally.
  assert.deepEqual(dto.satisfied, ['contactEmail']);
});

test('a seat carries the user id as personId, because the client checks it', () => {
  const invitedAt = new Date('2026-09-01T10:00:00.000Z');
  const seat = toSeatDto({
    id: 'seat_1',
    sellerId: 'sel_1',
    userId: 'usr_1',
    role: 'serviceProvider',
    state: 'INVITED',
    locationIds: ['loc_1'],
    bookableIds: [],
    invitedAt,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as VendorSeat);

  assert.equal(seat.personId, 'usr_1');
  assert.equal(seat.invitedAt, invitedAt.toISOString());
  // An empty list means nothing, never everything.
  assert.deepEqual(seat.bookableIds, []);
});

test('suspension withholds selling but honours what was already sold', () => {
  const suspended = effectiveCapabilities('owner', 'SUSPENDED');
  for (const kept of ['CHECK_IN', 'VERIFY', 'CANCEL', 'REFUND']) {
    assert.ok(suspended.includes(kept), `a suspended business must still ${kept}`);
  }
  for (const withheld of ['SELL', 'PUBLISH']) {
    assert.ok(!suspended.includes(withheld), `a suspended business must not ${withheld}`);
  }
});

test('a door seat cannot sell, whatever the business state', () => {
  assert.deepEqual(effectiveCapabilities('door', 'ACTIVE').sort(), ['CHECK_IN', 'VERIFY']);
});

test('closed is terminal', () => {
  assert.ok(sellerCanTransition('ACTIVE', 'SUSPENDED'));
  assert.ok(sellerCanTransition('SUSPENDED', 'ACTIVE'));
  assert.ok(!sellerCanTransition('CLOSED', 'ACTIVE'));
});

/* ── advanceSeller ─────────────────────────────────────────────────────── */

function captureUpdates() {
  const updates: { state?: string }[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (dbModule.db.vendorSeller as any).update = async ({ data }: { data: { state?: string } }) => {
    updates.push(data);
    return { ...seller(), ...data };
  };
  return updates;
}

test('a business with nothing filled in stays a draft', async () => {
  const updates = captureUpdates();
  const empty = seller({ state: 'DRAFT', legalName: null, contactEmail: null, payoutReference: null });
  const after = await advanceSeller(empty, []);

  assert.equal(after.state, 'DRAFT');
  assert.equal(updates.length, 0, 'an unchanged state must not write');
});

test('a named business with a contact reaches pending, and no further', async () => {
  captureUpdates();
  const named = seller({ state: 'DRAFT', payoutReference: null, payoutStatus: 'pending' });
  assert.equal((await advanceSeller(named, [])).state, 'PENDING');
});

test('the last missing requirement is what makes a business live', async () => {
  captureUpdates();
  // Everything filled in, but the only place is paused.
  const waiting = seller({ state: 'PENDING' });
  assert.equal((await advanceSeller(waiting, [location({ state: 'PAUSED' })])).state, 'PENDING');
  // Activating it is the edit that carries the business over.
  assert.equal((await advanceSeller(waiting, [location()])).state, 'ACTIVE');
});

test('a business goes live without Stripe, and never without approval', async () => {
  captureUpdates();
  const partner = seller({ state: 'PENDING', payoutReference: null, payoutStatus: null });
  assert.equal((await advanceSeller(partner, [location()])).state, 'ACTIVE');
  const unapproved = { ...partner, approvedAt: null };
  assert.equal(awaitingApproval(unapproved, [location()]), true);
  assert.equal((await advanceSeller(unapproved, [location()])).state, 'PENDING');
});

test('a finished business waits for Bytspot to approve it, then goes live', async () => {
  captureUpdates();
  const finished = seller({ state: 'PENDING', approvedAt: null });
  assert.equal(awaitingApproval(finished, [location()]), true);
  assert.equal((await advanceSeller(finished, [location()])).state, 'PENDING');
  // A draft that finishes everything in one go still stops at review.
  assert.equal((await advanceSeller(seller({ state: 'DRAFT', approvedAt: null }), [location()])).state, 'PENDING');

  const approved = seller({ state: 'PENDING' });
  assert.equal(awaitingApproval(approved, [location()]), false);
  assert.equal((await advanceSeller(approved, [location()])).state, 'ACTIVE');

  // Not waiting on Bytspot while something is still missing, or once live.
  assert.equal(awaitingApproval(seller({ state: 'PENDING', approvedAt: null }), [location({ state: 'PAUSED' })]), false);
  assert.equal(awaitingApproval(seller({ state: 'ACTIVE', approvedAt: null }), [location()]), false);
});

test('a live business that loses a requirement is not silently un-published', async () => {
  const updates = captureUpdates();
  const live = seller({ state: 'ACTIVE' });
  const after = await advanceSeller(live, [location({ state: 'PAUSED' })]);

  // It keeps its state and shows the gap as outstanding. Dropping a business
  // mid-service is worse than telling them.
  assert.equal(after.state, 'ACTIVE');
  assert.equal(updates.length, 0);
  assert.deepEqual(outstandingRequirements(after, [location({ state: 'PAUSED' })]), ['activeLocation']);
});

test('suspension and closure are decisions about a business, not consequences of its edits', async () => {
  const updates = captureUpdates();
  for (const state of ['SUSPENDED', 'CLOSED'] as const) {
    const held = seller({ state });
    assert.equal((await advanceSeller(held, [location()])).state, state);
  }
  assert.equal(updates.length, 0);
});

test('a business is verified once, by whichever request stamps it first', async () => {
  const calls: unknown[] = [];
  let stamped = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (dbModule.db.vendorSeller as any).updateMany = async (args: unknown) => {
    calls.push(args);
    const count = stamped ? 0 : 1;
    stamped = true;
    return { count };
  };
  const now = new Date('2026-09-24T15:00:00Z');

  const first = await markVerified(seller({ verifiedAt: null }), now);
  assert.equal(first.first, true);
  assert.equal(first.seller.verifiedAt, now);
  assert.deepEqual(calls[0], { where: { id: 'sel_1', verifiedAt: null }, data: { verifiedAt: now } });

  // A racing request read the same unstamped row but loses the conditional write.
  const racing = await markVerified(seller({ verifiedAt: null }), now);
  assert.equal(racing.first, false);

  // Already stamped, or not live: no write at all.
  const before = calls.length;
  assert.equal((await markVerified(seller({ verifiedAt: now }))).first, false);
  assert.equal((await markVerified(seller({ state: 'PENDING', verifiedAt: null }))).first, false);
  assert.equal(calls.length, before);
});
