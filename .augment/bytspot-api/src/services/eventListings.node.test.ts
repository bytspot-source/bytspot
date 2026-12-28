import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventCategory, NOT_AN_EVENT, withoutRepeats } from './eventListings';

test('an event is filed under what its words say, and never as a concert by default', () => {
  const cases: [string, string][] = [
    ['Sports Basketball', 'sports'], ['Sports Football', 'sports'], ['Music Rock', 'concert'], ['Music Dance/Electronic', 'concert'],
    ['Music Hip-Hop/Rap', 'concert'], ['Arts & Theatre Comedy', 'comedy'], ['Arts & Theatre Theatre', 'art'], ['Arts & Theatre Classical', 'art'],
    ['Miscellaneous Food & Drink', 'food'], ['Miscellaneous Undefined', 'event'], [' ', 'event'],
  ];
  for (const [words, category] of cases) assert.equal(eventCategory(words), category, words);
});

test('passes, parking and tours are not events, and shows are', () => {
  for (const title of ['Knightly Pass', 'Season Pass', 'Tours: Truist Park', 'Upgraded Platinum - Reserved & Ga', 'Parking: Hawks']) assert.equal(NOT_AN_EVENT.test(title), true, title);
  for (const title of ['John Oliver', 'Atlanta Hawks vs. Chicago Bulls', 'The Passion Tour', "New Year's Eve Atlanta 2027"]) assert.equal(NOT_AN_EVENT.test(title), false, title);
});

test('one show listed twice is kept once, and different acts or times are kept', () => {
  const show = (title: string, venue: string | null, start = '19:00') => ({ title, venue, start });
  const kept = (rows: ReturnType<typeof show>[]) => withoutRepeats(rows, (row) => row).map((row) => row.title);
  assert.deepEqual(kept([show('John Oliver', 'Fox Theatre - Atlanta'), show('John Oliver Live', 'Fox Theatre Atlanta')]), ['John Oliver']);
  assert.deepEqual(kept([show('John Oliver Live', 'Fox Theatre Atlanta'), show('John Oliver', 'Fox Theatre - Atlanta')]), ['John Oliver Live']);
  assert.deepEqual(kept([show('John Oliver', 'Fox Theatre'), show('John Oliver', 'Fox Theatre', '21:30')]), ['John Oliver', 'John Oliver']);
  assert.deepEqual(kept([show('Hive Mind', 'Aisle 5'), show('Open Mic', 'Aisle 5')]), ['Hive Mind', 'Open Mic']);
  assert.deepEqual(kept([show('Jazz Night', null), show('Jazz Night', null)]), ['Jazz Night', 'Jazz Night']);
});
