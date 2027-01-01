import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { createCallerFactory } from './trpc';
import { appRouter } from './router';
import { config } from '../config';
import { db } from '../lib/db';
import { stripeHandle } from '../vendor/payout';
import type { Context } from './context';

const createCaller = createCallerFactory(appRouter);
// Nobody has blocked anybody unless a test says so.
(db.userBlock as any).findMany = async () => [];
(db.userBlock as any).findFirst = async () => null;
const hostContext: Context = { user: { userId: 'host-user', email: 'update@bytspot.com' }, clientRateLimitKey: 'test-control-host' };
const guestContext: Context = { user: { userId: 'guest-user', email: 'guest@bytspot.com' }, clientRateLimitKey: 'test-control-guest' };
const credential = 'A'.repeat(43);
const idempotencyKey = '00000000-0000-4000-8000-000000000011';
const partyEndsAt = new Date(Date.now() + 4 * 60 * 60 * 1000);
const publishedParty = { id: 'party-1', hostUserId: 'host-user', status: 'published', title: 'First Listen', capacity: 80, admissionPaused: false, accessMode: 'free-rsvp', showOnDiscover: false, startsAt: new Date(Date.now() + 60 * 60 * 1000), endsAt: partyEndsAt, shareLinkExpiresAt: null, closedAt: null, passCode: 'BYT-EXISTING' };
const party = db.party as any;
const partyGuest = db.partyGuest as any;
const user = db.user as any;
const feedback = db.feedback as any;
const prisma = db as any;

function caller(context = hostContext) {
  return createCaller(context);
}

beforeEach(() => {
  party.findFirst = async () => publishedParty;
  // Alert recipients resolve through party.findUnique; unstubbed, the
  // fire-and-forget dispatch escaped into real Prisma after the assertions.
  party.findUnique = async () => null;
  party.findMany = async () => [];
  party.count = async () => 0;
  (db.hostPayoutAccount as any).findUnique = async () => ({ status: 'active' });
  party.updateMany = async () => ({ count: 1 });
  partyGuest.count = async () => 0;
  (db.partyCheckout as any).findMany = async () => [];
  partyGuest.findMany = async () => [];
  partyGuest.findUnique = async () => null;
  partyGuest.findFirst = async () => null;
  partyGuest.update = async ({ data }: any) => ({ id: 'guest-1', ...data });
  partyGuest.updateMany = async () => ({ count: 1 });
  partyGuest.upsert = async ({ create }: any) => ({ id: 'guest-1', ...create });
  user.findUnique = async () => ({ membershipTier: 'green' });
  feedback.aggregate = async () => ({ _avg: { rating: null }, _count: { _all: 0 } });
  prisma.$transaction = async (callback: any) => callback({ party, partyGuest });
});

test('Hosted rooms list is authenticated and returns only this host\'s published parties', async () => {
  const publicCaller = createCaller({ user: null, clientRateLimitKey: 'test-control-anon' });
  await assert.rejects(() => publicCaller.events.control.hosted(), { code: 'UNAUTHORIZED' });

  let listedWhere: any;
  party.findMany = async ({ where, take }: any) => {
    listedWhere = where;
    // Over-fetched so the closed and stale rooms filtered out in memory do
    // not eat into the page the host actually sees.
    assert.equal(take, 100);
    return [{
      id: 'party-1', title: 'First Listen', venueName: 'The Basement',
      startsAt: publishedParty.startsAt, endsAt: publishedParty.endsAt,
      admissionPaused: false, shareLinkExpiresAt: null, closedAt: null, passCode: 'BYT-EXISTING', capacity: 80,
      recapPublishedAt: null, media: [],
    }];
  };
  const { parties } = await caller().events.control.hosted();
  assert.deepEqual(listedWhere, { hostUserId: 'host-user', status: 'published', closedAt: null });
  assert.equal(parties.length, 1);
  assert.equal(parties[0].id, 'party-1');
  assert.equal(parties[0].title, 'First Listen');
  assert.equal(parties[0].venueName, 'The Basement');
  assert.equal(parties[0].shareLinkExpiresAt, partyEndsAt.toISOString());
  assert.equal(parties[0].shareLinkExpired, false);
  assert.equal(parties[0].shareUrl, 'https://bytspot.app/party/party-1');
  assert.equal(parties[0].passCode, 'BYT-EXISTING');
  assert.equal(parties[0].closedAt, null);
});

const roomRow = (over: Record<string, unknown> = {}) => ({
  id: 'party-1', title: 'First Listen', venueName: 'The Basement',
  startsAt: publishedParty.startsAt, endsAt: partyEndsAt,
  admissionPaused: false, shareLinkExpiresAt: null, closedAt: null,
  passCode: 'BYT-EXISTING', capacity: 80, recapPublishedAt: null, media: [], ...over,
});

test('Closing a room hides it from the console and expires the link without touching status', async () => {
  const publicCaller = createCaller({ user: null, clientRateLimitKey: 'test-control-anon' });
  await assert.rejects(() => publicCaller.events.control.close({ partyId: 'party-1' }), { code: 'UNAUTHORIZED' });

  // A party this host does not own is indistinguishable from a missing one.
  party.findFirst = async () => null;
  await assert.rejects(() => caller(guestContext).events.control.close({ partyId: 'party-1' }), { code: 'NOT_FOUND' });

  party.findFirst = async () => publishedParty;
  let written: any;
  party.updateMany = async ({ where, data }: any) => { written = { where, data }; return { count: 1 }; };
  const closed = await caller().events.control.close({ partyId: 'party-1' });
  assert.equal(closed.partyId, 'party-1');
  assert.ok(closed.closedAt);
  // Status is deliberately left alone: every other party query reads
  // `published`, so a terminal status would revoke every confirmed pass.
  assert.equal(written.data.status, undefined);
  assert.equal(written.where.status, 'published');
  assert.equal(written.where.closedAt, null);
  assert.deepEqual(written.data.closedAt, written.data.shareLinkExpiresAt);
  assert.ok(written.data.closedAt.getTime() <= Date.now());
});

