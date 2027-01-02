import assert from 'node:assert/strict';
import test from 'node:test';
import { db } from '../lib/db';
import { orderingLinksToRecheck } from './bookingRecheck';
import { cleanOrderingUrl, orderingLinkForPlace, orderingLinkFrom, orderingUrlError } from './orderingLinks';

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

function stubVenue(name: 'findFirst' | 'findMany', fn: unknown): () => void {
  const venue = db.venue as any;
  const original = venue[name];
  venue[name] = fn;
  return () => { venue[name] = original; };
}

test('an ordering link names its system, and a restaurant site has no label', () => {
  const label = (url: string) => orderingLinkFrom(url)?.label;
  assert.equal(label('https://order.toasttab.com/online/example'), 'Toast');
  assert.equal(label('https://example.toast.site/order'), 'Toast');
  assert.equal(label('https://example.square.site/'), 'Square');
  assert.equal(label('https://www.clover.com/online-ordering/example'), 'Clover');
  assert.equal(label('https://order.chownow.com/order/123/locations'), 'ChowNow');
  assert.equal(label('https://www.example.com/order'), null);
  assert.equal(label('https://order.toasttab.com.evil.example/x'), null, 'a look-alike host is never named Toast');
});

test('marketplaces, booking sites and unsafe links are refused', () => {
  assert.match(orderingUrlError('https://www.ubereats.com/store/x')!, /Uber Eats/);
  assert.match(orderingUrlError('https://eat.chownow.com/discover/restaurant/1')!, /marketplace/);
  assert.match(orderingUrlError('https://www.opentable.com/r/x')!, /Edit booking/);
  for (const url of ['http://example.com', 'javascript:alert(1)', 'https://user:pw@example.com/', '', `https://example.com/${'x'.repeat(1000)}`]) {
    assert.ok(orderingUrlError(url), url.slice(0, 40));
    assert.equal(orderingLinkFrom(url), null);
  }
});

test('only ad tracking is dropped, so a location in the query or hash survives', () => {
  assert.equal(cleanOrderingUrl(' https://example.com/order?location=2&utm_source=ig&fbclid=1#/menu '), 'https://example.com/order?location=2#/menu');
  assert.equal(cleanOrderingUrl('https://example.com/order?source=web'), 'https://example.com/order?source=web');
});

test('guests see a place link only while its check is fresh, and a failed read hides it', async () => {
  const row = { orderingUrl: 'https://order.toasttab.com/online/example', orderingCheckedAt: ago(10) as Date | null };
  let restore = stubVenue('findFirst', async ({ where }: any) => {
    assert.equal(where.googlePlaceId, 'ChIJ_1');
    assert.equal(where.discoverable, true);
    return row;
  });
  try {
    assert.deepEqual(await orderingLinkForPlace('places/ChIJ_1'), { label: 'Toast', url: row.orderingUrl });
    row.orderingCheckedAt = ago(91);
    assert.equal(await orderingLinkForPlace('ChIJ_1'), null);
    row.orderingCheckedAt = null;
    assert.equal(await orderingLinkForPlace('ChIJ_1'), null);
  } finally { restore(); }
  restore = stubVenue('findFirst', async () => { throw new Error('down'); });
  try { assert.equal(await orderingLinkForPlace('ChIJ_1'), null); } finally { restore(); }
});

test('the weekly re-check lists ordering pages that are hidden or nearly due', async () => {
  const restore = stubVenue('findMany', async () => [
    { id: 'ok', name: 'Ok', orderingUrl: 'https://ok.example/order', orderingCheckedAt: ago(5) },
    { id: 'due', name: 'Due', orderingUrl: 'https://due.square.site/', orderingCheckedAt: ago(80) },
    { id: 'old', name: 'Old', orderingUrl: 'https://old.example/order', orderingCheckedAt: ago(120) },
  ]);
  try {
    assert.deepEqual((await orderingLinksToRecheck()).map((i) => [i.venueId, i.status, i.provider]),
      [['old', 'stale', 'Website ordering'], ['due', 'due_soon', 'Square ordering']]);
  } finally { restore(); }
});
