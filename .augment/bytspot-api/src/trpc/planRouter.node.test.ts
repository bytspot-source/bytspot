import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { inferRouterOutputs } from '@trpc/server';
import { createCallerFactory, resetLocalRateLimitForTests } from './trpc';
import { appRouter } from './router';
import { Prisma } from '@prisma/client';
import { db } from '../lib/db';
import type { Context } from './context';
import { PLAN_DEFAULT_LENGTH_MS, capabilityForAccessMode, capabilityForSupply, categoryForParty, isProposedPlanExpired, planClosesAt, itemDestination, itemIsBooked, usePlaceHoursResolverForTest, usePlaceLocationResolverForTest, useStopDetailResolversForTest, openNeeds, planDisplayState, planReadiness } from './planRouter';
import { controlFromCapability } from '../services/bookableProjection';
import { listedStopCategoryTerms, listedStopNeed } from '../services/discoveryTaxonomy';
import { usePlanStopPlaceSearchForTest } from '../services/planListedStops';
import { useTableBookingLinksForTest } from '../services/tableBookingLinks';
import { useFlightAwareFetchForTest } from '../services/flightAware';
import { config } from '../config';

const idempotencyKey = '00000000-0000-4000-8000-000000000010';
const createCaller = createCallerFactory(appRouter);
// Nobody has blocked anybody unless a test says so.
(db.userBlock as any).findMany = async () => [];
(db.userBlock as any).findFirst = async () => null;
const plan = db.plan as any;
const planParticipant = db.planParticipant as any;
const planItem = db.planItem as any;
const party = db.party as any;
const user = db.user as any;
const coffeeReservation = db.coffeeReservation as any;
const coffeeSpot = db.coffeeSpot as any;
const bookable = db.bookable as any;
const partyGuest = db.partyGuest as any;

const creatorContext: Context = { user: { userId: 'creator-id', email: 'creator@bytspot.com' }, clientRateLimitKey: 'test-plan-creator' };
const guestContext: Context = { user: { userId: 'guest-id', email: 'guest@bytspot.com' }, clientRateLimitKey: 'test-plan-guest' };
const strangerContext: Context = { user: { userId: 'stranger-id', email: 'stranger@bytspot.com' }, clientRateLimitKey: 'test-plan-stranger' };

const caller = () => createCaller(creatorContext);
const guest = () => createCaller(guestContext);
const stranger = () => createCaller(strangerContext);

const creatorSeat = { userId: 'creator-id', role: 'creator', status: 'accepted' };
const guestSeat = { userId: 'guest-id', role: 'guest', status: 'invited' };

function planFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'plan-1',
    creatorUserId: 'creator-id',
    title: 'Friday Night',
    intent: 'Go out',
    startsAt: null,
    endsAt: null,
    areaLabel: 'Midtown',
    partySize: 4,
    joinToken: 'tok-secret',
    needs: [] as string[],
    lifecycle: 'proposed',
    deletedAt: null as Date | null,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    participants: [creatorSeat, guestSeat],
    items: [] as any[],
    ...overrides,
  };
}

beforeEach(() => {
  // Joining from a link also tries to credit the creator; nobody is new by default.
  (db.user as any).updateMany = async () => ({ count: 0 });
  resetLocalRateLimitForTests();
  // Plan-add pushes resolve their audience here; nobody is addressable unless a test says so.
  user.findMany = async () => [];
  // Every serializable write re-reads on the transaction client, so the mock
  // has to hand the caller back the same tables it would see outside.
  (db as any).$transaction = async (fn: (tx: any) => Promise<unknown>) => fn(db);
  (db.partySession as any).findMany = async () => [];
  (db.partyMedia as any).findMany = async () => [];
  plan.findUnique = async () => null;
  plan.findMany = async () => [];
  plan.create = async () => ({ id: 'plan-1' });
  plan.update = async ({ data }: any) => ({ id: 'plan-1', lifecycle: data.lifecycle ?? 'proposed' });
  plan.updateMany = async () => ({ count: 1 });
  planParticipant.create = async ({ data }: any) => ({ status: data.status });
  planParticipant.update = async ({ data }: any) => ({ status: data.status });
  planParticipant.updateMany = async () => ({ count: 1 });
  planParticipant.findUnique = async () => null;
  planItem.create = async ({ data }: any) => ({ id: 'item-1', capability: data.capability, status: 'available' });
  bookable.create = async ({ data }: any) => data;
  bookable.update = async ({ data }: any) => data;
  coffeeSpot.findMany = async () => [];
  coffeeReservation.create = async () => { throw new Error('Plans must never reserve coffee'); };
  planItem.update = async () => ({ id: 'item-1', status: 'cancelled' });
  planItem.updateMany = async () => ({ count: 1 });
  party.findFirst = async () => null;
  user.findUnique = async () => ({ id: 'guest-id' });
  coffeeReservation.findFirst = async () => null;
  // No party guest holds granted access unless a test says so.
  partyGuest.findMany = async () => [];
  partyGuest.groupBy = async () => [];
  party.findMany = async () => [];
  // A place reference looks up a Venue by Google place id. No match unless a test says so.
  (db.venue as any).findUnique = async () => null;
  (db.venue as any).findMany = async () => [];
});

// ─── Derived state ────────────────────────────────────────────────────────────

test('Booked, active, and completed are derived, so the Plan cannot outrun its bookings', () => {
  const now = new Date('2026-09-03T20:00:00Z');
  const base = { lifecycle: 'confirmed', startsAt: null, endsAt: null, expiresAt: null, needs: [] };

  // Confirmed with nothing attached is not Booked — an empty Plan books nothing.
  assert.equal(planDisplayState(base, [], now), 'confirmed');
  // One unbooked item is enough to keep the whole Plan out of Booked.
  assert.equal(planDisplayState(base, [{ needKind: 'dining', status: 'booked' }, { needKind: 'parking', status: 'available' }], now), 'confirmed');
  assert.equal(planDisplayState(base, [{ needKind: 'dining', status: 'booked' }], now), 'booked');
  // A cancelled item is not counted against the Plan.
  assert.equal(planDisplayState(base, [{ needKind: 'dining', status: 'booked' }, { needKind: 'parking', status: 'cancelled' }], now), 'booked');
  // A details item is a reference Bytspot never booked, so even marked booked
  // it cannot carry the Plan into Booked.
  assert.equal(planDisplayState(base, [{ needKind: 'dining', status: 'booked', capability: 'details' }], now), 'confirmed');
  // Every item cancelled is not Booked either.
  assert.equal(planDisplayState(base, [{ needKind: 'dining', status: 'cancelled' }], now), 'confirmed');

  // The clock outranks the bookings.
  const started = { ...base, startsAt: new Date('2026-09-03T19:00:00Z'), endsAt: new Date('2026-09-03T23:00:00Z') };
  assert.equal(planDisplayState(started, [{ needKind: 'dining', status: 'booked' }], now), 'active');
  assert.equal(planDisplayState({ ...started, endsAt: new Date('2026-09-03T19:30:00Z') }, [], now), 'completed');
});

test('A proposed Plan expires on read, and confirming clears the clock', () => {
  const now = new Date('2026-09-03T20:00:00Z');
  const stale = { lifecycle: 'proposed', startsAt: null, endsAt: null, expiresAt: new Date('2026-09-03T19:00:00Z'), needs: [] };
  assert.equal(isProposedPlanExpired(stale, now), true);
  assert.equal(planDisplayState(stale, [], now), 'expired');

  // Only proposed plans expire; a confirmed Plan completes instead.
  assert.equal(isProposedPlanExpired({ ...stale, lifecycle: 'confirmed' }, now), false);
  assert.equal(planDisplayState({ ...stale, lifecycle: 'cancelled' }, [], now), 'cancelled');

  // A lifecycle the CHECK constraint should make unstorable is clamped rather
  // than echoed, so a bad row cannot render as a derived state.
  assert.equal(planDisplayState({ ...stale, lifecycle: 'booked', expiresAt: null }, [], now), 'proposed');
});

test('Capability is read off the room, so it states who actually controls fulfilment', () => {
  assert.equal(capabilityForAccessMode('free-rsvp'), 'book');
  assert.equal(capabilityForAccessMode('paid-ticket'), 'book');
  assert.equal(capabilityForAccessMode('private-approval'), 'request');
  // Anything Bytspot does not settle is a reference the user resolves.
  assert.equal(capabilityForAccessMode('walk-up'), 'details');
});

test('capabilityForSupply derives from the supply kind and never trusts the caller', () => {
  assert.equal(capabilityForSupply({ party: { accessMode: 'free-rsvp' } }), 'book');
  assert.equal(capabilityForSupply({ party: { accessMode: 'private-approval' } }), 'request');
  // A coffee reservation is a hold ask, not a payment. Always request.
  assert.equal(capabilityForSupply({ reservation: { id: 'r-1' } }), 'request');
  // Nothing behind it is a reference, and that is the fail-closed default.
  assert.equal(capabilityForSupply({}), 'details');
});

test('Readiness travels beside the state, so Confirmed never stands alone', () => {
  const readiness = planReadiness([
    { status: 'accepted' }, { status: 'accepted' }, { status: 'invited' }, { status: 'declined' }, { status: 'maybe' }, { status: 'removed' },
  ]);
  assert.deepEqual(readiness, { going: 2, maybe: 1, pending: 1, declined: 1, total: 5 });
});

test('A need with a live item attached is closed; a cancelled one reopens it', () => {
  const shape = { lifecycle: 'confirmed', startsAt: null, endsAt: null, expiresAt: null, needs: ['dining', 'parking', 'nightlife'] };
  assert.deepEqual(openNeeds(shape, [{ needKind: 'dining', status: 'booked' }]), ['parking', 'nightlife']);
  assert.deepEqual(openNeeds(shape, [{ needKind: 'dining', status: 'cancelled' }]), ['dining', 'parking', 'nightlife']);
});

// ─── Authorization ────────────────────────────────────────────────────────────

test('A Plan is indistinguishable from a deleted one to anyone not on it', async () => {
  plan.findUnique = async () => planFixture();
  await assert.rejects(() => stranger().plans.get({ planId: 'plan-1' }), { code: 'NOT_FOUND' });
  // Creator-only surfaces refuse a participant the same way — never FORBIDDEN,
  // which would confirm the Plan exists.
  await assert.rejects(() => guest().plans.confirm({ planId: 'plan-1' }), { code: 'NOT_FOUND' });
  await assert.rejects(() => guest().plans.invite({ planId: 'plan-1', userId: 'x' }), { code: 'NOT_FOUND' });
  await assert.rejects(() => guest().plans.cancel({ planId: 'plan-1' }), { code: 'NOT_FOUND' });
  await assert.rejects(() => guest().plans.setNeeds({ planId: 'plan-1', needs: [] }), { code: 'NOT_FOUND' });
});

test('Removal ends access; declining does not', async () => {
  plan.findUnique = async () => planFixture({ participants: [creatorSeat, { ...guestSeat, status: 'removed' }] });
  await assert.rejects(() => guest().plans.get({ planId: 'plan-1' }), { code: 'NOT_FOUND' });

  // Someone who said no keeps their seat and may change their mind.
  plan.findUnique = async () => planFixture({ participants: [creatorSeat, { ...guestSeat, status: 'declined' }] });
  assert.equal((await guest().plans.get({ planId: 'plan-1' })).id, 'plan-1');
  assert.deepEqual(await guest().plans.respond({ planId: 'plan-1', response: 'accepted' }), { status: 'accepted' });
});

test('A participant answers only for themselves, and the creator owns the Plan alone', async () => {
  plan.findUnique = async () => planFixture();
  // The creator confirms without waiting for anyone.
  assert.deepEqual(await caller().plans.confirm({ planId: 'plan-1' }), { id: 'plan-1', lifecycle: 'confirmed' });
  // The confirm is conditioned on the row still being proposed.
  let confirmWhere: any = null;
  plan.updateMany = async (args: any) => { confirmWhere = args.where; return { count: 1 }; };
  await caller().plans.confirm({ planId: 'plan-1' });
  assert.deepEqual(confirmWhere, { id: 'plan-1', deletedAt: null, lifecycle: 'proposed' });
  // There is no procedure to answer on someone else's behalf: respond takes no
  // userId, and remove is the creator's, not a way to decline for a guest.
  await assert.rejects(() => caller().plans.remove({ planId: 'plan-1', userId: 'creator-id' }), { code: 'BAD_REQUEST' });
  planParticipant.updateMany = async () => ({ count: 0 });
  await assert.rejects(() => caller().plans.remove({ planId: 'plan-1', userId: 'nobody' }), { code: 'NOT_FOUND' });
});

// ─── Lifecycle ────────────────────────────────────────────────────────────────

test('a new Plan stores a named size, or the host alone when no size was named', async () => {
  let seeded: any = null;
  plan.create = async ({ data }: any) => { seeded = data; return { id: 'plan-1' }; };
  await caller().plans.create({
    idempotencyKey, title: 'Friday Night', intent: 'Go out', partySize: 5, needs: ['dining'],
  });
  assert.equal(seeded.partySize, 5);
  assert.equal(seeded.headcount, 5);
  plan.findUnique = async () => null;
  await caller().plans.create({
    idempotencyKey: '00000000-0000-4000-8000-000000000011', title: 'Friday Night', intent: 'Go out',
  });
  assert.equal(seeded.partySize, null);
  assert.equal(seeded.headcount, 1);
});

test('accepting stores who is going plus the host, and a named size still wins', async () => {
  let written: any = null;
  plan.update = async ({ data }: any) => { written = data; return { id: 'plan-1' }; };
  plan.findUnique = async () => planFixture({
    partySize: null,
    participants: [creatorSeat, { ...guestSeat, status: 'invited' }],
  });
  await guest().plans.respond({ planId: 'plan-1', response: 'accepted' });
  assert.equal(written.headcount, 2);

  plan.findUnique = async () => planFixture({ partySize: 6, participants: [creatorSeat, guestSeat] });
  await guest().plans.respond({ planId: 'plan-1', response: 'accepted' });
  assert.equal(written.headcount, 6);
});

test('Create is idempotent and seats the creator as already going', async () => {
  let seeded: any = null;
  plan.create = async ({ data }: any) => { seeded = data; return { id: 'plan-1' }; };
  await caller().plans.create({ idempotencyKey, title: 'Friday Night', intent: 'Go out', needs: ['dining', 'dining', 'parking'] });
  assert.deepEqual(seeded.participants.create, { userId: 'creator-id', role: 'creator', status: 'accepted', respondedAt: seeded.participants.create.respondedAt });
  // Needs are de-duplicated, and an unscheduled Plan still gets a deadline.
  assert.deepEqual(seeded.needs, ['dining', 'parking']);
  assert.ok(seeded.expiresAt instanceof Date);
  // A url-safe bearer join token is minted at creation, not left to chance.
  assert.match(seeded.joinToken, /^[A-Za-z0-9_-]{32}$/);

  plan.findUnique = async () => ({ id: 'plan-existing' });
  assert.deepEqual(await caller().plans.create({ idempotencyKey, title: 'Friday Night', intent: 'Go out' }), { id: 'plan-existing' });
});

test('Plan creation saves shared and individual estimates, including a zero ceiling; dates must be ordered', async () => {
  const startsAt = new Date(Date.now() + 86_400_000);
  const endsAt = new Date(startsAt.getTime() + 2 * 86_400_000);
  const amounts = { budgetCents: 0, sharedEstimateCents: 120000, eachEstimateCents: 60000 };
  const draft = { idempotencyKey, title: 'Miami', intent: 'Birthday', startsAt, endsAt, ...amounts };
  let saved: any;
  plan.create = async ({ data }: any) => { saved = data; return { id: 'plan-1' }; };
  await caller().plans.create(draft);
  assert.deepEqual([saved.budgetCents, saved.sharedEstimateCents, saved.eachEstimateCents, saved.endsAt], [0, 120000, 60000, endsAt]);
  await assert.rejects(caller().plans.create({ ...draft, startsAt: undefined }), { code: 'BAD_REQUEST' });
  await assert.rejects(caller().plans.create({ ...draft, endsAt: startsAt }), { code: 'BAD_REQUEST' });
  for (const bad of [{ budgetCents: -1 }, { sharedEstimateCents: 1.1 }, { eachEstimateCents: 10_000_001 }]) {
    await assert.rejects(caller().plans.create({ ...draft, ...bad }), { code: 'BAD_REQUEST' });
  }
  const store = selectionStore();
  const request = { ...draft, bookableSelections: [coffeeSelection] };
  await caller().plans.createWithBookables(request);
  await caller().plans.createWithBookables(request);
  assert.equal(store.state.plan!.items.length, 1);
  await assert.rejects(caller().plans.createWithBookables({ ...request, budgetCents: 1 }), { code: 'CONFLICT' });
  const current = await caller().plans.get({ planId: 'plan-1' });
  assert.deepEqual([current.budgetCents, current.sharedEstimateCents, current.eachEstimateCents, current.endsAt], [0, 120000, 60000, endsAt]);
  await assert.rejects(caller().plans.update({ planId: current.id, startsAt: null }), { code: 'BAD_REQUEST' });
  await caller().plans.update({ planId: current.id, startsAt: null, endsAt: null, eachEstimateCents: null, sharedEstimateCents: 0 });
  const edited = await caller().plans.get({ planId: current.id });
  assert.deepEqual([edited.endsAt, edited.eachEstimateCents, edited.sharedEstimateCents, edited.budgetCents], [null, null, 0, 0]);
});

test('A Plan that starts is given its own start as the deadline', async () => {
  const startsAt = new Date(Date.now() + 48 * 60 * 60 * 1000);
  let seeded: any = null;
  plan.create = async ({ data }: any) => { seeded = data; return { id: 'plan-1' }; };
  await caller().plans.create({ idempotencyKey, title: 'Friday', intent: 'Dinner', startsAt });
  assert.equal(seeded.expiresAt.getTime(), startsAt.getTime());

  await assert.rejects(
    () => caller().plans.create({ idempotencyKey, title: 'Friday', intent: 'Dinner', startsAt, endsAt: new Date(startsAt.getTime() - 1000) }),
    { code: 'BAD_REQUEST' },
  );
});

test('A Plan cannot be created already over, but an idempotent retry still returns it', async () => {
  const past = new Date(Date.now() - 10 * 60 * 1000);
  await assert.rejects(
    () => caller().plans.create({ idempotencyKey, title: 'Friday', intent: 'Dinner', startsAt: past }),
    { code: 'BAD_REQUEST', message: 'A Plan cannot start in the past.' },
  );
  await assert.rejects(
    () => caller().plans.createWithBookables({ idempotencyKey, title: 'Friday', intent: 'Dinner', startsAt: past, bookableSelections: [] }),
    { code: 'BAD_REQUEST', message: 'A Plan cannot start in the past.' },
  );
  plan.findUnique = async () => ({ id: 'plan-existing', deletedAt: null });
  assert.deepEqual(await caller().plans.create({ idempotencyKey, title: 'Friday', intent: 'Dinner', startsAt: past }), { id: 'plan-existing' });
});

test('A Plan location is a whole coordinate pair, never Null Island', async () => {
  await assert.rejects(
    () => caller().plans.create({ idempotencyKey, title: 'Friday', intent: 'Dinner', latitude: 33.78 }),
    { code: 'BAD_REQUEST', message: 'Send latitude and longitude together.' },
  );
  await assert.rejects(
    () => caller().plans.create({ idempotencyKey, title: 'Friday', intent: 'Dinner', latitude: 0, longitude: 0 }),
    { code: 'BAD_REQUEST', message: 'That location is not valid.' },
  );
  let seeded: any = null;
  plan.create = async ({ data }: any) => { seeded = data; return { id: 'plan-1' }; };
  await caller().plans.create({ idempotencyKey, title: 'Friday', intent: 'Dinner', areaLabel: 'Midtown', latitude: 33.78, longitude: -84.38 });
  assert.deepEqual([seeded.areaLabel, seeded.latitude, seeded.longitude], ['Midtown', 33.78, -84.38]);
});

test('The creator can set time, size and place after creation; omitted keeps and null clears', async () => {
  const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  let written: any = null;
  plan.findUnique = async () => planFixture();
  plan.update = async ({ data }: any) => { written = data; return { id: 'plan-1' }; };
  assert.deepEqual(
    await caller().plans.update({ planId: 'plan-1', startsAt, partySize: 6, areaLabel: 'Old Fourth Ward', latitude: 33.77, longitude: -84.36 }),
    { id: 'plan-1' },
  );
  // A proposed Plan now waits until its new start rather than the old deadline.
  assert.equal(written.expiresAt.getTime(), startsAt.getTime());
  assert.deepEqual([written.partySize, written.areaLabel, written.latitude, written.longitude], [6, 'Old Fourth Ward', 33.77, -84.36]);
  assert.equal('endsAt' in written, false);

  await caller().plans.update({ planId: 'plan-1', startsAt: null, latitude: null, longitude: null });
  assert.equal(written.startsAt, null);
  assert.ok(written.expiresAt.getTime() > Date.now() + 6 * 24 * 60 * 60 * 1000, 'Clearing the time restores the week-long wait.');
  assert.deepEqual([written.latitude, written.longitude], [null, null]);
  assert.equal('areaLabel' in written, false);

  await caller().plans.update({ planId: 'plan-1', budgetCents: 40_000 });
  assert.equal(written.budgetCents, 40_000);
  await caller().plans.update({ planId: 'plan-1', budgetCents: null });
  assert.equal(written.budgetCents, null);
  assert.equal('partySize' in written, false);
  await assert.rejects(() => caller().plans.update({ planId: 'plan-1', budgetCents: -1 }), { code: 'BAD_REQUEST' });

  // A confirmed Plan has no proposal deadline to move.
  plan.findUnique = async () => planFixture({ lifecycle: 'confirmed', expiresAt: null });
  await caller().plans.update({ planId: 'plan-1', startsAt });
  assert.equal('expiresAt' in written, false);
});

test('Updating a Plan refuses a past start, a backwards end, a half location, a guest and a dead Plan', async () => {
  const startsAt = new Date(Date.now() + 60 * 60 * 1000);
  plan.findUnique = async () => planFixture({ startsAt });
  await assert.rejects(() => caller().plans.update({ planId: 'plan-1', startsAt: new Date(Date.now() - 10 * 60 * 1000) }),
    { code: 'BAD_REQUEST', message: 'A Plan cannot start in the past.' });
  // The end is checked against the stored start when only the end is sent.
  await assert.rejects(() => caller().plans.update({ planId: 'plan-1', endsAt: new Date(startsAt.getTime() - 1000) }),
    { code: 'BAD_REQUEST', message: 'A Plan cannot end before it starts.' });
  await assert.rejects(() => caller().plans.update({ planId: 'plan-1', longitude: -84.38 }),
    { code: 'BAD_REQUEST', message: 'Send latitude and longitude together.' });
  await assert.rejects(() => guest().plans.update({ planId: 'plan-1', partySize: 3 }), { code: 'NOT_FOUND' });
  plan.findUnique = async () => planFixture({ expiresAt: new Date(Date.now() - 1000) });
  await assert.rejects(() => caller().plans.update({ planId: 'plan-1', partySize: 3 }), { code: 'CONFLICT', message: 'This Plan expired.' });
  plan.findUnique = async () => planFixture({ lifecycle: 'cancelled' });
  await assert.rejects(() => caller().plans.update({ planId: 'plan-1', partySize: 3 }), { code: 'CONFLICT', message: 'This Plan was cancelled.' });
});