test('Close is idempotent and a closed room moves to the closed list', async () => {
  const closedAt = new Date(Date.now() - 60 * 60 * 1000);
  party.findFirst = async () => ({ ...publishedParty, closedAt });
  let updated = false;
  party.updateMany = async () => { updated = true; return { count: 1 }; };
  const again = await caller().events.control.close({ partyId: 'party-1' });
  assert.equal(again.closedAt, closedAt.toISOString());
  assert.equal(updated, false, 'closing an already-closed room must not write again');

  party.findMany = async ({ where }: any) => (where.closedAt === null ? [] : [roomRow({ closedAt })]);
  assert.deepEqual((await caller().events.control.hosted()).parties, []);
  const closedList = (await caller().events.control.closedRooms()).parties;
  assert.equal(closedList.length, 1);
  assert.equal(closedList[0].closedAt, closedAt.toISOString());
});

test('A closed room reports staged and published recap photos as separate facts', async () => {
  const closedAt = new Date(Date.now() - 60_000);
  const closedWith = (over: Record<string, unknown>) => {
    party.findMany = async ({ where }: any) => (where.closedAt === null ? [] : [roomRow({ closedAt, ...over })]);
    return caller().events.control.closedRooms();
  };

  // No album at all.
  let room = (await closedWith({})).parties[0];
  assert.equal(room.recapPhotoCount, 0);
  assert.equal(room.recapPublished, false);

  // Staged but never published: the host has photos, the guests have nothing.
  room = (await closedWith({ media: [{ id: 'media-1' }, { id: 'media-2' }] })).parties[0];
  assert.equal(room.recapPhotoCount, 2);
  assert.equal(room.recapPublished, false, 'uploading is not publishing');

  // Published: the same photos, now readable by the guests the door admitted.
  room = (await closedWith({ media: [{ id: 'media-1' }, { id: 'media-2' }], recapPublishedAt: new Date() })).parties[0];
  assert.equal(room.recapPhotoCount, 2);
  assert.equal(room.recapPublished, true);

  // An unpublish leaves the photos staged rather than deleting them.
  room = (await closedWith({ media: [{ id: 'media-1' }] })).parties[0];
  assert.equal(room.recapPhotoCount, 1);
  assert.equal(room.recapPublished, false);
});

test('A room whose link died over a day ago leaves the console without being closed', async () => {
  const dayMs = 24 * 60 * 60 * 1000;
  const roomsFor = (where: any, openRows: any[]) => (where.closedAt === null ? openRows : []);
  // Still visible while the link has been dead under a day, so a late-running
  // party never vanishes mid-event.
  party.findMany = async ({ where }: any) => roomsFor(where, [roomRow({ shareLinkExpiresAt: new Date(Date.now() - dayMs / 2) })]);
  assert.equal((await caller().events.control.hosted()).parties.length, 1);
  assert.deepEqual((await caller().events.control.closedRooms()).parties, []);

  party.findMany = async ({ where }: any) => roomsFor(where, [roomRow({ shareLinkExpiresAt: new Date(Date.now() - dayMs - 60_000) })]);
  assert.deepEqual((await caller().events.control.hosted()).parties, []);
  const stale = (await caller().events.control.closedRooms()).parties;
  assert.equal(stale.length, 1);
  assert.equal(stale[0].closedAt, null, 'stale rooms are derived, never written');
});

test('Reopen clears the close and restores the default link policy', async () => {
  party.findFirst = async () => ({ ...publishedParty, closedAt: new Date() });
  let written: any;
  party.updateMany = async ({ data, where }: any) => { written = { data, where }; return { count: 1 }; };
  const reopened = await caller().events.control.reopen({ partyId: 'party-1' });
  assert.equal(written.data.closedAt, null);
  assert.equal(written.data.shareLinkExpiresAt, null, 'reopen restores the default, it does not mint a new window');
  assert.deepEqual(written.where.closedAt, { not: null });
  assert.equal(reopened.closedAt, null);
  assert.equal(reopened.shareLinkExpiresAt, partyEndsAt.toISOString());

  const publicCaller = createCaller({ user: null, clientRateLimitKey: 'test-control-anon' });
  await assert.rejects(() => publicCaller.events.control.reopen({ partyId: 'party-1' }), { code: 'UNAUTHORIZED' });
});

test('Reopen on an already-open room does not clear a custom share-link expiry', async () => {
  const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
  party.findFirst = async () => ({ ...publishedParty, closedAt: null, shareLinkExpiresAt: future });
  let wrote = false;
  party.updateMany = async () => { wrote = true; return { count: 1 }; };
  const result = await caller().events.control.reopen({ partyId: 'party-1' });
  assert.equal(wrote, false);
  assert.equal(result.closedAt, null);
  assert.equal(result.shareLinkExpiresAt, future.toISOString());
  assert.equal(result.shareLinkExpired, false);
});

test('An older closed room still appears in closedRooms when 100 newer rooms are open', async () => {
  const closedAt = new Date(Date.now() - 60 * 60 * 1000);
  const olderClosed = roomRow({ id: 'party-old', closedAt, startsAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) });
  const openRooms = Array.from({ length: 100 }, (_, index) => roomRow({
    id: `party-open-${index}`,
    startsAt: new Date(Date.now() + (100 - index) * 60 * 60 * 1000),
  }));
  party.findMany = async ({ where }: any) => (where.closedAt === null ? openRooms : [olderClosed]);
  const closedList = (await caller().events.control.closedRooms()).parties;
  assert.equal(closedList.some((row) => row.id === 'party-old'), true);
  assert.equal(closedList[0].id, 'party-old');
});

