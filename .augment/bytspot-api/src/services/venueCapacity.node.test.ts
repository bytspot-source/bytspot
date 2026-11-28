import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIVE_CROWD_FRESH_MS } from './latestCrowd';
import {
  PROPOSED_CATEGORY_CAPACITY,
  busynessBasis,
  resolveVenueCapacity,
} from './venueCapacity';

const NOW = new Date('2026-11-28T20:00:00.000Z');

test('a venue-set capacity wins, and clearing it falls back to the category estimate', () => {
  assert.deepEqual(resolveVenueCapacity({ capacity: 90, category: 'bar' }), {
    people: 90, source: 'venue',
  });
  assert.deepEqual(resolveVenueCapacity({ capacity: null, category: 'nightclub' }), {
    people: PROPOSED_CATEGORY_CAPACITY.club, source: 'category-estimate',
  });
  assert.equal(resolveVenueCapacity({ capacity: null, category: 'parking' }).people, null);
  assert.equal(resolveVenueCapacity({ capacity: null, category: 'parking' }).source, 'unknown');
  // A bad stored number is not a capacity. The estimate returns.
  for (const capacity of [0, -1, 1.5, Number.NaN]) {
    assert.equal(resolveVenueCapacity({ capacity, category: 'bar' }).source, 'category-estimate', String(capacity));
  }
});

test('category defaults are proposed estimates, and a generic place has none', () => {
  assert.equal(PROPOSED_CATEGORY_CAPACITY.venue, null);
  assert.equal(PROPOSED_CATEGORY_CAPACITY.parking, null);
  assert.ok((PROPOSED_CATEGORY_CAPACITY.bar ?? 0) > 0);
  assert.equal(resolveVenueCapacity({ capacity: null, category: '' }).source, 'unknown');
});

test('busyness is live only for a bytspot, user_report, or sensor reading no older than 30 minutes', () => {
  const fresh = (source: string, ageMs: number) => ({
    source, recordedAt: new Date(NOW.getTime() - ageMs),
  });
  for (const source of ['bytspot', 'user_report', 'sensor']) {
    assert.equal(busynessBasis({ reading: fresh(source, 0), now: NOW }), 'live', source);
    assert.equal(busynessBasis({ reading: fresh(source, LIVE_CROWD_FRESH_MS), now: NOW }), 'live', `${source} at 30 minutes`);
    assert.equal(busynessBasis({ reading: fresh(source, LIVE_CROWD_FRESH_MS + 1), now: NOW }), 'estimated', `${source} past 30 minutes`);
  }
  assert.equal(busynessBasis({ reading: fresh('typical', 0), now: NOW }), 'typical');
  assert.equal(busynessBasis({ reading: fresh('simulation', 0), now: NOW }), 'estimated');
  assert.equal(busynessBasis({ reading: fresh('manual', 0), now: NOW }), 'estimated');
  assert.equal(busynessBasis({ reading: null, now: NOW }), 'typical');
  assert.equal(busynessBasis({ reading: null, now: NOW, fromCapacityEstimate: true }), 'estimated');
  assert.equal(busynessBasis({
    reading: { source: 'bytspot', recordedAt: 'not-a-date' }, now: NOW,
  }), 'estimated');
});
