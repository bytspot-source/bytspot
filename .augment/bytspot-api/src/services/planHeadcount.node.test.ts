import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contributionForStoredHeadcount, derivePlanHeadcount } from './planHeadcount';

const host = { userId: 'host', status: 'accepted' };
const going = { userId: 'guest', status: 'accepted' };
const invited = { userId: 'pending', status: 'invited' };

test('a named party size is the headcount, and it is not added to the host', () => {
  assert.equal(derivePlanHeadcount({
    partySize: 6,
    hostUserId: 'host',
    participants: [host, going],
  }), 6);
  assert.equal(derivePlanHeadcount({ partySize: 1, hostUserId: 'host', participants: [] }), 1);
  // Zero, a fraction, and a size the Plan API would refuse are not a named size.
  assert.equal(derivePlanHeadcount({ partySize: 0, hostUserId: 'host', participants: [host] }), 1);
  assert.equal(derivePlanHeadcount({ partySize: 1.5, hostUserId: 'host', participants: [host] }), 1);
});

test('without a named size, headcount is accepted invitees plus the host when the host is not already going', () => {
  assert.equal(derivePlanHeadcount({
    partySize: null,
    hostUserId: 'host',
    participants: [host, going, invited, { userId: 'no', status: 'declined' }],
  }), 2);
  assert.equal(derivePlanHeadcount({
    partySize: null,
    hostUserId: 'host',
    participants: [going, invited],
  }), 2, 'the host is counted even when their seat row is missing');
  assert.equal(derivePlanHeadcount({
    partySize: null,
    hostUserId: 'host',
    participants: [{ userId: 'host', status: 'declined' }, going],
  }), 1, 'a host who declined is not put back');
  assert.equal(derivePlanHeadcount({ partySize: null, hostUserId: null, participants: null }), null);
  assert.equal(derivePlanHeadcount({ partySize: null, hostUserId: null, participants: [invited] }), null);
});

test('a stored headcount is used as-is, and an unknown one counts as one person and is flagged', () => {
  assert.deepEqual(contributionForStoredHeadcount(4), { people: 4, assumed: false });
  assert.deepEqual(contributionForStoredHeadcount(null), { people: 1, assumed: true });
  assert.deepEqual(contributionForStoredHeadcount(0), { people: 1, assumed: true });
  assert.deepEqual(contributionForStoredHeadcount(1.2), { people: 1, assumed: true });
});