test('A confirmed Plan with no stated end finishes a default length after it starts, and says when it closes', async () => {
  const startsAt = new Date('2026-09-03T19:00:00Z');
  const confirmed = { lifecycle: 'confirmed', startsAt, endsAt: null, expiresAt: null, needs: [] };
  assert.equal(planDisplayState(confirmed, [], new Date(startsAt.getTime() + PLAN_DEFAULT_LENGTH_MS - 1)), 'active');
  assert.equal(planDisplayState(confirmed, [], new Date(startsAt.getTime() + PLAN_DEFAULT_LENGTH_MS)), 'completed');
  assert.equal(planClosesAt(confirmed)?.getTime(), startsAt.getTime() + PLAN_DEFAULT_LENGTH_MS);
  assert.equal(planClosesAt({ ...confirmed, startsAt: null }), null);
  const deadline = new Date('2026-09-10T00:00:00Z');
  assert.equal(planClosesAt({ ...confirmed, lifecycle: 'proposed', expiresAt: deadline }), deadline);
  assert.equal(planClosesAt({ ...confirmed, lifecycle: 'cancelled' }), null);

  // The join link closes at the same moment.
  plan.findUnique = async () => planFixture({ lifecycle: 'confirmed', expiresAt: null, startsAt: new Date(Date.now() - PLAN_DEFAULT_LENGTH_MS - 1000) });
  await assert.rejects(() => stranger().plans.joinByToken({ token: 'tok-secret' }), { code: 'NOT_FOUND' });

  // Participants are told when it closes and where it is.
  const closes = new Date(Date.now() + 3 * 60 * 60 * 1000);
  plan.findUnique = async () => planFixture({ expiresAt: closes, latitude: 33.78, longitude: -84.38 });
  const shown = await caller().plans.get({ planId: 'plan-1' });
  assert.equal(new Date(shown.expiresAt as any).getTime(), closes.getTime());
  assert.deepEqual([shown.latitude, shown.longitude], [33.78, -84.38]);
});

test('An expired or cancelled Plan refuses every reshaping call', async () => {
  for (const dead of [{ expiresAt: new Date(Date.now() - 1000) }, { lifecycle: 'cancelled' }]) {
    plan.findUnique = async () => planFixture({ ...dead, items: [{ id: 'item-1', needKind: 'dining', title: 'Dinner', status: 'available' }] });
    await assert.rejects(() => caller().plans.confirm({ planId: 'plan-1' }), { code: 'CONFLICT' });
    await assert.rejects(() => caller().plans.invite({ planId: 'plan-1', userId: 'guest-id' }), { code: 'CONFLICT' });
    await assert.rejects(() => caller().plans.setNeeds({ planId: 'plan-1', needs: ['dining'] }), { code: 'CONFLICT' });
    await assert.rejects(() => caller().plans.attach({ planId: 'plan-1', needKind: 'dining', title: 'Dinner' }), { code: 'CONFLICT' });
    await assert.rejects(() => guest().plans.respond({ planId: 'plan-1', response: 'accepted' }), { code: 'CONFLICT' });
    // Attendance and supply are reshaping too: a dead Plan is done changing.
    await assert.rejects(() => caller().plans.remove({ planId: 'plan-1', userId: 'guest-id' }), { code: 'CONFLICT' });
    await assert.rejects(() => caller().plans.detach({ planId: 'plan-1', itemId: 'item-1' }), { code: 'CONFLICT' });
  }
});

// ─── Concurrency ──────────────────────────────────────────────────────

test('Someone removed mid-call cannot answer their way back onto the Plan', async () => {
  plan.findUnique = async () => planFixture();
  let where: any = null;
  // The removal lands between the read and the write, so the guarded update
  // matches nothing.
  planParticipant.updateMany = async (args: any) => { where = args.where; return { count: 0 }; };
  await assert.rejects(() => guest().plans.respond({ planId: 'plan-1', response: 'accepted' }), { code: 'NOT_FOUND' });
  assert.deepEqual(where, { planId: 'plan-1', userId: 'guest-id', status: { not: 'removed' } });
});

test('A concurrent cancel beats a confirm, and cancelling stays terminal', async () => {
  plan.findUnique = async () => planFixture();
  // The confirm loses the race: the row is no longer proposed.
  plan.updateMany = async () => ({ count: 0 });
  plan.findUnique = async () => planFixture();
  const reread = { lifecycle: 'cancelled' };
  const original = plan.findUnique;
  let call = 0;
  plan.findUnique = async (args: any) => (call++ === 0 ? original(args) : reread);
  await assert.rejects(() => caller().plans.confirm({ planId: 'plan-1' }), { code: 'CONFLICT' });

  // A confirm that lost the race to another confirm is idempotent, not an error.
  call = 0;
  plan.findUnique = async (args: any) => (call++ === 0 ? original(args) : { lifecycle: 'confirmed' });
  assert.deepEqual(await caller().plans.confirm({ planId: 'plan-1' }), { id: 'plan-1', lifecycle: 'confirmed' });
});

test('Two concurrent invites cannot both slip past the cap', async () => {
  // A stale-in-memory cap check would let two invites to different users both
  // pass 49 and push the Plan to 51. Serializable is what stops that; the
  // test proves it by aborting a racing transaction with P2034.
  const crowd = Array.from({ length: 49 }, (_, index) => ({ userId: `guest-${index}`, role: 'guest', status: 'invited' }));
  plan.findUnique = async () => planFixture({ participants: [creatorSeat, ...crowd] });
  user.findUnique = async () => ({ id: 'racing-invitee' });
  (db as any).$transaction = async () => {
    throw new Prisma.PrismaClientKnownRequestError('serialization conflict', { code: 'P2034', clientVersion: 'test' });
  };
  await assert.rejects(() => caller().plans.invite({ planId: 'plan-1', userId: 'racing-invitee' }), { code: 'CONFLICT' });
});

test('A concurrent invite of the same person surfaces as CONFLICT, not as a poisoned transaction', async () => {
  // The initial in-transaction re-read sees no seat, so the cap check passes
  // and create is attempted. Between our read and our create, a racing invite
  // took the seat, so create raises P2002 - the only unexpected shape here.
  plan.findUnique = async () => planFixture({ participants: [creatorSeat] });
  planParticipant.findUnique = async () => null;
  planParticipant.create = async () => {
    throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
  };
  await assert.rejects(() => caller().plans.invite({ planId: 'plan-1', userId: 'guest-id' }), { code: 'CONFLICT' });
});

test('A Plan is a coordination object, not a mailing list', async () => {
  const crowd = Array.from({ length: 50 }, (_, index) => ({ userId: `guest-${index}`, role: 'guest', status: 'invited' }));
  plan.findUnique = async () => planFixture({ participants: [creatorSeat, ...crowd] });
  user.findUnique = async () => ({ id: 'one-too-many' });
  await assert.rejects(() => caller().plans.invite({ planId: 'plan-1', userId: 'one-too-many' }), { code: 'CONFLICT' });
});

// ─── Invite ───────────────────────────────────────────────────────────────────

test('Invite asks for no prior relationship, which is what leaves room for Spot Code', async () => {
  plan.findUnique = async () => planFixture({ participants: [creatorSeat] });
  // A stranger with no connection, circle, or contact match is invitable.
  user.findUnique = async () => ({ id: 'stranger-id' });
  assert.deepEqual(await caller().plans.invite({ planId: 'plan-1', userId: 'stranger-id' }), { status: 'invited' });

  // The person must still exist, and the creator cannot invite themselves.
  user.findUnique = async () => null;
  await assert.rejects(() => caller().plans.invite({ planId: 'plan-1', userId: 'ghost' }), { code: 'NOT_FOUND' });
  await assert.rejects(() => caller().plans.invite({ planId: 'plan-1', userId: 'creator-id' }), { code: 'BAD_REQUEST' });
});

test('A block either way makes the person uninvitable and the link a dead end', async () => {
  plan.findUnique = async () => planFixture({ participants: [creatorSeat] });
  user.findUnique = async () => ({ id: 'stranger-id' });
  (db.userBlock as any).findFirst = async ({ where }: any) => {
    const pairs = where.OR.map((o: any) => `${o.blockerId}>${o.blockedId}`);
    return pairs.includes('stranger-id>creator-id') ? { id: 'block-1' } : null;
  };
  try {
    await assert.rejects(() => caller().plans.invite({ planId: 'plan-1', userId: 'stranger-id' }), { code: 'NOT_FOUND' });
    planParticipant.create = async () => { throw new Error('a blocked joiner must not be seated'); };
    await assert.rejects(() => stranger().plans.joinByToken({ token: 'any-link-token' }), { code: 'NOT_FOUND' });
  } finally {
    (db.userBlock as any).findFirst = async () => null;
  }
});

test('Re-inviting is idempotent, and a removed person returns to a clean invite', async () => {
  plan.findUnique = async () => planFixture({ participants: [creatorSeat, { ...guestSeat, status: 'accepted' }] });
  planParticipant.findUnique = async () => ({ status: 'accepted' });
  // Someone already going is left exactly as they are, without a write.
  let wrote = false;
  planParticipant.create = async () => { wrote = true; throw new Error('should not create'); };
  planParticipant.update = async () => { wrote = true; throw new Error('should not update'); };
  assert.deepEqual(await caller().plans.invite({ planId: 'plan-1', userId: 'guest-id' }), { status: 'accepted' });
  assert.equal(wrote, false);

  // A removed seat takes the update branch directly. Attempting create here
  // would trigger P2002 inside the transaction, which poisons every
  // subsequent statement in Postgres.
  plan.findUnique = async () => planFixture({ participants: [creatorSeat, { ...guestSeat, status: 'removed' }] });
  planParticipant.findUnique = async () => ({ status: 'removed' });
  planParticipant.create = async () => { throw new Error('must not create over an existing seat'); };
  let updateWhere: any = null;
  planParticipant.update = async (args: any) => { updateWhere = args.where; return { status: 'invited' }; };
  assert.deepEqual(await caller().plans.invite({ planId: 'plan-1', userId: 'guest-id' }), { status: 'invited' });
  assert.deepEqual(updateWhere, { planId_userId: { planId: 'plan-1', userId: 'guest-id' } });
});

// ─── Join by link ───────────────────────────────────────────────────────────────

test('Join by link seats the holder as a guest who has yet to answer', async () => {
  plan.findUnique = async () => planFixture({ participants: [creatorSeat, guestSeat] });
  let created: any = null;
  planParticipant.create = async (args: any) => { created = args.data; return { status: args.data.status }; };
  const result = await stranger().plans.joinByToken({ token: 'tok-secret' });
  // The holder is now on the Plan as a guest who still owes an answer.
  assert.deepEqual(created, { planId: 'plan-1', userId: 'stranger-id', role: 'guest', status: 'invited' });
  assert.ok(result.participants.some((p) => p.userId === 'stranger-id' && p.role === 'guest' && p.status === 'invited'));
  // A joiner is not the creator, so the bearer token is never echoed back.
  assert.equal(result.joinToken, undefined);
});

test('A brand-new member who joins from the link earns the creator referral points', async () => {
  const user = db.user as any;
  const original = { updateMany: user.updateMany, findMany: user.findMany, createMany: (db.pointTransaction as any).createMany };
  let credit: any = null;
  const paid: any[] = [];
  try {
    plan.findUnique = async () => planFixture({ participants: [creatorSeat, guestSeat] });
    planParticipant.create = async (args: any) => ({ status: args.data.status });
    user.updateMany = async (args: any) => { credit = args; return { count: 1 }; };
    user.findMany = async (args: any) => (args.where?.ref ? [{ id: 'stranger-id' }] : []);
    (db.pointTransaction as any).createMany = async (args: any) => { paid.push(...args.data); return { count: 1 }; };

    await stranger().plans.joinByToken({ token: 'tok' });
    assert.equal(credit.where.id, 'stranger-id');
    assert.deepEqual(credit.data, { ref: creatorSeat.userId });
    // Only a recent account nobody else was credited for.
    assert.deepEqual(credit.where.OR, [{ ref: null }, { ref: 'native_ios' }]);
    const age = Date.now() - credit.where.createdAt.gte.getTime();
    assert.ok(Math.abs(age - 48 * 60 * 60 * 1000) < 5_000);
    assert.deepEqual(paid.map((row) => [row.userId, row.amount]), [[creatorSeat.userId, 100]]);

    // A failed payment keeps the seat; the claim is saved, so a later read pays it.
    (db.pointTransaction as any).createMany = async () => { throw new Error('down'); };
    await stranger().plans.joinByToken({ token: 'tok' });
    (db.pointTransaction as any).createMany = async (args: any) => { paid.push(...args.data); return { count: 1 }; };

    // A failed claim fails the join, so the seat is not kept without it and a retry can claim again.
    user.updateMany = async () => { throw new Error('down'); };
    await assert.rejects(() => stranger().plans.joinByToken({ token: 'tok' }));

    // An established or already credited member pays nobody.
    paid.length = 0;
    user.updateMany = async () => ({ count: 0 });
    await stranger().plans.joinByToken({ token: 'tok' });
    assert.equal(paid.length, 0);

    // Someone already on the Plan is not credited again.
    user.updateMany = async () => assert.fail('an existing seat credits nobody');
    await guest().plans.joinByToken({ token: 'tok' });
  } finally {
    user.updateMany = original.updateMany;
    user.findMany = original.findMany;
    (db.pointTransaction as any).createMany = original.createMany;
  }
});

test('The join token is handed to the creator alone, never to a guest', async () => {
  plan.findUnique = async () => planFixture({ participants: [creatorSeat, guestSeat] });
  plan.findMany = async () => [planFixture({ participants: [creatorSeat, guestSeat] })];
  // get and list expose the token on the same terms: creator only.
  assert.equal((await caller().plans.get({ planId: 'plan-1' })).joinToken, 'tok-secret');
  assert.equal((await guest().plans.get({ planId: 'plan-1' })).joinToken, undefined);
  assert.equal((await caller().plans.list()).plans[0].joinToken, 'tok-secret');
  assert.equal((await guest().plans.list()).plans[0].joinToken, undefined);
});

test('An unknown or closed link is a Plan that never existed', async () => {
  // Unknown token.
  plan.findUnique = async () => null;
  await assert.rejects(() => stranger().plans.joinByToken({ token: 'nope' }), { code: 'NOT_FOUND' });
  // Cancelled.
  plan.findUnique = async () => planFixture({ lifecycle: 'cancelled', cancelledAt: new Date() });
  await assert.rejects(() => stranger().plans.joinByToken({ token: 'tok-secret' }), { code: 'NOT_FOUND' });
  // Expired proposed.
  plan.findUnique = async () => planFixture({ expiresAt: new Date(Date.now() - 1000) });
  await assert.rejects(() => stranger().plans.joinByToken({ token: 'tok-secret' }), { code: 'NOT_FOUND' });
  // Confirmed but already ended.
  plan.findUnique = async () => planFixture({ lifecycle: 'confirmed', expiresAt: null, endsAt: new Date(Date.now() - 1000) });
  await assert.rejects(() => stranger().plans.joinByToken({ token: 'tok-secret' }), { code: 'NOT_FOUND' });
});

test('A removed guest cannot rejoin by reusing the link', async () => {
  plan.findUnique = async () => planFixture({ participants: [creatorSeat, { ...guestSeat, status: 'removed' }] });
  planParticipant.create = async () => { throw new Error('must not seat a removed guest'); };
  await assert.rejects(() => guest().plans.joinByToken({ token: 'tok-secret' }), { code: 'NOT_FOUND' });
});

test('Joining is idempotent for someone already on the Plan', async () => {
  plan.findUnique = async () => planFixture({ participants: [creatorSeat, { ...guestSeat, status: 'accepted' }] });
  planParticipant.create = async () => { throw new Error('should not create over an existing seat'); };
  const result = await guest().plans.joinByToken({ token: 'tok-secret' });
  assert.ok(result.participants.some((p) => p.userId === 'guest-id' && p.status === 'accepted'));
});

test('The link cannot push a Plan past its cap', async () => {
  const crowd = Array.from({ length: 49 }, (_, index) => ({ userId: `guest-${index}`, role: 'guest', status: 'invited' }));
  plan.findUnique = async () => planFixture({ participants: [creatorSeat, ...crowd] });
  await assert.rejects(() => stranger().plans.joinByToken({ token: 'tok-secret' }), { code: 'CONFLICT' });
});

test('Concurrent joins for the last seat surface as CONFLICT, not a poisoned transaction', async () => {
  plan.findUnique = async () => planFixture({ participants: [creatorSeat] });
  planParticipant.create = async () => {
    throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
  };
  await assert.rejects(() => stranger().plans.joinByToken({ token: 'tok-secret' }), { code: 'CONFLICT' });
});

// ─── Attach ───────────────────────────────────────────────────────────────────

test('Attaching a room requires a real published room', async () => {
  plan.findUnique = async () => planFixture();
  await assert.rejects(
    () => caller().plans.attach({ planId: 'plan-1', needKind: 'nightlife', title: 'The Basement', partyId: 'party-1' }),
    { code: 'NOT_FOUND' },
  );
  party.findFirst = async () => ({ id: 'party-1', title: 'The Basement', accessMode: 'free-rsvp' });
  assert.deepEqual(
    await caller().plans.attach({ planId: 'plan-1', needKind: 'nightlife', title: 'The Basement', partyId: 'party-1' }),
    { id: 'item-1', capability: 'book', status: 'available' },
  );
  // An item with no room behind it has nothing to derive from and stays a
  // reference, so it needs its own title.
  await assert.rejects(() => caller().plans.attach({ planId: 'plan-1', needKind: 'dining' }), { code: 'BAD_REQUEST' });
});

test('Attaching tells the other participants, never the person who attached', async () => {
  plan.findUnique = async () => planFixture({ participants: [creatorSeat, guestSeat] });
  party.findFirst = async () => ({ id: 'party-1', title: 'The Basement', accessMode: 'free-rsvp' });
  const asked = new Promise<string[]>((resolve) => {
    user.findMany = async ({ where }: any) => { resolve(where.id.in); return []; };
  });
  await caller().plans.attach({ planId: 'plan-1', needKind: 'nightlife', title: 'The Basement', partyId: 'party-1' });
  assert.deepEqual(await asked, ['guest-id']);
});

test('The caller cannot state the capability, so a Plan cannot advertise a booking Bytspot does not control', async () => {
  plan.findUnique = async () => planFixture();
  let seeded: any = null;
  planItem.create = async ({ data }: any) => { seeded = data; return { id: 'item-1', capability: data.capability, status: 'available' }; };

  // Capability is read off the room, not off the request. A room that only
  // forwards a request cannot be attached as bookable.
  party.findFirst = async () => ({ id: 'party-1', title: 'Rooftop', accessMode: 'private-approval' });
  await caller().plans.attach({ planId: 'plan-1', needKind: 'nightlife', title: 'Claimed As Bookable', partyId: 'party-1' });
  assert.equal(seeded.capability, 'request');
  // The room names itself, so a caller-supplied title cannot misrepresent it.
  assert.equal(seeded.title, 'Rooftop');

  // Nothing Bytspot settles behind it means a reference, never a booking.
  await caller().plans.attach({ planId: 'plan-1', needKind: 'dining', title: 'Broni Home Taste' });
  assert.equal(seeded.capability, 'details');
  assert.equal(seeded.status, undefined, 'attach must not seed a status');
});

test('Attach snapshots a Bookable handle from the supply and links it; a reference writes none', async () => {
  plan.findUnique = async () => planFixture();
  let seededItem: any = null;
  let seededBookable: any = null;
  planItem.create = async ({ data }: any) => { seededItem = data; return { id: 'item-1', capability: data.capability, status: 'available' }; };
  bookable.create = async ({ data }: any) => { seededBookable = data; return data; };

  // A paid room snapshots a book handle whose derived control is vendor, with
  // the upstream id confined to fulfillment and never embedded in the BYT- id.
  party.findFirst = async () => ({ id: 'party-1', title: 'The Basement', accessMode: 'paid-ticket', requiredMembershipTier: 'green' });
  await caller().plans.attach({ planId: 'plan-1', needKind: 'nightlife', partyId: 'party-1' });
  assert.equal(seededBookable.sourceKind, 'party_ticket');
  assert.equal(seededBookable.capability, 'book');
  assert.equal(controlFromCapability(seededBookable.capability), 'vendor');
  assert.equal(seededBookable.membershipFloor, 'green');
  assert.match(seededBookable.id, /^BYT-party_ticket-/);
  assert.ok(!seededBookable.id.includes('party-1'));
  assert.deepEqual(seededBookable.fulfillment, { partyId: 'party-1', accessMode: 'paid-ticket' });
  assert.equal(seededItem.bookableId, seededBookable.id);

  // A coffee reservation snapshots a request handle.
  coffeeReservation.findFirst = async () => ({ id: 'r-1', spot: { name: 'Highland Bakery' } });
  await caller().plans.attach({ planId: 'plan-1', needKind: 'coffee', supplyRef: { coffeeReservationId: 'r-1' } });
  assert.equal(seededBookable.sourceKind, 'coffee');
  assert.equal(seededBookable.capability, 'request');
  assert.equal(seededItem.bookableId, seededBookable.id);

  // A reference item (no supply) writes no handle at all.
  seededBookable = null;
  await caller().plans.attach({ planId: 'plan-1', needKind: 'dining', title: 'Broni Home Taste' });
  assert.equal(seededBookable, null, 'a reference must not mint a Bookable');
  assert.equal(seededItem.bookableId, null);
});

// ─── Booking spine: booked is derived from the supply (B3b) ───────────────────────────

test('itemIsBooked derives booked from the supply, never from a stored flag alone', async () => {
  // A confirmed coffee hold is booked even while the item column still reads available.
  assert.equal(itemIsBooked({ needKind: 'coffee', status: 'available', capability: 'request', coffeeReservation: { status: 'confirmed' } }), true);
  // A pending hold is not booked yet.
  assert.equal(itemIsBooked({ needKind: 'coffee', status: 'available', capability: 'request', coffeeReservation: { status: 'pending' } }), false);
  // A details reference is never booked, whatever the stored column says.
  assert.equal(itemIsBooked({ needKind: 'dining', status: 'booked', capability: 'details' }), false);
  // A cancelled item is never booked. An explicit stored booking is honored.
  assert.equal(itemIsBooked({ needKind: 'nightlife', status: 'cancelled', capability: 'book' }), false);
  assert.equal(itemIsBooked({ needKind: 'nightlife', status: 'booked', capability: 'book' }), true);
});

test('A confirmed coffee hold rolls a confirmed Plan into booked without a stored flip', async () => {
  const confirmedPlan = {
    ...planFixture({ lifecycle: 'confirmed', needs: ['coffee'] }),
    items: [{ id: 'item-1', needKind: 'coffee', title: 'Highland Bakery', partyId: null, coffeeReservationId: 'r-1', capability: 'request', status: 'available', coffeeReservation: { holdExpiresAt: null, status: 'confirmed' } }],
  };
  plan.findUnique = async () => confirmedPlan;
  const view = await caller().plans.get({ planId: 'plan-1' });
  assert.equal(view.state, 'booked');
  assert.equal(view.items[0].booked, true);
  // The stored column is untouched: booked was derived, not written.
  assert.equal(view.items[0].status, 'available');
});

