import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { db } from '../lib/db';
import { isAllowedBytspotUrl } from './notificationDelivery';
import {
  dueReminderStage,
  endedAt,
  feedbackRequestDue,
  feedbackUrl,
  joinedBeforeStage,
  partyUrl,
  planUrl,
  REMINDER_STAGES,
  sendUpcomingReminders,
} from './scheduledPushes';
import { airport, findFlight, flightFrom, parseFlightIdent, useFlightAwareFetchForTest } from './flightAware';
import { departureConflict, driveMins, landingConflict, leaveBy, nextCheckAt, spokenIdent, UNKNOWN_DRIVE_MINS } from './planFlights';
import { dueFlightReminder, flightNews, sendFlightReminders } from './flightReminders';
import { config } from '../config';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const now = new Date('2026-10-18T18:00:00Z');
const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);

type Push = { userIds: string[]; category: string };
let sends: { userId: string; dedupeKey: string }[];
let pushes: Push[];
let prefs: Record<string, unknown>;
let parties: any[];
let plans: any[];
let feedbackRows: { userId: string }[];
let dismissals: { userId: string }[];

beforeEach(() => {
  sends = [];
  pushes = [];
  prefs = {};
  parties = [];
  plans = [];
  feedbackRows = [];
  dismissals = [];
  (db.notificationSend as any).create = async ({ data }: any) => {
    if (sends.some((s) => s.userId === data.userId && s.dedupeKey === data.dedupeKey)) {
      throw Object.assign(new Error('unique'), { code: 'P2002' });
    }
    sends.push(data);
    return data;
  };
  (db.user as any).findMany = async ({ where }: any) => where.id.in.map((id: string) => ({ id, notificationPrefs: prefs[id] ?? null }));
  // The device read is where a push resolves its audience; recording it is
  // recording who was addressed.
  (db.iOSPushDevice as any).findMany = async ({ where }: any) => {
    pushes.push({ userIds: where.userId.in, category: '' });
    return [];
  };
  // A party window query is told apart from a feedback query by its startsAt shape.
  (db.party as any).findMany = async ({ where }: any) => (where.OR ? parties.filter((p) => p.forFeedback) : parties.filter((p) => !p.forFeedback));
  (db.plan as any).findMany = async ({ where }: any) => (where.OR ? plans.filter((p) => p.forFeedback) : plans.filter((p) => !p.forFeedback));
  (db.feedback as any).findMany = async () => feedbackRows;
  (db.feedbackDismissal as any).findMany = async () => dismissals;
});

function upcomingParty(startsIn: number, overrides: Record<string, unknown> = {}) {
  return {
    id: 'party-1', title: 'Rooftop Listening', startsAt: at(startsIn), hostUserId: 'host',
    publishedAt: at(-3 * 24 * HOUR), createdAt: at(-4 * 24 * HOUR),
    guests: [
      { userId: 'early', createdAt: at(-2 * 24 * HOUR) },
      { userId: 'late', createdAt: at(-1 * HOUR) },
    ],
    ...overrides,
  };
}

test('Each stage is a window wider than the five-minute cadence, and no two overlap', () => {
  for (const stage of REMINDER_STAGES) assert.ok(stage.toleranceMs >= 15 * MIN, `${stage.stage} must span several runs`);
  // Every five-minute tick across the 2h window lands in it at least three times.
  const hits = [0, 5, 10, 15, 20, 25].map((m) => dueReminderStage(at(2 * HOUR - m * MIN), now)?.stage);
  assert.deepEqual(hits, ['2h', '2h', '2h', '2h', undefined, undefined]);
  assert.equal(dueReminderStage(at(24 * HOUR), now)?.stage, '24h');
  assert.equal(dueReminderStage(at(24 * HOUR + MIN), now), null);
  assert.equal(dueReminderStage(at(30 * MIN), now)?.stage, '30m');
  assert.equal(dueReminderStage(at(14 * MIN), now), null);
  assert.equal(dueReminderStage(at(5 * HOUR), now), null);
});