test('Party Control routes require authentication and host ownership', async () => {
  const publicCaller = createCaller({ user: null, clientRateLimitKey: 'test-control-anon' });
  await assert.rejects(() => publicCaller.events.control.summary({ partyId: 'party-1' }), { code: 'UNAUTHORIZED' });

  let firstWhere: any;
  party.findFirst = async ({ where }: any) => {
    firstWhere = where;
    return null;
  };
  await assert.rejects(() => caller(guestContext).events.control.summary({ partyId: 'party-1' }), { code: 'NOT_FOUND' });
  assert.deepEqual(firstWhere, { id: 'party-1', hostUserId: 'guest-user', status: 'published' });
  await assert.rejects(() => caller(guestContext).events.control.guests({ partyId: 'party-1', status: 'all' }), { code: 'NOT_FOUND' });
  await assert.rejects(() => caller(guestContext).events.control.decide({ partyId: 'party-1', guestId: 'guest-1', decision: 'approved' }), { code: 'NOT_FOUND' });
  await assert.rejects(() => caller(guestContext).events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential }), { code: 'NOT_FOUND' });
});

test('Summary derives counts from PartyGuest rows in the iOS shape', async () => {
  const counts: Record<string, number> = { granted: 41, pending: 6, 'checked-in': 12 };
  partyGuest.count = async ({ where }: any) => where.accessGranted ? counts.granted : counts[where.status];
  const summary = await caller().events.control.summary({ partyId: 'party-1' });
  assert.deepEqual(summary, {
    partyId: 'party-1', title: 'First Listen', admissionPaused: false,
    capacity: 80, confirmed: 41, spacesRemaining: 39, pending: 6, checkedIn: 12,
    shareUrl: 'https://bytspot.app/party/party-1', passCode: 'BYT-EXISTING',
    shareLinkExpiresAt: partyEndsAt.toISOString(), shareLinkExpired: false, shareLinkExpiryIsDefault: true, closedAt: null,
    door: 'open', showOnDiscover: true, startsAt: publishedParty.startsAt.toISOString(), endsAt: partyEndsAt.toISOString(), music: null, feedback: { count: 0, average: null }, payout: { state: 'sent', amountCents: 0, currency: 'usd', dueAt: null, sentAt: null },
  });

  // Missing pass codes stay null — Control retrieves the issued code, it never mints a new one.
  party.findFirst = async () => ({ ...publishedParty, passCode: null });
  const withoutCode = await caller().events.control.summary({ partyId: 'party-1' });
  assert.equal(withoutCode.shareUrl, 'https://bytspot.app/party/party-1');
  assert.equal(withoutCode.passCode, null);
});

test('Summary carries the Discover listing and only the feedback count and average', async () => {
  party.findFirst = async () => ({ ...publishedParty, accessMode: 'private-approval', showOnDiscover: false });
  let asked: any;
  feedback.aggregate = async (args: any) => { asked = args; return { _avg: { rating: 4.333 }, _count: { _all: 3 } }; };
  const summary = await caller().events.control.summary({ partyId: 'party-1' });
  assert.equal(summary.door, 'approval');
  assert.equal(summary.showOnDiscover, false);
  assert.deepEqual(summary.feedback, { count: 3, average: 4.3 });
  // An aggregate, never rows: no note or member identity can reach the host.
  assert.deepEqual(Object.keys(asked).sort(), ['_avg', '_count', 'where']);
  assert.deepEqual(asked.where, { targetKind: 'party', targetId: 'party-1', user: { suspendedAt: null } });
});

test('setShowOnDiscover is host-only and only means something for an approval door', async () => {
  const publicCaller = createCaller({ user: null, clientRateLimitKey: 'test-control-anon' });
  await assert.rejects(() => publicCaller.events.control.setShowOnDiscover({ partyId: 'party-1', show: true }), { code: 'UNAUTHORIZED' });
  party.findFirst = async ({ where }: any) => where.hostUserId === 'host-user' ? { ...publishedParty, accessMode: 'private-approval' } : null;
  await assert.rejects(() => caller(guestContext).events.control.setShowOnDiscover({ partyId: 'party-1', show: true }), { code: 'NOT_FOUND' });

  let written: any;
  party.updateMany = async (args: any) => { written = args; return { count: 1 }; };
  assert.deepEqual(await caller().events.control.setShowOnDiscover({ partyId: 'party-1', show: true }), { partyId: 'party-1', showOnDiscover: true });
  assert.deepEqual(written.data, { showOnDiscover: true });
  assert.equal(written.where.hostUserId, 'host-user');
  assert.equal(written.where.accessMode, 'private-approval');

  party.findFirst = async () => publishedParty;
  await assert.rejects(() => caller().events.control.setShowOnDiscover({ partyId: 'party-1', show: true }), { code: 'BAD_REQUEST' });
});