test('plans.primePath ranks the Plan\u2019s own supply on Live seats and states the reason', async () => {
  plan.findUnique = async () => ({
    ...planFixture({ lifecycle: 'confirmed', partySize: 4, needs: ['nightlife'] }),
    // The creator and one guest are going; a nearer coffee alternate is attached too.
    participants: [{ userId: 'creator-id', role: 'creator', status: 'accepted' }, { userId: 'guest-id', role: 'guest', status: 'accepted' }],
    items: [
      { id: 'item-party', needKind: 'nightlife', title: 'The Basement', partyId: 'party-1', coffeeReservationId: null, capability: 'book', status: 'available', coffeeReservation: null },
      { id: 'item-coffee', needKind: 'coffee', title: 'Highland Bakery', partyId: null, coffeeReservationId: 'r-1', capability: 'request', status: 'available', coffeeReservation: { status: 'pending', holdExpiresAt: new Date(Date.now() + 60 * 60 * 1000) } },
    ],
  });
  party.findMany = async () => [{ id: 'party-1', capacity: 40, status: 'published', admissionPaused: false, closedAt: null, endsAt: new Date(Date.now() + 6 * 60 * 60 * 1000) }];
  partyGuest.groupBy = async () => [{ partyId: 'party-1', _count: { _all: 30 } }];

  const result = await caller().plans.primePath({ planId: 'plan-1' });
  // Ranking is per need: nightlife and coffee are never weighed against each other.
  const nightlife = result.needs.find((n: any) => n.needKind === 'nightlife');
  const coffee = result.needs.find((n: any) => n.needKind === 'coffee');
  assert.ok(nightlife && coffee);
  assert.equal(nightlife.prime?.id, 'item-party');
  assert.equal(nightlife.prime?.seats, 10);
  assert.equal(nightlife.reason, '\u2605 Prime Path \u2014 fits 4, confirmable now');
  assert.equal(nightlife.bestTimeReason, null);
  assert.deepEqual(nightlife.alternates, []);
  assert.equal(coffee.prime?.id, 'item-coffee');
  assert.equal(coffee.reason, '\u2605 Prime Path \u2014 fits 4, confirmable now');
});

test('plans.primePath features nothing when the only attached room is full', async () => {
  plan.findUnique = async () => ({
    ...planFixture({ lifecycle: 'confirmed', partySize: 4, needs: ['nightlife'] }),
    items: [{ id: 'item-party', needKind: 'nightlife', title: 'The Basement', partyId: 'party-1', coffeeReservationId: null, capability: 'book', status: 'available', coffeeReservation: null }],
  });
  party.findMany = async () => [{ id: 'party-1', capacity: 40, status: 'published', admissionPaused: false, closedAt: null, endsAt: new Date(Date.now() + 6 * 60 * 60 * 1000) }];
  partyGuest.groupBy = async () => [{ partyId: 'party-1', _count: { _all: 40 } }];

  const result = await caller().plans.primePath({ planId: 'plan-1' });
  assert.deepEqual(result.needs, [{ needKind: 'nightlife', prime: null, alternates: [], reason: null, bestTimeReason: null }]);
});

test('plans.primePath ranks a calmer typical arrival ahead and says it is an estimate', async () => {
  plan.findUnique = async () => ({
    ...planFixture({
      lifecycle: 'confirmed', partySize: 4, needs: ['nightlife'],
      startsAt: new Date('2099-12-04T16:00:00-05:00'), endsAt: new Date('2099-12-04T23:00:00-05:00'),
    }),
    items: [
      { id: 'stable-bar-6', needKind: 'nightlife', title: 'Late Room', partyId: 'late', coffeeReservationId: null, capability: 'book', status: 'available', coffeeReservation: null },
      { id: 'stable-bar-3', needKind: 'nightlife', title: 'Early Room', partyId: 'early', coffeeReservationId: null, capability: 'book', status: 'available', coffeeReservation: null },
    ],
  });
  party.findMany = async () => [
    { id: 'late', capacity: 20, status: 'published', admissionPaused: false, closedAt: null, startsAt: new Date('2099-12-04T22:00:00-05:00'), endsAt: new Date('2099-12-05T02:00:00-05:00'), arrivalVenueId: null },
    { id: 'early', capacity: 20, status: 'published', admissionPaused: false, closedAt: null, startsAt: new Date('2099-12-04T16:00:00-05:00'), endsAt: new Date('2099-12-05T02:00:00-05:00'), arrivalVenueId: null },
  ];
  partyGuest.groupBy = async () => [];
  const result = await caller().plans.primePath({ planId: 'plan-1' });
  const nightlife = result.needs.find((need) => need.needKind === 'nightlife');
  assert.equal(nightlife?.prime?.id, 'stable-bar-3');
  assert.equal(nightlife?.bestTimeReason, 'Typically chill around 4:00 PM (estimate)');
  assert.equal(nightlife?.prime?.bestTime?.source, 'typical');
  assert.doesNotMatch(nightlife?.bestTimeReason ?? '', /right now|\blive\b/i);
});

test('A granted party guest rolls the creator\u2019s Plan into booked, scoped to that creator', async () => {
  const partyPlan = {
    ...planFixture({ lifecycle: 'confirmed', needs: ['nightlife'] }),
    items: [{ id: 'item-1', needKind: 'nightlife', title: 'The Basement', partyId: 'party-1', coffeeReservationId: null, capability: 'book', status: 'available', coffeeReservation: null }],
  };
  plan.findUnique = async () => partyPlan;

  // The creator (creator-id) holds granted access to party-1.
  let queried: any = null;
  partyGuest.findMany = async (args: any) => { queried = args; return [{ partyId: 'party-1', userId: 'creator-id', accessGranted: true, status: 'confirmed' }]; };
  const view = await caller().plans.get({ planId: 'plan-1' });
  assert.equal(view.state, 'booked');
  assert.equal(view.items[0].booked, true);
  assert.equal(view.items[0].status, 'available');
  // The lookup is creator-scoped and selects only non-secret supply facts.
  assert.deepEqual(queried.where.OR, [{ partyId: 'party-1', userId: 'creator-id' }]);
  assert.deepEqual(queried.select, { partyId: true, userId: true, accessGranted: true, status: true });

  // Another user's granted access to the same party does not book this Plan.
  partyGuest.findMany = async () => [{ partyId: 'party-1', userId: 'someone-else', accessGranted: true, status: 'confirmed' }];
  const stillOpen = await caller().plans.get({ planId: 'plan-1' });
  assert.equal(stillOpen.state, 'confirmed');
  assert.equal(stillOpen.items[0].booked, false);
});

test('detach refuses a derived-booked item, not only a stored one', async () => {
  plan.findUnique = async () => ({
    ...planFixture(),
    items: [{ id: 'item-1', needKind: 'coffee', title: 'Highland Bakery', partyId: null, coffeeReservationId: 'r-1', capability: 'request', status: 'available', coffeeReservation: { holdExpiresAt: null, status: 'confirmed' } }],
  });
  await assert.rejects(() => caller().plans.detach({ planId: 'plan-1', itemId: 'item-1' }), { code: 'CONFLICT' });
});

// ─── Booking spine: every booking is a Plan of one (B3a) ───────────────────────────

test('createSolo wraps one supply in a single-need Plan of one, deriving capability and linking the handle', async () => {
  let planData: any = null, itemData: any = null, bookableData: any = null;
  plan.create = async ({ data }: any) => { planData = data; return { id: 'plan-solo' }; };
  planItem.create = async ({ data }: any) => { itemData = data; return { id: 'item-solo', capability: data.capability, status: 'available' }; };
  bookable.create = async ({ data }: any) => { bookableData = data; return data; };
  party.findFirst = async () => ({ id: 'party-1', title: 'The Basement', accessMode: 'paid-ticket', requiredMembershipTier: 'green' });

  const solo = { idempotencyKey, needKind: 'nightlife', supplyRef: { partyId: 'party-1' } };
  const startsAt = new Date(Date.now() + 86_400_000);
  const endsAt = new Date(startsAt.getTime() + 86_400_000);
  await assert.rejects(caller().plans.createSolo({ ...solo, endsAt }), { code: 'BAD_REQUEST' });
  await assert.rejects(caller().plans.createSolo({ ...solo, startsAt: new Date(0) }), { code: 'BAD_REQUEST' });
  const res = await caller().plans.createSolo({ ...solo, startsAt, endsAt, budgetCents: 10000, sharedEstimateCents: 5000, eachEstimateCents: 0 });
  assert.deepEqual([planData.startsAt, planData.endsAt, planData.budgetCents, planData.sharedEstimateCents, planData.eachEstimateCents], [startsAt, endsAt, 10000, 5000, 0]);
  assert.equal(res.id, 'plan-solo');
  // A single-need Plan, seated by the creator, named after the supply.
  assert.deepEqual(planData.needs, ['nightlife']);
  assert.equal(planData.title, 'The Basement');
  assert.equal(planData.creatorUserId, 'creator-id');
  // The one item carries the derived capability and links the snapshot handle.
  assert.equal(itemData.capability, 'book');
  assert.equal(itemData.partyId, 'party-1');
  assert.equal(itemData.bookableId, bookableData.id);
  assert.match(bookableData.id, /^BYT-party_ticket-/);
  // The skeleton settles nothing: the item is never seeded booked.
  assert.equal(itemData.status, undefined);
  // The first item of a new Plan states where it sits. Leaving this null would
  // mean current code writes the very rows the nullable column exists to mark
  // as written by older code — and the next item added would sort ahead of it.
  assert.equal(itemData.position, 0);
  // The room fixture states neither an arrival venue nor a start.
  assert.equal(itemData.venueId, null);
  assert.equal(itemData.arrivesAt, null);
});

test('createSolo is idempotent: a replayed key returns the same Plan and writes nothing new', async () => {
  plan.findUnique = async () => ({ id: 'plan-existing' });
  let created = false;
  plan.create = async () => { created = true; return { id: 'plan-new' }; };
  const res = await caller().plans.createSolo({ idempotencyKey, needKind: 'coffee', supplyRef: { coffeeReservationId: 'r-1' } });
  assert.equal(res.id, 'plan-existing');
  assert.equal(created, false, 'a replay must not create a second Plan');
});

test('createSolo refuses an empty Plan and refuses two supplies at once', async () => {
  await assert.rejects(
    () => caller().plans.createSolo({ idempotencyKey, needKind: 'dining', title: 'Just Vibes', supplyRef: {} }),
    { code: 'BAD_REQUEST' },
  );
  await assert.rejects(
    () => caller().plans.createSolo({ idempotencyKey, needKind: 'coffee', supplyRef: { partyId: 'p-1', coffeeReservationId: 'r-1' } }),
    { code: 'BAD_REQUEST' },
  );
});

