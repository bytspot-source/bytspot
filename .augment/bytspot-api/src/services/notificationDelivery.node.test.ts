import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { db } from '../lib/db';
import {
  apnsPayload,
  deliverPushNotification,
  readPushDeliveryTotals,
  resetPushDeliveryTotalsForTests,
  sendVenueCrowdAlert,
} from './notificationDelivery';
import { pushPresentation, pushThreadId } from './pushPresentation';

const iosPushDevice = db.iOSPushDevice as any;

const alert = {
  userIds: ['usr_1'],
  // party defaults on, so the device is eligible without a preferences row.
  category: 'party' as const,
  title: 'Bytspot',
  body: 'Your spot just opened up',
  url: 'https://bytspot.app/discover',
  type: 'party-rsvp',
};

beforeEach(() => {
  resetPushDeliveryTotalsForTests();
  iosPushDevice.findMany = async () => ([
    { token: 'a'.repeat(64), environment: 'production', user: { notificationPrefs: null } },
  ]);
});

test('A send that reaches nobody is counted, not swallowed', async () => {
  // Unconfigured APNs skips before it opens a connection, which is the exact
  // shape of the silent failure: a real device, a real send, and no delivery.
  const result = await deliverPushNotification(alert);
  assert.equal(result.devices, 1);
  assert.equal(result.sent, 0);
  assert.equal(result.skipped, 1);

  const totals = await readPushDeliveryTotals();
  assert.equal(totals.skipped, 1);
  assert.equal(totals.sent, 0);
  // The field that answers "has a push ever been delivered".
  assert.equal(totals.lastSentAt, null);
});

test('Addressing no one records nothing at all', async () => {
  assert.deepEqual(await deliverPushNotification({ ...alert, userIds: [] }), {
    targetedUsers: 0, devices: 0, sent: 0, skipped: 0, permanentFailures: 0, temporaryFailures: 0,
  });

  // A non-Bytspot URL is refused before any device is looked up.
  const offsite = await deliverPushNotification({ ...alert, url: 'https://evil.example/discover' });
  assert.equal(offsite.devices, 0);

  const totals = await readPushDeliveryTotals();
  assert.deepEqual(totals, { sent: 0, skipped: 0, permanentFailures: 0, temporaryFailures: 0, lastSentAt: null });
});

test('Totals accumulate across sends so the tally is a history, not a snapshot', async () => {
  await deliverPushNotification(alert);
  await deliverPushNotification({ ...alert, userIds: ['usr_1', 'usr_2'] });
  const totals = await readPushDeliveryTotals();
  assert.equal(totals.skipped, 2);
});

test('Only what is about to happen to the member is Time Sensitive; other people\'s activity waits in the summary', () => {
  assert.equal(pushPresentation('reminder.party', '30m').interruptionLevel, 'time-sensitive');
  assert.equal(pushPresentation('reminder.plan', '30m').interruptionLevel, 'time-sensitive');
  assert.equal(pushPresentation('reminder.plan', '2h').interruptionLevel, 'active');
  assert.equal(pushPresentation('reminder.party', '24h').interruptionLevel, 'passive');
  assert.equal(pushPresentation('plan-stop-busy').interruptionLevel, 'time-sensitive');
  for (const type of ['party.rsvp', 'plan.joined', 'plan.changed', 'feedback.request', 'vibe.match']) {
    assert.equal(pushPresentation(type).interruptionLevel, 'passive', type);
  }
  assert.equal(pushPresentation('demand-offer').interruptionLevel, 'active');
  assert.equal(pushPresentation('reminder.party', '2h').category, 'PARTY_REMINDER');
  assert.equal(pushPresentation('reminder.plan', '2h').category, undefined);
});

test('Pushes stack by the Party, Plan or venue they open', () => {
  assert.equal(pushThreadId('https://bytspot.app/party/p_1?intent=arrival'), 'party:p_1');
  assert.equal(pushThreadId('https://bytspot.app/plan/pl_2'), 'plan:pl_2');
  assert.equal(pushThreadId('https://bytspot.app/venue/the-optimist'), 'venue:the-optimist');
  assert.equal(pushThreadId('https://bytspot.app/discover'), undefined);
  assert.equal(pushThreadId('https://bytspot.app/feedback?kind=plan&id=pl_2'), undefined);
});

test('The payload carries presentation and only Bytspot action routes', () => {
  const payload = apnsPayload({
    title: 'Time to head out',
    body: 'Rooftop starts in 30 minutes.',
    url: 'https://bytspot.app/party/p_1?intent=arrival',
    type: 'reminder.party',
    stage: '30m',
    actions: { directions: 'https://bytspot.app/party/p_1?intent=arrival', pass: 'https://evil.example/party/p_1' },
  });
  assert.deepEqual(payload.aps, {
    alert: { title: 'Time to head out', body: 'Rooftop starts in 30 minutes.' },
    sound: 'bytspot-reminder.wav',
    'interruption-level': 'time-sensitive',
    'relevance-score': 1,
    'thread-id': 'party:p_1',
    category: 'PARTY_REMINDER',
  });
  assert.deepEqual(payload.actions, { directions: 'https://bytspot.app/party/p_1?intent=arrival' });
  assert.equal('actions' in apnsPayload({ title: 't', body: 'b', url: 'https://bytspot.app/discover', type: 'packed' }), false);
  // Every Bytspot push plays the Bytspot tone, reminders and everything else alike.
  for (const type of ['flight.update', 'vibe.match', 'plan.joined', 'party.rsvp']) {
    assert.equal(apnsPayload({ title: 't', body: 'b', url: 'https://bytspot.app/discover', type }).aps.sound, 'bytspot-reminder.wav', type);
  }
});

