import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readPlaceCsv } from '../scripts/importPlaces';

test('a place list reads quoted commas and skips blank rows', () => {
  const csv = [
    'name,address,provider,url',
    'Sunrise Caribbean,"1234 Memorial Dr, Atlanta, GA",eventbrite,https://www.eventbrite.com/e/show-1',
    'No Address Here,,',
    'Plain Grill,10 Peachtree St NE,,',
  ].join('\n');
  const rows = readPlaceCsv(csv);
  assert.equal(rows.length, 2, 'a row without an address is dropped');
  assert.equal(rows[0].address, '1234 Memorial Dr, Atlanta, GA');
  assert.equal(rows[0].provider, 'eventbrite');
  assert.equal(rows[0].url, 'https://www.eventbrite.com/e/show-1');
  assert.equal(rows[1].provider, undefined);
  assert.equal(rows[1].url, undefined);
});