test('createSolo surfaces a supply already on another Plan as a conflict', async () => {
  coffeeReservation.findFirst = async () => ({ id: 'r-1', spot: { name: 'Highland Bakery' } });
  planItem.create = async () => { throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' }); };
  await assert.rejects(
    () => caller().plans.createSolo({ idempotencyKey, needKind: 'coffee', supplyRef: { coffeeReservationId: 'r-1' } }),
    { code: 'CONFLICT' },
  );
});

// ─── Attach: second real bookable ────────────────────────────────────────────

test('Attach accepts a generic supplyRef and refuses to carry two supplies at once', async () => {
  plan.findUnique = async () => planFixture();
  await assert.rejects(
    () => caller().plans.attach({ planId: 'plan-1', needKind: 'coffee', supplyRef: { partyId: 'p-1', coffeeReservationId: 'r-1' } }),
    { code: 'BAD_REQUEST' },
  );

  // supplyRef.partyId keeps the exact behaviour of the legacy top-level shape.
  party.findFirst = async () => ({ id: 'p-1', title: 'The Basement', accessMode: 'free-rsvp' });
  let seeded: any = null;
  planItem.create = async ({ data }: any) => { seeded = data; return { id: 'item-1', capability: data.capability, status: 'available' }; };
  await caller().plans.attach({ planId: 'plan-1', needKind: 'nightlife', supplyRef: { partyId: 'p-1' } });
  assert.equal(seeded.capability, 'book');
  assert.equal(seeded.partyId, 'p-1');
  assert.equal(seeded.coffeeReservationId, null);
});

test('Attaching a coffee reservation derives request, uses the spot name, and refuses another caller', async () => {
  plan.findUnique = async () => planFixture();

  // A reservation the caller does not own is indistinguishable from missing;
  // findFirst is scoped by requestedByUserId in the router, so a match by
  // reservation id alone is not enough.
  coffeeReservation.findFirst = async () => null;
  await assert.rejects(
    () => caller().plans.attach({ planId: 'plan-1', needKind: 'coffee', supplyRef: { coffeeReservationId: 'r-1' } }),
    { code: 'NOT_FOUND' },
  );

  // A reservation the caller owns lands on the item; the spot names itself so
  // a caller-supplied title cannot misrepresent it, and capability is request.
  coffeeReservation.findFirst = async () => ({ id: 'r-1', spot: { name: 'Highland Bakery' } });
  let seeded: any = null;
  planItem.create = async ({ data }: any) => { seeded = data; return { id: 'item-1', capability: data.capability, status: 'available' }; };
  const result = await caller().plans.attach({ planId: 'plan-1', needKind: 'coffee', title: 'Caller-Overrides-Refused', supplyRef: { coffeeReservationId: 'r-1' } });
  assert.equal(result.capability, 'request');
  assert.equal(seeded.capability, 'request');
  assert.equal(seeded.title, 'Highland Bakery');
  assert.equal(seeded.coffeeReservationId, 'r-1');
  assert.equal(seeded.partyId, null);
  assert.equal(seeded.venueId, null);
  assert.equal(seeded.arrivesAt, null, 'a coffee hold has no start and no venue');

  // A racing attach of the same reservation to another Plan trips the
  // unique constraint on plan_items.coffee_reservation_id.
  planItem.create = async () => { throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' }); };
  await assert.rejects(
    () => caller().plans.attach({ planId: 'plan-1', needKind: 'coffee', supplyRef: { coffeeReservationId: 'r-1' } }),
    { code: 'CONFLICT' },
  );
});

test('Detach cancels the item and refuses to strand a booking', async () => {
  plan.findUnique = async () => planFixture({ items: [{ id: 'item-1', needKind: 'dining', title: 'Dinner', status: 'available' }] });
  assert.deepEqual(await caller().plans.detach({ planId: 'plan-1', itemId: 'item-1' }), { status: 'cancelled' });
  await assert.rejects(() => caller().plans.detach({ planId: 'plan-1', itemId: 'missing' }), { code: 'NOT_FOUND' });

  // A booking landing between the read and the write is not silently stranded.
  let where: any = null;
  planItem.updateMany = async (args: any) => { where = args.where; return { count: 0 }; };
  await assert.rejects(() => caller().plans.detach({ planId: 'plan-1', itemId: 'item-1' }), { code: 'CONFLICT' });
  assert.deepEqual(where, { id: 'item-1', status: { not: 'booked' } });
});

test('A reference names its place only when it has no supply', async () => {
  plan.findUnique = async () => planFixture();
  let seeded: any = null;
  planItem.create = async ({ data }: any) => { seeded = data; return { id: 'item-1', capability: data.capability, status: 'available' }; };
  await caller().plans.attach({ planId: 'plan-1', needKind: 'dining', title: 'Example Grill', placeId: 'ChIJ_listed' });
  assert.equal(seeded.placeId, 'ChIJ_listed');
  assert.equal(seeded.capability, 'details');
  await assert.rejects(
    () => caller().plans.attach({ planId: 'plan-1', needKind: 'coffee', supplyRef: { coffeeReservationId: 'r-1' }, placeId: 'ChIJ_listed' }),
    { code: 'BAD_REQUEST' },
  );
  await assert.rejects(() => caller().plans.attach({ planId: 'plan-1', needKind: 'dining', title: 'x', placeId: 'places/../x' }), { code: 'BAD_REQUEST' });
});

test('A place reference takes its destination from the server lookup, never the client', async () => {
  plan.findUnique = async () => planFixture();
  let seeded: any = null;
  planItem.create = async ({ data }: any) => { seeded = data; return { id: 'item-1', capability: data.capability, status: 'available' }; };
  const looked: string[] = [];
  const restore = usePlaceLocationResolverForTest(async (placeId) => {
    looked.push(placeId);
    return placeId === 'ChIJ_found' ? { name: 'Example Grill', address: '1 Main St', lat: 33.77, lng: -84.39 } : null;
  });
  try {
    await caller().plans.attach({ planId: 'plan-1', needKind: 'dining', title: 'Client Title', placeId: 'ChIJ_found' });
    assert.equal(seeded.title, 'Client Title');
    assert.deepEqual([seeded.placeName, seeded.placeAddress, seeded.placeLat, seeded.placeLng], ['Example Grill', '1 Main St', 33.77, -84.39]);
    assert.ok(seeded.placeResolvedAt instanceof Date);
    assert.equal(seeded.capability, 'details');
    await caller().plans.attach({ planId: 'plan-1', needKind: 'dining', title: 'Gone', placeId: 'ChIJ_missing' });
    assert.deepEqual([seeded.placeName, seeded.placeLat, seeded.placeLng, seeded.placeResolvedAt], [null, null, null, null]);
    await caller().plans.attach({ planId: 'plan-1', needKind: 'dining', title: 'No place' });
    assert.deepEqual(looked, ['ChIJ_found', 'ChIJ_missing']);
    await assert.rejects(() => caller().plans.attach({ planId: 'plan-1', needKind: 'coffee', supplyRef: { coffeeReservationId: 'r-1' }, placeId: 'ChIJ_found' }), { code: 'BAD_REQUEST' });
    assert.equal(looked.length, 2, 'a supplied item never looks up a place');
  } finally {
    restore();
  }
});

test('attaching a room stamps its arrival venue and start, and a place stamps the Venue that owns that Google place', async () => {
  plan.findUnique = async () => planFixture();
  const startsAt = new Date('2026-12-04T23:00:00Z');
  party.findFirst = async () => ({ id: 'party-1', title: 'The Basement', accessMode: 'free-rsvp', startsAt, arrivalVenueId: 'venue-1' });
  let seeded: any = null;
  planItem.create = async ({ data }: any) => { seeded = data; return { id: 'item-1', capability: data.capability, status: 'available' }; };
  await caller().plans.attach({ planId: 'plan-1', needKind: 'nightlife', partyId: 'party-1' });
  assert.equal(seeded.venueId, 'venue-1');
  assert.equal(seeded.arrivesAt.toISOString(), startsAt.toISOString());

  (db.venue as any).findUnique = async ({ where }: any) => (where.googlePlaceId === 'ChIJ_found' ? { id: 'venue-grill' } : null);
  await caller().plans.attach({ planId: 'plan-1', needKind: 'dining', title: 'Example Grill', placeId: 'ChIJ_found' });
  assert.equal(seeded.venueId, 'venue-grill');
  assert.equal(seeded.arrivesAt, null, 'a place states no time until the guest reports one');
  await caller().plans.attach({ planId: 'plan-1', needKind: 'dining', title: 'Unknown', placeId: 'ChIJ_missing' });
  assert.equal(seeded.venueId, null);
  assert.equal(seeded.arrivesAt, null);
});

test('a place reference is a destination for 30 days after the server resolved it', () => {
  const now = new Date('2026-10-18T12:00:00Z');
  const place = { placeName: 'Example Grill', placeAddress: '', placeLat: 33.77, placeLng: -84.39 };
  const at = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  assert.deepEqual(itemDestination({ ...place, placeResolvedAt: at(29) }, now), { name: 'Example Grill', address: null, lat: 33.77, lng: -84.39 });
  assert.equal(itemDestination({ ...place, placeResolvedAt: at(30) }, now), null);
  assert.equal(itemDestination({ ...place, placeResolvedAt: at(-1) }, now), null);
  assert.equal(itemDestination({ ...place, placeResolvedAt: null }, now), null);
  assert.equal(itemDestination({ ...place, placeLat: null, placeResolvedAt: at(1) }, now), null);
  // Supply keeps precedence over a place reference.
  const offer = { location: { label: 'Peach Table', address: null, lat: 1, lng: 2 } };
  assert.equal(itemDestination({ ...place, placeResolvedAt: at(1), offer }, now)?.name, 'Peach Table');
});

test('each place on a Plan shows its photo, whether it is open then, and how to book it', async () => {
  const restoreLinks = useTableBookingLinksForTest([{ placeId: 'ChIJ_listed', provider: 'resy', url: 'https://resy.com/cities/atl/grill' }]);
  const asked: string[] = [];
  const restoreResolvers = useStopDetailResolversForTest({
    cardFacts: async (placeId) => ({ placeId, photoUrl: `https://api.bytspot.app/places/photo?p=${placeId}`, price: '$$', rating: 4.6 }),
    contact: async (placeId) => { asked.push(placeId); return placeId === 'ChIJ_site' ? { website: 'https://site.example/', phone: null } : { website: null, phone: null }; },
  });
  const restoreHours = usePlaceHoursResolverForTest(async () => [{ open: { day: 5, hour: 17, minute: 0 }, close: { day: 5, hour: 23, minute: 0 } }]);
  try {
    const base = { needKind: 'dining', capability: 'details', status: 'available', guestBookedAt: null, guestBookedFor: null, arrivesAt: null };
    plan.findUnique = async () => planFixture({
      lifecycle: 'confirmed', expiresAt: null, partySize: 4, latitude: 33.77, longitude: -84.39,
      startsAt: new Date('2026-12-12T01:00:00Z'),
      items: [
        { ...base, id: 'manual', title: 'Corner Cafe', selectionKey: 'listedPlace:listed-1', venue: listedVenue(), placeId: null },
        { ...base, id: 'item-1', title: 'Grill', placeId: 'ChIJ_listed' },
        { ...base, id: 'item-2', title: 'Bar', placeId: 'ChIJ_site', arrivesAt: new Date('2026-12-12T05:00:00Z') },
        { ...base, id: 'item-3', title: 'Room', placeId: 'ChIJ_room', partyId: 'party-1' },
        { ...base, id: 'item-4', title: 'Gone', placeId: 'ChIJ_gone', status: 'cancelled' },
      ],
    });
    const { stops, timeZone } = await caller().plans.stopDetails({ planId: 'plan-1' });
    assert.equal(timeZone, 'America/New_York');
    assert.deepEqual(stops.map((stop) => [stop.itemId, stop.placeId]), [['item-1', 'ChIJ_listed'], ['item-2', 'ChIJ_site']],
      'older clients require a string placeId on every returned row, even when a shared plan also has a manual stop');
    const [grill, bar] = stops;
    assert.equal(grill.photoUrl, 'https://api.bytspot.app/places/photo?p=ChIJ_listed');
    assert.equal(grill.rating, 4.6);
    assert.deepEqual(grill.openAtStop, { at: '2026-12-12T01:00:00.000Z', open: true });
    assert.equal(grill.booking?.url, 'https://resy.com/cities/atl/grill?seats=4&date=2026-12-11');
    assert.equal(bar.openAtStop?.open, false, 'midnight is past closing');
    assert.deepEqual(bar.booking, { kind: 'website', label: 'Visit website', url: 'https://site.example/' });
    const current = await caller().plans.stopDetails({ planId: 'plan-1', includeManualListings: true });
    assert.deepEqual(current.stops.map(stop => stop.itemId), ['manual', 'item-1', 'item-2']);
    assert.equal(current.stops[0].booking?.kind, 'provider');
    await assert.rejects(() => stranger().plans.stopDetails({ planId: 'plan-1', includeManualListings: true }), { code: 'NOT_FOUND' });
  } finally {
    restoreHours(); restoreResolvers(); restoreLinks();
  }
});

test('"I booked it" is the guest\u2019s word, kept apart from what Bytspot booked', async () => {
  const restore = useTableBookingLinksForTest([
    { placeId: 'ChIJ_listed', provider: 'resy', url: 'https://resy.com/cities/atl/example-grill' },
  ]);
  try {
    const listed = { id: 'item-1', needKind: 'dining', title: 'Example Grill', capability: 'details', status: 'available', placeId: 'ChIJ_listed', guestBookedAt: null, guestBookedFor: null };
    const unlisted = { ...listed, id: 'item-2', placeId: 'ChIJ_unlisted' };
    plan.findUnique = async () => planFixture({ lifecycle: 'confirmed', expiresAt: null, items: [listed, unlisted] });
    let written: any = null;
    planItem.update = async (args: any) => { written = args; return { id: args.where.id }; };

    const bookedFor = new Date('2026-10-02T23:30:00Z');
    await assert.rejects(() => guest().plans.reportTableBooking({ planId: 'plan-1', itemId: 'item-1', booked: true }), { code: 'NOT_FOUND' });
    const reported = await caller().plans.reportTableBooking({ planId: 'plan-1', itemId: 'item-1', booked: true, bookedFor });
    assert.deepEqual(written.where, { id: 'item-1' });
    assert.equal(written.data.guestBookedFor.toISOString(), bookedFor.toISOString());
    assert.equal(written.data.arrivesAt.toISOString(), bookedFor.toISOString());
    assert.ok(reported.guestBooking?.reportedAt instanceof Date);
    // Nothing about the report touches the booking state Bytspot derives.
    assert.equal('status' in written.data, false);

    assert.deepEqual((await caller().plans.reportTableBooking({ planId: 'plan-1', itemId: 'item-1', booked: false })).guestBooking, null);
    assert.deepEqual(written.data, { guestBookedAt: null, guestBookedFor: null, arrivesAt: null });

    // Only a listed place can be reported, and only by the creator.
    await assert.rejects(() => caller().plans.reportTableBooking({ planId: 'plan-1', itemId: 'item-2', booked: true }), { code: 'BAD_REQUEST' });
    await assert.rejects(() => caller().plans.reportTableBooking({ planId: 'plan-1', itemId: 'missing', booked: true }), { code: 'NOT_FOUND' });

    // The read model carries the link and the report, and the item stays unbooked.
    const reportedAt = new Date('2026-09-28T12:00:00Z');
    plan.findUnique = async () => planFixture({ lifecycle: 'confirmed', expiresAt: null, items: [{ ...listed, guestBookedAt: reportedAt, guestBookedFor: bookedFor }] });
    const got = await caller().plans.get({ planId: 'plan-1' });
    const item = got.items[0];
    assert.deepEqual(item.tableBooking, { provider: 'resy', label: 'Resy', url: 'https://resy.com/cities/atl/example-grill' });
    assert.deepEqual(item.guestBooking, { reportedAt, bookedFor });
    // The stamped venue and arrival stay on the row. Guests do not receive them.
    assert.equal(Object.hasOwn(item, 'venueId'), false);
    assert.equal(Object.hasOwn(item, 'arrivesAt'), false);
    assert.equal(item.booked, false);
    assert.equal(got.state, 'confirmed');
  } finally {
    restore();
  }
});

// ─── Read model ───────────────────────────────────────────────────────────────

test('Get returns the derived truth beside the stored lifecycle', async () => {
  plan.findUnique = async () => planFixture({
    lifecycle: 'confirmed',
    expiresAt: null,
    needs: ['dining', 'parking'],
    participants: [creatorSeat, guestSeat, { userId: 'third-id', role: 'guest', status: 'declined' }],
    items: [{ id: 'item-1', needKind: 'dining', title: 'Dinner', partyId: null, capability: 'book', status: 'booked' }],
  });
  const result = await caller().plans.get({ planId: 'plan-1' });
  assert.equal(result.lifecycle, 'confirmed');
  assert.equal(result.state, 'booked');
  assert.deepEqual(result.openNeeds, ['parking']);
  assert.deepEqual(result.readiness, { going: 1, maybe: 0, pending: 1, declined: 1, total: 3 });
});

test('Get returns reservation summary on coffee-backed items, and null everywhere else', async () => {
  // A hold countdown on the Plans row needs the reservation's expiry and
  // status without a second round-trip. The reservation summary is present
  // only when the item points at one; a room-backed item stays null.
  const holdExpiresAt = new Date('2026-09-03T20:15:00Z');
  plan.findUnique = async () => planFixture({
    items: [
      { id: 'item-1', needKind: 'dining', title: 'Dinner', partyId: 'party-1', coffeeReservationId: null, capability: 'book', status: 'available', coffeeReservation: null },
      { id: 'item-2', needKind: 'coffee', title: 'Highland Bakery', partyId: null, coffeeReservationId: 'r-1', capability: 'request', status: 'pending', coffeeReservation: { holdExpiresAt, status: 'pending' } },
    ],
  });
  const result = await caller().plans.get({ planId: 'plan-1' });
  const [room, coffee] = result.items;
  assert.equal(room.reservation, null);
  assert.deepEqual(coffee.reservation, { holdExpiresAt, status: 'pending' });
});

test('List returns only plans the caller still has a seat on', async () => {
  let where: any = null;
  plan.findMany = async (args: any) => { where = args.where; return [planFixture()]; };
  const result = await caller().plans.list();
  assert.equal(result.plans.length, 1);
  assert.deepEqual(where, { deletedAt: null, participants: { some: { userId: 'creator-id', status: { not: 'removed' } } } });
});

// ─── Creator-only soft deletion ────────────────────────────────────────────

test('delete hides missing and non-owned Plans, including tombstones', async () => {
  for (const row of [null, planFixture(), planFixture({ deletedAt: new Date() })]) {
    plan.findUnique = async () => row;
    await assert.rejects(() => guest().plans.delete({ planId: 'plan-1' }), { code: 'NOT_FOUND' });
    await assert.rejects(() => stranger().plans.delete({ planId: 'plan-1' }), { code: 'NOT_FOUND' });
  }
  plan.findUnique = async () => null;
  await assert.rejects(() => caller().plans.delete({ planId: 'missing' }), { code: 'NOT_FOUND' });
});

test('empty, reference-only and unreserved selection Plans can be deleted without touching history', async () => {
  const reference = { id: 'reference', needKind: 'dining', title: 'Reference', status: 'booked', capability: 'details' };
  const coffee = { id: 'coffee', needKind: 'coffee', title: 'Coffee', status: 'available', capability: 'request', coffeeSpotId: 'spot-1' };
  const room = { id: 'room', needKind: 'nightlife', title: 'Room', status: 'available', capability: 'book', partyId: 'party-1' };
  for (const items of [[], [reference], [coffee, room]]) {
    const row = planFixture({ items });
    const history = structuredClone(row);
    let writes = 0;
    plan.findUnique = async () => row;
    plan.update = async ({ where, data }: any) => {
      assert.deepEqual(where, { id: row.id });
      assert.deepEqual(Object.keys(data), ['deletedAt']);
      assert.ok(data.deletedAt instanceof Date);
      writes++;
      Object.assign(row, data);
      return row;
    };
    assert.equal((await caller().plans.get({ planId: row.id })).canDelete, true);
    assert.equal((await guest().plans.get({ planId: row.id })).canDelete, false);
    assert.deepEqual(await caller().plans.delete({ planId: row.id }), { deleted: true });
    const tombstone = row.deletedAt;
    assert.deepEqual(await caller().plans.delete({ planId: row.id }), { deleted: true });
    assert.equal(writes, 1, 'retry must not rewrite the tombstone');
    assert.equal(row.deletedAt, tombstone);
    assert.deepEqual({ ...row, deletedAt: null }, history, 'items, seats, lifecycle and create identity survive');
  }
});

test('unbooked Plans remain deletable across lifecycle and derived expiry/completion states', async () => {
  for (const lifecycle of ['proposed', 'confirmed', 'cancelled']) {
    const row = planFixture({ lifecycle, expiresAt: new Date(0), endsAt: new Date(0) });
    plan.findUnique = async () => row;
    plan.findMany = async () => [row];
    plan.update = async ({ data }: any) => { Object.assign(row, data); return row; };
    assert.equal((await caller().plans.list()).plans[0].canDelete, true, lifecycle);
    assert.equal((await caller().plans.get({ planId: row.id })).canDelete, true, lifecycle);
    assert.deepEqual(await caller().plans.delete({ planId: row.id }), { deleted: true }, lifecycle);
  }
});

test('delete and canDelete protect coffee holds and booked items despite stale item status', async () => {
  let writes = 0;
  plan.update = async () => { writes++; throw new Error('must not delete'); };
  const blocked = [
    { capability: 'book', status: 'booked' },
    { capability: 'request', status: 'available', coffeeReservation: { status: 'pending', holdExpiresAt: new Date(Date.now() + 60_000) } },
    { capability: 'request', status: 'cancelled', coffeeReservation: { status: 'pending', holdExpiresAt: new Date(0) } },
    { capability: 'request', status: 'available', coffeeReservation: { status: 'confirmed' } },
    { capability: 'details', status: 'cancelled', coffeeReservation: { status: 'confirmed' } },
    { capability: 'request', status: 'held', coffeeReservationId: 'r-1' },
  ];
  for (const item of blocked) {
    plan.findUnique = async () => planFixture({ items: [{ id: 'item-1', needKind: 'coffee', title: 'Supply', ...item }] });
    assert.equal((await caller().plans.get({ planId: 'plan-1' })).canDelete, false);
    await assert.rejects(() => caller().plans.delete({ planId: 'plan-1' }), { code: 'CONFLICT' });
  }
  assert.equal(writes, 0);
  // A terminal reservation is not a live hold, and references never book.
  for (const status of ['cancelled', 'expired', 'declined']) {
    plan.findUnique = async () => planFixture({ items: [{ status: 'available', capability: 'request', coffeeReservation: { status } }] });
    assert.equal((await caller().plans.get({ planId: 'plan-1' })).canDelete, true);
  }
});

test('granted party access, confirmed guests and payment-in-flight protect even cancelled items', async () => {
  const row = planFixture({ items: [{ id: 'item-1', needKind: 'nightlife', title: 'Room', partyId: 'party-1', status: 'cancelled', capability: 'book' }] });
  plan.findUnique = async () => row;
  plan.update = async () => { throw new Error('must not delete'); };
  for (const facts of [{ accessGranted: true, status: 'pending' }, { accessGranted: false, status: 'confirmed' }, { accessGranted: false, status: 'checkout-pending' }]) {
    partyGuest.findMany = async ({ where, select }: any) => {
      assert.deepEqual(where, { OR: [{ partyId: 'party-1', userId: 'creator-id' }] });
      assert.deepEqual(select, { partyId: true, userId: true, accessGranted: true, status: true });
      return [{ partyId: 'party-1', userId: 'creator-id', ...facts }];
    };
    const view = await caller().plans.get({ planId: 'plan-1' });
    assert.equal(view.canDelete, false);
    assert.equal(view.items[0].booked, false, 'display semantics do not change');
    await assert.rejects(() => caller().plans.delete({ planId: 'plan-1' }), { code: 'CONFLICT' });
  }
  partyGuest.findMany = async () => [{ partyId: 'party-1', userId: 'someone-else', accessGranted: true, status: 'confirmed' }];
  assert.equal((await caller().plans.get({ planId: 'plan-1' })).canDelete, true);
  partyGuest.findMany = async () => [{ partyId: 'party-1', userId: 'creator-id', accessGranted: false, status: 'pending' }];
  assert.equal((await caller().plans.get({ planId: 'plan-1' })).canDelete, true, 'an unapproved request is not a booked party or payment hold');
});

test('delete reads fresh Plan, coffee and guest facts and writes only its tombstone in Serializable', async () => {
  plan.findUnique = async () => { throw new Error('must not read outside transaction'); };
  partyGuest.findMany = async () => { throw new Error('must not read guests outside transaction'); };
  let blocked = true;
  let writes = 0;
  (db as any).$transaction = async (fn: (tx: any) => Promise<unknown>, options: any) => {
    assert.equal(options.isolationLevel, Prisma.TransactionIsolationLevel.Serializable);
    return fn({
      plan: {
        findUnique: async ({ include }: any) => {
          assert.equal(include.items.include.coffeeReservation.select.status, true);
          return planFixture({ items: [{ partyId: 'party-1', status: 'available', capability: 'book' }] });
        },
        update: async ({ data }: any) => { assert.deepEqual(Object.keys(data), ['deletedAt']); writes++; },
      },
      partyGuest: { findMany: async () => blocked ? [{ partyId: 'party-1', userId: 'creator-id', accessGranted: false, status: 'checkout-pending' }] : [] },
      // No fulfillment/payment/participant/item write methods exist on this tx.
    });
  };
  await assert.rejects(() => caller().plans.delete({ planId: 'plan-1' }), { code: 'CONFLICT' });
  assert.equal(writes, 0);
  blocked = false;
  assert.deepEqual(await caller().plans.delete({ planId: 'plan-1' }), { deleted: true });
  assert.equal(writes, 1);
});

test('list exposes creator-only canDelete using live supply rather than the item display status', async () => {
  const room = { id: 'item-1', needKind: 'nightlife', title: 'Room', partyId: 'party-1', status: 'available', capability: 'book' };
  plan.findMany = async () => [planFixture({ id: 'empty' }), planFixture({ id: 'checkout', items: [room] }), planFixture({ id: 'guest-plan', creatorUserId: 'guest-id' })];
  partyGuest.findMany = async () => [{ partyId: 'party-1', userId: 'creator-id', accessGranted: false, status: 'checkout-pending' }];
  const result = await caller().plans.list();
  assert.deepEqual(result.plans.map((p) => [p.id, p.canDelete]), [['empty', true], ['checkout', false], ['guest-plan', false]]);
  assert.equal(result.plans[1].items[0].booked, false, 'checkout-pending must not pretend to be booked');
});

test('a serialization retry rechecks newly held coffee and never commits the earlier tombstone', async () => {
  let attempts = 0;
  let attemptedWrites = 0;
  (db as any).$transaction = async (fn: (tx: any) => Promise<unknown>, options: any) => {
    assert.equal(options.isolationLevel, Prisma.TransactionIsolationLevel.Serializable);
    const attempt = ++attempts;
    await fn({
      plan: {
        findUnique: async () => planFixture({ items: attempt === 1 ? [] : [{ status: 'cancelled', capability: 'request', coffeeReservation: { status: 'pending' } }] }),
        update: async () => { attemptedWrites++; },
      },
    });
    // The first attempt loses to fulfillment; its staged write is rolled back.
    throw new Prisma.PrismaClientKnownRequestError('concurrent fulfillment', { code: 'P2034', clientVersion: 'test' });
  };
  await assert.rejects(() => caller().plans.delete({ planId: 'plan-1' }), { code: 'CONFLICT', message: 'This Plan has a booking or pending hold and cannot be deleted.' });
  assert.equal(attempts, 2);
  assert.equal(attemptedWrites, 1, 'retry must block before attempting another write');
});

test('tombstones disappear from list/get/prime/join and reject all Plan mutations', async () => {
  const dead = planFixture({ deletedAt: new Date() });
  plan.findUnique = async () => dead;
  plan.findMany = async ({ where }: any) => { assert.equal(where.deletedAt, null); return [dead, planFixture({ id: 'live' })]; };
  assert.deepEqual((await caller().plans.list()).plans.map((p) => p.id), ['live']);
  const calls = [
    () => caller().plans.get({ planId: 'plan-1' }),
    () => guest().plans.get({ planId: 'plan-1' }),
    () => caller().plans.primePath({ planId: 'plan-1' }),
    () => caller().plans.joinByToken({ token: 'fixture-link' }),
    () => stranger().plans.joinByToken({ token: 'fixture-link' }),
    () => caller().plans.confirm({ planId: 'plan-1' }),
    () => caller().plans.cancel({ planId: 'plan-1' }),
    () => caller().plans.invite({ planId: 'plan-1', userId: 'guest-id' }),
    () => guest().plans.respond({ planId: 'plan-1', response: 'accepted' }),
    () => caller().plans.remove({ planId: 'plan-1', userId: 'guest-id' }),
    () => caller().plans.setNeeds({ planId: 'plan-1', needs: [] }),
    () => caller().plans.attach({ planId: 'plan-1', needKind: 'dining', title: 'Reference' }),
    () => caller().plans.detach({ planId: 'plan-1', itemId: 'item-1' }),
    () => caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [] }),
  ];
  for (const call of calls) await assert.rejects(call, { code: 'NOT_FOUND' });
});

test('legacy creates and solo creates reject tombstone retries, including a raced unique key', async () => {
  const dead = planFixture({ deletedAt: new Date() });
  for (const create of [
    () => caller().plans.create({ idempotencyKey, title: 'Friday', intent: 'Dinner' }),
    () => caller().plans.createSolo({ idempotencyKey, needKind: 'nightlife', supplyRef: { partyId: 'party-1' } }),
  ]) {
    plan.findUnique = async () => dead;
    plan.create = async () => { throw new Error('must not resurrect'); };
    await assert.rejects(create, { code: 'CONFLICT' });
    let reads = 0;
    plan.findUnique = async () => ++reads === 1 ? null : dead;
    party.findFirst = async () => ({ id: 'party-1', title: 'Room', accessMode: 'free-rsvp' });
    plan.create = async () => { throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' }); };
    await assert.rejects(create, { code: 'CONFLICT' });
    assert.equal(reads, 2);
  }
});

test('confirm, cancel and needs cannot write through a concurrent tombstone', async () => {
  for (const mutate of [
    () => caller().plans.confirm({ planId: 'plan-1' }),
    () => caller().plans.cancel({ planId: 'plan-1' }),
    () => caller().plans.setNeeds({ planId: 'plan-1', needs: [] }),
  ]) {
    let reads = 0;
    plan.findUnique = async () => planFixture({ deletedAt: ++reads === 1 ? null : new Date() });
    plan.updateMany = async ({ where }: any) => { assert.equal(where.deletedAt, null); return { count: 0 }; };
    await assert.rejects(mutate, { code: 'NOT_FOUND' });
  }
});

// ─── Picker selections: transaction-only, never fulfillment ──────────────────
const coffeeSelection = { sourceKind: 'coffeeSpot' as const, sourceId: 'spot-1' };
const partySelection = { sourceKind: 'party' as const, sourceId: 'party-1' };
const selectedCreate = { idempotencyKey, title: 'A day out', intent: 'Meet friends', bookableSelections: [coffeeSelection, partySelection] };
type Bookables = inferRouterOutputs<typeof appRouter>['plans']['bookables'];
type PartyOffering = Extract<Bookables['offerings'][number], { sourceKind: 'party' }>;

/** bookables spans several kinds of supply, so its offerings are a union and
 * a coffee spot has no seats or coordinates to read. These assertions are all
 * about a party, so narrow once and say so loudly if the shape is not the one
 * under test. */
function partyOffering(offerings: Bookables['offerings']): PartyOffering {
  const [offering] = offerings;
  assert.equal(offering?.sourceKind, 'party', 'expected a party offering to assert against');
  return offering as PartyOffering;
}

function publicParty(overrides: Record<string, unknown> = {}) {
  return { id: 'party-1', title: 'Brunch', capacity: 20, status: 'published', admissionPaused: false,
    closedAt: null, startsAt: new Date(Date.now() + 60_000), endsAt: new Date(Date.now() + 3_600_000),
    accessMode: 'free-rsvp', requiredMembershipTier: 'green', audienceCircleIds: [],
    templateId: 'pop-up', templateConfig: { hostCategory: 'food-drink', hostType: 'brunch' },
    locationDisclosure: 'public', shareLinkExpiresAt: null,
    venueName: 'Ponce City Market', lat: 33.7726, lng: -84.3654, arrivalVenue: null, ...overrides };
}

/** An isolated, versioned transaction double: partial writes are discarded on
 * failure, and overlapping commits lose with P2034. No live DB calls. */
function selectionStore(initialPlan: ReturnType<typeof planFixture> | null = null) {
  const store = { state: { plan: initialPlan, snapshots: [] as any[] }, version: 0, attempts: 0, failItemAt: 0, failUpgrade: false, conflictCode: 'P2034' };
  user.findUnique = async () => ({ membershipTier: 'green' });
  coffeeSpot.findMany = async () => [{ id: 'spot-1', name: 'Coffee', active: true, areaLabel: 'Midtown' }];
  party.findMany = async () => [publicParty()];
  plan.findUnique = async () => store.state.plan;
  plan.findMany = async () => store.state.plan ? [store.state.plan] : [];
  (db as any).$transaction = async (fn: (tx: any) => Promise<unknown>, options: any) => {
    assert.equal(options.isolationLevel, Prisma.TransactionIsolationLevel.Serializable);
    store.attempts++;
    const version = store.version;
    const staged = structuredClone(store.state);
    let writes = 0;
    const tx = {
      coffeeSpot, party, user, coffeeReservation, partyGuest, venue: db.venue,
      plan: {
        findUnique: async () => staged.plan,
        update: async ({ data }: any) => { assert.ok(staged.plan); Object.assign(staged.plan, data); return staged.plan; },
        create: async ({ data }: any) => {
          staged.plan = planFixture({ ...data, participants: [creatorSeat], items: [] });
          return staged.plan;
        },
      },
      bookable: {
        create: async ({ data }: any) => { staged.snapshots.push(data); return data; },
        update: async ({ where, data }: any) => {
          const snapshot = staged.snapshots.find((s) => s.id === where.id);
          assert.ok(snapshot, 'upgrade must update the existing handle');
          Object.assign(snapshot, data);
          return snapshot;
        },
      },
      planItem: {
        create: async ({ data }: any) => {
          if (++writes === store.failItemAt) throw new Error('injected item failure');
          const item = { id: `item-${staged.plan!.items.length + 1}`, coffeeReservationId: null, coffeeReservation: null, status: 'available', ...data };
          staged.plan!.items.push(item);
          return item;
        },
        update: async ({ where, data }: any) => {
          if (store.failUpgrade) throw new Error('injected upgrade failure');
          const item = staged.plan!.items.find((i) => i.id === where.id);
          assert.ok(item);
          Object.assign(item, data);
          return item;
        },
      },
    };
    const result = await fn(tx);
    if (version !== store.version) throw new Prisma.PrismaClientKnownRequestError('concurrent commit', { code: store.conflictCode, clientVersion: 'test' });
    store.state = staged;
    store.version++;
    return result;
  };
  return store;
}

const listedSelection = { sourceKind: 'listedPlace' as const, sourceId: 'listed-1' };
function listedVenue(overrides: Record<string, unknown> = {}) {
  return { id: 'listed-1', name: 'Corner Cafe', category: 'cafe', address: '12 West St', lat: 33.75, lng: -84.38,
    listedAt: new Date(), discoverable: true, onlineOnly: false, googlePlaceId: null, website: null,
    controlledAt: null, media: [], menuLocation: null, photoProvenance: 'borrowed', imageUrl: 'https://photo.example/borrowed',
    bookingProvider: 'resy', bookingUrl: 'https://resy.com/cities/atl/corner', bookingCheckedAt: new Date(), bookingExpiresAt: null,
    ...overrides };
}

test('listed catalog is authenticated, filters before limiting and returns only guest fields in rank order', async (t) => {
  const ids = ['listed-1', 'online', 'hidden', 'unlisted'].map(id => ({ id }));
  const search = '50% main_st';
  let queries = 0;
  const queryRaw = db.$queryRaw;
  t.after(() => { db.$queryRaw = queryRaw; });
  (db as any).$queryRaw = async (q: Prisma.Sql) => {
    queries++;
    assert.ok(!q.text.includes(search) && q.values.includes(search), 'literal text is a bound parameter');
    assert.match(q.text, /listed_at IS NOT NULL AND discoverable/);
    assert.match(q.text, /NOT online_only AND strpos\(lower\(address\)/);
    assert.match(q.text, /ORDER BY .*CASE WHEN NOT online_only THEN[\s\S]+DESC NULLS LAST,[\s\S]+LIMIT 50/);
    assert.ok(q.values.includes('cafe') && !q.values.includes('restaurant'));
    return ids;
  };
  const raw = [listedVenue({ id: 'hidden', discoverable: false }), listedVenue({ id: 'unlisted', listedAt: null }),
    listedVenue({ id: 'online', onlineOnly: true, bookingCheckedAt: new Date(0) }),
    listedVenue({ imageUrl: 'https://photo.example/owned', photoProvenance: 'bytspot_owned' })];
  (db.venue as any).findMany = async ({ where }: any) => {
    assert.deepEqual(where, { discoverable: true, listedAt: { not: null }, id: { in: ids.map(r => r.id) } });
    return raw;
  };
  await assert.rejects(createCaller({ user: null, clientRateLimitKey: 'anon' }).plans.listedStops({}), { code: 'UNAUTHORIZED' });
  for (const input of [{ latitude: 0 }, { longitude: 0 }, { latitude: 91, longitude: 0 }]) {
    await assert.rejects(caller().plans.listedStops(input), { code: 'BAD_REQUEST' });
  }
  const { offerings } = await caller().plans.listedStops({ category: 'coffee', latitude: 33, longitude: -84, query: search });
  assert.equal(queries, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(offerings)), [
    { id: 'listedPlace:listed-1', sourceKind: 'listedPlace', sourceId: 'listed-1', category: 'coffee', title: 'Corner Cafe',
      subtitle: '12 West St', capability: 'details', bookingProviderLabel: 'Resy', coverURL: 'https://photo.example/owned', latitude: 33.75, longitude: -84.38 },
    { id: 'listedPlace:online', sourceKind: 'listedPlace', sourceId: 'online', category: 'coffee', title: 'Corner Cafe', capability: 'details' },
  ]);
  for (const [rawCategory, need] of [['restaurant', 'dining'], ['catering', 'dining'], ['tea_house', 'coffee'], ['lodging', 'stay'],
    ['retreat', 'stay'], ['parking', 'parking'], ['stall', 'parking'], ['club', 'nightlife'], ['wine_bar', 'nightlife']]) {
    assert.equal(listedStopNeed(rawCategory), need);
    assert.ok(listedStopCategoryTerms(need).includes(rawCategory));
  }
});

test('listing selection revalidates visibility inside the batch and writes only a details reference in requested order', async () => {
  const store = selectionStore();
  const input = { ...selectedCreate, bookableSelections: [coffeeSelection, listedSelection, partySelection] };
  for (const denied of [{ listedAt: null }, { discoverable: false }]) {
    (db.venue as any).findMany = async () => [listedVenue(denied)];
    await assert.rejects(caller().plans.createWithBookables(input), { code: 'NOT_FOUND' });
    assert.equal(store.state.plan, null);
    assert.deepEqual(store.state.snapshots, []);
  }
  (db.venue as any).findMany = async ({ where }: any) => {
    assert.deepEqual(where, { discoverable: true, listedAt: { not: null }, id: { in: ['listed-1'] } });
    return [listedVenue()];
  };
  await caller().plans.createWithBookables(input);
  const state = structuredClone(store.state);
  assert.deepEqual(state.plan!.items.map(i => [i.selectionKey, i.position]), [['coffeeSpot:spot-1', 0], ['listedPlace:listed-1', 1], ['party:party-1', 2]]);
  const item = state.plan!.items[1];
  assert.deepEqual([item.title, item.needKind, item.capability, item.status, item.venueId, item.placeId, item.coffeeReservationId, item.partyId, item.offerId ?? null],
    ['Corner Cafe', 'coffee', 'details', 'available', 'listed-1', null, null, null, null]);
  assert.equal(itemIsBooked(item), false);
  assert.deepEqual(state.snapshots[1].fulfillment, { venueId: 'listed-1' });
  await caller().plans.createWithBookables(input);
  assert.deepEqual(await caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [listedSelection] }), { ids: [item.id] });
  assert.deepEqual(store.state, state);
  await assert.rejects(guest().plans.addBookables({ planId: 'plan-1', bookableSelections: [listedSelection] }), { code: 'NOT_FOUND' });
  (db.venue as any).findMany = async () => [];
  await assert.rejects(caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [coffeeSelection, listedSelection] }), { code: 'NOT_FOUND' });
  assert.deepEqual(store.state, state);
});

