import { createHash } from 'crypto';
import { db } from '../lib/db';
import { captureError } from '../lib/observability';

/**
 * Referral points. A new account's `ref` holds its inviter's id (see
 * inviteCodes.ts). The inviter is paid once per invited member, and only after
 * that member's email is confirmed, so made-up addresses earn nothing.
 */

export const REFERRAL_POINTS = 100;

/** How long after signing up a member still counts as brought in by a Plan link. */
export const PLAN_REFERRAL_WINDOW_MS = 48 * 60 * 60 * 1000;

/** What `ref` holds when nobody has been credited: the iOS app's default source, or nothing. */
const UNCLAIMED_REF = [{ ref: null }, { ref: 'native_ios' }];

export type ReferralDatabase = Pick<typeof db, 'user' | 'pointTransaction'>;

/** One ledger row per invited member. Hashed because the inviter can read ledger ids. */
export function referralTransactionId(invitedUserId: string): string {
  return `referral_${createHash('sha256').update(invitedUserId).digest('hex').slice(0, 32)}`;
}

/** Pays the inviter for every confirmed member not paid for yet. Safe to repeat. */
export async function settleReferrals(inviterId: string, database: ReferralDatabase = db): Promise<void> {
  const invited = await database.user.findMany({
    where: { ref: inviterId, emailVerifiedAt: { not: null }, id: { not: inviterId } },
    select: { id: true },
  });
  if (invited.length === 0) return;
  await database.pointTransaction.createMany({
    data: invited.map(({ id }) => ({
      id: referralTransactionId(id),
      userId: inviterId,
      type: 'earn',
      amount: REFERRAL_POINTS,
      description: 'A friend joined Bytspot',
      category: 'referral',
    })),
    skipDuplicates: true,
  });
}

/** settleReferrals for a read or sign-in that must not fail because of it. */
export async function settleReferralsQuietly(inviterId: string): Promise<void> {
  try {
    await settleReferrals(inviterId);
  } catch (error) {
    captureError(error, { flow: 'referral-points' });
  }
}

/** Pays whoever invited this member. `ref` can also be a campaign source, which pays nobody. */
export async function payInviterOf(memberId: string): Promise<void> {
  try {
    const member = await db.user.findUnique({ where: { id: memberId }, select: { ref: true } });
    if (!member?.ref) return;
    const inviter = await db.user.findUnique({ where: { id: member.ref }, select: { id: true } });
    if (inviter) await settleReferrals(inviter.id);
  } catch (error) {
    captureError(error, { flow: 'referral-points' });
  }
}

/** Credits a Plan's creator with a brand-new member who joined from its link, unless someone else already was. */
export async function creditPlanInvite(memberId: string, creatorId: string, now = new Date()): Promise<void> {
  if (memberId === creatorId) return;
  try {
    const credited = await db.user.updateMany({
      where: { id: memberId, createdAt: { gte: new Date(now.getTime() - PLAN_REFERRAL_WINDOW_MS) }, OR: UNCLAIMED_REF },
      data: { ref: creatorId },
    });
    if (credited.count === 1) await settleReferrals(creatorId);
  } catch (error) {
    captureError(error, { flow: 'referral-points' });
  }
}
