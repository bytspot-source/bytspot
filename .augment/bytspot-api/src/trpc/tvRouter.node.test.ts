import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { config } from '../config';
import { db } from '../lib/db';
import { hashScreenToken, screenList, syncScreen } from '../services/bytspotTv';
import type { Context } from './context';
import { appRouter } from './router';
import { createCallerFactory, resetLocalRateLimitForTests } from './trpc';

const screen = db.tvScreen as any;
const play = db.tvPlay as any;
const promo = db.venuePromo as any;
const venue = db.venue as any;
const saved = [screen, play, promo, venue].map((model) => [model, {
  findMany: model.findMany, findUnique: model.findUnique, findFirst: model.findFirst, create: model.create,
  createMany: model.createMany, updateMany: model.updateMany, deleteMany: model.deleteMany, groupBy: model.groupBy,
}] as const);
const call = createCallerFactory(appRouter);
const tv = () => call({ user: null, clientRateLimitKey: 'tv' } as Context).tv;
const as = (userId: string) => call({ user: { userId, email: `${userId}@example.test`, adminVerified: true }, clientRateLimitKey: 'tv-admin' } as Context).admin.tv;
let previousAdmins: string;

beforeEach(() => {
  resetLocalRateLimitForTests();
  previousAdmins = config.adminUserIds;
  (config as any).adminUserIds = 'tv-admin:BYTSPOT_ADMIN';
  screen.updateMany = async () => ({ count: 1 });
});
afterEach(() => {
  (config as any).adminUserIds = previousAdmins;
  for (const [model, original] of saved) Object.assign(model, original);
});

const now = new Date('2027-01-16T03:00:00Z');
const token = 't'.repeat(43);
const paired = { id: 's1', venueId: 'v1', pairingCode: null, pairingExpiresAt: null, removedAt: null, venue: { name: 'Bar One' } };
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

test('a new TV gets a readable code and a secret that is stored only as a hash', async () => {
  let data: any;
  screen.deleteMany = async () => ({ count: 0 });
  screen.create = async (args: any) => { data = args.data; return {}; };
  const started = await tv().start();
  assert.match(started.code, /^[A-HJKMNP-Z2-9]{6}$/);
  assert.equal(data.tokenHash, hashScreenToken(started.token));
  assert.equal(JSON.stringify(data).includes(started.token), false);
});

test('a TV waits on its code, and starts over once removed, unknown or expired', async () => {
  const state = async (row: object | null) => { screen.findUnique = async () => row; return syncScreen(token, [], now); };
  const waiting = { ...paired, venueId: null, venue: null, pairingCode: 'ABC234', pairingExpiresAt: new Date('2027-01-16T03:10:00Z') };
  assert.deepEqual(await state(waiting), { state: 'waiting', code: 'ABC234' });
  assert.deepEqual(await state({ ...waiting, pairingExpiresAt: now }), { state: 'unknown' });
  assert.deepEqual(await state({ ...paired, removedAt: now }), { state: 'unknown' });
  assert.deepEqual(await state(null), { state: 'unknown' });
});

test('a paired TV gets only its own venue, and only its own recent plays are kept', async () => {
  const wheres: any[] = [];
  let kept: any;
  screen.findUnique = async (args: any) => { assert.deepEqual(args.where, { tokenHash: hashScreenToken(token) }); return paired; };
  promo.findMany = async (args: any) => { wheres.push(args.where); return args.select.title ? [] : [{ id: 'p1' }]; };
  play.createMany = async (args: any) => { kept = args; return {}; };
  const p = (n: number, promoId: string, startedAt: string) => ({ playId: id(n), promoId, startedAt: new Date(startedAt), durationMs: 15_000 });
  const reply = await syncScreen(token, [
    p(1, 'p1', '2027-01-16T02:59:00Z'), p(2, 'someone-elses', '2027-01-16T02:59:00Z'), p(3, 'p1', '2027-01-01T00:00:00Z'), p(4, 'p1', '2027-01-17T00:00:00Z'),
  ], now);
  assert.deepEqual(reply, { state: 'playing', venueName: 'Bar One', promos: [] });
  assert.ok(wheres.every((where) => where.venueId === 'v1'));
  assert.deepEqual(kept.data.map((d: any) => [d.screenId, d.playId]), [['s1', id(1)]]);
  assert.equal(kept.skipDuplicates, true);
});

test('only an admin can pair or remove a TV, and a wrong code is refused', async () => {
  const input = { code: 'abc234', venueId: 'v1', label: 'Main bar' };
  await assert.rejects(as('someone-else').pair(input), { code: 'FORBIDDEN' });
  await assert.rejects(as('someone-else').list(), { code: 'FORBIDDEN' });
  await assert.rejects(as('someone-else').remove({ screenId: 's1' }), { code: 'FORBIDDEN' });
  let args: any;
  venue.findFirst = async () => ({ id: 'v1' });
  screen.updateMany = async (a: any) => { args = a; return { count: 1 }; };
  await as('tv-admin').pair(input);
  assert.equal(args.where.pairingCode, 'ABC234');
  assert.equal(args.where.pairedAt, null);
  assert.equal(args.data.pairingCode, null, 'a code works once');
  screen.updateMany = async () => ({ count: 0 });
  await assert.rejects(as('tv-admin').pair(input), { code: 'NOT_FOUND' });
});

test('a TV reads online until it misses three minutes', async () => {
  const at = (seconds: number) => ({ ...paired, label: 'Main bar', pairedAt: now, lastSeenAt: new Date(now.getTime() - seconds * 1000) });
  screen.findMany = async () => [at(60), { ...at(180), id: 's2' }, { ...at(0), id: 's3', lastSeenAt: null }];
  play.groupBy = async () => [{ screenId: 's1', _count: { _all: 12 } }];
  assert.deepEqual((await screenList(now)).map((s) => [s.online, s.plays24h]), [[true, 12], [false, 0], [false, 0]]);
});
