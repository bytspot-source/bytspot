import { db } from '../lib/db';
import { config } from '../config';
import { captureError } from '../lib/observability';
import { isBlockedBetween } from './safety';
import { sendOnce } from './scheduledPushes';

/**
 * Friends are accepted `social_invitations` rows. Joining with someone's
 * invite makes the two friends once, when the new member's email is confirmed;
 * removing a friend deletes the row, and nothing here creates it again.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export function networkUrl(): string {
  return `${config.partyShareBaseUrl}/profile/network`;
}

export function friendPair(a: string, b: string) {
  return [{ fromUserId: a, toUserId: b }, { fromUserId: b, toUserId: a }];
}

async function nameOf(userId: string): Promise<string> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { name: true } });
  return user?.name?.trim() || 'A Bytspot member';
}

/** At most one a day from the same person, so cancelling and asking again does not page anyone twice. */
export async function alertFriendRequest(input: { fromUserId: string; toUserId: string; now?: Date }): Promise<number> {
  const day = Math.floor((input.now ?? new Date()).getTime() / DAY_MS);
  return sendOnce({
    userIds: [input.toUserId],
    categories: ['reminders'],
    dedupeKey: `friend.request:${input.fromUserId}:${day}`,
    title: 'Friend request',
    body: `${await nameOf(input.fromUserId)} wants to connect`,
    url: networkUrl(),
    type: 'friend.request',
  });
}

export async function alertFriendAccepted(inviteId: string): Promise<number> {
  const invite = await db.socialInvitation.findUnique({ where: { id: inviteId }, select: { fromUserId: true, toUserId: true, status: true } });
  if (invite?.status !== 'accepted') return 0;
  return sendOnce({
    userIds: [invite.fromUserId],
    categories: ['reminders'],
    dedupeKey: `friend.accepted:${inviteId}`,
    title: 'You have a new friend',
    body: `${await nameOf(invite.toUserId)} accepted your friend request`,
    url: networkUrl(),
    type: 'friend.accepted',
  });
}

/** A push is a courtesy on top of a completed write; it must never fail it. */
export function dispatchFriendRequest(input: { fromUserId: string; toUserId: string }): void {
  void alertFriendRequest(input).catch((error) => captureError(error, { flow: 'friend-request-push' }));
}

export function dispatchFriendAccepted(inviteId: string): void {
  void alertFriendAccepted(inviteId).catch((error) => captureError(error, { flow: 'friend-accepted-push' }));
}

/**
 * Makes a newly joined member and whoever invited them friends. Returns false
 * when they already are, when either said no before, or when either cannot be
 * connected.
 */
export async function connectInvitedMember(memberId: string, inviterId: string, now = new Date()): Promise<boolean> {
  if (memberId === inviterId) return false;
  const active = await db.user.count({
    where: { id: { in: [memberId, inviterId] }, emailVerifiedAt: { not: null }, deletedAt: null, suspendedAt: null },
  });
  if (active !== 2 || await isBlockedBetween(memberId, inviterId)) return false;

  const existing = await db.socialInvitation.findMany({ where: { OR: friendPair(memberId, inviterId) }, select: { status: true } });
  if (existing.some((row) => row.status !== 'pending')) return false;
  if (existing.length > 0) {
    const answered = await db.socialInvitation.updateMany({
      where: { status: 'pending', OR: friendPair(memberId, inviterId) },
      data: { status: 'accepted', respondedAt: now },
    });
    if (answered.count === 0) return false;
  } else {
    // skipDuplicates: a request sent at the same moment wins.
    const created = await db.socialInvitation.createMany({
      data: [{ fromUserId: inviterId, toUserId: memberId, status: 'accepted', respondedAt: now }],
      skipDuplicates: true,
    });
    if (created.count === 0) return false;
  }
  await sendOnce({
    userIds: [inviterId],
    categories: ['reminders'],
    dedupeKey: `friend.joined:${memberId}`,
    title: 'Your friend joined Bytspot',
    body: `${await nameOf(memberId)} joined with your invite. You're now friends.`,
    url: networkUrl(),
    type: 'friend.joined',
  });
  return true;
}

/** connectInvitedMember for a sign-up or join that must not fail because of it. */
export async function connectInvitedMemberQuietly(memberId: string, inviterId: string): Promise<void> {
  try {
    await connectInvitedMember(memberId, inviterId);
  } catch (error) {
    captureError(error, { flow: 'invite-friend' });
  }
}
