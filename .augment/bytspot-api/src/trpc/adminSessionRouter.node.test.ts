import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { db } from '../lib/db';
import type { AuthPayload } from '../middleware/auth';
import { handlePromoPhotoUpload } from '../routes/promoPhotos';
import { holdPendingEmail } from '../services/accountEmails';
import { assertMayMoveAccountEmail, verifiedAdminGroup } from '../services/adminRbac';
import { createChallenge } from '../vendor/otp';
import { redisHandle } from '../vendor/redisHandle';
import { appRouter } from './router';
import { createCallerFactory, resetLocalRateLimitForTests } from './trpc';

const user = db.user as any;
const sent: { to: string; subject: string }[] = [];
let mailError: { message: string } | null = null;
require.cache[require.resolve('resend')] = { exports: { Resend: class { emails = { send: async (mail: any) => { if (!mailError) sent.push(mail); return { error: mailError }; } }; } } } as any;

const call = createCallerFactory(appRouter);
const as = (claims: Partial<AuthPayload> = {}) => call({ user: { userId: 'boss', email: 'boss@bytspot.com', ...claims }, clientRateLimitKey: 'admin-session' });
const emailedCode = () => /^(\d+) is your Bytspot Admin code$/.exec(sent.at(-1)!.subject)![1];

beforeEach(() => {
  resetLocalRateLimitForTests();
  Object.assign(config as any, { adminUserIds: 'boss:BYTSPOT_ADMIN,other:BYTSPOT_ADMIN', resendApiKey: 'test-key', adminSigninCode: true });
  sent.length = 0;
  mailError = null;
  console.log = () => {};
  const store = new Map<string, string>();
  redisHandle.get = () => ({
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => { store.set(key, value); return 'OK'; },
    del: async (...keys) => keys.filter((key) => store.delete(key)).length,
    ttl: async (key) => (store.has(key) ? 600 : -2),
    incr: async (key) => { const next = Number(store.get(key) ?? 0) + 1; store.set(key, String(next)); return next; },
    expire: async () => 1,
    getdel: async (key) => { const value = store.get(key) ?? null; store.delete(key); return value; },
  });
  user.findUnique = async () => ({ email: 'boss@bytspot.com', deletedAt: null, suspendedAt: null, purgeAfter: null });
  (db.venuePromo as any).findMany = async () => [];
});

test('a password alone opens nothing; the emailed code opens Admin for 12 hours', async () => {
  await assert.rejects(as().admin.promos.list(), { code: 'UNAUTHORIZED' });

  const start = await as().admin.session.sendCode();
  assert.ok(start.required);
  assert.equal(start.sentTo, 'b•••@bytspot.com');
  assert.equal(sent.at(-1)!.to, 'boss@bytspot.com');
  assert.equal(JSON.stringify(start).includes(emailedCode()), false, 'the code travels only by email');

  const { token } = await as().admin.session.verify({ challengeId: start.challengeId, code: emailedCode() });
  const claims = jwt.verify(token, config.jwtSecret) as AuthPayload & { exp: number; iat: number };
  assert.equal(claims.userId, 'boss');
  assert.equal(claims.exp - claims.iat, 12 * 60 * 60);
  assert.deepEqual(await as(claims).admin.promos.list(), { promos: [] });
  assert.deepEqual(await as(claims).admin.session.sendCode(), { required: false });
});

test('a wrong, reused or borrowed code is refused', async () => {
  const start = await as().admin.session.sendCode();
  assert.ok(start.required);
  const code = emailedCode();
  const wrong = code === '000000' ? '111111' : '000000';
  await assert.rejects(as().admin.session.verify({ challengeId: start.challengeId, code: wrong.slice(0, code.length) }), { code: 'BAD_REQUEST' });
  await as().admin.session.verify({ challengeId: start.challengeId, code });
  await assert.rejects(as().admin.session.verify({ challengeId: start.challengeId, code }), { code: 'BAD_REQUEST' });

  const mine = await createChallenge('boss@bytspot.com', 'boss', 'admin');
  await assert.rejects(as({ userId: 'other' }).admin.session.verify({ challengeId: mine.id, code: mine.code }), { code: 'BAD_REQUEST' });
  const member = await createChallenge('boss@bytspot.com', 'boss', 'member');
  await assert.rejects(as().admin.session.verify({ challengeId: member.id, code: member.code }), { code: 'BAD_REQUEST' });
});