test('setMusic is host-only, keeps the set inside the Party, and null clears it', async () => {
  const publicCaller = createCaller({ user: null, clientRateLimitKey: 'test-control-anon' });
  const music = { kind: 'dj' as const, genres: ['afrobeats' as const, 'amapiano' as const] };
  await assert.rejects(() => publicCaller.events.control.setMusic({ partyId: 'party-1', music }), { code: 'UNAUTHORIZED' });
  party.findFirst = async ({ where }: any) => where.hostUserId === 'host-user' ? publishedParty : null;
  await assert.rejects(() => caller(guestContext).events.control.setMusic({ partyId: 'party-1', music }), { code: 'NOT_FOUND' });

  let written: any;
  party.updateMany = async (args: any) => { written = args; return { count: 1 }; };
  const setStartsAt = new Date(publishedParty.startsAt.getTime() + 30 * 60 * 1000).toISOString();
  const result = await caller().events.control.setMusic({ partyId: 'party-1', music: { ...music, setStartsAt } });
  assert.deepEqual(result, { partyId: 'party-1', music: { kind: 'dj', genres: ['afrobeats', 'amapiano'], setStartsAt } });
  assert.deepEqual(written.data, { musicKind: 'dj', musicGenres: ['afrobeats', 'amapiano'], musicSetStartsAt: new Date(setStartsAt) });
  // The write is pinned to the times the set was checked against.
  assert.equal(written.where.hostUserId, 'host-user');
  assert.deepEqual(written.where.startsAt, publishedParty.startsAt);
  assert.deepEqual(written.where.endsAt, publishedParty.endsAt);

  const tooEarly = new Date(publishedParty.startsAt.getTime() - 60_000).toISOString();
  await assert.rejects(() => caller().events.control.setMusic({ partyId: 'party-1', music: { ...music, setStartsAt: tooEarly } }), { code: 'BAD_REQUEST', message: /before the Party/ });
  const afterEnd = new Date(partyEndsAt.getTime() + 60_000).toISOString();
  await assert.rejects(() => caller().events.control.setMusic({ partyId: 'party-1', music: { ...music, setStartsAt: afterEnd } }), { code: 'BAD_REQUEST', message: /before the Party ends/ });
  await assert.rejects(() => caller().events.control.setMusic({ partyId: 'party-1', music: { kind: 'dj', genres: ['jazz', 'house', 'latin'] } as any }), { code: 'BAD_REQUEST' });
  await assert.rejects(() => caller().events.control.setMusic({ partyId: 'party-1', music: { kind: 'karaoke', genres: ['jazz'] } as any }), { code: 'BAD_REQUEST' });

  assert.deepEqual(await caller().events.control.setMusic({ partyId: 'party-1', music: null }), { partyId: 'party-1', music: null });
  assert.deepEqual(written.data, { musicKind: null, musicGenres: [], musicSetStartsAt: null });

  party.updateMany = async () => ({ count: 0 });
  await assert.rejects(() => caller().events.control.setMusic({ partyId: 'party-1', music }), { code: 'CONFLICT' });
});

test('Guest list projects person fields and infers source from ticket tier', async () => {
  partyGuest.findMany = async () => [
    { id: 'guest-1', status: 'rsvp', ticketTierName: null, checkedInAt: null, accessGranted: false, user: { id: 'user-1', name: 'Ada', profileImage: null } },
    { id: 'guest-2', status: 'checked-in', ticketTierName: 'First Drop', checkedInAt: new Date('2026-08-10T21:00:00Z'), accessGranted: true, user: { id: 'user-2', name: null, profileImage: 'img' } },
  ];
  const { guests } = await caller().events.control.guests({ partyId: 'party-1', status: 'all' });
  assert.deepEqual(guests[0], {
    id: 'guest-1', status: 'rsvp', source: 'rsvp', ticketTierName: null, checkedInAt: null, accessGranted: false,
    person: { userId: 'user-1', name: 'Ada', profileImage: null },
  });
  assert.equal(guests[1].source, 'ticket');
  assert.equal(guests[1].checkedInAt, '2026-08-10T21:00:00.000Z');
  assert.equal(guests[1].person.name, 'Bytspot member');
});

test('Guest list reports access separately from status, so a paid guest who lost access is not counted as holding one', async () => {
  // Both paid. Only one still holds a pass: a refund-required guest paid and
  // was then revoked, and must never be mistaken for an admitted guest.
  partyGuest.findMany = async () => [
    { id: 'guest-1', status: 'ticketed', ticketTierName: 'First Drop', checkedInAt: null, accessGranted: true, user: { id: 'user-1', name: 'Ada', profileImage: null } },
    { id: 'guest-2', status: 'refund-required', ticketTierName: 'First Drop', checkedInAt: null, accessGranted: false, user: { id: 'user-2', name: 'Kofi', profileImage: null } },
  ];
  const { guests } = await caller().events.control.guests({ partyId: 'party-1', status: 'all' });
  assert.deepEqual(guests.map((guest: any) => [guest.status, guest.source, guest.accessGranted]), [
    ['ticketed', 'ticket', true],
    ['refund-required', 'ticket', false],
  ]);
});

test('setAdmissionPaused updates only a host-owned published Party', async () => {
  let updated: any;
  party.updateMany = async (input: any) => {
    updated = input;
    return { count: 1 };
  };
  assert.deepEqual(await caller().events.control.setAdmissionPaused({ partyId: 'party-1', paused: true }), { partyId: 'party-1', admissionPaused: true });
  assert.deepEqual(updated.where, { id: 'party-1', hostUserId: 'host-user', status: 'published' });
  assert.deepEqual(updated.data, { admissionPaused: true });

  party.updateMany = async () => ({ count: 0 });
  await assert.rejects(() => caller().events.control.setAdmissionPaused({ partyId: 'party-1', paused: false }), { code: 'NOT_FOUND' });
});

test('RSVP creation rejects new guests while admission is paused', async () => {
  party.findFirst = async () => ({ ...publishedParty, accessMode: 'free-rsvp', requiredMembershipTier: 'green', admissionPaused: true, host: { name: 'Host' }, media: [] });
  await assert.rejects(() => caller(guestContext).events.rsvp.create({ partyId: 'party-1', idempotencyKey }), { code: 'CONFLICT' });

  // A guest whose access was already granted still resolves their pass.
  partyGuest.findUnique = async () => ({ id: 'guest-1', status: 'rsvp', accessGranted: true });
  const existing = await caller(guestContext).events.rsvp.create({ partyId: 'party-1', idempotencyKey });
  assert.deepEqual(existing, { status: 'rsvp', accessGranted: true });
});

