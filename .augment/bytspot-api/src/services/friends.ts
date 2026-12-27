import { db } from '../lib/db';
import { config } from '../config';
import { captureError } from '../lib/observability';
import { isBlockedBetween } from './safety';
import { claimNotificationSend, sendOnce } from './scheduledPushes';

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
 * connected. `silent` tells nobody.
 */
export async function connectInvitedMember(memberId: string, inviterId: string, { now = new Date(), silent = false } = {}): Promise<boolean> {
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
  if (silent) return true;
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

export interface PastInviteReport { candidates: number; connected: number; skipped: number; alreadyDone: number }

/**
 * Connects members whose email was confirmed before `before` with whoever
 * invited them, telling nobody. Each pair is handled once: the claimed key
 * keeps a second run from restoring a friend someone has since removed.
 */
export async function connectPastInvites({ before, dryRun = false }: { before: Date; dryRun?: boolean }): Promise<PastInviteReport> {
  const members = await db.user.findMany({
    where: { ref: { not: null }, emailVerifiedAt: { lt: before }, deletedAt: null, suspendedAt: null },
    select: { id: true, ref: true },
  });
  // `ref` can also be a campaign source.
  const inviters = new Set((await db.user.findMany({
    where: { id: { in: [...new Set(members.map((member) => member.ref!))] } },
    select: { id: true },
  })).map((inviter) => inviter.id));
  const pairs = members.filter((member) => inviters.has(member.ref!) && member.ref !== member.id);

  const report: PastInviteReport = { candidates: pairs.length, connected: 0, skipped: 0, alreadyDone: 0 };
  if (dryRun) return report;
  for (const { id: memberId, ref } of pairs) {
    const handled = await db.notificationSend.findFirst({
      where: { userId: ref!, dedupeKey: { in: [`friend.joined:${memberId}`, `friend.past-invite:${memberId}`] } },
      select: { userId: true },
    });
    if (handled || !await claimNotificationSend(ref!, `friend.past-invite:${memberId}`)) report.alreadyDone += 1;
    else if (await connectInvitedMember(memberId, ref!, { silent: true })) report.connected += 1;
    else report.skipped += 1;
  }
  return report;
}