test('listed picker adopts a legacy place attach without adopting a room at the same venue or changing its guest report', async () => {
  const at = new Date();
  const store = selectionStore(planFixture({ items: [
    { id: 'room', partyId: 'party', venueId: 'listed-1', position: 0 },
    { id: 'old', venueId: null, selectionKey: null, placeId: 'ChIJ_cafe', capability: 'details', status: 'available', position: 1, guestBookedFor: at, arrivesAt: at },
  ] }));
  (db.venue as any).findMany = async () => [listedVenue({ googlePlaceId: 'places/ChIJ_cafe' })];
  const add = () => caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [listedSelection] });
  assert.deepEqual(await add(), { ids: ['old'] });
  const old = store.state.plan!.items[1];
  assert.deepEqual([old.id, old.venueId, old.title, old.placeId, old.selectionKey, old.position, old.guestBookedFor, old.arrivesAt],
    ['old', 'listed-1', 'Corner Cafe', 'ChIJ_cafe', 'listedPlace:listed-1', 1, at, at]);
  const restore = usePlaceLocationResolverForTest(async () => null);
  try {
    assert.equal((await caller().plans.attach({ planId: 'plan-1', needKind: 'dining', title: 'Old client', placeId: 'ChIJ_cafe' })).id, 'old');
  } finally { restore(); }
  assert.equal(store.state.plan!.items.length, 2);
  store.state.plan!.items[1].status = 'cancelled';
  assert.deepEqual(await add(), { ids: ['old'] });
  assert.equal(store.state.plan!.items[1].status, 'cancelled');
  assert.equal(store.state.snapshots.length, 1);
});

test('browsing listed stops near a Plan reaches only walk-in places within its radius; typing searches everywhere', async (t) => {
  const queryRaw = db.$queryRaw;
  t.after(() => { db.$queryRaw = queryRaw; });
  const seen: Prisma.Sql[] = [];
  (db as any).$queryRaw = async (q: Prisma.Sql) => { seen.push(q); return []; };
  const earthMiles = 6_371_000 / 1609.344;
  assert.deepEqual(await caller().plans.listedStops({ category: 'dining', latitude: 39.96, longitude: -83 }),
    { offerings: [], scope: 'nearby', radiusMiles: 25 });
  assert.match(seen[0].text, /AND NOT online_only AND sin\(radians\(lat\)\)[\s\S]+>= \$\d+::float8 ORDER BY CASE WHEN NOT online_only/);
  assert.ok(seen[0].values.includes(Math.cos(25 / earthMiles)));
  assert.equal((await caller().plans.listedStops({ category: 'stay', latitude: 39.96, longitude: -83 })).radiusMiles, 50);
  assert.ok(seen[1].values.includes(Math.cos(50 / earthMiles)), 'a stay is worth a longer drive');
  assert.deepEqual(await caller().plans.listedStops({ query: 'Corner', latitude: 39.96, longitude: -83 }),
    { offerings: [], scope: 'search', radiusMiles: null });
  assert.doesNotMatch(seen[2].text, />= \$\d+::float8/, 'a typed name is never cut off by distance');
  assert.match(seen[2].text, /ORDER BY CASE WHEN NOT online_only/);
  assert.deepEqual(await caller().plans.listedStops({}), { offerings: [], scope: 'all', radiusMiles: null });
  assert.doesNotMatch(seen[3].text, /radians/);
});

test('Google places fill in near the Plan or for a typed name, once, and only for apps that ask', async (t) => {
  const queryRaw = db.$queryRaw;
  t.after(() => { db.$queryRaw = queryRaw; });
  (db as any).$queryRaw = async () => [];
  const place = (placeId: string, overrides: Record<string, unknown> = {}) => ({ placeId, name: `Place ${placeId}`,
    address: '1 High St, Columbus, OH', lat: 39.96, lng: -83, rating: 4.4, ratingCount: 10, priceLevel: null, types: ['restaurant'],
    primaryType: 'italian_restaurant', photoUrls: [], photoAttributions: [], isOpen: null, websiteUri: null, booking: null, ...overrides });
  const nearby: unknown[] = [];
  const texts: unknown[][] = [];
  t.after(usePlanStopPlaceSearchForTest({
    nearby: (async (input: unknown) => {
      nearby.push(input);
      return { source: 'google', places: [place('ChIJ_new'), place('ChIJ_listed'), place('ChIJ_new'), place('bad id'),
        place('ChIJ_zero', { lat: 0, lng: 0 }), place('ChIJ_bar', { primaryType: 'bar', types: ['bar'] })] };
    }) as any,
    text: (async (...args: unknown[]) => {
      texts.push(args);
      return { source: 'google-stale', places: [place('ChIJ_typed', { photoUrls: ['https://api.example/places/photo?name=places/abc/photos/xyz'], photoAttributions: ['Alex'], booking: { provider: 'opentable', label: 'OpenTable', url: 'https://www.opentable.com/r/x' } })] };
    }) as any,
  }));
  (db.venue as any).findMany = async ({ where }: any) => {
    assert.deepEqual([where.listedAt, where.discoverable], [{ not: null }, true]);
    return where.googlePlaceId.in.includes('ChIJ_listed') ? [{ googlePlaceId: 'ChIJ_listed' }] : [];
  };
  const columbus = { latitude: 39.96, longitude: -83 };
  type Stops = { scope: string; places?: { sourceId: string; bookingProviderLabel?: string; coverURL?: string; photoAttribution?: string }[]; placesSource?: string };
  assert.deepEqual(await caller().plans.listedStops({ category: 'dining', ...columbus }), { offerings: [], scope: 'nearby', radiusMiles: 25 });
  assert.equal(nearby.length, 0, 'an app that does not ask never spends a Google call');
  const near = await caller().plans.listedStops({ category: 'dining', ...columbus, includePlaces: true }) as Stops;
  assert.deepEqual(nearby, [{ lat: 39.96, lng: -83, radius: 40234, includedTypes: ['restaurant'], maxResults: 20 }]);
  assert.equal(near.placesSource, 'google');
  assert.deepEqual(JSON.parse(JSON.stringify(near.places)), [{ id: 'googlePlace:ChIJ_new', sourceKind: 'googlePlace', sourceId: 'ChIJ_new',
    category: 'dining', title: 'Place ChIJ_new', subtitle: '1 High St, Columbus, OH', capability: 'details', latitude: 39.96, longitude: -83 }],
    'listed, repeated, malformed, pointless and off-category places are dropped');
  const all = await caller().plans.listedStops({ category: 'all', ...columbus, includePlaces: true }) as Stops;
  assert.deepEqual(all.places?.map(p => p.sourceId), ['ChIJ_new', 'ChIJ_bar']);
  assert.deepEqual((nearby[1] as { includedTypes: string[] }).includedTypes, ['bar', 'cafe', 'night_club', 'restaurant', 'tourist_attraction']);
  const typed = await caller().plans.listedStops({ query: 'Lucian', ...columbus, includePlaces: true }) as Stops;
  assert.deepEqual(texts[0], ['Lucian', 20, { lat: 39.96, lng: -83 }]);
  assert.match(typed.places?.[0].coverURL ?? '', /places\/photo\?.*&w=200&exp=.*&sig=/);
  assert.equal(typed.places?.[0].photoAttribution, 'Alex');
  assert.deepEqual([typed.scope, typed.placesSource, typed.places?.[0].bookingProviderLabel], ['search', 'google-stale', 'OpenTable']);
  await caller().plans.listedStops({ query: 'Lucian', includePlaces: true });
  assert.equal(texts[1][2], 'none', 'with no Plan location a typed city wins on its own');
  assert.deepEqual(await caller().plans.listedStops({ query: 'L', includePlaces: true }),
    { offerings: [], scope: 'search', radiusMiles: null, places: [], placesSource: 'skipped' });
  assert.deepEqual(await caller().plans.listedStops({ includePlaces: true }), { offerings: [], scope: 'all', radiusMiles: null, places: [], placesSource: 'skipped' });
  assert.equal(texts.length, 2);
});

test('a Google place becomes a details stop in the same atomic create, resolved before the write', async () => {
  const store = selectionStore();
  const asked: string[] = [];
  const restore = usePlaceLocationResolverForTest(async (placeId) => {
    asked.push(placeId);
    return placeId === 'ChIJ_gone' ? null : { name: 'Lucian Books', address: '1 High St, Columbus, OH', lat: 39.96, lng: -83, primaryType: 'italian_restaurant' };
  });
  const googleSelection = { sourceKind: 'googlePlace' as const, sourceId: 'ChIJ_new' };
  try {
    (db.venue as any).findMany = async ({ where }: any) => where.googlePlaceId ? [{ id: 'venue-9', googlePlaceId: 'ChIJ_new' }] : [listedVenue()];
    await assert.rejects(caller().plans.createWithBookables({ ...selectedCreate, bookableSelections: [{ sourceKind: 'googlePlace', sourceId: 'ChIJ_gone' }] }), { code: 'NOT_FOUND' });
    assert.equal(store.state.plan, null);
    for (const sourceId of ['places/ChIJ_new', 'ChIJ new', 'x'.repeat(256)]) {
      await assert.rejects(caller().plans.createWithBookables({ ...selectedCreate, bookableSelections: [{ sourceKind: 'googlePlace', sourceId }] }), { code: 'BAD_REQUEST' });
    }
    const input = { ...selectedCreate, bookableSelections: [listedSelection, googleSelection] };
    await caller().plans.createWithBookables(input);
    const item = store.state.plan!.items[1];
    assert.deepEqual([item.selectionKey, item.title, item.needKind, item.capability, item.status, item.placeId, item.placeName, item.placeAddress,
      item.placeLat, item.placeLng, item.venueId, item.position, item.partyId, item.coffeeSpotId],
    ['googlePlace:ChIJ_new', 'Lucian Books', 'dining', 'details', 'available', 'ChIJ_new', 'Lucian Books', '1 High St, Columbus, OH',
      39.96, -83, 'venue-9', 1, null, null]);
    assert.ok(item.placeResolvedAt instanceof Date);
    assert.equal(itemIsBooked(item), false);
    assert.deepEqual([store.state.snapshots[1].sourceKind, store.state.snapshots[1].capability, store.state.snapshots[1].fulfillment],
      ['google_place', 'details', { placeId: 'ChIJ_new' }]);
    const asks = asked.length;
    assert.deepEqual(await caller().plans.createWithBookables(input), { id: 'plan-1' }, 'a lost reply finds its Plan without Google');
    assert.equal(asked.length, asks);
    await assert.rejects(caller().plans.createWithBookables({ ...input, bookableSelections: [googleSelection] }), { code: 'CONFLICT' });
    assert.equal(store.state.plan!.items.length, 2);
  } finally { restore(); }
});

test('adding a Google place reuses that place on the Plan and never mistakes another reference for it', async () => {
  const store = selectionStore(planFixture({ items: [
    { id: 'note', venueId: null, placeId: null, selectionKey: null, title: 'Grandma', capability: 'details', status: 'available', position: 0 },
    { id: 'discover', venueId: null, placeId: 'ChIJ_new', selectionKey: null, title: 'Lucian', capability: 'details', status: 'available', position: 1 },
    { id: 'listing', venueId: 'listed-1', placeId: 'ChIJ_listed', selectionKey: 'listedPlace:listed-1', capability: 'details', status: 'available', position: 2 },
  ] }));
  const restore = usePlaceLocationResolverForTest(async (placeId) => ({ name: `Google ${placeId}`, address: 'Columbus, OH', lat: 39.96, lng: -83, primaryType: 'cafe' }));
  const add = (sourceId: string) => caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [{ sourceKind: 'googlePlace', sourceId }] });
  try {
    assert.deepEqual(await add('ChIJ_new'), { ids: ['discover'] });
    assert.equal(store.state.plan!.items[1].selectionKey, 'googlePlace:ChIJ_new');
    assert.deepEqual(await add('ChIJ_listed'), { ids: ['listing'] });
    assert.equal(store.state.plan!.items[2].selectionKey, 'listedPlace:listed-1', 'a listing keeps its listed identity');
    assert.deepEqual(await add('ChIJ_other'), { ids: ['item-4'] });
    const added = store.state.plan!.items[3];
    assert.deepEqual([added.selectionKey, added.needKind, added.venueId, added.position], ['googlePlace:ChIJ_other', 'coffee', null, 3]);
    assert.deepEqual([store.state.plan!.items[0].selectionKey, store.state.plan!.items[0].title], [null, 'Grandma'], 'an unrelated reference is never adopted');
    await assert.rejects(guest().plans.addBookables({ planId: 'plan-1', bookableSelections: [{ sourceKind: 'googlePlace', sourceId: 'ChIJ_x' }] }), { code: 'NOT_FOUND' });
  } finally { restore(); }
});

test('manual and Google listed stops use current guest links, safe contact fallbacks and walk-in destinations only', async () => {
  // A cached Google link must not override the current venue row after an admin pulls it.
  const restoreLinks = useTableBookingLinksForTest([{ placeId: 'ChIJ_cafe', provider: 'resy', url: 'https://resy.com/old' }]);
  const googleCalls: string[] = [];
  const restoreGoogle = useStopDetailResolversForTest({
    cardFacts: async placeId => { googleCalls.push(placeId); return { placeId, photoUrl: null, rating: 4.5, price: null }; },
    contact: async placeId => { googleCalls.push(placeId); return { website: null, phone: '+14045550111' }; },
  });
  const restoreHours = usePlaceHoursResolverForTest(async placeId => { googleCalls.push(placeId); return null; });
  let written: any;
  planItem.update = async ({ data }: any) => { written = data; return data; };
  const read = async (overrides: Record<string, unknown>) => {
    const venue = listedVenue(overrides);
    const item = { id: 'stop', selectionKey: 'listedPlace:listed-1', venueId: 'listed-1', venue, placeId: venue.googlePlaceId,
      capability: 'details', title: venue.name, needKind: 'coffee', status: 'available',
      // Even a legacy saved point must not escape if the venue is hidden or online.
      placeName: 'Former address', placeLat: 11, placeLng: 22, placeResolvedAt: new Date() };
    plan.findUnique = async () => planFixture({ latitude: null, longitude: null, items: [item] });
    const planId = 'plan-1';
    const [planResult, details] = await Promise.all([guest().plans.get({ planId }), guest().plans.stopDetails({ planId, includeManualListings: true })]);
    return { item: planResult.items[0], detail: details.stops[0] };
  };
  const report = () => caller().plans.reportTableBooking({ planId: 'plan-1', itemId: 'stop', booked: true });
  try {
    const manual = await read({});
    assert.deepEqual(manual.item.destination, { name: 'Corner Cafe', address: '12 West St', lat: 33.75, lng: -84.38 });
    assert.equal(manual.item.tableBooking?.label, 'Resy');
    assert.equal(manual.item.booked, false);
    assert.equal(manual.detail.placeId, null);
    assert.equal(manual.detail.booking?.kind, 'provider');
    assert.equal(manual.detail.booking?.url, 'https://resy.com/cities/atl/corner?seats=4');
    await report();
    assert.ok(written.guestBookedAt instanceof Date);
    assert.deepEqual(Object.keys(written).sort(), ['arrivesAt', 'guestBookedAt', 'guestBookedFor']);
    const online = await read({ onlineOnly: true, website: 'https://corner.example', bookingUrl: null });
    assert.equal(online.item.destination, null);
    assert.deepEqual(online.detail.booking, { kind: 'website', label: 'Visit website', url: 'https://corner.example/' });
    await assert.rejects(report(), { code: 'BAD_REQUEST' });
    for (const denied of [{ bookingCheckedAt: new Date(0) }, { bookingExpiresAt: new Date(0) },
      { bookingProvider: 'blade', bookingUrl: 'https://www.blade.com/flights' }, { bookingUrl: 'https://foreign.example' }]) {
      const stale = await read({ website: denied.bookingUrl ?? 'https://resy.com/cities/atl/corner', ...denied });
      assert.equal(stale.item.tableBooking, null);
      assert.equal(stale.detail.booking, null, 'a withdrawn or invalid handoff cannot return as a website');
      await assert.rejects(report(), { code: 'BAD_REQUEST' });
    }
    const location = { state: 'ACTIVE', phone: '+1 (404) 555-0123', website: null, seller: { state: 'ACTIVE', videoHostingAt: null }, media: [] };
    const phone = await read({ controlledAt: new Date(), menuLocation: location, bookingUrl: null, website: 'javascript:void(0)' });
    assert.deepEqual(phone.detail.booking, { kind: 'phone', label: 'Call', url: 'tel:+14045550123' });
    assert.equal((await read({ menuLocation: location, bookingUrl: null })).detail.booking, null, 'no vendor phone for an uncontrolled listing');
    const unsafe = await read({ website: 'https://127.0.0.1/private', bookingUrl: null,
      imageUrl: 'https://localhost/cover', photoProvenance: 'bytspot_owned' });
    assert.equal(unsafe.detail.booking, null);
    assert.equal(unsafe.detail.photoUrl, null);
    const media = [{ id: 'team-cover', kind: 'cover', position: 0 }];
    assert.equal((await read({ media })).detail.photoUrl, null, 'team media stays hidden until the venue is controlled');
    assert.match((await read({ media, controlledAt: new Date() })).detail.photoUrl!, /\/media\/venue\/team-cover$/);
    assert.deepEqual(googleCalls, [], 'a manual stop must never issue Google lookups');
    const backed = await read({ googlePlaceId: 'ChIJ_cafe', bookingUrl: null });
    assert.equal(backed.item.tableBooking, null);
    assert.equal(backed.detail.placeId, 'ChIJ_cafe');
    assert.equal(backed.detail.rating, 4.5);
    assert.equal(backed.detail.booking?.url, 'tel:+14045550111');
    for (const denied of [{ discoverable: false }, { listedAt: null }]) {
      const hidden = await read({ googlePlaceId: 'ChIJ_cafe', ...denied });
      assert.equal(hidden.item.destination, null);
      assert.equal(hidden.item.placeId, null);
      assert.equal(hidden.item.tableBooking, null);
      assert.equal(hidden.detail, undefined);
      await assert.rejects(report(), { code: 'BAD_REQUEST' });
    }
  } finally { restoreLinks(); restoreGoogle(); restoreHours(); }
});

