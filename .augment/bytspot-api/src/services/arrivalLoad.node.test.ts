import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIVE_CROWD_FRESH_MS } from './latestCrowd';
import { arrivalLoadSlots, type LoadArrival } from './arrivalLoad';
import { PROPOSED_CATEGORY_CAPACITY } from './venueCapacity';

const FROM = new Date('2026-12-04T19:00:00-05:00');
const TO = new Date('2026-12-04T21:00:00-05:00');
const NOW = new Date('2026-12-04T19:20:00-05:00');

function stop(overrides: Partial<LoadArrival> = {}): LoadArrival {
  return {
    planId: 'plan-1',
    venueId: 'venue-1',
    arrivesAt: new Date('2026-12-04T19:10:00-05:00'),
    status: 'available',
    headcount: 4,
    plan: {
      lifecycle: 'confirmed',
      cancelledAt: null,
      deletedAt: null,
      startsAt: new Date('2026-12-04T23:00:00Z'),
      endsAt: new Date('2026-12-05T05:00:00Z'),
      expiresAt: null,
    },
    ...overrides,
  };
}

function loads(rows: LoadArrival[], extra: Partial<Parameters<typeof arrivalLoadSlots>[0]> = {}) {
  return arrivalLoadSlots({
    rows,
    venueId: 'venue-1',
    category: 'bar',
    capacity: 100,
    from: FROM,
    to: TO,
    now: NOW,
    readings: [],
    ...extra,
  });
}

test('a slot sums people, counts one plan once, and treats a missing headcount as one flagged person', () => {
  const rows = [
    stop({ planId: 'named', headcount: 4 }),
    stop({ planId: 'named', headcount: 4, arrivesAt: new Date('2026-12-04T19:20:00-05:00') }),
    stop({ planId: 'unknown', headcount: null }),
    stop({ planId: 'later', headcount: 2, arrivesAt: new Date('2026-12-04T20:10:00-05:00') }),
    stop({ planId: 'asking', headcount: 9 }),
    stop({ planId: 'cancelled-item', headcount: 8, status: 'cancelled' }),
  ];
  const slots = loads(rows, { planId: 'asking' });
  const first = slots[0];
  assert.equal(first.slotStart.toISOString(), FROM.toISOString());
  assert.equal(first.people, 5);
  assert.equal(first.unknownPlans, 1);
  assert.equal(first.basis, 'estimated');
  assert.equal(first.capacity.people, 100);
  assert.equal(first.capacity.source, 'venue');
  assert.equal(first.fraction, 0.05);
  assert.equal(slots[2].people, 2);
  assert.equal(slots[2].unknownPlans, 0);
  assert.equal(slots[1].people, 0);
});

test('with no venue capacity the proposed category estimate is the denominator, and an unknown category has none', () => {
  const estimated = loads([stop({ headcount: 4 })], { capacity: null, category: 'nightclub' });
  assert.equal(estimated[0].capacity.people, PROPOSED_CATEGORY_CAPACITY.club);
  assert.equal(estimated[0].capacity.source, 'category-estimate');
  assert.equal(estimated[0].basis, 'estimated');
  const unknown = loads([stop({ headcount: 4 })], { capacity: null, category: 'parking' });
  assert.equal(unknown[0].capacity.people, null);
  assert.equal(unknown[0].capacity.source, 'unknown');
  assert.equal(unknown[0].fraction, null);
  assert.equal(unknown[0].basis, 'estimated');
});

test('the slot is live only when a bytspot, user_report, or sensor reading inside it is no older than 30 minutes', () => {
  const inside = new Date('2026-12-04T19:10:00-05:00');
  const atBoundary = new Date(inside.getTime() + LIVE_CROWD_FRESH_MS);
  for (const source of ['bytspot', 'user_report', 'sensor']) {
    const slots = loads([stop()], { now: atBoundary, readings: [{ source, recordedAt: inside }] });
    assert.equal(slots[0].basis, 'live', source);
    assert.equal(slots[1].basis, 'estimated', `${source} does not mark a later slot`);
  }
  const live = loads([stop()], { now: atBoundary, readings: [{ source: 'sensor', recordedAt: inside }] });
  assert.equal(live[0].people, 4, 'a live label does not replace the planned headcount');

  const stale = loads([stop()], {
    now: new Date(atBoundary.getTime() + 1),
    readings: [{ source: 'bytspot', recordedAt: inside }],
  });
  assert.equal(stale[0].basis, 'estimated');
  const curve = loads([stop()], { readings: [{ source: 'typical', recordedAt: inside }] });
  assert.equal(curve[0].basis, 'estimated');
  const simulation = loads([stop()], { readings: [{ source: 'simulation', recordedAt: inside }] });
  assert.equal(simulation[0].basis, 'estimated');
  const elsewhere = loads([stop()], {
    now: new Date('2026-12-04T20:20:00-05:00'),
    readings: [{ source: 'sensor', recordedAt: new Date('2026-12-04T20:10:00-05:00') }],
  });
  assert.equal(elsewhere[0].basis, 'estimated', 'a fresh reading in another slot does not mark this one');
  assert.equal(elsewhere[2].basis, 'live');
});