test('A reminder is only for someone who joined before its lead', () => {
  const startsAt = at(24 * HOUR);
  assert.equal(joinedBeforeStage(at(-1 * MIN), startsAt, 24 * HOUR), true);
  assert.equal(joinedBeforeStage(at(1 * MIN), startsAt, 24 * HOUR), false);
});

test('The end falls back to four hours past the start', () => {
  assert.deepEqual(endedAt({ startsAt: now, endsAt: null }), at(4 * HOUR));
  assert.deepEqual(endedAt({ startsAt: now, endsAt: at(HOUR) }), at(HOUR));
  assert.equal(endedAt({ startsAt: null, endsAt: null }), null);
  assert.equal(feedbackRequestDue(at(-59 * MIN), now), false);
  assert.equal(feedbackRequestDue(at(-61 * MIN), now), true);
  assert.equal(feedbackRequestDue(at(-3 * HOUR), now), false);
});

test('Every link these pushes carry is one the app routes and delivery accepts', () => {
  for (const url of [partyUrl('p1'), partyUrl('p1', 'arrival'), planUrl('pl1'), feedbackUrl('party', 'p1'), feedbackUrl('plan', 'pl1')]) {
    assert.ok(isAllowedBytspotUrl(url), url);
  }
  assert.equal(partyUrl('p1', 'arrival'), 'https://bytspot.app/party/p1?intent=arrival');
  assert.equal(planUrl('pl1'), 'https://bytspot.app/plan/pl1');
  assert.equal(feedbackUrl('party', 'p1'), 'https://bytspot.app/feedback?kind=party&id=p1');
});

test('The 24h reminder skips anyone who RSVPd inside the last day, and repeats never double-send', async () => {
  parties = [upcomingParty(24 * HOUR - 2 * MIN, {
    guests: [{ userId: 'early', createdAt: at(-2 * 24 * HOUR) }, { userId: 'late', createdAt: at(-1 * MIN) }],
  })];
  const first = await sendUpcomingReminders(now);
  assert.equal(first.partyReminders, 2);
  assert.deepEqual(pushes.map((p) => p.userIds.sort()), [['early', 'host']]);
  assert.deepEqual(sends.map((s) => s.dedupeKey), ['reminder.party:party-1:24h', 'reminder.party:party-1:24h']);
  // The next run five minutes later is inside the same window.
  pushes = [];
  const second = await sendUpcomingReminders(new Date(now.getTime() + 5 * MIN));
  assert.equal(second.partyReminders, 0);
  assert.deepEqual(pushes, []);
});

test('The 30-minute reminder reaches a late RSVP and carries the arrival intent', async () => {
  parties = [upcomingParty(25 * MIN, { guests: [{ userId: 'late', createdAt: at(-1 * HOUR) }] })];
  const result = await sendUpcomingReminders(now);
  assert.equal(result.partyReminders, 2);
  assert.deepEqual(sends.map((s) => s.dedupeKey).sort(), ['reminder.party:party-1:30m', 'reminder.party:party-1:30m']);
});

test('Party reminders respect both the reminders and the party preference', async () => {
  parties = [upcomingParty(2 * HOUR - MIN, {
    guests: [
      { userId: 'no-reminders', createdAt: at(-3 * HOUR) },
      { userId: 'no-party', createdAt: at(-3 * HOUR) },
      { userId: 'both', createdAt: at(-3 * HOUR) },
    ],
  })];
  prefs = {
    host: { push: { reminders: false } },
    'no-reminders': { push: { reminders: false } },
    'no-party': { push: { party: false } },
  };
  await sendUpcomingReminders(now);
  assert.deepEqual(pushes.map((p) => p.userIds), [['both']]);
  assert.deepEqual(sends.map((s) => s.userId), ['both']);
});