test('bookables returns stable raw identities and capabilities, not projected or reserved inventory', async () => {
  const store = selectionStore();
  assert.deepEqual(await caller().plans.bookables({ category: 'coffee' }), { offerings: [{
    id: 'coffeeSpot:spot-1', sourceKind: 'coffeeSpot', sourceId: 'spot-1', category: 'coffee',
    title: 'Coffee', subtitle: 'Midtown', capability: 'request',
  }] });
  assert.equal((await caller().plans.bookables({ category: 'dining' })).offerings[0].capability, 'book');
  assert.deepEqual(await caller().plans.bookables({ category: 'nightlife' }), { offerings: [] });
  for (const category of ['unknown', 'stay', 'stall', 'wellness', 'fitness', 'automotive', 'green', 'shopping']) {
    assert.deepEqual(await caller().plans.bookables({ category }), { offerings: [] });
  }
  assert.equal(store.attempts, 0);
  assert.deepEqual(store.state.snapshots, []);
});

test('host taxonomy maps actual room types; sports/music/social are events, not nightlife', async () => {
  for (const [hostType, category] of Object.entries({ club: 'nightlife', brunch: 'dining', yoga: 'wellness', fitness: 'fitness', cruise: 'automotive', hike: 'green', market: 'shopping', 'watch-party': 'events', listening: 'events', meetup: 'events' })) {
    assert.equal(categoryForParty({ hostType }), category);
  }
  assert.equal(categoryForParty({ hostCategory: 'food-drink' }), 'dining');
  assert.equal(categoryForParty({ hostCategory: 'nightlife' }), 'nightlife');
  assert.equal(categoryForParty({ hostCategory: 'cars' }), 'automotive');
  assert.equal(categoryForParty({ hostType: 'yoga', hostCategory: 'outdoor' }), 'wellness');
  assert.equal(categoryForParty({ hostCategory: 'music' }), 'events');
  assert.equal(categoryForParty(null), 'events');
  assert.equal(categoryForParty({ hostType: 'toString' }), 'events');
  selectionStore();
  party.findMany = async () => [publicParty({ startsAt: new Date('2099-01-01T10:00:00Z'), endsAt: new Date('2099-01-01T12:00:00Z') })];
  const events = (await caller().plans.bookables({ category: 'events' })).offerings;
  assert.equal(events.length, 1, 'daytime public rooms belong in Events');
  assert.equal(events[0].category, 'dining');
});

test('bookables exposes only recognized HOST category/type pairs without changing identity or capability', async () => {
  const store = selectionStore();
  const samples = [
    ['meetup', 'social', 'events'], ['workshop', 'culture', 'events'],
    ['dinner', 'food-drink', 'dining'], ['after-hours', 'nightlife', 'nightlife'],
    ['pop-up-table', 'food-drink', 'dining'], ['hike', 'outdoor', 'green'],
  ];
  // Fixed hours, because reading the time back out of the result would have
  // asserted only that a field equals itself.
  const startsAt = new Date('2099-03-04T20:00:00Z');
  const endsAt = new Date('2099-03-04T23:00:00Z');
  for (const [hostType, hostCategory, category] of samples) {
    party.findMany = async () => [publicParty({ startsAt, endsAt, templateConfig: {
      hostType, hostCategory, hostFormat: 'room', internalNote: 'Not discovery metadata',
    } })];
    const result = await caller().plans.bookables({ category: 'events' });
    assert.deepEqual(result, { offerings: [{
      id: 'party:party-1', sourceKind: 'party', sourceId: 'party-1', category,
      title: 'Brunch', hostCategory, hostType, capability: 'book',
      startsAt: '2099-03-04T20:00:00.000Z', endsAt: '2099-03-04T23:00:00.000Z',
      capacity: 20, spacesRemaining: 20, requiredMembershipTier: 'green',
      venueName: 'Ponce City Market', latitude: 33.7726, longitude: -84.3654,
      sessionsFrom: null, coverURL: null,
    }] });
  }
  assert.equal(store.attempts, 0, 'classification never writes a Plan or admission');
  assert.deepEqual(store.state.snapshots, []);
});

test('reopening a Plan uses the selected still, never a video or hidden cover', async () => {
  const media = [{ id: 'motion', kind: 'motion' }, { id: 'full', kind: 'cover' }, { id: 'thumb', kind: 'thumbnail' }];
  plan.findUnique = async () => planFixture({ items: [null, new Date()].map((moderationHiddenAt, i) => ({
    id: String(i), title: 'Music', needKind: 'nightlife', status: 'available', partyId: 'party-' + i,
    party: { status: 'published', moderationHiddenAt, media },
  })) });
  const result = await caller().plans.get({ planId: 'plan-1' });
  assert.match(result.items[0].thumbnailURL ?? '', /parties\/thumb$/);
  assert.equal(result.items[1].thumbnailURL, undefined);
});

test('a catalog party carries its cover, so its Discover card shows the same photo as its details', async () => {
  selectionStore();
  party.findMany = async () => [publicParty(), publicParty({ id: 'party-bare', title: 'No cover' })];
  let asked: any;
  (db.partyMedia as any).findMany = async (args: any) => { asked = args; return [{ id: 'media-cover-1', partyId: 'party-1', kind: 'cover' }]; };
  const { offerings } = await caller().plans.bookables({ category: 'events' });
  assert.deepEqual(asked.where.kind.in, ['cover', 'thumbnail', 'motion'], 'never album or recap photos');
  const covered = offerings.find((o) => o.sourceId === 'party-1') as PartyOffering;
  const bare = offerings.find((o) => o.sourceId === 'party-bare') as PartyOffering;
  assert.match(covered.coverURL ?? '', /\/media\/parties\/media-cover-1$/);
  assert.equal(bare.coverURL, null);
});

test('bookables never leaks a withheld address, and counts seats from granted admissions', async () => {
  selectionStore();

  // A public room places itself, falling back to the venue it arrives at.
  party.findMany = async () => [publicParty({ lat: null, lng: null, arrivalVenue: { lat: 33.79, lng: -84.38 } })];
  partyGuest.groupBy = async () => [{ partyId: 'party-1', _count: { _all: 8 } }];
  const placed = partyOffering((await caller().plans.bookables({ category: 'events' })).offerings);
  assert.equal(placed.latitude, 33.79);
  assert.equal(placed.longitude, -84.38);
  assert.equal(placed.venueName, 'Ponce City Market');
  assert.equal(placed.spacesRemaining, 12, 'seats are capacity minus granted admissions');

  // A room that withholds its address until admission never browses at all,
  // so no coordinate or venue name can escape through this card.
  party.findMany = async () => [publicParty({ locationDisclosure: 'on-approval' })];
  assert.deepEqual((await caller().plans.bookables({ category: 'events' })).offerings, []);

  // Neither the party nor its arrival venue placed: state nothing rather
  // than inventing a coordinate.
  party.findMany = async () => [publicParty({ lat: null, lng: null, arrivalVenue: null })];
  const unplaced = partyOffering((await caller().plans.bookables({ category: 'events' })).offerings);
  assert.equal(unplaced.latitude, null);
  assert.equal(unplaced.longitude, null);

  // A full room still browses and says it is full.
  party.findMany = async () => [publicParty()];
  partyGuest.groupBy = async () => [{ partyId: 'party-1', _count: { _all: 40 } }];
  assert.equal(partyOffering((await caller().plans.bookables({ category: 'events' })).offerings).spacesRemaining, 0);
  partyGuest.groupBy = async () => [];
});

test('bookables omits legacy, malformed, and mismatched HOST metadata rather than guessing it', async () => {
  selectionStore();
  for (const templateConfig of [null, [], 'meetup', 1, {},
    { hostCategory: 'social' }, { hostType: 'meetup' },
    { hostType: 'workshop', hostCategory: 'social' },
    { hostType: 'unknown', hostCategory: 'culture' },
    { hostType: 'toString', hostCategory: 'culture' },
    { hostType: '__proto__', hostCategory: 'culture' },
    { hostType: ['meetup'], hostCategory: 'social' },
    { hostType: 'meetup', hostCategory: ['social'] },
    { hostType: ' Meetup ', hostCategory: 'social' },
  ]) {
    party.findMany = async () => [publicParty({ templateConfig })];
    const result = await caller().plans.bookables({ category: 'events' });
    assert.equal(result.offerings.length, 1, 'tags do not change existing eligibility');
    assert.equal(Object.hasOwn(result.offerings[0], 'hostCategory'), false);
    assert.equal(Object.hasOwn(result.offerings[0], 'hostType'), false);
    assert.equal(result.offerings[0].sourceId, 'party-1');
    assert.equal(result.offerings[0].capability, 'book');
  }
});

test('createWithBookables persists both canonical snapshots and no reservation, RSVP or booking', async () => {
  const store = selectionStore();
  assert.deepEqual(await caller().plans.createWithBookables(selectedCreate), { id: 'plan-1' });
  assert.equal(store.state.snapshots.length, 2);
  const items = store.state.plan!.items;
  assert.deepEqual(items.map((i) => [i.selectionKey, i.needKind, i.capability, i.status]), [
    ['coffeeSpot:spot-1', 'coffee', 'request', 'available'], ['party:party-1', 'dining', 'book', 'available'],
  ]);
  for (const item of items) {
    assert.equal(item.coffeeReservationId, null);
    assert.match(item.bookableId, /^BYT-/);
    assert.ok(store.state.snapshots.some((s) => s.id === item.bookableId));
  }
  assert.deepEqual(store.state.snapshots[0].fulfillment, { coffeeSpotId: 'spot-1' });
  assert.equal(store.state.snapshots[0].capacity, 0);
  assert.deepEqual(store.state.snapshots[1].fulfillment, { partyId: 'party-1', accessMode: 'free-rsvp' });
  assert.deepEqual(await caller().plans.primePath({ planId: 'plan-1' }).then((r) => r.needs.find((n) => n.needKind === 'coffee')?.prime), null);
});

test('adding a party stamps the arrival venue and start; coffee stamps neither', async () => {
  const store = selectionStore();
  const startsAt = new Date('2099-12-04T23:00:00Z');
  party.findMany = async () => [publicParty({ startsAt, endsAt: new Date('2099-12-05T02:00:00Z'), arrivalVenueId: 'venue-pcm' })];
  await caller().plans.createWithBookables(selectedCreate);
  const coffee = store.state.plan!.items.find((item) => item.selectionKey === 'coffeeSpot:spot-1');
  const room = store.state.plan!.items.find((item) => item.selectionKey === 'party:party-1');
  assert.equal(coffee.venueId, null);
  assert.equal(coffee.arrivesAt, null);
  assert.equal(room.venueId, 'venue-pcm');
  assert.equal(room.arrivesAt.toISOString(), startsAt.toISOString());
});

test('empty selections create a valid plan and add nothing; normalized duplicate input is rejected', async () => {
  const store = selectionStore();
  await caller().plans.createWithBookables({ ...selectedCreate, bookableSelections: [] });
  assert.deepEqual(store.state.plan!.items, []);
  assert.deepEqual(store.state.snapshots, []);
  assert.deepEqual(await caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [] }), { ids: [] });
  await assert.rejects(() => caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [coffeeSelection, { ...coffeeSelection, sourceId: ' spot-1 ' }] }), { code: 'BAD_REQUEST' });
  await assert.rejects(() => caller().plans.createWithBookables({ ...selectedCreate, bookableSelections: [partySelection, partySelection] }), { code: 'BAD_REQUEST' });
});

test('create retries compare canonical persisted intent and never discard changed selections or legacy keys', async () => {
  const store = selectionStore();
  await caller().plans.createWithBookables({ ...selectedCreate, title: ' A day out ', needs: ['coffee', 'dining', 'coffee'] });
  const snapshot = structuredClone(store.state);
  assert.deepEqual(await caller().plans.createWithBookables({ ...selectedCreate, needs: ['dining', 'coffee'], bookableSelections: [partySelection, coffeeSelection] }), { id: 'plan-1' });
  assert.deepEqual(store.state, snapshot);
  for (const change of [{ title: 'Different' }, { partySize: 2 }, { areaLabel: '' }, { bookableSelections: [] }]) {
    await assert.rejects(() => caller().plans.createWithBookables({ ...selectedCreate, needs: ['coffee', 'dining'], ...change }), { code: 'CONFLICT' });
  }
  (store.state.plan as any).bookableCreationHash = null;
  await assert.rejects(() => caller().plans.createWithBookables(selectedCreate), { code: 'CONFLICT' });
});

test('delete retries serialize and matching createWithBookables retries cannot resurrect a tombstone', async () => {
  const store = selectionStore();
  await caller().plans.createWithBookables(selectedCreate);
  const history = structuredClone(store.state);
  const deleted = await Promise.all([caller().plans.delete({ planId: 'plan-1' }), caller().plans.delete({ planId: 'plan-1' })]);
  assert.deepEqual(deleted, [{ deleted: true }, { deleted: true }]);
  assert.ok(store.state.plan!.deletedAt instanceof Date);
  assert.deepEqual(store.state.plan!.items, history.plan!.items);
  assert.deepEqual(store.state.snapshots, history.snapshots);
  const tombstone = structuredClone(store.state);
  await assert.rejects(() => caller().plans.createWithBookables(selectedCreate), { code: 'CONFLICT' });
  assert.deepEqual(store.state, tombstone);
  assert.deepEqual(await caller().plans.list(), { plans: [] });
});

test('writes revalidate every private, closed, stale and membership-restricted room and inactive spot', async () => {
  const store = selectionStore();
  const blocked = [{ status: 'draft' }, { admissionPaused: true }, { closedAt: new Date() },
    { accessMode: 'private-approval' }, { accessMode: 'invite-only' }, { templateId: 'private-party' },
    { locationDisclosure: 'after-approval' }, { audienceCircleIds: ['private-circle'] },
    { requiredMembershipTier: 'black' }, { endsAt: new Date(0) },
    { endsAt: null, startsAt: new Date(Date.now() - 7 * 3_600_000) }, { shareLinkExpiresAt: new Date(0) }];
  for (const facts of blocked) {
    resetLocalRateLimitForTests();
    party.findMany = async () => [publicParty(facts)];
    assert.deepEqual(await caller().plans.bookables({ category: 'events' }), { offerings: [] });
    await assert.rejects(() => caller().plans.createWithBookables(selectedCreate), { code: 'NOT_FOUND' });
    assert.equal(store.state.plan, null);
    assert.deepEqual(store.state.snapshots, []);
  }
  party.findMany = async () => [publicParty()];
  coffeeSpot.findMany = async () => [{ id: 'spot-1', name: 'Inactive', active: false }];
  assert.deepEqual(await caller().plans.bookables({ category: 'coffee' }), { offerings: [] });
  await assert.rejects(() => caller().plans.createWithBookables(selectedCreate), { code: 'NOT_FOUND' });
  assert.equal(store.state.plan, null);
});

test('create and add roll back the entire batch, including common snapshots, on invalid supply or failed item insert', async () => {
  const createStore = selectionStore();
  createStore.failItemAt = 2;
  await assert.rejects(() => caller().plans.createWithBookables(selectedCreate), /injected item failure/);
  assert.deepEqual(createStore.state, { plan: null, snapshots: [] });

  // Separate transaction doubles keep each rollback scenario independent and
  // avoid mutating a property narrowed to null by the assertion above.
  const store = selectionStore(planFixture());
  store.failItemAt = 2;
  const original = structuredClone(store.state);
  await assert.rejects(() => caller().plans.addBookables({ planId: 'plan-1', bookableSelections: selectedCreate.bookableSelections }), /injected item failure/);
  assert.deepEqual(store.state, original);
  store.failItemAt = 0;
  await assert.rejects(() => caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [coffeeSelection, { ...partySelection, sourceId: 'missing' }] }), { code: 'NOT_FOUND' });
  assert.deepEqual(store.state, original);
});

test('parallel create/add conflicts retry on a fresh transaction and produce exactly one item per identity', async () => {
  for (const code of ['P2034', 'P2002']) {
  const store = selectionStore();
  store.conflictCode = code;
  const creations = await Promise.all([caller().plans.createWithBookables(selectedCreate), caller().plans.createWithBookables(selectedCreate)]);
  assert.deepEqual(creations, [{ id: 'plan-1' }, { id: 'plan-1' }]);
  assert.equal(store.state.plan!.items.length, 2);
  assert.equal(store.state.snapshots.length, 2);
  assert.equal(store.attempts, 3);
  store.state.plan = planFixture();
  store.state.snapshots = [];
  store.attempts = 0;
  const results = await Promise.all([1, 2].map(() => caller().plans.addBookables({ planId: 'plan-1', bookableSelections: selectedCreate.bookableSelections })));
  assert.deepEqual(results, [{ ids: ['item-1', 'item-2'] }, { ids: ['item-1', 'item-2'] }]);
  assert.equal(store.state.plan!.items.length, 2);
  assert.equal(store.state.snapshots.length, 2);
  assert.equal(store.attempts, 3);
  }
});

test('adding to a Plan holding an item from an older deploy settles it rather than overtaking it', async () => {
  // A row written by an instance that predated the position column has no
  // stated position, and readers put it last. That is right in isolation but
  // it does not self-correct: the appended item would take a finite position,
  // finite sorts before null, and the older item would be overtaken for good.
  const store = selectionStore(planFixture({
    needs: ['coffee', 'nightlife'],
    items: [{
      id: 'from-old-deploy', position: null, createdAt: new Date('2026-09-01T00:00:00Z'),
      needKind: 'nightlife', title: 'Attached before the column existed',
      status: 'available', selectionKey: null, partyId: null, coffeeSpotId: null, coffeeReservation: null,
    }],
  }));

  await caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [coffeeSelection] });

  const items = store.state.plan!.items;
  const settled = items.find((item: any) => item.id === 'from-old-deploy');
  assert.equal(settled.position, 0, 'the older item keeps the slot readers were already giving it');
  const appended = items.find((item: any) => item.id !== 'from-old-deploy');
  assert.equal(appended.position, 1, 'the new item goes after it, not ahead of it');
});

test('add is creator-only, preserves cancelled selections, and never changes get/list DTOs on retry', async () => {
  const store = selectionStore(planFixture({ needs: ['coffee'] }));
  await assert.rejects(() => guest().plans.addBookables({ planId: 'plan-1', bookableSelections: [coffeeSelection] }), { code: 'NOT_FOUND' });
  await caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [coffeeSelection] });
  const before = await caller().plans.get({ planId: 'plan-1' });
  assert.equal(before.items[0].coffeeSpotId, 'spot-1');
  assert.equal(before.items[0].booked, false);
  assert.equal(itemIsBooked({ needKind: 'coffee', coffeeSpotId: 'spot-1', status: 'booked', capability: 'request' }), false);
  assert.deepEqual(before.openNeeds, ['coffee']);
  await caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [coffeeSelection] });
  assert.deepEqual(await caller().plans.get({ planId: 'plan-1' }), before);
  assert.deepEqual((await caller().plans.list()).plans[0], before);
  store.state.plan!.items[0].status = 'cancelled';
  assert.deepEqual(await caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [coffeeSelection] }), { ids: ['item-1'] });
  assert.equal(store.state.plan!.items[0].status, 'cancelled');
  assert.equal(store.state.snapshots.length, 1);
  store.state.plan!.lifecycle = 'cancelled';
  await assert.rejects(() => caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [coffeeSelection] }), { code: 'CONFLICT' });
});

test('add reconciles old party keys and reservation-backed coffee; ambiguous legacy duplicates fail explicitly', async () => {
  const legacyParty = { id: 'old-party', partyId: 'party-1', selectionKey: null, status: 'available' };
  const store = selectionStore(planFixture({ items: [legacyParty, {
    id: 'old-coffee', coffeeReservationId: 'r-1', coffeeReservation: { coffeeSpotId: 'spot-1' }, selectionKey: null, status: 'cancelled',
  }] }));
  assert.deepEqual(await caller().plans.addBookables({ planId: 'plan-1', bookableSelections: selectedCreate.bookableSelections }), { ids: ['old-coffee', 'old-party'] });
  assert.deepEqual(store.state.snapshots, []);
  store.state.plan!.items.push({ ...legacyParty, id: 'duplicate' });
  await assert.rejects(() => caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [partySelection] }), { code: 'CONFLICT' });
});

test('explicit attach upgrades coffee in place, retains BYT identity, and handles retries without duplicates', async () => {
  const store = selectionStore(planFixture());
  await caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [coffeeSelection] });
  const handle = store.state.snapshots[0].id;
  coffeeReservation.findFirst = async ({ where }: any) => {
    assert.equal(where.requestedByUserId, 'creator-id');
    assert.deepEqual(where.spot, { active: true });
    assert.deepEqual(where.OR.map((v: any) => v.status), ['confirmed', 'pending']);
    assert.ok(where.OR[1].holdExpiresAt.gt instanceof Date);
    return { id: 'r-1', coffeeSpotId: 'spot-1', spot: { name: 'Coffee' }, planItem: null };
  };
  const input = { planId: 'plan-1', needKind: 'coffee', supplyRef: { coffeeReservationId: 'r-1' } };
  store.failUpgrade = true;
  const before = structuredClone(store.state);
  await assert.rejects(() => caller().plans.attach(input), /injected upgrade failure/);
  assert.deepEqual(store.state, before, 'failed upgrade rolls back the snapshot update too');
  store.failUpgrade = false;
  assert.deepEqual(await Promise.all([caller().plans.attach(input), caller().plans.attach(input)]), [
    { id: 'item-1', capability: 'request', status: 'available' },
    { id: 'item-1', capability: 'request', status: 'available' },
  ]);
  const item = store.state.plan!.items[0];
  assert.equal(store.state.plan!.items.length, 1);
  assert.equal(item.coffeeSpotId, null);
  assert.equal(item.coffeeReservationId, 'r-1');
  assert.equal(item.selectionKey, 'coffeeSpot:spot-1');
  assert.equal(item.bookableId, handle);
  assert.equal(store.state.snapshots.length, 1);
  assert.deepEqual(store.state.snapshots[0].fulfillment, { coffeeReservationId: 'r-1' });
  assert.deepEqual(await caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [coffeeSelection] }), { ids: ['item-1'] });
});

test('attach never resurrects cancelled selections, steals reservations, or replaces different fulfillment', async () => {
  const store = selectionStore(planFixture());
  await caller().plans.addBookables({ planId: 'plan-1', bookableSelections: [coffeeSelection] });
  const input = { planId: 'plan-1', needKind: 'coffee', supplyRef: { coffeeReservationId: 'r-1' } };
  coffeeReservation.findFirst = async () => null;
  await assert.rejects(() => caller().plans.attach(input), { code: 'NOT_FOUND' });
  const reservation = { id: 'r-1', coffeeSpotId: 'spot-1', spot: { name: 'Coffee' }, planItem: null };
  coffeeReservation.findFirst = async () => ({ ...reservation, planItem: { id: 'other-item', planId: 'other-plan' } });
  await assert.rejects(() => caller().plans.attach(input), { code: 'CONFLICT' });
  coffeeReservation.findFirst = async () => reservation;
  store.state.plan!.items[0].status = 'cancelled';
  const original = structuredClone(store.state);
  await assert.rejects(() => caller().plans.attach(input), { code: 'CONFLICT' });
  assert.deepEqual(store.state, original);
  store.state.plan!.items[0].status = 'available';
  store.state.plan!.items[0].coffeeSpotId = null;
  store.state.plan!.items[0].coffeeReservationId = 'different-reservation';
  await assert.rejects(() => caller().plans.attach(input), { code: 'CONFLICT' });
  assert.equal(store.state.plan!.items[0].coffeeReservationId, 'different-reservation');
});

