import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import { config } from '../config';
import { db } from '../lib/db';
import { redisHandle, type RedisLike } from '../vendor/redisHandle';
import vendorAuthRouter, { vendorAuthMailer } from './vendorAuth';

function fakeRedis(): RedisLike {
  const store = new Map<string, string>();
  return {
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => { store.set(key, value); return 'OK'; },
    del: async (...keys) => keys.filter((key) => store.delete(key)).length,
    ttl: async (key) => (store.has(key) ? 60 : -2),
    incr: async (key) => { const next = Number(store.get(key) ?? 0) + 1; store.set(key, String(next)); return next; },
    expire: async () => 1,
    getdel: async (key) => { const value = store.get(key) ?? null; store.delete(key); return value; },
  };
}

test('a business registers with an emailed code, and nothing is saved before it', async () => {
  const redis = fakeRedis();
  redisHandle.get = () => redis;
  const codes: Record<string, string> = {};
  const told: string[] = [];
  vendorAuthMailer.isConfigured = () => true;
  vendorAuthMailer.sendCode = async (to: string, code: string) => { codes[to] = code; };
  vendorAuthMailer.registered = async (_to, business) => { told.push(business.legalName); };
  (config as any).vendorLeadEmail = 'team@bytspot.com';

  const users: any[] = []; const sellers: any[] = [];
  const tables = db as any;
  tables.user.findUnique = async ({ where }: any) => users.find((u) => u.id === where.id || u.email === where.email) ?? null;
  tables.user.create = async ({ data }: any) => { const row = { id: `u${users.length}`, emailVerifiedAt: null, ...data }; users.push(row); return row; };
  tables.user.update = async ({ where, data }: any) => Object.assign(users.find((u) => u.id === where.id), data);
  tables.vendorSeller.findFirst = async ({ where }: any) => sellers.find((s) => s.ownerId === where.seats.some.userId
    && (['DRAFT', 'PENDING'].includes(s.state) || s.legalName.toLowerCase() === where.OR[1].legalName.equals.toLowerCase())) ?? null;
  tables.vendorSeller.create = async ({ data }: any) => {
    const row = { id: `s${sellers.length}`, state: 'DRAFT', businessMode: 'standard', ...data, ownerId: data.seats.create.userId, seat: data.seats.create }; sellers.push(row); return row;
  };
  tables.vendorSeat.updateMany = async () => ({ count: 0 });
  tables.vendorSeat.findMany = async ({ where }: any) => sellers.filter((s) => s.ownerId === where.userId)
    .map((s) => ({ id: `seat-${s.id}`, sellerId: s.id, locationIds: [], bookableIds: [], ...s.seat, seller: { ...s, locations: [] } }));
  tables.userIdentityHash.deleteMany = async () => ({ count: 0 });

  const app = express();
  app.set('trust proxy', true); app.use(express.json()); app.use(vendorAuthRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let ip = 1;
  const post = async (path: string, body: unknown, from = `198.51.100.${ip++}`) => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/vendor/auth/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  try {
    for (const bad of [{ email: 'a@b.co' }, { email: 'nope', legalName: 'Ama Kitchen' }, { email: 'a@b.co', legalName: 'A\nB' }]) {
      assert.equal((await post('register', bad)).status, 400, JSON.stringify(bad));
    }
    const start = await post('register', { email: ' Ama@Kitchen.com ', legalName: ' Ama Kitchen ' });
    assert.equal(start.status, 200);
    assert.deepEqual(Object.keys(start.body), ['challengeId']);
    assert.equal(users.length + sellers.length, 0, 'an unproven address creates nothing');
    assert.equal((await post('code', { email: 'ama@kitchen.com' })).status, 429, 'shares the sign-in send limit');

    const wrong = codes['ama@kitchen.com'] === '111111' ? '222222' : '111111';
    assert.equal((await post('session', { challengeId: start.body.challengeId, code: wrong })).status, 401);
    assert.equal(users.length + sellers.length, 0);
    const done = await post('session', { challengeId: start.body.challengeId, code: codes['ama@kitchen.com'] });
    assert.equal(done.status, 200);
    assert.equal(done.body.memberships[0].seller.legalName, 'Ama Kitchen');
    assert.equal(done.body.memberships[0].seller.state, 'DRAFT', 'still needs Bytspot approval');
    assert.deepEqual(done.body.memberships[0].seller.satisfied, ['legalName', 'contactEmail']);
    assert.equal(done.body.memberships[0].seat.role, 'owner');
    assert.equal(sellers[0].approvedAt, undefined);
    assert.ok(users[0].emailVerifiedAt instanceof Date);
    assert.deepEqual(told, ['Ama Kitchen']);
    assert.equal((await post('session', { challengeId: start.body.challengeId, code: codes['ama@kitchen.com'] })).status, 401, 'a code works once');

    const { hashEmailForChallenge } = await import('../vendor/otp');
    await redis.del(`vendor:otp:send:email:${hashEmailForChallenge('ama@kitchen.com')}:cool`);
    const again = await post('register', { email: 'ama@kitchen.com', legalName: 'Second Name' });
    assert.equal(again.status, 200);
    assert.equal((await post('session', { challengeId: again.body.challengeId, code: codes['ama@kitchen.com'] })).status, 200);
    assert.equal(sellers.length, 1, 'registering again opens the one still being set up');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