test('Plan reminders go to every participant still on the Plan', async () => {
  plans = [{
    id: 'plan-1', title: 'Friday Out', startsAt: at(2 * HOUR - MIN),
    participants: [{ userId: 'creator', createdAt: at(-5 * HOUR) }, { userId: 'friend', createdAt: at(-4 * HOUR) }],
    items: [{ title: 'Dinner' }],
  }];
  const result = await sendUpcomingReminders(now);
  assert.equal(result.planReminders, 2);
  assert.deepEqual(sends.map((s) => s.dedupeKey), ['reminder.plan:plan-1:2h', 'reminder.plan:plan-1:2h']);
});

test('The feedback prompt goes once, an hour after the end, to whoever has not rated or dismissed', async () => {
  parties = [{
    id: 'party-9', title: 'Pool Day', forFeedback: true, startsAt: at(-5 * HOUR), endsAt: at(-70 * MIN),
    guests: [{ userId: 'rated' }, { userId: 'dismissed' }, { userId: 'waiting' }],
  }];
  feedbackRows = [{ userId: 'rated' }];
  dismissals = [{ userId: 'dismissed' }];
  const result = await sendUpcomingReminders(now);
  assert.equal(result.feedbackRequests, 1);
  assert.deepEqual(sends, [{ userId: 'waiting', dedupeKey: 'feedback.request:party:party-9' }]);
  assert.equal((await sendUpcomingReminders(new Date(now.getTime() + 5 * MIN))).feedbackRequests, 0);
});

// ── Flights ──
const ATL = { lat: 33.6407, lng: -84.4277 };
const MIDTOWN = { lat: 33.7810, lng: -84.3880 };
function flightRow(overrides: Record<string, unknown> = {}): any {
  return {
    id: 'flight-1', planId: 'plan-1', userId: 'owner', ident: 'DL1234', faFlightId: 'DAL1234-1-airline-0', airline: 'Delta Air Lines',
    originIata: 'ATL', originName: 'Hartsfield-Jackson', originTimeZone: 'America/New_York', originLat: ATL.lat, originLng: ATL.lng,
    destinationIata: 'LAX', destinationName: 'Los Angeles Intl', destinationTimeZone: 'America/Los_Angeles', destinationLat: 33.9416, destinationLng: -118.4085,
    international: false, scheduledOut: at(6 * HOUR), scheduledIn: at(11 * HOUR), estimatedOut: null, estimatedIn: null, actualOut: null, actualIn: null,
    gateOrigin: null, terminalOrigin: null, status: 'Scheduled', cancelled: false, sharedWithPlan: false,
    notifiedDelayMins: null, notifiedGate: null, checkedAt: null, nextCheckAt: null, createdAt: now, updatedAt: now,
    ...overrides,
  };
}

test('a flight number is read however it is typed, and nothing else is one', () => {
  assert.deepEqual(parseFlightIdent(' dl 1234 '), { ident: 'DL1234', airline: 'DL', number: '1234' });
  assert.deepEqual(parseFlightIdent('B6-623'), { ident: 'B6623', airline: 'B6', number: '623' });
  assert.deepEqual(parseFlightIdent('dal1234'), { ident: 'DAL1234', airline: 'DAL', number: '1234' });
  for (const bad of ['1234', 'DELTA', '', '12 345', 'DL12345']) assert.equal(parseFlightIdent(bad), null, bad);
  assert.equal(spokenIdent('DL1234'), 'DL 1234');
});