// ─── events.nearby: the browsing entry point ─────────────────────────────────

const nearbyContext: Context = { user: { userId: 'nearby-user', email: 'nearby@bytspot.com' }, clientRateLimitKey: 'test-events-nearby' };
const nearby = () => createCaller(nearbyContext);
const MIDTOWN = { lat: 33.7866, lng: -84.3833 };

function nearbyParty(overrides: Record<string, unknown> = {}) {
  return {
    id: 'party-near', title: 'Rooftop Listening', capacity: 60, status: 'published',
    admissionPaused: false, closedAt: null,
    startsAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
    endsAt: new Date(Date.now() + 6 * 60 * 60 * 1000),
    accessMode: 'free-rsvp', requiredMembershipTier: 'green', audienceCircleIds: [],
    templateId: 'listening-party', locationDisclosure: 'public', shareLinkExpiresAt: null,
    venueName: 'Aster Room', lat: 33.7870, lng: -84.3840, arrivalVenue: null, ...overrides,
  };
}

function nearbyFixture(rows: Record<string, unknown>[]) {
  resetLocalRateLimitForTests();
  user.findUnique = async () => ({ membershipTier: 'green' });
  (db.socialCircleMember as any).findMany = async () => [];
  (db.partyGuest as any).groupBy = async () => [];
  party.findMany = async () => rows;
  (db.partyMedia as any).findMany = async () => [];
}

test('events.nearby answers with parties a guest can actually reach', async () => {
  nearbyFixture([nearbyParty()]);
  const { parties } = await nearby().events.nearby(MIDTOWN);
  assert.equal(parties.length, 1);
  const [found] = parties;
  assert.equal(found.id, 'party-near');
  assert.equal(found.venueName, 'Aster Room');
  // Capability is the one asserted at attach, so the card, the booking and
  // the ranker cannot disagree about what this party offers.
  assert.equal(found.capability, 'book');
  // Distance is measured, not implied by being in the box.
  assert.ok(found.distanceMiles !== null && found.distanceMiles < 1, `expected a short distance, got ${found.distanceMiles}`);
  assert.equal(found.spacesRemaining, 60);
  assert.equal(found.door, 'open');
  assert.equal(found.locationHidden, false);
  assert.equal(found.hostCategory, null);
  assert.equal(found.hostType, null);
});

test('events.nearby music window lists only public parties that declare matching music, with accepted credits', async () => {
  const soon = new Date(Date.now() + 60 * 60 * 1000);
  const rows = [
    nearbyParty({ id: 'p-dj', musicKind: 'dj', musicGenres: ['afrobeats'], musicSetStartsAt: soon, accessMode: 'paid-ticket', ticketTiers: [{ priceCents: 2500 }, { priceCents: 1500 }] }),
    nearbyParty({ id: 'p-both', musicKind: 'both', musicGenres: ['jazz', 'live-band'], musicSetStartsAt: null }),
    nearbyParty({ id: 'p-silent', musicKind: null, musicGenres: [] }),
    nearbyParty({ id: 'p-live-house', musicKind: 'live', musicGenres: ['house'] }),
    nearbyParty({ id: 'p-approval', musicKind: 'dj', musicGenres: ['afrobeats'], accessMode: 'private-approval', templateId: 'private-party', locationDisclosure: 'after-approval', showOnDiscover: true }),
    nearbyParty({ id: 'p-circle', musicKind: 'dj', musicGenres: ['afrobeats'], audienceCircleIds: ['circle-1'] }),
    nearbyParty({ id: 'p-tomorrow', musicKind: 'dj', musicGenres: ['afrobeats'], startsAt: new Date(Date.now() + 30 * 60 * 60 * 1000), endsAt: new Date(Date.now() + 34 * 60 * 60 * 1000) }),
  ];
  nearbyFixture(rows);
  (db.socialCircleMember as any).findMany = async () => [{ circleId: 'circle-1' }];
  let creditWhere: any;
  (db.partyPerformer as any).findMany = async ({ where }: any) => {
    creditWhere = where;
    return [{ partyId: 'p-dj', displayName: 'DJ Kofi', role: 'dj' }];
  };
  let partyWhere: any;
  party.findMany = async ({ where }: any) => { partyWhere = where; return rows; };
  const tonight = { from: new Date().toISOString(), until: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString() };

  const { parties } = await nearby().events.nearby({ ...MIDTOWN, music: { ...tonight, kinds: ['dj'], genres: ['afrobeats', 'jazz'] } });
  // A party with both kinds answers a DJ filter; silent, approval, circle,
  // wrong-genre and outside-the-window parties never do.
  assert.deepEqual(parties.map((p) => p.id).sort(), ['p-both', 'p-dj']);
  const dj = parties.find((p) => p.id === 'p-dj') as any;
  const both = parties.find((p) => p.id === 'p-both') as any;
  assert.deepEqual(dj.music, { kind: 'dj', genres: ['afrobeats'], setStartsAt: soon.toISOString() });
  assert.deepEqual(dj.entry, { kind: 'ticket', fromCents: 1500 });
  assert.deepEqual(dj.performers, [{ displayName: 'DJ Kofi', role: 'dj' }]);
  assert.deepEqual(both.performers, []);
  assert.deepEqual(both.entry, { kind: 'free', fromCents: null });
  assert.equal(creditWhere.status, 'accepted');
  assert.deepEqual(creditWhere.confirmedUser, { deletedAt: null });
  // The same rule is in the query, so ineligible rows take no page slot.
  const clauses = JSON.stringify(partyWhere.AND);
  assert.match(clauses, /"musicKind":\{"in":\["dj","both"\]\}/);
  assert.match(clauses, /"accessMode":\{"not":"private-approval"\}/);
  assert.match(clauses, /"musicGenres":\{"hasSome":\["afrobeats","jazz"\]\}/);

  await assert.rejects(() => nearby().events.nearby({ ...MIDTOWN, music: { from: tonight.until, until: tonight.from } }), { code: 'BAD_REQUEST' });
  await assert.rejects(() => nearby().events.nearby({ ...MIDTOWN, music: { from: tonight.from, until: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() } }), { code: 'BAD_REQUEST' });
});

test('events.nearby without a music window carries the music declaration but no credits', async () => {
  nearbyFixture([nearbyParty({ musicKind: 'live', musicGenres: ['gospel'], musicSetStartsAt: null })]);
  const [row] = (await nearby().events.nearby(MIDTOWN)).parties as any[];
  assert.deepEqual(row.music, { kind: 'live', genres: ['gospel'], setStartsAt: null });
  assert.equal('performers' in row, false);
});

test('events.nearby carries the Host Studio category and type, and only a valid pair', async () => {
  nearbyFixture([
    nearbyParty({ id: 'p-tagged', templateConfig: { kind: 'listening-party', hostCategory: 'music', hostType: 'listening' } }),
    nearbyParty({ id: 'p-mismatched', templateConfig: { kind: 'listening-party', hostCategory: 'party', hostType: 'listening' } }),
  ]);
  const { parties } = await nearby().events.nearby(MIDTOWN);
  const tagged = parties.find((p) => p.id === 'p-tagged')!;
  assert.equal(tagged.hostCategory, 'music');
  assert.equal(tagged.hostType, 'listening');
  const mismatched = parties.find((p) => p.id === 'p-mismatched')!;
  assert.equal(mismatched.hostCategory, null);
  assert.equal(mismatched.hostType, null);
});

test('events.nearby lists an opted-in approval door with no location, and nothing that could place it', async () => {
  const house = { kind: 'private-party', hostCategory: 'party', hostType: 'house' };
  nearbyFixture([
    nearbyParty({ id: 'p-house', title: 'House Party', accessMode: 'private-approval', templateId: 'private-party', locationDisclosure: 'after-approval', showOnDiscover: true, templateConfig: house, venueName: '12 Secret Lane' }),
    nearbyParty({ id: 'p-open' }),
  ]);
  (db.partyMedia as any).findMany = async () => [{ id: 'media-house', partyId: 'p-house', kind: 'cover' }];
  const { parties } = await nearby().events.nearby(MIDTOWN);
  const row = parties.find((p) => p.id === 'p-house')!;
  assert.ok(row, 'an opted-in approval door is listed');
  assert.equal(row.door, 'approval');
  assert.equal(row.locationHidden, true);
  assert.equal(row.capability, 'request');
  assert.equal(row.venueName, null);
  assert.equal(row.latitude, null);
  assert.equal(row.longitude, null);
  assert.equal(row.distanceMiles, null);
  assert.equal(row.title, 'House Party');
  assert.match(row.coverURL ?? '', /media-house$/);
  assert.equal(row.hostCategory, 'party');
  assert.equal(row.hostType, 'house');
  // Not a coordinate, a street, or a distance anywhere in the payload.
  const wire = JSON.stringify(row);
  assert.ok(!wire.includes('12 Secret Lane'));
  assert.ok(!wire.includes('33.787') && !wire.includes('-84.384'));
  const open = parties.find((p) => p.id === 'p-open')!;
  assert.equal(open.locationHidden, false);
  assert.equal(open.door, 'open');
  assert.equal(open.venueName, 'Aster Room');
});

test('events.nearby keeps approval doors off Discover unless the host opted in', async () => {
  nearbyFixture([
    nearbyParty({ id: 'p-default', accessMode: 'private-approval' }),
    nearbyParty({ id: 'p-off', accessMode: 'private-approval', showOnDiscover: false }),
    // The opt-in only means something for the approval door: an open door
    // with a withheld location stays off.
    nearbyParty({ id: 'p-withheld-open', locationDisclosure: 'withheld', showOnDiscover: true }),
  ]);
  const { parties } = await nearby().events.nearby(MIDTOWN);
  assert.deepEqual(parties.map((p) => p.id), []);
});

test('events.nearby still applies radius, circles, tier, and share-link expiry to opted-in approval doors', async () => {
  const approval = { accessMode: 'private-approval', templateId: 'private-party', showOnDiscover: true };
  nearbyFixture([
    nearbyParty({ ...approval, id: 'p-far', lat: 33.7866 + 9 / 69, lng: -84.3833 + 9 / 69 }),
    nearbyParty({ ...approval, id: 'p-circle', audienceCircleIds: ['circle-x'] }),
    nearbyParty({ ...approval, id: 'p-tier', requiredMembershipTier: 'black' }),
    nearbyParty({ ...approval, id: 'p-expired', shareLinkExpiresAt: new Date(Date.now() - 60 * 1000) }),
    nearbyParty({ ...approval, id: 'p-paused', admissionPaused: true }),
    nearbyParty({ ...approval, id: 'p-ok' }),
  ]);
  const { parties } = await nearby().events.nearby({ ...MIDTOWN, radiusMiles: 10 });
  assert.deepEqual(parties.map((p) => p.id), ['p-ok']);
});

test('events.nearby carries the cover only, and null when the host set none', async () => {
  nearbyFixture([nearbyParty(), nearbyParty({ id: 'party-bare', title: 'No Cover' })]);
  let asked: any;
  (db.partyMedia as any).findMany = async (args: any) => {
    asked = args;
    return [{ id: 'media-cover-1', partyId: 'party-near', kind: 'cover' },
      { id: 'thumb', partyId: 'party-near', kind: 'thumbnail' }, { id: 'clip', partyId: 'party-near', kind: 'motion' }];
  };
  const { parties } = await nearby().events.nearby(MIDTOWN);
  assert.deepEqual(asked.where.kind.in, ['cover', 'thumbnail', 'motion']);
  assert.match(parties.find(p => p.id === 'party-near')!.thumbnailURL ?? '', /parties\/thumb$/);
  assert.match(parties.find(p => p.id === 'party-near')!.motionURL ?? '', /parties\/clip$/);
  assert.match(parties.find((p) => p.id === 'party-near')!.coverURL ?? '', /\/media\/parties\/media-cover-1$/);
  assert.equal(parties.find((p) => p.id === 'party-bare')!.coverURL, null);
});

test('events.nearby seats come from live occupancy, and a full party still shows', async () => {
  nearbyFixture([nearbyParty({ capacity: 40 })]);
  (db.partyGuest as any).groupBy = async () => [{ partyId: 'party-near', _count: { _all: 40 } }];
  const { parties } = await nearby().events.nearby(MIDTOWN);
  // Full is a fact about the party, not a reason to pretend it does not exist.
  assert.equal(parties.length, 1);
  assert.equal(parties[0].spacesRemaining, 0);
});

test('events.nearby refuses the unresolved 0/0 placeholder rather than answering for the Gulf of Guinea', async () => {
  nearbyFixture([nearbyParty({ lat: 0.0001, lng: 0.0001 })]);
  assert.deepEqual((await nearby().events.nearby({ lat: 0, lng: 0 })).parties, []);
});

test('events.nearby drops parties outside the radius that the bounding box let through', async () => {
  // A corner of the box is further than the radius; the exact distance is
  // what decides, so the box may over-select but the answer may not.
  nearbyFixture([nearbyParty({ id: 'p-far', lat: 33.7866 + 9 / 69, lng: -84.3833 + 9 / 69 })]);
  const { parties } = await nearby().events.nearby({ ...MIDTOWN, radiusMiles: 10 });
  assert.deepEqual(parties.map((p) => p.id), []);
});

test('events.nearby never reveals a party its host closed to strangers', async () => {
  // Defense in depth: even when the query wrongly returns them, the shared
  // pure gate refuses. This is the leak the Plan discovery query had.
  nearbyFixture([
    nearbyParty({ id: 'p-private', templateId: 'private-party' }),
    nearbyParty({ id: 'p-withheld', locationDisclosure: 'after-approval' }),
    nearbyParty({ id: 'p-approval', accessMode: 'private-approval' }),
    nearbyParty({ id: 'p-expired-link', shareLinkExpiresAt: new Date(Date.now() - 60 * 1000) }),
    nearbyParty({ id: 'p-circle', audienceCircleIds: ['circle-x'] }),
    nearbyParty({ id: 'p-tier', requiredMembershipTier: 'black' }),
    nearbyParty({ id: 'p-open' }),
  ]);
  const { parties } = await nearby().events.nearby(MIDTOWN);
  assert.deepEqual(parties.map((p) => p.id), ['p-open']);
});

test('events.nearby falls back to the bound arrival venue, and skips a party with no location at all', async () => {
  nearbyFixture([
    nearbyParty({ id: 'p-own-coords' }),
    nearbyParty({ id: 'p-via-venue', lat: null, lng: null, arrivalVenue: { lat: 33.7872, lng: -84.3841 } }),
    nearbyParty({ id: 'p-nowhere', lat: null, lng: null, arrivalVenue: null }),
  ]);
  const { parties } = await nearby().events.nearby(MIDTOWN);
  // An unlocated party is absent, not placed at distance zero.
  assert.deepEqual(parties.map((p) => p.id).sort(), ['p-own-coords', 'p-via-venue']);
});

test('events.nearby asks the database for parties this caller may see, so ineligible rows cannot crowd out eligible ones', async () => {
  // `take` bounds the read. If tier and circles were only applied after it,
  // parties the caller can never see would occupy slots and silently shorten
  // the answer — a result count that moves with hidden data.
  nearbyFixture([nearbyParty()]);
  (db.socialCircleMember as any).findMany = async () => [{ circleId: 'circle-a' }];
  let captured: any = null;
  party.findMany = async (args: any) => { captured = args; return [nearbyParty()]; };
  await nearby().events.nearby(MIDTOWN);

  // Tier is a column predicate, not an afterthought.
  assert.ok(captured.where.requiredMembershipTier.in.includes('green'));
  assert.ok(!captured.where.requiredMembershipTier.in.includes('black'), 'a green member must not read black-tier rows');
  // Circles likewise: open parties, or ones scoped to a circle held.
  const circleClause = captured.where.AND.find((c: any) => c.OR?.some((o: any) => o.audienceCircleIds));
  assert.ok(circleClause, 'expected an audience-circle clause in the query');
  assert.deepEqual(circleClause.OR[1].audienceCircleIds.hasSome, ['circle-a']);
  // The privacy gate survives the AND merge rather than being overwritten:
  // an open door, or an approval door its host opted onto Discover.
  const doorClause = captured.where.AND.find((c: any) => c.OR?.some((o: any) => o.accessMode));
  assert.ok(doorClause, 'expected a door clause in the query');
  assert.deepEqual(doorClause.OR, [
    { accessMode: { in: ['free-rsvp', 'paid-ticket'] }, templateId: { not: 'private-party' }, locationDisclosure: 'public' },
    { accessMode: 'private-approval', showOnDiscover: true },
  ]);
  assert.equal(captured.where.accessMode, undefined);
});

test('events.nearby keeps reading pages rather than answering "nothing" from a page of box corners', async () => {
  // The box admits corners the exact radius rejects. A single bounded read
  // could come back entirely corners and report nothing nearby while a real
  // party sat one row past the cut. Here the whole first page is out of
  // radius and the eligible party is on the second.
  nearbyFixture([]);
  const corner = (i: number) => nearbyParty({ id: `corner-${i}`, lat: 33.7866 + 9 / 69, lng: -84.3833 + 9 / 69 });
  const firstPage = Array.from({ length: 200 }, (_, i) => corner(i));
  const pages = [firstPage, [nearbyParty({ id: 'p-really-near' })]];
  let reads = 0;
  party.findMany = async (args: any) => {
    // The second read must continue from the first, not restart it.
    if (reads > 0) assert.equal(args.cursor?.id, 'corner-199', 'expected the next page to resume after the last row');
    return pages[reads++] ?? [];
  };
  const { parties } = await nearby().events.nearby({ ...MIDTOWN, radiusMiles: 10, limit: 5 });
  assert.equal(reads, 2, 'expected a second page to be read');
  assert.deepEqual(parties.map((p) => p.id), ['p-really-near']);
});

test('events.nearby stops reading once it has enough, so a quiet night is not a full scan', async () => {
  nearbyFixture([]);
  let reads = 0;
  party.findMany = async () => { reads += 1; return [nearbyParty()]; };
  await nearby().events.nearby(MIDTOWN);
  // A short page means the rows ran out; there is nothing further to ask for.
  assert.equal(reads, 1);
});

test('events.nearby is closed to anonymous callers, because tier is a fact about the caller', async () => {
  nearbyFixture([nearbyParty()]);
  await assert.rejects(() => createCaller({ user: null, clientRateLimitKey: 'test-events-anon' }).events.nearby(MIDTOWN), { code: 'UNAUTHORIZED' });
});

// ─── plans.feasibility ───────────────────────────────────────────────────────

const offer = db.offer as any;

/** A Plan with one party-backed item, and the supply reads it needs. */
function feasibilityFixture(overrides: {
  plan?: Record<string, unknown>;
  items?: any[];
  parties?: any[];
  granted?: { partyId: string; _count: { _all: number } }[];
  offers?: any[];
  spots?: any[];
} = {}) {
  plan.findUnique = async () => planFixture({
    startsAt: new Date('2026-10-01T18:00:00Z'),
    endsAt: new Date('2026-10-01T23:59:00Z'),
    partySize: 4,
    budgetCents: 40_000,
    items: overrides.items ?? [],
    ...overrides.plan,
  });
  party.findMany = async () => overrides.parties ?? [];
  partyGuest.groupBy = async () => overrides.granted ?? [];
  offer.findMany = async () => overrides.offers ?? [];
  coffeeSpot.findMany = async () => overrides.spots ?? [];
}

function planItemFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'item-1', position: 0, createdAt: new Date('2026-09-01T00:00:00Z'),
    needKind: 'nightlife', title: 'The Room',
    status: 'available', partyId: null, offerId: null, bookableId: null,
    coffeeSpotId: null, coffeeReservation: null, ...overrides,
  };
}

const verdictOf = (result: any, check: string) =>
  result.checks.find((entry: any) => entry.check === check)?.verdict;

test('saved offer thumbnails use only the active business location’s approved photo', async () => {
  const location = { state: 'ACTIVE', seller: { state: 'ACTIVE' }, media: [{ id: 'partner-cover' }] };
  plan.findUnique = async ({ include }: any) => {
    const photos = include.items.include.offer.select.location.select.media;
    assert.deepEqual(photos.where, { kind: { in: ['cover', 'gallery'] }, reviewStatus: 'approved' });
    return planFixture({ items: [planItemFixture({ offerId: 'won', offer: { priceCents: 0, location } })] });
  };
  const read = async () => (await guest().plans.get({ planId: 'plan-1' })).items[0].thumbnailURL;
  assert.match(await read() ?? '', /media\/vendor\/partner-cover$/);
  location.seller.state = 'SUSPENDED';
  assert.equal(await read(), undefined);
});

test('Plan reads current offers only, including free but not cancelled; estimates are not price guarantees', async () => {
  const item = planItemFixture({ offerId: 'won', offer: { priceCents: 0, location: null } });
  const row = planFixture({ items: [item, { ...item, id: 'gone', status: 'cancelled' }, planItemFixture({ id: 'no-price' })] });
  plan.findUnique = async () => row;
  const read = () => guest().plans.get({ planId: 'plan-1' });
  assert.deepEqual((await read()).items.map(i => i.offerPriceCents), [0, null, null]);
  row.items[0].offer.priceCents = 1250;
  const refreshed = await read();
  assert.equal(refreshed.items[0].offerPriceCents, 1250);
  const constraints = { partySize: 4, budgetCents: 360000, sharedEstimateCents: 120000, eachEstimateCents: 60000 };
  feasibilityFixture({ plan: constraints, items: [item], offers: [{ id: 'won', startsAt: new Date(), durationMins: 60, priceCents: 1250, capacity: 4 }] });
  const result = await caller().plans.feasibility({ planId: 'plan-1' });
  assert.match(result.checks.find(c => c.check === 'budget')!.detail, /Estimated \$3650.00/);
  feasibilityFixture({ plan: constraints });
  assert.equal(verdictOf(await caller().plans.feasibility({ planId: 'plan-1' }), 'budget'), 'unknown');
  feasibilityFixture({ plan: { ...constraints, budgetCents: 0 } });
  assert.equal(verdictOf(await caller().plans.feasibility({ planId: 'plan-1' }), 'budget'), 'breaks');
});

test('plans.feasibility is closed to strangers, like every other Plan read', async () => {
  feasibilityFixture();
  await assert.rejects(() => stranger().plans.feasibility({ planId: 'plan-1' }), { code: 'NOT_FOUND' });
});

test('plans.feasibility is open to a seated guest, not just the creator', async () => {
  // Everyone going is affected by whether the evening works.
  feasibilityFixture();
  assert.equal((await guest().plans.feasibility({ planId: 'plan-1' })).verdict, 'unknown');
});