test('decide approves or declines only pending guests and enforces capacity', async () => {
  partyGuest.findFirst = async () => ({ id: 'guest-1', partyId: 'party-1', status: 'rsvp' });
  await assert.rejects(() => caller().events.control.decide({ partyId: 'party-1', guestId: 'guest-1', decision: 'approved' }), { code: 'CONFLICT' });

  partyGuest.findFirst = async () => ({ id: 'guest-1', partyId: 'party-1', status: 'pending' });
  partyGuest.count = async () => 80;
  await assert.rejects(() => caller().events.control.decide({ partyId: 'party-1', guestId: 'guest-1', decision: 'approved' }), { code: 'CONFLICT' });

  partyGuest.count = async () => 10;
  let updateData: any;
  partyGuest.update = async ({ data }: any) => {
    updateData = data;
    return { id: 'guest-1', ...data };
  };
  assert.deepEqual(await caller().events.control.decide({ partyId: 'party-1', guestId: 'guest-1', decision: 'approved' }), {
    guestId: 'guest-1', status: 'approved', accessGranted: true,
  });
  assert.deepEqual(updateData, { status: 'approved', accessGranted: true });

  assert.deepEqual(await caller().events.control.decide({ partyId: 'party-1', guestId: 'guest-1', decision: 'declined' }), {
    guestId: 'guest-1', status: 'declined', accessGranted: false,
  });
});

test('decide never touches a guest row from another Party', async () => {
  let guestWhere: any;
  partyGuest.findFirst = async ({ where }: any) => {
    guestWhere = where;
    return null;
  };
  await assert.rejects(() => caller().events.control.decide({ partyId: 'party-1', guestId: 'foreign-guest', decision: 'approved' }), { code: 'NOT_FOUND' });
  assert.deepEqual(guestWhere, { id: 'foreign-guest', partyId: 'party-1' });
});

test('checkIn validates the credential format before any lookup', async () => {
  partyGuest.findUnique = async () => { throw new Error('must not query with an invalid credential'); };
  await assert.rejects(() => caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: 'short' }));
  await assert.rejects(() => caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: `${'A'.repeat(42)}=` }));
});

test('checkIn consumes a credential exactly once and only for this Party', async () => {
  partyGuest.findUnique = async () => null;
  await assert.rejects(() => caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential }), { code: 'NOT_FOUND' });

  partyGuest.findUnique = async () => ({ id: 'guest-1', partyId: 'other-party', status: 'rsvp', accessGranted: true, user: { name: 'Ada' } });
  await assert.rejects(() => caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential }), { code: 'NOT_FOUND' });

  partyGuest.findUnique = async () => ({ id: 'guest-1', partyId: 'party-1', status: 'rsvp', accessGranted: false, user: { name: 'Ada' } });
  await assert.rejects(() => caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential }), { code: 'NOT_FOUND' });

  partyGuest.findUnique = async () => ({ id: 'guest-1', partyId: 'party-1', status: 'checked-in', accessGranted: true, user: { name: 'Ada' } });
  await assert.rejects(() => caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential }), { code: 'CONFLICT' });

  partyGuest.findUnique = async () => ({ id: 'guest-1', partyId: 'party-1', status: 'rsvp', accessGranted: true, user: { name: 'Ada' } });
  let updated: any;
  partyGuest.updateMany = async (input: any) => {
    updated = input;
    return { count: 1 };
  };
  assert.deepEqual(await caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential }), { status: 'checked-in', guestName: 'Ada' });
  assert.deepEqual(updated.where, { id: 'guest-1', status: { not: 'checked-in' }, accessGranted: true });
  assert.equal(updated.data.status, 'checked-in');
  assert.ok(updated.data.checkedInAt instanceof Date);

  partyGuest.updateMany = async () => ({ count: 0 });
  await assert.rejects(() => caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential }), { code: 'CONFLICT' });
});

test('attendeeCredential is only issued to the authorized guest and is a stable 43-char base64url value', async () => {
  party.findFirst = async () => ({ id: 'party-1' });
  partyGuest.findUnique = async () => null;
  await assert.rejects(() => caller(guestContext).events.pass.attendeeCredential({ partyId: 'party-1' }), { code: 'FORBIDDEN' });

  partyGuest.findUnique = async () => ({ id: 'guest-1', status: 'pending', accessGranted: false, credential: null });
  await assert.rejects(() => caller(guestContext).events.pass.attendeeCredential({ partyId: 'party-1' }), { code: 'FORBIDDEN' });

  partyGuest.findUnique = async () => ({ id: 'guest-1', status: 'rsvp', accessGranted: true, credential: null });
  let issuedWhere: any;
  let issuedCredential = '';
  partyGuest.updateMany = async ({ where, data }: any) => {
    issuedWhere = where;
    issuedCredential = data.credential;
    return { count: 1 };
  };
  const issued = await caller(guestContext).events.pass.attendeeCredential({ partyId: 'party-1' });
  assert.equal(issued.partyId, 'party-1');
  assert.equal(issued.attendeeCredential, issuedCredential);
  assert.match(issued.attendeeCredential, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(issuedWhere, { id: 'guest-1', credential: null });

  // A previously issued credential is returned unchanged.
  partyGuest.findUnique = async () => ({ id: 'guest-1', status: 'rsvp', accessGranted: true, credential });
  partyGuest.updateMany = async () => { throw new Error('must not reissue an existing credential'); };
  assert.deepEqual(await caller(guestContext).events.pass.attendeeCredential({ partyId: 'party-1' }), { partyId: 'party-1', attendeeCredential: credential });
});

test('attendeeCredential returns the concurrently issued value after losing the race', async () => {
  let findCalls = 0;
  partyGuest.findUnique = async () => {
    findCalls += 1;
    return findCalls === 1
      ? { id: 'guest-1', status: 'rsvp', accessGranted: true, credential: null }
      : { id: 'guest-1', status: 'rsvp', accessGranted: true, credential };
  };
  partyGuest.updateMany = async () => ({ count: 0 });
  party.findFirst = async () => ({ id: 'party-1' });
  assert.deepEqual(await caller(guestContext).events.pass.attendeeCredential({ partyId: 'party-1' }), { partyId: 'party-1', attendeeCredential: credential });
});

// The alert is a courtesy on top of a completed mutation, so it lands after
// the mutation resolves. Let the fire-and-forget dispatch settle.
const settleAlerts = async () => { for (let turn = 0; turn < 8; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

test('a decision reaches the decided guest, and a refused decision reaches nobody', async () => {
  const pushDevice = db.iOSPushDevice as any;
  const targeted: string[][] = [];
  pushDevice.findMany = async ({ where }: any) => { targeted.push(where.userId.in); return []; };
  partyGuest.findFirst = async () => ({ id: 'guest-1', partyId: 'party-1', status: 'pending', userId: 'guest-user' });
  partyGuest.findUnique = async () => ({ userId: 'guest-user' });
  partyGuest.update = async ({ data }: any) => ({ id: 'guest-1', userId: 'guest-user', ...data });
  party.findUnique = async () => ({ hostUserId: 'host-user', status: 'published' });

  await caller().events.control.decide({ partyId: 'party-1', guestId: 'guest-1', decision: 'approved' });
  await settleAlerts();
  assert.deepEqual(targeted, [['guest-user']]);

  await caller().events.control.decide({ partyId: 'party-1', guestId: 'guest-1', decision: 'declined' });
  await settleAlerts();
  // A decline is still owed to the guest it declined.
  assert.deepEqual(targeted, [['guest-user'], ['guest-user']]);

  // A mutation that did not happen must not ring anyone.
  partyGuest.findFirst = async () => ({ id: 'guest-1', partyId: 'party-1', status: 'rsvp', userId: 'guest-user' });
  await assert.rejects(() => caller().events.control.decide({ partyId: 'party-1', guestId: 'guest-1', decision: 'approved' }), { code: 'CONFLICT' });
  await settleAlerts();
  assert.equal(targeted.length, 2);
});

test('a door arrival reaches the host, and a repeat check-in reaches nobody', async () => {
  const pushDevice = db.iOSPushDevice as any;
  const targeted: string[][] = [];
  pushDevice.findMany = async ({ where }: any) => { targeted.push(where.userId.in); return []; };
  partyGuest.findUnique = async () => ({ id: 'guest-1', partyId: 'party-1', status: 'rsvp', accessGranted: true, user: { name: 'Ada' } });
  party.findUnique = async () => ({ hostUserId: 'host-user', status: 'published' });

  await caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential });
  await settleAlerts();
  assert.deepEqual(targeted, [['host-user']]);

  partyGuest.updateMany = async () => ({ count: 0 });
  await assert.rejects(() => caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential }), { code: 'CONFLICT' });
  await settleAlerts();
  assert.equal(targeted.length, 1);
});