test('guessing stops after a few tries, even with the right code', async () => {
  const start = await as().admin.session.sendCode();
  assert.ok(start.required);
  const code = emailedCode();
  const wrong = String((Number(code) + 1) % 10 ** code.length).padStart(code.length, '0');
  for (let i = 0; i < 5; i++) await assert.rejects(as().admin.session.verify({ challengeId: start.challengeId, code: wrong }));
  await assert.rejects(as().admin.session.verify({ challengeId: start.challengeId, code }), { code: 'BAD_REQUEST' });
});

test('a guest gets no code, and the claim alone makes nobody an admin', async () => {
  const guest = as({ userId: 'guest', adminVerified: true });
  await assert.rejects(guest.admin.session.sendCode(), { code: 'FORBIDDEN' });
  await assert.rejects(guest.admin.session.verify({ challengeId: 'x', code: '000000' }), { code: 'FORBIDDEN' });
  await assert.rejects(guest.admin.promos.list(), { code: 'FORBIDDEN' });
  assert.equal(sent.length, 0);
  assert.equal(verifiedAdminGroup({ userId: 'guest', email: 'g@x.test', adminVerified: true }), null);
});

test('photo uploads need the code too', async () => {
  let status = 0;
  const res: any = { status: (code: number) => { status = code; return res; }, json: () => res };
  await handlePromoPhotoUpload({ user: { userId: 'boss', email: 'boss@bytspot.com' }, params: { id: 'p1' }, body: {} } as any, res);
  assert.equal(status, 403);
});

test('a stolen password cannot move the admin account email by any route, which is where the code goes', async () => {
  const moved: string[] = [];
  user.update = async () => { moved.push('update'); return {}; };
  (db.userEmail as any).create = async () => { moved.push('extra'); return {}; };
  await assert.rejects(as().auth.makeAccountEmail({ email: 'thief@example.test' }), { code: 'FORBIDDEN' });
  await assert.rejects(as().auth.addEmail({ email: 'thief@example.test', makeAccountEmail: true }), { code: 'FORBIDDEN' });
  // A request held from before this rule is refused when it is confirmed.
  const held = await createChallenge('thief@example.test', 'boss', 'email');
  await holdPendingEmail(held.id, { email: 'thief@example.test', makeAccountEmail: true });
  await assert.rejects(as().auth.confirmAddEmail({ challengeId: held.id, code: held.code }), { code: 'FORBIDDEN' });
  assert.deepEqual(moved, []);
  assert.equal(sent.length, 0);
});

test('members, and admins who entered the code, can still change their account email', () => {
  assert.doesNotThrow(() => assertMayMoveAccountEmail({ userId: 'guest', email: 'g@x.test' }));
  assert.doesNotThrow(() => assertMayMoveAccountEmail({ userId: 'boss', email: 'b@x.test', adminVerified: true }));
});

test('an email that fails to send says so and can be tried again at once', async () => {
  mailError = { message: 'down' };
  await assert.rejects(as().admin.session.sendCode(), { code: 'INTERNAL_SERVER_ERROR' });
  mailError = null;
  assert.ok((await as().admin.session.sendCode()).required);
});

test('ADMIN_SIGNIN_CODE=off lets an admin in when email is down', async () => {
  (config as any).adminSigninCode = false;
  assert.deepEqual(await as().admin.session.sendCode(), { required: false });
  assert.deepEqual(await as().admin.promos.list(), { promos: [] });
});
