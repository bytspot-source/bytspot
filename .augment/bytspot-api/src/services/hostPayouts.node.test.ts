import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { db } from '../lib/db';
import { stripeHandle } from '../vendor/payout';
import { accountNotOnPlatform, ensureHostAccount, hostOnboardingLink } from './hostPayouts';

const restores: Array<() => void> = [];
function stub(target: any, key: string, implementation: (...args: any[]) => any) {
  const original = target[key]; target[key] = implementation;
  restores.push(() => { target[key] = original; });
}
afterEach(() => { while (restores.length) restores.pop()!(); });

let stored: { stripeAccountId: string } | null;
let deleted: unknown;
let created: unknown;

beforeEach(() => {
  stored = { stripeAccountId: 'acct_old' }; deleted = null; created = null;
  stub(db.hostPayoutAccount, 'findUnique', async () => stored);
  stub(db.hostPayoutAccount, 'deleteMany', async (args: unknown) => { deleted = args; stored = null; return { count: 1 }; });
  stub(db.hostPayoutAccount, 'upsert', async (args: any) => { created = args; return { stripeAccountId: args.create.stripeAccountId }; });
  stub(db.user, 'findFirst', async () => ({ email: 'host@example.test' }));
});

const stripe = (retrieve: (account: string) => Promise<unknown>) => ({ v2: { core: {
  accounts: {
    retrieve,
    create: async () => ({ id: 'acct_new' }),
  },
  accountLinks: { create: async () => ({ url: 'https://connect.stripe.com/setup/s/test' }) },
} } }) as any;

test('a stale host account Stripe no longer recognises is replaced', async () => {
  const calls: string[] = [];
  const id = await ensureHostAccount('user-1', stripe(async (account: string) => {
    calls.push(account);
    throw new Error('You requested an account link for an account that is not connected to your platform or does not exist.');
  }));
  assert.equal(id, 'acct_new');
  assert.deepEqual(calls, ['acct_old']);
  assert.deepEqual(deleted, { where: { userId: 'user-1', stripeAccountId: 'acct_old' } });
  assert.equal((created as any).create.stripeAccountId, 'acct_new');
  assert.equal((created as any).update.stripeAccountId, 'acct_new');
});

test('an account Stripe still has is kept and no new one is made', async () => {
  const id = await ensureHostAccount('user-1', stripe(async () => ({ id: 'acct_old' })));
  assert.equal(id, 'acct_old');
  assert.equal(deleted, null);
  assert.equal(created, null);
});

test('any other Stripe error is surfaced, not treated as a stale account', async () => {
  await assert.rejects(
    ensureHostAccount('user-1', stripe(async () => { throw new Error('Stripe is unreachable'); })),
    /Stripe is unreachable/,
  );
  assert.equal(deleted, null);
});

test('the onboarding link opens for a host whose stored account was stale', async () => {
  stub(stripeHandle, 'client', () => stripe(async () => { throw new Error('does not exist'); }));
  const link = await hostOnboardingLink('user-1');
  assert.equal(link?.url, 'https://connect.stripe.com/setup/s/test');
});

test('only Stripe losing the account counts as stale', () => {
  assert.equal(accountNotOnPlatform(new Error('not connected to your platform or does not exist')), true);
  assert.equal(accountNotOnPlatform(new Error('does not exist')), true);
  assert.equal(accountNotOnPlatform(new Error('rate limit')), false);
  assert.equal(accountNotOnPlatform('does not exist'), false);
});