test('The door and the decision both run at serializable isolation', async () => {
  // Asserted per path, not once: the isolation level is what stops two
  // concurrent scans consuming the same credential, and each caller sets it.
  const levels: unknown[] = [];
  prisma.$transaction = async (callback: any, options: any) => {
    levels.push(options?.isolationLevel);
    return callback({ party, partyGuest });
  };

  partyGuest.findFirst = async () => ({ id: 'guest-1', partyId: 'party-1', status: 'pending', userId: 'guest-user' });
  await caller().events.control.decide({ partyId: 'party-1', guestId: 'guest-1', decision: 'approved' });

  partyGuest.findUnique = async () => ({ id: 'guest-1', partyId: 'party-1', status: 'rsvp', accessGranted: true, user: { name: 'Ada' } });
  await caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential });

  assert.deepEqual(levels, ['Serializable', 'Serializable']);
});

test('REA X2: cancelling a party closes it, expires the link and refunds every paid guest once', async () => {
  const originalClient = stripeHandle.client;
  const refunds: any[] = [];
  stripeHandle.client = () => ({ refunds: { create: async (params: any, options: any) => { refunds.push({ params, options }); return { id: 're_1' }; } } }) as any;
  const checkout = { id: 'co-1', partyId: 'party-1', partyGuestId: 'guest-1', userId: 'guest-user', ticketTierName: 'GA', sessionId: null, status: 'completed', paymentIntentId: 'pi_1' };
  const partyCheckout = db.partyCheckout as any;
  partyCheckout.findMany = async ({ where }: any) => (where.status.in.includes(checkout.status) ? [{ id: checkout.id }] : []);
  partyCheckout.findUnique = async () => ({ ...checkout });
  partyCheckout.updateMany = async ({ data }: any) => { Object.assign(checkout, data); return { count: 1 }; };
  prisma.$transaction = async (callback: any) => callback({ party, partyGuest, partyCheckout, partySessionClaim: { updateMany: async () => ({ count: 0 }) }, partySession: { updateMany: async () => ({ count: 0 }) } });
  let written: any;
  party.updateMany = async (input: any) => { written = input; return { count: 1 }; };
  try {
    await assert.rejects(() => createCaller({ user: null, clientRateLimitKey: 'test-cancel-anon' }).events.control.cancel({ partyId: 'party-1' }), { code: 'UNAUTHORIZED' });
    const result = await createCaller({ ...hostContext, clientRateLimitKey: 'test-cancel-host' }).events.control.cancel({ partyId: 'party-1', reason: 'Venue fell through' });
    assert.ok(written.data.cancelledAt instanceof Date);
    assert.deepEqual(written.data.shareLinkExpiresAt, written.data.cancelledAt);
    assert.deepEqual(result.refunds, { refunded: 1, skipped: 0, failed: 0 });
    assert.equal(refunds[0].options.idempotencyKey, 'party-refund:co-1');
    assert.equal(checkout.status, 'refunded');
    // A retry finds nothing left to refund.
    const again = await createCaller({ ...hostContext, clientRateLimitKey: 'test-cancel-host' }).events.control.cancel({ partyId: 'party-1' });
    assert.deepEqual(again.refunds, { refunded: 0, skipped: 0, failed: 0 });
    assert.equal(refunds.length, 1);
  } finally {
    stripeHandle.client = originalClient;
  }
});