// 2 PM in New York, outside the 10 PM to 9 AM quiet hours, so these do not depend on when they run.
const afternoon = new Date('2026-11-28T19:00:00.000Z');

const packedCopy = {
  now: afternoon,
  venueId: 'venue-1',
  venueName: 'The Optimist',
  venueSlug: 'the-optimist',
  title: '🔴 Packed Alert — Bytspot',
  body: 'The Optimist just hit Packed. Check it out or find alternatives nearby.',
  type: 'packed' as const,
};

function device(prefs: unknown) {
  return { token: 'a'.repeat(64), environment: 'production', user: { notificationPrefs: prefs } };
}

test('a saved-spot crowd alert follows reminders, even when nearby is off', async () => {
  let query: { where?: { venueId?: string }; select?: { userId?: boolean } } | undefined;
  (db.savedSpot as any).findMany = async (input: typeof query) => {
    query = input;
    return [{ userId: 'usr_saved' }, { userId: 'usr_saved' }, { userId: 'usr_other' }];
  };
  // The iOS settings draft stores nearby as false and no longer shows that switch.
  // Reminders stays the member's choice, and it defaults on.
  iosPushDevice.findMany = async () => [device({ push: { reminders: true, nearby: false } })];

  const result = await sendVenueCrowdAlert(packedCopy);

  assert.deepEqual(query, { where: { venueId: 'venue-1' }, select: { userId: true } });
  assert.equal(result.targetedUsers, 2);
  assert.equal(result.devices, 1);
  assert.equal(result.skipped, 1);
});

test('turning reminders off stops a crowd alert even when nearby is still on', async () => {
  (db.savedSpot as any).findMany = async () => [{ userId: 'usr_saved' }];
  iosPushDevice.findMany = async () => [device({ push: { reminders: false, nearby: true } })];

  const result = await sendVenueCrowdAlert({ ...packedCopy, type: 'opened-up' });

  assert.equal(result.targetedUsers, 1);
  assert.equal(result.devices, 0);
  assert.equal(result.sent, 0);
});

test('a member who never set push preferences still gets a crowd alert', async () => {
  (db.savedSpot as any).findMany = async () => [{ userId: 'usr_saved' }];
  iosPushDevice.findMany = async () => [device(null)];

  const result = await sendVenueCrowdAlert(packedCopy);

  assert.equal(result.devices, 1);
});

const dropped = {
  targetedUsers: 0, devices: 0, sent: 0, skipped: 0, permanentFailures: 0, temporaryFailures: 0,
};

/** 21:59 and 09:00 send. 22:00 and 08:59 are quiet. July is EDT, November is EST. */
const QUIET_HOURS: { label: string; at: string; send: boolean }[] = [
  { label: '21:59 ET in November', at: '2026-11-29T02:59:00.000Z', send: true },
  { label: '22:00 ET in November', at: '2026-11-29T03:00:00.000Z', send: false },
  { label: '08:59 ET in November', at: '2026-11-28T13:59:00.000Z', send: false },
  { label: '09:00 ET in November', at: '2026-11-28T14:00:00.000Z', send: true },
  { label: '21:59 ET in July', at: '2026-07-16T01:59:00.000Z', send: true },
  { label: '22:00 ET in July', at: '2026-07-16T02:00:00.000Z', send: false },
  { label: '08:59 ET in July', at: '2026-07-15T12:59:00.000Z', send: false },
  { label: '09:00 ET in July', at: '2026-07-15T13:00:00.000Z', send: true },
];

test('saved-spot crowd alerts are dropped from 10 PM until 9 AM New York, including across DST', async () => {
  for (const sample of QUIET_HOURS) {
    let looked = false;
    (db.savedSpot as any).findMany = async () => {
      looked = true;
      return [{ userId: 'usr_saved' }];
    };
    iosPushDevice.findMany = async () => [device({ push: { reminders: true, nearby: false } })];
    const result = await sendVenueCrowdAlert({ ...packedCopy, now: new Date(sample.at) });
    if (sample.send) {
      assert.equal(looked, true, sample.label);
      assert.equal(result.devices, 1, sample.label);
      assert.equal(result.skipped, 1, sample.label);
    } else {
      assert.equal(looked, false, `${sample.label} must not look up who saved the venue`);
      assert.deepEqual(result, dropped, sample.label);
    }
  }
});
