import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { db } from '../lib/db';
import { alertFriendAccepted, alertFriendRequest, connectInvitedMember } from './friends';
import { payInviterOf } from './referrals';

const user = db.user as any;
const invitation = db.socialInvitation as any;
let rows: { status: string }[];
let created: any[];
let sends: { userId: string; dedupeKey: string }[];

beforeEach(() => {
  rows = [];
  created = [];
  sends = [];
  user.count = async () => 2;
  user.findUnique = async ({ where }: any) => (where.id === 'usr_new' ? { ref: 'usr_ama', name: 'Kofi' } : { id: where.id, name: 'Ama' });
  user.findMany = async ({ where }: any) => (where.ref ? [] : where.id.in.map((id: string) => ({ id, notificationPrefs: null })));
  (db.userBlock as any).findFirst = async () => null;
  invitation.findMany = async () => rows;
  invitation.createMany = async ({ data }: any) => { created.push(...data); return { count: data.length }; };
  invitation.updateMany = async () => ({ count: rows.length });
  (db.notificationSend as any).create = async ({ data }: any) => {
    if (sends.some((s) => s.userId === data.userId && s.dedupeKey === data.dedupeKey)) throw Object.assign(new Error('unique'), { code: 'P2002' });
    sends.push(data);
    return data;
  };
  (db.iOSPushDevice as any).findMany = async () => [];
});

test('confirming an invited account makes the two friends and tells the inviter', async () => {
  await payInviterOf('usr_new');
  assert.equal(created.length, 1);
  assert.equal(created[0].fromUserId, 'usr_ama');
  assert.equal(created[0].toUserId, 'usr_new');
  assert.equal(created[0].status, 'accepted');
  assert.deepEqual(sends, [{ userId: 'usr_ama', dedupeKey: 'friend.joined:usr_new' }]);
});

test('only confirmed, active, unblocked members are connected', async () => {
  let where: any;
  user.count = async (args: any) => { where = args.where; return 1; };
  assert.equal(await connectInvitedMember('usr_new', 'usr_ama'), false);
  assert.deepEqual([where.emailVerifiedAt, where.deletedAt, where.suspendedAt], [{ not: null }, null, null]);

  user.count = async () => 2;
  (db.userBlock as any).findFirst = async () => ({ id: 'block' });
  assert.equal(await connectInvitedMember('usr_new', 'usr_ama'), false);
  assert.equal(await connectInvitedMember('usr_ama', 'usr_ama'), false);
  assert.equal(created.length, 0);
});

test('a waiting request is accepted; an earlier answer is left alone', async () => {
  rows = [{ status: 'pending' }];
  assert.equal(await connectInvitedMember('usr_new', 'usr_ama'), true);
  for (const status of ['accepted', 'declined']) {
    rows = [{ status }];
    assert.equal(await connectInvitedMember('usr_new', 'usr_ama'), false, status);
  }
  assert.equal(created.length, 0);
});

test('a friend request is announced once a day per sender', async () => {
  const now = new Date('2026-12-27T12:00:00Z');
  const ask = (when: Date) => alertFriendRequest({ fromUserId: 'usr_ama', toUserId: 'usr_kofi', now: when });
  assert.equal(await ask(now), 1);
  assert.equal(await ask(new Date('2026-12-27T13:00:00Z')), 0);
  assert.equal(await ask(new Date('2026-12-28T13:00:00Z')), 1);
});

test('the sender hears about an accepted request, and only an accepted one', async () => {
  invitation.findUnique = async () => ({ fromUserId: 'usr_ama', toUserId: 'usr_kofi', status: 'declined' });
  assert.equal(await alertFriendAccepted('inv_1'), 0);
  invitation.findUnique = async () => ({ fromUserId: 'usr_ama', toUserId: 'usr_kofi', status: 'accepted' });
  assert.equal(await alertFriendAccepted('inv_1'), 1);
  assert.deepEqual(sends.map((s) => s.userId), ['usr_ama']);
});