test('REA X2: closing a party that has not been delivered refunds paid guests', async () => {
  const originalClient = stripeHandle.client;
  const refunds: any[] = [];
  stripeHandle.client = () => ({ refunds: { create: async (params: any, options: any) => { refunds.push({ params, options }); return { id: 're_1' }; } } }) as any;
  const checkout = { id: 'co-1', partyId: 'party-1', partyGuestId: 'guest-1', userId: 'guest-user', ticketTierName: 'GA', sessionId: null, status: 'completed', paymentIntentId: 'pi_1' };
  const partyCheckout = db.partyCheckout as any;
  partyCheckout.findMany = async ({ where }: any) => (where.status.in.includes(checkout.status) ? [{ id: checkout.id }] : []);
  partyCheckout.findUnique = async () => ({ ...checkout });
  partyCheckout.updateMany = async ({ data }: any) => { Object.assign(checkout, data); return { count: 1 }; };
  prisma.$transaction = async (callback: any) => callback({ party, partyGuest, partyCheckout, partySessionClaim: { updateMany: async () => ({ count: 0 }) }, partySession: { updateMany: async () => ({ count: 0 }) } });
  try {
    const result = await createCaller({ ...hostContext, clientRateLimitKey: 'test-close-refund' }).events.control.close({ partyId: 'party-1' });
    assert.ok(result.closedAt);
    assert.deepEqual(result.refunds, { refunded: 1, skipped: 0, failed: 0 });
    assert.equal(refunds[0].options.idempotencyKey, 'party-refund:co-1');
    assert.equal(checkout.status, 'refunded');
    // A retry (already closed, still before endsAt, no check-in) does not refund twice.
    party.findFirst = async () => ({ ...publishedParty, closedAt: new Date(result.closedAt) });
    const again = await createCaller({ ...hostContext, clientRateLimitKey: 'test-close-refund' }).events.control.close({ partyId: 'party-1' });
    assert.deepEqual(again.refunds, { refunded: 0, skipped: 0, failed: 0 });
    assert.equal(refunds.length, 1);
  } finally {
    stripeHandle.client = originalClient;
  }
});

test('REA X2: closing after a check-in or after the party ends keeps the money', async () => {
  const originalClient = stripeHandle.client;
  let called = 0;
  stripeHandle.client = () => { called += 1; return { refunds: { create: async () => ({ id: 're_x' }) } } as any; };
  try {
    partyGuest.count = async () => 1;
    const afterCheckIn = await createCaller({ ...hostContext, clientRateLimitKey: 'test-close-keep-1' }).events.control.close({ partyId: 'party-1' });
    assert.deepEqual(afterCheckIn.refunds, { refunded: 0, skipped: 0, failed: 0 });
    assert.equal(called, 0);

    partyGuest.count = async () => 0;
    party.findFirst = async () => ({ ...publishedParty, startsAt: new Date(Date.now() - 5 * 60 * 60 * 1000), endsAt: new Date(Date.now() - 60 * 1000), closedAt: null });
    const afterEnd = await createCaller({ ...hostContext, clientRateLimitKey: 'test-close-keep-2' }).events.control.close({ partyId: 'party-1' });
    assert.deepEqual(afterEnd.refunds, { refunded: 0, skipped: 0, failed: 0 });
    assert.equal(called, 0);
  } finally {
    stripeHandle.client = originalClient;
  }
});

test('REA P1: with age gates on, approve and check-in re-check age and licence', async () => {
  const previous = config.ageGateEnforced;
  Object.assign(config, { ageGateEnforced: true });
  const partySession = db.partySession as any;
  const vendorSeller = db.vendorSeller as any;
  party.findFirst = async () => ({ ...publishedParty, templateConfig: { kind: 'standard', hostAge: '21-plus' } });
  partySession.findMany = async () => [{ sellerId: 'seller-1', bottleCount: 2 }];
  try {
    partyGuest.findFirst = async () => ({ id: 'guest-1', partyId: 'party-1', status: 'pending', userId: 'guest-user' });
    user.findUnique = async () => ({ membershipTier: 'green', birthDate: null, ageConfirmedAt: new Date() });
    await assert.rejects(
      () => caller().events.control.decide({ partyId: 'party-1', guestId: 'guest-1', decision: 'approved' }),
      { code: 'FORBIDDEN', message: /21\+/ },
    );

    user.findUnique = async () => ({ membershipTier: 'green', birthDate: new Date('1990-01-01T00:00:00Z'), ageConfirmedAt: null });
    vendorSeller.findUnique = async () => ({ alcoholLicenceVerifiedAt: null });
    await assert.rejects(
      () => caller().events.control.decide({ partyId: 'party-1', guestId: 'guest-1', decision: 'approved' }),
      { code: 'PRECONDITION_FAILED', message: /alcohol licence/ },
    );

    vendorSeller.findUnique = async () => ({ alcoholLicenceVerifiedAt: new Date() });
    partyGuest.update = async ({ data }: any) => ({ id: 'guest-1', userId: 'guest-user', ...data });
    const decided = await caller().events.control.decide({ partyId: 'party-1', guestId: 'guest-1', decision: 'approved' });
    assert.equal(decided.status, 'approved');

    partyGuest.findUnique = async () => ({ id: 'guest-1', partyId: 'party-1', userId: 'guest-user', status: 'approved', accessGranted: true, user: { name: 'Ada' } });
    user.findUnique = async () => ({ membershipTier: 'green', birthDate: null, ageConfirmedAt: null });
    await assert.rejects(
      () => caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential }),
      { code: 'FORBIDDEN', message: /21\+/ },
    );

    user.findUnique = async () => ({ membershipTier: 'green', birthDate: new Date('1990-01-01T00:00:00Z'), ageConfirmedAt: null });
    const arrived = await caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential });
    assert.equal(arrived.status, 'checked-in');
  } finally {
    Object.assign(config, { ageGateEnforced: previous });
  }
});