test('leave-by is the gate time, less the airport and an overestimated drive', () => {
  const domestic = flightRow({ scheduledOut: new Date('2026-12-12T21:00:00Z') });
  const drive = driveMins(MIDTOWN, ATL);
  assert.ok(drive >= 20 && drive <= 60, `about ${drive} min from Midtown to ATL`);
  assert.equal(leaveBy(domestic, MIDTOWN, ATL).toISOString(), new Date(Date.parse('2026-12-12T21:00:00Z') - (120 + drive) * MIN).toISOString());
  const abroad = flightRow({ scheduledOut: new Date('2026-12-12T21:00:00Z'), international: true });
  assert.equal(leaveBy(domestic, MIDTOWN, ATL).getTime() - leaveBy(abroad, MIDTOWN, ATL).getTime(), 60 * MIN, 'an hour more abroad');
  const delayed = flightRow({ scheduledOut: new Date('2026-12-12T21:00:00Z'), estimatedOut: new Date('2026-12-12T21:40:00Z') });
  assert.equal(leaveBy(delayed, MIDTOWN, ATL).getTime() - leaveBy(domestic, MIDTOWN, ATL).getTime(), 40 * MIN, 'a delay moves it');
  assert.equal(driveMins(null, ATL), UNKNOWN_DRIVE_MINS);
});

test('a late landing that misses date night is a conflict; an early one, or a flight out, is not', () => {
  const plan = { startsAt: at(8 * HOUR), endsAt: at(11 * HOUR) };
  const landing = flightRow({ destinationLat: ATL.lat, destinationLng: ATL.lng, scheduledIn: at(6 * HOUR) });
  assert.equal(landingConflict(landing, plan, MIDTOWN, ATL), null, 'lands two hours before');
  const late = { ...landing, estimatedIn: at(7 * HOUR + 30 * MIN) };
  assert.ok(landingConflict(late, plan, MIDTOWN, ATL), 'delayed 90 min, no longer makes it');
  assert.equal(landingConflict({ ...late, cancelled: true }, plan, MIDTOWN, ATL), null);
  assert.equal(landingConflict(flightRow({ scheduledIn: at(9 * HOUR) }), plan, MIDTOWN, ATL), null, 'was never meant to land before');
  const outAfterDinner = flightRow({ scheduledOut: at(10 * HOUR) });
  assert.ok(departureConflict(outAfterDinner, plan, MIDTOWN, ATL)?.leaveBy, 'must leave before the Plan ends');
  assert.equal(departureConflict(flightRow({ scheduledOut: at(16 * HOUR) }), plan, MIDTOWN, ATL), null);
});

test('FlightAware is asked less often the further away a flight is, and not at all once it lands', () => {
  assert.deepEqual(nextCheckAt(flightRow({ scheduledOut: at(72 * HOUR), scheduledIn: at(76 * HOUR) }), now), at(24 * HOUR), 'waits for the live window');
  assert.deepEqual(nextCheckAt(flightRow({ scheduledOut: at(10 * HOUR) }), now), at(3 * HOUR));
  assert.deepEqual(nextCheckAt(flightRow({ scheduledOut: at(3 * HOUR) }), now), at(30 * MIN));
  assert.deepEqual(nextCheckAt(flightRow({ scheduledOut: at(30 * MIN) }), now), at(10 * MIN));
  assert.equal(nextCheckAt(flightRow({ actualIn: at(-MIN) }), now), null);
  assert.equal(nextCheckAt(flightRow({ cancelled: true }), now), null);
});

