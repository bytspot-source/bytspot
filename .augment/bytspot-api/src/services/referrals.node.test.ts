import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { db } from '../lib/db';
import { claimPlanInvite, payInviterOf } from './referrals';

const user = db.user as any;
const pointTransaction = db.pointTransaction as any;
let paid: any[] = [];

beforeEach(() => {
  paid = [];
  user.count = async () => 0;
  user.findMany = async () => [{ id: 'usr_new' }];
  pointTransaction.createMany = async (args: any) => { paid.push(...args.data); return { count: args.data.length }; };
});

test('a confirmed member pays the person who invited them', async () => {
  user.findUnique = async (args: any) => (args.where.id === 'usr_new' ? { ref: 'usr_ama' } : { id: 'usr_ama' });
  await payInviterOf('usr_new');
  assert.deepEqual(paid.map((row) => [row.userId, row.amount]), [['usr_ama', 100]]);
});

test('a campaign source or no source pays nobody', async () => {
  user.findUnique = async (args: any) => (args.where.id === 'usr_new' ? { ref: 'native_ios' } : null);
  await payInviterOf('usr_new');
  user.findUnique = async () => ({ ref: null });
  await payInviterOf('usr_new');
  assert.equal(paid.length, 0);
});

test('nothing is paid until the invited member confirms their email', async () => {
  user.findUnique = async (args: any) => (args.where.id === 'usr_new' ? { ref: 'usr_ama' } : { id: 'usr_ama' });
  user.findMany = async (args: any) => { assert.deepEqual(args.where.emailVerifiedAt, { not: null }); return []; };
  await payInviterOf('usr_new');
  assert.equal(paid.length, 0);
});

test('a creator cannot refer themselves', async () => {
  user.updateMany = async () => assert.fail('must not credit yourself');
  assert.equal(await claimPlanInvite(db, 'usr_ama', 'usr_ama'), false);
});