test('plans.feasibility reads party seats live, so a room that filled up says so', async () => {
  feasibilityFixture({
    items: [planItemFixture({ partyId: 'party-1' })],
    parties: [{ id: 'party-1', startsAt: new Date('2026-10-01T20:00:00Z'), endsAt: new Date('2026-10-01T22:00:00Z'), lat: 33.7726, lng: -84.3654, capacity: 20 }],
    // Attached when it held twenty; eighteen have been let in since.
    granted: [{ partyId: 'party-1', _count: { _all: 18 } }],
  });
  const result = await caller().plans.feasibility({ planId: 'plan-1' });
  assert.equal(verdictOf(result, 'capacity'), 'breaks', 'two seats left cannot take four');
});

test('plans.feasibility counts a party as seating the group when the seats are really there', async () => {
  feasibilityFixture({
    items: [planItemFixture({ partyId: 'party-1' })],
    parties: [{ id: 'party-1', startsAt: new Date('2026-10-01T20:00:00Z'), endsAt: new Date('2026-10-01T22:00:00Z'), lat: 33.7726, lng: -84.3654, capacity: 20 }],
    granted: [{ partyId: 'party-1', _count: { _all: 2 } }],
  });
  const result = await caller().plans.feasibility({ planId: 'plan-1' });
  assert.equal(verdictOf(result, 'capacity'), 'fits');
  assert.equal(verdictOf(result, 'window'), 'fits');
});

test('plans.feasibility ignores cancelled items, which are history', async () => {
  feasibilityFixture({
    items: [
      planItemFixture({ id: 'dropped', partyId: 'party-1', status: 'cancelled' }),
      planItemFixture({ id: 'kept', offerId: 'offer-1' }),
    ],
    // The dropped room would have broken capacity had it been judged.
    parties: [{ id: 'party-1', startsAt: null, endsAt: null, lat: null, lng: null, capacity: 1 }],
    offers: [{ id: 'offer-1', startsAt: new Date('2026-10-01T20:00:00Z'), durationMins: 60, priceCents: 1_000, capacity: 10 }],
  });
  const result = await caller().plans.feasibility({ planId: 'plan-1' });
  assert.equal(verdictOf(result, 'capacity'), 'fits');
});

test('plans.feasibility refuses a budget verdict when no party size was set', async () => {
  // Prime Path falls back to the count of people going; this must not, because
  // pricing for too few would report a budget that fits when it does not.
  feasibilityFixture({
    plan: { partySize: null },
    items: [planItemFixture({ offerId: 'offer-1' })],
    offers: [{ id: 'offer-1', startsAt: new Date('2026-10-01T20:00:00Z'), durationMins: 60, priceCents: 1_000, capacity: 10 }],
  });
  const result = await caller().plans.feasibility({ planId: 'plan-1' });
  assert.equal(verdictOf(result, 'budget'), 'unknown');
  assert.equal(verdictOf(result, 'capacity'), 'unknown');
});

test('plans.feasibility lets a won offer state the time and price', async () => {
  feasibilityFixture({
    items: [planItemFixture({ offerId: 'offer-1', bookableId: 'bkbl-1' })],
    offers: [{ id: 'offer-1', startsAt: new Date('2026-10-01T19:00:00Z'), durationMins: 90, priceCents: 2_000, capacity: 10 }],
  });
  const result = await caller().plans.feasibility({ planId: 'plan-1' });
  assert.equal(verdictOf(result, 'window'), 'fits');
  // $20 x 4 against the $400 ceiling.
  assert.equal(verdictOf(result, 'budget'), 'fits');
});

test('plans.feasibility never prices a party from its Bookable snapshot', async () => {
  // partyToBookableSnapshot writes priceCents 0 because a Plan item attaches
  // to a room, not a ticket tier, and tier pricing is read live at booking
  // time. Reading that back as a fact reports a paid party as free and tells
  // the group their night is within budget when nobody has priced it.
  feasibilityFixture({
    plan: { budgetCents: 1 },
    items: [planItemFixture({ partyId: 'party-1', bookableId: 'bkbl-1' })],
    parties: [{ id: 'party-1', startsAt: new Date('2026-10-01T20:00:00Z'), endsAt: new Date('2026-10-01T22:00:00Z'), lat: 33.7726, lng: -84.3654, capacity: 20 }],
  });
  const result = await caller().plans.feasibility({ planId: 'plan-1' });
  assert.equal(verdictOf(result, 'budget'), 'unknown', 'a $0.01 budget must not be reported as fitting a paid room');
  assert.equal(verdictOf(result, 'capacity'), 'fits', 'the party still states its own seats');
});

test('plans.feasibility refuses a Plan too large to measure rather than judging part of it', async () => {
  feasibilityFixture({
    items: Array.from({ length: 101 }, (_, index) =>
      planItemFixture({ id: `item-${index}`, position: index })),
  });
  await assert.rejects(() => caller().plans.feasibility({ planId: 'plan-1' }), { code: 'PAYLOAD_TOO_LARGE' });
});

test('plans.feasibility reports an empty Plan as unknown, never as working', async () => {
  feasibilityFixture();
  const result = await caller().plans.feasibility({ planId: 'plan-1' });
  assert.equal(result.verdict, 'unknown');
  assert.equal(result.checks.length, 5);
});

test('plans.feasibility asks for no supply when the Plan holds none', async () => {
  feasibilityFixture();
  party.findMany = async () => { throw new Error('must not query parties for an empty Plan'); };
  offer.findMany = async () => { throw new Error('must not query offers for an empty Plan'); };
  bookable.findMany = async () => { throw new Error('must not query bookables for an empty Plan'); };
  coffeeSpot.findMany = async () => { throw new Error('must not query coffee spots for an empty Plan'); };
  assert.equal((await caller().plans.feasibility({ planId: 'plan-1' })).verdict, 'unknown');
});

test('plans.feasibility measures travel to a place stop and honours its reported booking time', async () => {
  const resolvedAt = new Date(Date.now() - 24 * 60 * 60 * 1000);
  feasibilityFixture({
    items: [
      planItemFixture({ id: 'dinner', offerId: 'offer-1' }),
      // ~8.3 miles away, booked for ten minutes after dinner ends.
      planItemFixture({ id: 'late', position: 1, needKind: 'dining', title: 'Airport Grill', placeId: 'gp-far',
        placeLat: 33.6407, placeLng: -84.4277, placeResolvedAt: resolvedAt,
        guestBookedAt: resolvedAt, guestBookedFor: new Date('2026-10-01T20:10:00Z') }),
    ],
    offers: [{ id: 'offer-1', startsAt: new Date('2026-10-01T19:00:00Z'), durationMins: 60, priceCents: 1_000, capacity: 10, lat: 33.7726, lng: -84.3654 }],
  });
  const result = await caller().plans.feasibility({ planId: 'plan-1' });
  assert.equal(verdictOf(result, 'travel'), 'breaks');
});

// ─── plans.itinerary ─────────────────────────────────────────────────────────

test('plans.itinerary is closed to strangers', async () => {
  feasibilityFixture();
  await assert.rejects(() => stranger().plans.itinerary({ planId: 'plan-1' }), { code: 'NOT_FOUND' });
});

test('plans.itinerary times place stops from the Plan start and reads their opening hours', async () => {
  const resolvedAt = new Date(Date.now() - 60 * 60 * 1000);
  feasibilityFixture({
    // 2026-10-02 is a Friday; 22:00Z is 6 PM in Atlanta.
    plan: { startsAt: new Date('2026-10-02T22:00:00Z'), endsAt: new Date('2026-10-03T04:00:00Z') },
    items: [
      planItemFixture({ id: 'dinner', needKind: 'dining', title: 'Dinner', placeId: 'gp-dinner',
        placeLat: 33.781, placeLng: -84.386, placeResolvedAt: resolvedAt }),
      planItemFixture({ id: 'bar', position: 1, needKind: 'nightlife', title: 'Bar', placeId: 'gp-bar',
        placeLat: 33.782, placeLng: -84.387, placeResolvedAt: resolvedAt }),
      planItemFixture({ id: 'garage', position: 2, needKind: 'parking', title: 'Garage' }),
      planItemFixture({ id: 'gone', position: 3, status: 'cancelled', title: 'Dropped', placeId: 'gp-gone' }),
    ],
  });
  const asked: string[] = [];
  const restore = usePlaceHoursResolverForTest(async (placeId) => {
    asked.push(placeId);
    return placeId === 'gp-bar'
      ? [{ open: { day: 5, hour: 21, minute: 0 }, close: { day: 6, hour: 2, minute: 0 } }]
      : null;
  });
  try {
    const result = await guest().plans.itinerary({ planId: 'plan-1' });
    assert.equal(result.status, 'timed');
    assert.deepEqual(asked.sort(), ['gp-bar', 'gp-dinner'], 'cancelled items cost no lookup');
    assert.deepEqual(result.skipped.map((entry) => entry.title), ['Garage']);
    const [dinner, bar] = result.stops;
    assert.deepEqual(dinner.arriveAt, new Date('2026-10-02T22:00:00Z'));
    assert.equal(dinner.time, 'estimated');
    assert.equal(dinner.hours, 'unknown');
    assert.deepEqual(bar.arriveAt, new Date('2026-10-03T01:00:00Z'), 'waits for the bar to open at 9 PM');
    assert.ok(bar.waitMins > 0);
    assert.equal(bar.hours, 'known');
  } finally {
    restore();
  }
});

test('plans.itinerary labels a reported booking time as set by the guest', async () => {
  const reportedAt = new Date(Date.now() - 60 * 60 * 1000);
  feasibilityFixture({
    plan: { startsAt: new Date('2026-10-02T22:00:00Z'), endsAt: new Date('2026-10-03T04:00:00Z') },
    items: [planItemFixture({ id: 'table', needKind: 'dining', title: 'Table', guestBookedAt: reportedAt,
      guestBookedFor: new Date('2026-10-02T23:30:00Z') })],
  });
  const restore = usePlaceHoursResolverForTest(async () => { throw new Error('no place, no lookup'); });
  try {
    const [table] = (await caller().plans.itinerary({ planId: 'plan-1' })).stops;
    assert.equal(table.time, 'set');
    assert.equal(table.timeSource, 'guestBooking');
    assert.deepEqual(table.arriveAt, new Date('2026-10-02T23:30:00Z'));
  } finally {
    restore();
  }
});

test('an item says where it is only when that place may be shared', () => {
  const venue = { name: 'The Basement', address: '1 Peachtree St NE', lat: 33.78, lng: -84.38 };
  const offer = { location: { label: 'Peach Table', address: null, lat: 33.77, lng: -84.39 } };
  assert.deepEqual(itemDestination({ offer }), { name: 'Peach Table', address: null, lat: 33.77, lng: -84.39 });
  assert.deepEqual(
    itemDestination({ coffeeSpot: { name: 'Highland Bakery', latitude: 33.76, longitude: -84.38 } }),
    { name: 'Highland Bakery', address: null, lat: 33.76, lng: -84.38 },
  );
  // A spot with no point is not a destination.
  assert.equal(itemDestination({ coffeeSpot: { name: 'Highland Bakery', latitude: null, longitude: null } }), null);
  assert.deepEqual(itemDestination({ party: { venueName: 'x', locationDisclosure: 'public', arrivalVenue: venue } }), venue);
  // A room that hides its place does not give it away through a Plan.
  for (const locationDisclosure of ['after-approval', 'withheld']) {
    assert.equal(itemDestination({ party: { venueName: 'x', locationDisclosure, arrivalVenue: venue } }), null);
  }
  assert.equal(itemDestination({ party: { venueName: 'x', locationDisclosure: 'public', arrivalVenue: null } }), null);
  assert.equal(itemDestination({}), null);
});

// ─── REA location ──────────────────────────────────────────────────────────────

test('REA location: only the creator sees the Plan point precisely; guests get the ~500 m cell', async () => {
  plan.findUnique = async () => planFixture({ latitude: 33.7866, longitude: -84.3833, participants: [creatorSeat, guestSeat] });
  const mine = await caller().plans.get({ planId: 'plan-1' });
  assert.deepEqual([mine.latitude, mine.longitude], [33.7866, -84.3833]);
  const theirs = await guest().plans.get({ planId: 'plan-1' });
  assert.deepEqual([theirs.latitude, theirs.longitude], [33.7875, -84.3825]);
});

test('REA location: the creator can kill a forwarded join link; nobody else can', async () => {
  plan.findUnique = async () => planFixture();
  let written: any = null;
  plan.updateMany = async (args: any) => { written = args; return { count: 1 }; };
  const rotated = await caller().plans.rotateJoinLink({ planId: 'plan-1' });
  assert.match(rotated.joinToken, /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(rotated.joinToken, 'tok-secret');
  assert.deepEqual(written.where, { id: 'plan-1', creatorUserId: 'creator-id', deletedAt: null });
  await assert.rejects(() => guest().plans.rotateJoinLink({ planId: 'plan-1' }), { code: 'NOT_FOUND' });
});

// ── Flights on a Plan ──
test('a member adds their own flight; it stays private until they share it, and only they can change it', async () => {
  const members = { id: 'plan-1', deletedAt: null, startsAt: null, endsAt: null, latitude: 33.78, longitude: -84.39,
    participants: [{ userId: 'creator-id', status: 'accepted' }, { userId: 'guest-id', status: 'accepted' }] };
  plan.findUnique = async () => members;
  const rows: any[] = [];
  const planFlight = db.planFlight as any;
  planFlight.count = async () => 0;
  planFlight.upsert = async ({ create }: any) => { const row = { id: 'flight-1', checkedAt: null, notifiedDelayMins: null, notifiedGate: null, ...create }; rows.push(row); return row; };
  planFlight.findMany = async ({ where }: any) => rows.filter((r) => r.userId === where.OR[0].userId || (r.sharedWithPlan && where.OR[1].userId.in.includes(r.userId)))
    .map((r) => ({ ...r, user: { name: 'Ama Owusu' } }));
  planFlight.findUnique = async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null;
  planFlight.update = async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id), data);
  planFlight.delete = async ({ where }: any) => rows.splice(rows.findIndex((r) => r.id === where.id), 1)[0];

  await assert.rejects(() => caller().planFlights.add({ planId: 'plan-1', flight: 'DL1234', date: '2026-12-12' }), { code: 'PRECONDITION_FAILED' });
  (config as any).flightAwareApiKey = 'test-key';
  const out = new Date(Date.now() + 30 * 60 * 60 * 1000);
  const restore = useFlightAwareFetchForTest(async (url) => {
    if (url.includes('/airports/')) return new Response(JSON.stringify({ code_iata: url.includes('LAX') ? 'LAX' : 'ATL', timezone: 'UTC', latitude: 33.64, longitude: -84.43, country_code: 'US' }));
    if (url.includes('/flights/')) return new Response(JSON.stringify({ flights: [{ ident_iata: 'DL1234', fa_flight_id: 'fa-1', origin: { code_iata: 'ATL', timezone: 'UTC' }, destination: { code_iata: 'LAX', timezone: 'UTC' }, scheduled_out: out.toISOString(), scheduled_in: new Date(out.getTime() + 5 * 3600_000).toISOString(), gate_origin: 'B12' }] }));
    return new Response(JSON.stringify({ scheduled: [] }));
  });
  try {
    const day = out.toISOString().slice(0, 10);
    await assert.rejects(() => caller().planFlights.add({ planId: 'plan-1', flight: 'DL9999', date: '2025-01-01' }), { code: 'NOT_FOUND' });
    const added = await caller().planFlights.add({ planId: 'plan-1', flight: 'dl 1234', date: day });
    assert.equal(added.ident, 'DL1234');
    assert.equal(added.mine, true);
    assert.equal(added.sharedWithPlan, false);
    assert.ok(added.leaveBy, 'the owner sees when to leave');
    assert.equal(added.gate, 'B12');
    assert.equal(rows[0].international, false);
    assert.ok(rows[0].nextCheckAt, 'it will be checked again');

    assert.deepEqual((await guest().planFlights.list({ planId: 'plan-1' })).flights, [], 'private until shared');
    await assert.rejects(() => guest().planFlights.setSharing({ flightId: 'flight-1', shared: true }), { code: 'NOT_FOUND' });
    await caller().planFlights.setSharing({ flightId: 'flight-1', shared: true });
    const seen = (await guest().planFlights.list({ planId: 'plan-1' })).flights;
    assert.equal(seen.length, 1);
    assert.equal(seen[0].mine, false);
    assert.equal(seen[0].ownerName, 'Ama');
    assert.equal(seen[0].gate, null, 'friends see times, not the gate');
    assert.equal(seen[0].leaveBy, null);
    await assert.rejects(() => stranger().planFlights.list({ planId: 'plan-1' }), { code: 'NOT_FOUND' });
    await assert.rejects(() => guest().planFlights.remove({ flightId: 'flight-1' }), { code: 'NOT_FOUND' });
    assert.deepEqual(await caller().planFlights.remove({ flightId: 'flight-1' }), { removed: true });
    assert.equal(rows.length, 0);
  } finally {
    restore();
    (config as any).flightAwareApiKey = '';
  }
});

test('a ride or car is a Plan line the guest books with the provider', async () => {
  const handoffFields = { handoffProvider: null, handoffLabel: null, handoffLat: null, handoffLng: null };
  const stop = { id: 'item-1', needKind: 'dining', title: 'Example Grill', capability: 'details', status: 'available', position: 0, createdAt: new Date(), ...handoffFields };
  let items: any[] = [stop];
  plan.findUnique = async () => planFixture({ lifecycle: 'confirmed', expiresAt: null, latitude: 33.7812, longitude: -84.3831, items });
  const created: any[] = [];
  planItem.create = async ({ data }: any) => { created.push(data); return { id: `item-${created.length + 1}`, ...data }; };

  const dropoff = { label: 'Example Grill', latitude: 33.7801, longitude: -84.3889 };
  const ride = await caller().plans.addHandoff({ planId: 'plan-1', kind: 'ride', provider: 'lyft', dropoff });
  assert.equal(ride.title, 'Ride to Example Grill · Lyft');
  assert.deepEqual(
    { needKind: created[0].needKind, capability: created[0].capability, status: created[0].status, provider: created[0].handoffProvider, position: created[0].position },
    { needKind: 'mobility', capability: 'details', status: 'available', provider: 'lyft', position: 1 },
    'a ride fills the Ride need, books nothing, and goes after the last stop',
  );
  assert.equal(created[0].placeId, undefined, 'a ride is not a place stop');

  const car = await caller().plans.addHandoff({ planId: 'plan-1', kind: 'car', provider: 'turo' });
  assert.equal(car.title, 'Car near Midtown · Turo');
  assert.ok(car.url?.startsWith('https://turo.com/us/en/search?'), 'adding a car hands back its link');
  assert.deepEqual([created[1].handoffLabel, created[1].handoffLat, created[1].handoffLng], [null, null, null], 'a car names no drop-off');

  // The same line again is the one already there.
  items = [stop, { ...stop, ...created[0], id: 'item-2', position: 1 }, { ...stop, ...created[1], id: 'item-3', position: 2 }];
  const again = await caller().plans.addHandoff({ planId: 'plan-1', kind: 'ride', provider: 'lyft', dropoff });
  assert.deepEqual([again.id, again.title], ['item-2', 'Ride to Example Grill · Lyft']);
  assert.ok(again.url?.startsWith('https://ride.lyft.com/u?'));
  assert.equal(created.length, 2);

  await assert.rejects(() => guest().plans.addHandoff({ planId: 'plan-1', kind: 'car', provider: 'hertz' }), { code: 'NOT_FOUND' });
  await assert.rejects(() => caller().plans.addHandoff({ planId: 'plan-1', kind: 'car', provider: 'empower' as any }));
  await assert.rejects(() => caller().plans.addHandoff({ planId: 'plan-1', kind: 'ride', provider: 'turo' as any, dropoff }));

  // The creator gets the provider link; a guest sees the line but not the Plan's precise point.
  const read = await caller().plans.get({ planId: 'plan-1' });
  const [rideLine, carLine] = [read.items[1].handoff, read.items[2].handoff];
  assert.equal(rideLine?.kind, 'ride');
  const rideUrl = new URL(rideLine!.url);
  assert.equal(rideUrl.origin + rideUrl.pathname, 'https://ride.lyft.com/u');
  assert.equal(rideUrl.searchParams.get('destination[latitude]'), '33.7801');
  assert.equal(carLine?.label, 'Turo');
  const carUrl = new URL(carLine!.url);
  assert.equal(carUrl.origin + carUrl.pathname, 'https://turo.com/us/en/search');
  assert.deepEqual([carUrl.searchParams.get('location'), carUrl.searchParams.get('latitude')], ['Midtown', '33.7812']);
  assert.equal(read.items[0].handoff, null, 'a place stop has no ride link');
  plan.findUnique = async () => planFixture({ lifecycle: 'confirmed', expiresAt: null, latitude: 33.7812, longitude: -84.3831, participants: [creatorSeat, { ...guestSeat, status: 'accepted' }], items });
  assert.equal((await guest().plans.get({ planId: 'plan-1' })).items[1].handoff, null);

  // "I booked it" works on a ride, records the pickup, and states no arrival.
  let written: any = null;
  planItem.update = async (args: any) => { written = args; return { id: args.where.id }; };
  const pickup = new Date('2026-12-20T00:30:00Z');
  await caller().plans.reportTableBooking({ planId: 'plan-1', itemId: 'item-2', booked: true, bookedFor: pickup });
  assert.equal(written.data.guestBookedFor.toISOString(), pickup.toISOString());
  assert.equal(written.data.arrivesAt, null);
});

test('rides and cars chosen while starting a Plan are created with it, after its stops', async () => {
  const store = selectionStore();
  const dropoff = { label: 'Corner Cafe', latitude: 33.75, longitude: -84.38 };
  const pickup = new Date('2026-12-20T00:30:00Z');
  const input = {
    ...selectedCreate, areaLabel: 'Midtown', latitude: 33.78, longitude: -84.38,
    bookableSelections: [coffeeSelection],
    handoffs: [
      { kind: 'ride' as const, provider: 'uber' as const, dropoff, booked: true, bookedFor: pickup },
      { kind: 'car' as const, provider: 'zipcar' as const },
      { kind: 'ride' as const, provider: 'uber' as const, dropoff },
    ],
  };
  await caller().plans.createWithBookables(input);
  const items = store.state.plan!.items;
  assert.deepEqual(items.map((i: any) => [i.title, i.position]), [
    ['Coffee', 0], ['Ride to Corner Cafe · Uber', 1], ['Car near Midtown · Zipcar', 2],
  ], 'a repeated line is created once');
  const [, ride, car] = items;
  assert.deepEqual([ride.needKind, ride.capability, ride.status, ride.handoffProvider, ride.handoffLat], ['mobility', 'details', 'available', 'uber', 33.75]);
  assert.ok(ride.guestBookedAt instanceof Date, 'booked during Start plan is the guest\u2019s report');
  assert.equal(ride.guestBookedFor.toISOString(), pickup.toISOString());
  assert.deepEqual([car.guestBookedAt, car.guestBookedFor, car.handoffLabel], [null, null, null]);

  // A retry with the same key writes nothing; a different set of lines is a different request.
  const state = structuredClone(store.state);
  await caller().plans.createWithBookables(input);
  assert.deepEqual(store.state, state);
  await assert.rejects(caller().plans.createWithBookables({ ...input, handoffs: [] }), { code: 'CONFLICT' });
  await assert.rejects(caller().plans.createWithBookables({ ...input, handoffs: [{ kind: 'car', provider: 'empower' as any }] }));
});