test('a flight is found live when close, from the schedule when far, on its own local date', async () => {
  (config as any).flightAwareApiKey = 'test-key';
  const asked: string[] = [];
  const restore = useFlightAwareFetchForTest(async (url, init) => {
    asked.push(url);
    assert.equal(init.headers['x-apikey'], 'test-key');
    if (url.includes('/airports/')) return new Response(JSON.stringify({ code_iata: 'ATL', name: 'ATL', timezone: 'America/New_York', latitude: ATL.lat, longitude: ATL.lng, country_code: 'US' }));
    if (url.includes('/flights/')) {
      return new Response(JSON.stringify({ flights: [
        { ident_iata: 'DL1234', fa_flight_id: 'late', origin: { code_iata: 'ATL', timezone: 'America/New_York' }, destination: { code_iata: 'LAX', timezone: 'America/Los_Angeles' }, scheduled_out: '2026-10-20T05:30:00Z', scheduled_in: '2026-10-20T10:30:00Z' },
        { ident_iata: 'DL1234', fa_flight_id: 'right', origin: { code_iata: 'ATL', timezone: 'America/New_York' }, destination: { code_iata: 'LAX', timezone: 'America/Los_Angeles' }, scheduled_out: '2026-10-19T21:00:00Z', scheduled_in: '2026-10-20T02:00:00Z', estimated_out: '2026-10-19T21:25:00Z', gate_origin: 'B12', status: 'Scheduled' },
      ] }));
    }
    return new Response(JSON.stringify({ scheduled: [{ ident_iata: 'DL1234', fa_flight_id: 'sched', origin_iata: 'ATL', destination_iata: 'LAX', scheduled_out: '2026-11-20T21:00:00Z', scheduled_in: '2026-11-21T02:00:00Z' }] }));
  });
  try {
    const close = await findFlight('dl 1234', '2026-10-19', now);
    assert.equal(close?.faFlightId, 'right', 'the 5 PM flight on the 19th, not the 1:30 AM one on the 20th');
    assert.equal(close?.gateOrigin, 'B12');
    assert.equal(close?.estimatedOut?.toISOString(), '2026-10-19T21:25:00.000Z');
    assert.ok(asked[0].includes('/flights/DL1234?ident_type=designator'));
    const far = await findFlight('DL1234', '2026-11-20', now);
    assert.equal(far?.faFlightId, 'sched');
    assert.equal(far?.originTimeZone, 'America/New_York', 'zone from the airport when the schedule has none');
    assert.ok(asked.some((url) => url.includes('/schedules/') && url.includes('airline=DL') && url.includes('flight_number=1234')));
    assert.equal(await findFlight('not a flight', '2026-11-20', now), null);
  } finally {
    restore();
    (config as any).flightAwareApiKey = '';
  }
  assert.equal(await airport('ATL'), null, 'nothing is asked, or cached, without a key');
  assert.equal(flightFrom({ origin: { code_iata: 'ATL' } }), null, 'a flight with no times is not one');
});

test('a flight two days out is found in the schedule when the live feed only reaches the day before', async () => {
  (config as any).flightAwareApiKey = 'test-key';
  const asked: string[] = [];
  const atl = { code_iata: 'ATL', timezone: 'America/New_York' };
  const lax = { code_iata: 'LAX', timezone: 'America/Los_Angeles' };
  const restore = useFlightAwareFetchForTest(async (url) => {
    asked.push(url);
    if (url.includes('/flights/')) {
      return new Response(JSON.stringify({ flights: [
        { ident_iata: 'DL1234', fa_flight_id: 'day-before', origin: atl, destination: lax, scheduled_out: '2026-10-19T21:00:00Z', scheduled_in: '2026-10-20T02:00:00Z' },
      ] }));
    }
    return new Response(JSON.stringify({ scheduled: [
      { ident_iata: 'DL1234', fa_flight_id: 'right', origin: atl, destination: lax, scheduled_out: '2026-10-20T21:00:00Z', scheduled_in: '2026-10-21T02:00:00Z' },
    ] }));
  });
  try {
    assert.equal((await findFlight('DL1234', '2026-10-20', now))?.faFlightId, 'right');
    asked.length = 0;
    assert.equal((await findFlight('DL1234', '2026-10-19', now))?.faFlightId, 'day-before');
    assert.ok(!asked.some((url) => url.includes('/schedules/')), 'a live match asks nothing more');
  } finally {
    restore();
    (config as any).flightAwareApiKey = '';
  }
});