test('a host links a band from a guest\u2019s pass, then a tap checks them in once and finds them again', async () => {
  const hostBand = db.hostBand as any;
  let band: any = {
    id: 'hb-1', serial: 'BYT424-0301', hostUserId: 'host-user', form: 'band', state: 'active', activatedAt: new Date(), lostAt: null,
    holderUserId: null, partyId: null, linkedAt: null, linkedUntil: null, sunUid: null, sunCounter: null, securedAt: null, lastTapAt: null,
    holder: null, party: null,
  };
  hostBand.findFirst = async ({ where }: any) => (where.hostUserId === band.hostUserId && where.serial === band.serial ? { ...band } : null);
  hostBand.findUniqueOrThrow = async () => ({ ...band, holder: band.holderUserId ? { name: 'Ada Lovelace' } : null, party: band.partyId ? { title: 'First Listen' } : null });
  hostBand.updateMany = async ({ data }: any) => { band = { ...band, ...data }; return { count: 1 }; };
  party.findFirst = async ({ where }: any) => (where.hostUserId === 'host-user' && where.id === 'party-1' ? publishedParty : null);
  let guest: any = { id: 'guest-1', partyId: 'party-1', userId: 'guest-user', status: 'rsvp', accessGranted: true, checkedInAt: null, user: { name: 'Ada Lovelace' } };
  partyGuest.findUnique = async () => ({ ...guest });
  partyGuest.updateMany = async ({ data }: any) => { guest = { ...guest, ...data }; return { count: 1 }; };

  const tap = { partyId: 'party-1', band: 'https://bytspot.app/BYT424-0301' };
  await assert.rejects(() => caller().events.bands.checkIn(tap), (err: any) => err.code === 'CONFLICT' && /not linked to a guest of this party/.test(err.message));

  const linked = await caller().events.bands.link({ ...tap, attendeeCredential: credential });
  assert.equal(linked.guestName, 'Ada Lovelace');
  assert.deepEqual([linked.band.holder, linked.band.partyTitle], ['Ada', 'First Listen']);
  assert.equal(band.linkedUntil.getTime(), partyEndsAt.getTime(), 'the link ends with the party');

  const first = await caller().events.bands.checkIn(tap);
  assert.deepEqual([first.status, first.guestName], ['checked-in', 'Ada Lovelace']);
  assert.equal(guest.status, 'checked-in', 'the same single check-in as the pass');
  const again = await caller().events.bands.checkIn(tap);
  assert.equal(again.status, 'already-in', 'a guest coming back is found, not refused');
  assert.ok(again.checkedInAt);
  await assert.rejects(() => caller().events.control.checkIn({ partyId: 'party-1', attendeeCredential: credential }), { code: 'CONFLICT' });

  // Only the host, only their party, only an admitted guest.
  await assert.rejects(() => caller(guestContext).events.bands.checkIn(tap), { code: 'NOT_FOUND' });
  await assert.rejects(() => caller().events.bands.checkIn({ ...tap, partyId: 'party-2' }), { code: 'NOT_FOUND' });
  guest = { ...guest, accessGranted: false };
  await assert.rejects(() => caller().events.bands.checkIn(tap), { code: 'NOT_FOUND' });
  await assert.rejects(() => caller().events.bands.link({ ...tap, attendeeCredential: credential }), { code: 'NOT_FOUND' });
});

test('Summary tells the host where their own ticket money is, and nobody else\'s', async () => {
  party.count = async () => 3;
  const sale: {
    hostNetCents: number; currency: string; refundedAt: Date | null; disputedAt: Date | null; fraudWarningAt: Date | null;
    payouts: { status: string; amountCents: number; paidAt: Date | null; reversedCents: number }[];
  } = {
    hostNetCents: 4250, currency: 'usd', refundedAt: null, disputedAt: null, fraudWarningAt: null, payouts: [],
  };
  let asked: any;
  (db.partyCheckout as any).findMany = async (args: any) => { asked = args; return [sale]; };
  (db.hostPayoutAccount as any).findUnique = async () => ({ status: 'active' });
  const original = config.partyPayoutsEnabled;
  (config as { partyPayoutsEnabled: boolean }).partyPayoutsEnabled = true;
  try {
    const coming = await caller().events.control.summary({ partyId: 'party-1' });
    assert.equal(coming.payout.state, 'coming');
    assert.equal(coming.payout.amountCents, 4250);
    assert.equal(coming.payout.dueAt, new Date(partyEndsAt.getTime() + config.partyPayoutDelayHours * 60 * 60 * 1000).toISOString());
    // The host's share only: a seller's table share is never selected.
    assert.equal(asked.where.partyId, 'party-1');
    assert.deepEqual(asked.where.hostNetCents, { gt: 0 });
    assert.deepEqual(asked.select.payouts.where, { recipient: 'host' });

    (db.hostPayoutAccount as any).findUnique = async () => null;
    assert.equal((await caller().events.control.summary({ partyId: 'party-1' })).payout.state, 'setup');

    (db.hostPayoutAccount as any).findUnique = async () => ({ status: 'active' });
    sale.disputedAt = new Date();
    const held = (await caller().events.control.summary({ partyId: 'party-1' })).payout;
    assert.equal(held.state, 'held');
    assert.equal(held.dueAt, null, 'held money is not given a date it will arrive');

    sale.disputedAt = null;
    sale.payouts = [{ status: 'paid', amountCents: 4250, paidAt: new Date('2026-12-20T15:00:00Z'), reversedCents: 0 }];
    const sent = (await caller().events.control.summary({ partyId: 'party-1' })).payout;
    assert.equal(sent.state, 'sent');
    assert.equal(sent.sentAt, '2026-12-20T15:00:00.000Z');

    (db.partyCheckout as any).findMany = async () => [];
    const none = (await caller().events.control.summary({ partyId: 'party-1' })).payout;
    assert.equal(none.state, 'sent');
    assert.equal(none.amountCents, 0, 'a free party owes nothing and says so');
  } finally {
    (config as { partyPayoutsEnabled: boolean }).partyPayoutsEnabled = original;
  }
});