test('a traveller hears about a real delay, a gate, a cancellation, and a landing that now misses the Plan', () => {
  const plan = { startsAt: at(8 * HOUR), latitude: MIDTOWN.lat, longitude: MIDTOWN.lng };
  const before = flightRow();
  assert.deepEqual(flightNews(before, { ...before, estimatedOut: at(6 * HOUR + 10 * MIN) }, plan), [], 'ten minutes is noise');
  const delayed = flightNews(before, { ...before, estimatedOut: at(6 * HOUR + 40 * MIN) }, plan);
  assert.equal(delayed[0].title, 'DL 1234 delayed 40 min');
  assert.equal(flightNews(before, { ...before, estimatedOut: at(6 * HOUR + 45 * MIN), notifiedDelayMins: 40 }, plan).length, 0, 'already told');
  assert.equal(flightNews(before, { ...before, gateOrigin: 'B12' }, plan)[0].title, 'Gate B12 for DL 1234');
  const cancelled = flightNews(before, { ...before, cancelled: true, gateOrigin: 'B12' }, plan);
  assert.deepEqual(cancelled.map((n) => n.kind), ['cancelled'], 'a cancellation is the only news');
  const inbound = flightRow({ destinationLat: ATL.lat, destinationLng: ATL.lng, destinationTimeZone: 'America/New_York', scheduledOut: at(2 * HOUR), scheduledIn: at(6 * HOUR) });
  const late = flightNews(inbound, { ...inbound, estimatedIn: at(7 * HOUR + 40 * MIN) }, plan).find((n) => n.kind === 'late-for-plan');
  assert.match(late?.body ?? '', /after it starts at .*move the table/);
});

test('check in a day ahead, leave in 30 minutes, and leave now, each once', () => {
  const plan = { latitude: MIDTOWN.lat, longitude: MIDTOWN.lng };
  const flight = flightRow({ scheduledOut: at(24 * HOUR + 5 * MIN) });
  assert.equal(dueFlightReminder(flight, plan, now)?.key, 'check-in');
  const leave = leaveBy(flightRow({ scheduledOut: at(4 * HOUR) }), MIDTOWN, ATL);
  const soon = new Date(leave.getTime() - 32 * MIN);
  assert.equal(dueFlightReminder(flightRow({ scheduledOut: at(4 * HOUR) }), plan, soon)?.key, 'leave-30');
  const nowish = new Date(leave.getTime() - 2 * MIN);
  const due = dueFlightReminder(flightRow({ scheduledOut: at(4 * HOUR) }), plan, nowish);
  assert.equal(due?.key, 'leave-now');
  assert.equal(due?.title, 'Time to leave for ATL');
  assert.equal(dueFlightReminder(flightRow({ scheduledOut: at(4 * HOUR), actualOut: at(-MIN) }), plan, nowish), null, 'already gone');
});

test('a delay reaches everyone on the Plan only while the owner shares the flight', async () => {
  (config as any).flightAwareApiKey = 'test-key';
  const restore = useFlightAwareFetchForTest(async () => new Response(JSON.stringify({ flights: [
    { ident_iata: 'DL1234', fa_flight_id: 'DAL1234-1-airline-0', origin: { code_iata: 'ATL' }, destination: { code_iata: 'LAX' }, scheduled_out: at(6 * HOUR).toISOString(), scheduled_in: at(11 * HOUR).toISOString(), estimated_out: at(6 * HOUR + 50 * MIN).toISOString() },
  ] })));
  const updates: any[] = [];
  const planRow = { id: 'plan-1', title: 'Date night', startsAt: null, endsAt: null, latitude: null, longitude: null, deletedAt: null, participants: [{ userId: 'owner' }, { userId: 'partner' }] };
  let shared = false;
  (db.planFlight as any).findMany = async ({ where }: any) => (where.nextCheckAt ? [{ ...flightRow({ sharedWithPlan: shared }), plan: planRow }] : []);
  (db.planFlight as any).update = async (args: any) => { updates.push(args); return {}; };
  try {
    assert.equal(await sendFlightReminders(now), 1);
    assert.deepEqual(pushes.at(-1)?.userIds, ['owner'], 'a private flight tells only its owner');
    assert.equal(updates.at(-1).data.notifiedDelayMins, 50);
    shared = true;
    sends = [];
    assert.equal(await sendFlightReminders(now), 2);
    assert.deepEqual(pushes.at(-1)?.userIds, ['owner', 'partner']);
  } finally {
    restore();
    (config as any).flightAwareApiKey = '';
  }
});
