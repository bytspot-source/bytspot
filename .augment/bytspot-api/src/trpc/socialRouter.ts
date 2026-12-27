/**
 * Social sub-router — Phase 1: Follow graph, feed, leaderboard.
 * WS-Social Phase 1: connection invitations, privacy-preserving contact
 * graph, circles, and the double-opt-in People You Met surface.
 */
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { router, protectedProcedure, publicProcedure, rateLimitMiddleware } from './trpc';
import { db } from '../lib/db';
import { blockedUserIds, isBlockedBetween } from '../services/safety';
import { keyContactHash } from '../lib/contactHash';
import { inviteCodeOwnerId } from '../services/inviteCodes';
import { dispatchFriendAccepted, dispatchFriendRequest, friendPair } from '../services/friends';

const surfaceInput = z.string().max(40).optional();
// Clients send only salted SHA-256 hex digests of normalized contact
// identifiers (shared iOS `BytspotContactHasher` contract). Raw emails and
// phone numbers are never accepted, stored, or returned.
const hashedContactInput = z.string().regex(/^[a-f0-9]{64}$/, 'Contact hashes must be lowercase SHA-256 hex digests.');
// Guest states eligible to opt in to People You Met (access-granted going
// guests may opt in before or during the party).
const optInEligibleGuestStatuses = ['rsvp', 'ticketed', 'approved', 'checked-in'];
// Parties without an explicit endsAt are treated as ended this long after
// startsAt so People You Met never opens mid-event.
const PARTY_DEFAULT_DURATION_MS = 6 * 60 * 60 * 1000;

function displayName(name: string | null | undefined): string {
  return name?.trim() || 'Bytspot member';
}

type InvitePair = { fromUserId: string; toUserId: string; status: string };

function relationshipStatus(invites: InvitePair[], viewerId: string, otherUserId: string): 'connected' | 'invite_sent' | 'invite_received' | 'declined' | 'suggested' {
  const pair = invites.find((invite) =>
    (invite.fromUserId === viewerId && invite.toUserId === otherUserId) ||
    (invite.fromUserId === otherUserId && invite.toUserId === viewerId));
  if (!pair) return 'suggested';
  if (pair.status === 'accepted') return 'connected';
  if (pair.status === 'declined') return 'declined';
  return pair.fromUserId === viewerId ? 'invite_sent' : 'invite_received';
}

// iOS `NativePeopleMetPerson` contract: 'pending' | 'accepted' | 'declined',
// or omitted entirely when no invitation exists in either direction.
function inviteStatus(invites: InvitePair[], viewerId: string, otherUserId: string): 'pending' | 'accepted' | 'declined' | undefined {
  const pair = invites.find((invite) =>
    (invite.fromUserId === viewerId && invite.toUserId === otherUserId) ||
    (invite.fromUserId === otherUserId && invite.toUserId === viewerId));
  if (!pair) return undefined;
  if (pair.status === 'accepted' || pair.status === 'declined' || pair.status === 'pending') return pair.status;
  return 'pending';
}

/** Connection invitations between two members. */
const socialInvitesRouter = router({
  create: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'social:invites-create' }))
    .input(z.object({
      // `inviteCode` is the member's 6-character code; `user` is their account id.
      targetType: z.enum(['user', 'inviteCode']),
      targetValue: z.string().min(1).max(128),
      groupId: z.string().min(1).max(128).optional(),
      surface: surfaceInput,
    }))
    .mutation(async ({ ctx, input }) => {
      const targetId = input.targetType === 'inviteCode' ? await inviteCodeOwnerId(input.targetValue) : input.targetValue;
      if (targetId === ctx.user.userId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'You cannot invite yourself.' });
      }
      const target = targetId ? await db.user.findUnique({ where: { id: targetId }, select: { id: true, name: true } }) : null;
      // Someone either of them blocked reads exactly like nobody.
      if (!target || await isBlockedBetween(ctx.user.userId, target.id)) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'That member was not found.' });
      }
      // A supplied circle must belong to the caller; it is echoed for the
      // client but never grants the recipient access to the circle.
      let circle: { id: string; name: string } | null = null;
      if (input.groupId) {
        circle = await db.socialCircle.findFirst({ where: { id: input.groupId, ownerId: ctx.user.userId }, select: { id: true, name: true } });
        if (!circle) throw new TRPCError({ code: 'NOT_FOUND', message: 'That circle was not found.' });
      }
      // Invitations are directional rows, so check both directions before
      // writing: an accepted pair is idempotent, and a pending invite from the
      // target must be answered rather than shadowed by a duplicate.
      const existingPair = await db.socialInvitation.findMany({
        where: {
          OR: [
            { fromUserId: ctx.user.userId, toUserId: target.id },
            { fromUserId: target.id, toUserId: ctx.user.userId },
          ],
        },
      });
      const accepted = existingPair.find((row) => row.status === 'accepted');
      if (accepted) {
        return {
          id: accepted.id,
          direction: accepted.fromUserId === ctx.user.userId ? ('outgoing' as const) : ('incoming' as const),
          status: accepted.status,
          person: { userId: target.id, name: displayName(target.name) },
          groupId: circle?.id ?? null,
          groupName: circle?.name ?? null,
          createdAt: accepted.createdAt.toISOString(),
          respondedAt: accepted.respondedAt?.toISOString() ?? null,
        };
      }
      const reversePending = existingPair.find((row) => row.fromUserId === target.id && row.status === 'pending');
      if (reversePending) {
        throw new TRPCError({ code: 'CONFLICT', message: 'This person already invited you. Respond to their invitation instead.' });
      }
      // A reverse-direction declined row does not block the caller's own
      // pending invite, but the upsert never resurrects a caller→target row
      // the target already declined.
      let invite;
      try {
        invite = await db.socialInvitation.upsert({
          where: { fromUserId_toUserId: { fromUserId: ctx.user.userId, toUserId: target.id } },
          create: { fromUserId: ctx.user.userId, toUserId: target.id, status: 'pending' },
          update: {},
        });
      } catch (error) {
        // The partial unique index on the unordered user pair
        // (social_invitations_pair_active_key) closes the race where both
        // members create reciprocal invites concurrently: the loser lands here.
        if (error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'P2002') {
          throw new TRPCError({ code: 'CONFLICT', message: 'This person already invited you. Respond to their invitation instead.' });
        }
        throw error;
      }
      if (!existingPair.some((row) => row.id === invite.id)) dispatchFriendRequest({ fromUserId: ctx.user.userId, toUserId: target.id });
      return {
        id: invite.id,
        direction: 'outgoing' as const,
        status: invite.status,
        person: { userId: target.id, name: displayName(target.name) },
        groupId: circle?.id ?? null,
        groupName: circle?.name ?? null,
        createdAt: invite.createdAt.toISOString(),
        respondedAt: invite.respondedAt?.toISOString() ?? null,
      };
    }),

  list: protectedProcedure
    .input(z.object({ surface: surfaceInput }).optional())
    .query(async ({ ctx }) => {
      const blocked = [...await blockedUserIds(ctx.user.userId)];
      const rows = await db.socialInvitation.findMany({
        where: {
          OR: [{ fromUserId: ctx.user.userId }, { toUserId: ctx.user.userId }],
          ...(blocked.length > 0 ? { NOT: [{ fromUserId: { in: blocked } }, { toUserId: { in: blocked } }] } : {}),
        },
        include: {
          fromUser: { select: { id: true, name: true } },
          toUser: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      return {
        invites: rows.map((invite) => {
          const incoming = invite.toUserId === ctx.user.userId;
          const other = incoming ? invite.fromUser : invite.toUser;
          return {
            id: invite.id,
            direction: incoming ? ('incoming' as const) : ('outgoing' as const),
            status: invite.status,
            person: { userId: other.id, name: displayName(other.name) },
            createdAt: invite.createdAt.toISOString(),
            respondedAt: invite.respondedAt?.toISOString() ?? null,
          };
        }),
      };
    }),

  respond: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'social:invites-respond' }))
    .input(z.object({
      inviteId: z.string().min(1).max(128),
      response: z.enum(['accepted', 'declined']),
      surface: surfaceInput,
    }))
    .mutation(async ({ ctx, input }) => {
      // Only the recipient of a still-pending invitation may respond.
      const updated = await db.socialInvitation.updateMany({
        where: { id: input.inviteId, toUserId: ctx.user.userId, status: 'pending' },
        data: { status: input.response, respondedAt: new Date() },
      });
      if (updated.count !== 1) throw new TRPCError({ code: 'NOT_FOUND', message: 'That invitation is not awaiting your response.' });
      if (input.response === 'accepted') dispatchFriendAccepted(input.inviteId);
      return { inviteId: input.inviteId, status: input.response };
    }),

  /** Sender-only cancel of a still-pending invite. Deletes the row so the pair can be re-invited. */
  cancel: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'social:invites-cancel' }))
    .input(z.object({
      inviteId: z.string().min(1).max(128),
      surface: surfaceInput,
    }))
    .mutation(async ({ ctx, input }) => {
      const deleted = await db.socialInvitation.deleteMany({
        where: { id: input.inviteId, fromUserId: ctx.user.userId, status: 'pending' },
      });
      if (deleted.count !== 1) throw new TRPCError({ code: 'NOT_FOUND', message: 'That invitation is not awaiting cancellation.' });
      return { success: true };
    }),
});

/** Everyone the caller is connected with, however the connection started. */
const socialFriendsRouter = router({
  list: protectedProcedure
    .input(z.object({ surface: surfaceInput }).optional())
    .query(async ({ ctx }) => {
      const me = ctx.user.userId;
      const blocked = [...await blockedUserIds(me)];
      const rows = await db.socialInvitation.findMany({
        where: {
          status: 'accepted',
          OR: [{ fromUserId: me }, { toUserId: me }],
          ...(blocked.length > 0 ? { NOT: [{ fromUserId: { in: blocked } }, { toUserId: { in: blocked } }] } : {}),
        },
        include: {
          fromUser: { select: { id: true, name: true, suspendedAt: true, deletedAt: true } },
          toUser: { select: { id: true, name: true, suspendedAt: true, deletedAt: true } },
        },
        orderBy: { respondedAt: 'desc' },
        take: 500,
      });
      return {
        friends: rows
          .map((row) => (row.fromUserId === me ? row.toUser : row.fromUser))
          .filter((friend) => !friend.suspendedAt && !friend.deletedAt)
          .map((friend) => ({ userId: friend.id, name: displayName(friend.name) })),
      };
    }),

  /** Either friend may end it. Both leave each other's circles; either may ask again. */
  remove: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'social:friends-remove' }))
    .input(z.object({ userId: z.string().min(1).max(128), surface: surfaceInput }))
    .mutation(async ({ ctx, input }) => {
      const me = ctx.user.userId;
      const removed = await db.$transaction(async (tx) => {
        const ended = await tx.socialInvitation.deleteMany({ where: { status: 'accepted', OR: friendPair(me, input.userId) } });
        if (ended.count === 0) return ended;
        // A "no" from before they were friends would silently swallow a new request.
        await tx.socialInvitation.deleteMany({ where: { OR: friendPair(me, input.userId) } });
        await tx.socialCircleMember.deleteMany({
          where: { OR: [{ userId: input.userId, circle: { ownerId: me } }, { userId: me, circle: { ownerId: input.userId } }] },
        });
        return ended;
      });
      if (removed.count === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'You are not connected with that member.' });
      return { success: true };
    }),
});

/** Circles — owner-run private member groups. */
const socialGroupsRouter = router({
  list: protectedProcedure
    .input(z.object({ surface: surfaceInput }).optional())
    .query(async ({ ctx }) => {
      const circles = await db.socialCircle.findMany({
        where: { OR: [{ ownerId: ctx.user.userId }, { members: { some: { userId: ctx.user.userId } } }] },
        include: { members: { select: { userId: true } } },
        orderBy: { createdAt: 'asc' },
        take: 100,
      });
      return {
        groups: circles.map((circle) => ({
          id: circle.id,
          name: circle.name,
          ownerUserId: circle.ownerId,
          memberCount: circle.members.length,
          memberIds: circle.members.map((member) => member.userId),
          role: circle.ownerId === ctx.user.userId ? ('owner' as const) : ('member' as const),
        })),
      };
    }),

  create: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'social:groups-create' }))
    .input(z.object({
      name: z.string().trim().min(1).max(100),
      privacy: z.string().max(40).optional(),
      surface: surfaceInput,
    }))
    .mutation(async ({ ctx, input }) => {
      const circle = await db.socialCircle.create({ data: { ownerId: ctx.user.userId, name: input.name } });
      return { id: circle.id, name: circle.name, ownerUserId: circle.ownerId, memberCount: 0, memberIds: [], role: 'owner' as const };
    }),

  /** Delete a circle the caller owns. Memberships cascade at the DB level. */
  delete: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'social:groups-delete' }))
    .input(z.object({
      groupId: z.string().min(1).max(128),
      surface: surfaceInput,
    }))
    .mutation(async ({ ctx, input }) => {
      const circle = await db.socialCircle.findFirst({ where: { id: input.groupId, ownerId: ctx.user.userId }, select: { id: true } });
      if (!circle) throw new TRPCError({ code: 'NOT_FOUND', message: 'That circle was not found.' });
      await db.socialCircle.delete({ where: { id: circle.id } });
      return { success: true };
    }),

  members: router({
    add: protectedProcedure
      .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'social:groups-members-add' }))
      .input(z.object({
        groupId: z.string().min(1).max(128),
        userId: z.string().min(1).max(128),
        surface: surfaceInput,
      }))
      .mutation(async ({ ctx, input }) => {
        const circle = await db.socialCircle.findFirst({ where: { id: input.groupId, ownerId: ctx.user.userId }, select: { id: true } });
        if (!circle) throw new TRPCError({ code: 'NOT_FOUND', message: 'That circle was not found.' });
        const member = await db.user.findUnique({ where: { id: input.userId }, select: { id: true } });
        if (!member || await isBlockedBetween(ctx.user.userId, member.id)) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'That member was not found.' });
        }
        await db.socialCircleMember.upsert({
          where: { circleId_userId: { circleId: circle.id, userId: member.id } },
          create: { circleId: circle.id, userId: member.id },
          update: {},
        });
        return { success: true };
      }),

    remove: protectedProcedure
      .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'social:groups-members-remove' }))
      .input(z.object({
        groupId: z.string().min(1).max(128),
        userId: z.string().min(1).max(128),
        surface: surfaceInput,
      }))
      .mutation(async ({ ctx, input }) => {
        const circle = await db.socialCircle.findFirst({ where: { id: input.groupId, ownerId: ctx.user.userId }, select: { id: true } });
        if (!circle) throw new TRPCError({ code: 'NOT_FOUND', message: 'That circle was not found.' });
        await db.socialCircleMember.deleteMany({ where: { circleId: circle.id, userId: input.userId } });
        return { success: true };
      }),
  }),
});

/** People You Met — strictly double-opt-in, per-Party, post-event. */
const socialPeopleMetRouter = router({
  optIn: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'social:people-met-opt-in' }))
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .mutation(async ({ ctx, input }) => {
      const party = await db.party.findFirst({ where: { id: input.partyId, status: 'published' }, select: { id: true } });
      if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party not found.' });
      const guest = await db.partyGuest.findUnique({ where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } } });
      if (!guest?.accessGranted || !optInEligibleGuestStatuses.includes(guest.status)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only confirmed Party guests can opt in to People You Met.' });
      }
      await db.partyEncounterOptIn.upsert({
        where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } },
        create: { partyId: party.id, userId: ctx.user.userId },
        update: {},
      });
      return { partyId: party.id, optedIn: true };
    }),

  optOut: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'social:people-met-opt-out' }))
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .mutation(async ({ ctx, input }) => {
      // Deleting the row removes the caller from every People You Met surface
      // immediately; no party/guest checks so opt-out always succeeds.
      await db.partyEncounterOptIn.deleteMany({ where: { partyId: input.partyId, userId: ctx.user.userId } });
      return { partyId: input.partyId, optedIn: false };
    }),

  status: protectedProcedure
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .query(async ({ ctx, input }) => {
      const optIn = await db.partyEncounterOptIn.findUnique({
        where: { partyId_userId: { partyId: input.partyId, userId: ctx.user.userId } },
      });
      return { partyId: input.partyId, optedIn: Boolean(optIn) };
    }),

  list: protectedProcedure
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .query(async ({ ctx, input }) => {
      const party = await db.party.findFirst({ where: { id: input.partyId, status: 'published' }, select: { id: true, startsAt: true, endsAt: true } });
      if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party not found.' });
      // The surface opens only after the party has ended — endsAt when set,
      // otherwise the documented default duration past startsAt.
      const endedAt = party.endsAt ?? new Date(party.startsAt.getTime() + PARTY_DEFAULT_DURATION_MS);
      if (endedAt.getTime() >= Date.now()) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'People You Met opens after the Party has ended.' });
      }
      const [myOptIn, myGuest] = await Promise.all([
        db.partyEncounterOptIn.findUnique({ where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } } }),
        db.partyGuest.findUnique({ where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } } }),
      ]);
      // Fail closed: the caller must be an access-granted guest who opted in.
      if (!myOptIn || !myGuest?.accessGranted) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Opt in to People You Met to see other opted-in attendees.' });
      }
      // Real attendance is required on both sides — only door-checked-in
      // guests can see or be seen.
      if (myGuest.status !== 'checked-in') {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'People You Met is only available to guests who checked in at the door.' });
      }
      const blocked = [...await blockedUserIds(ctx.user.userId)];
      const optIns = await db.partyEncounterOptIn.findMany({
        where: { partyId: party.id, userId: { notIn: [ctx.user.userId, ...blocked] } },
        select: { userId: true },
        take: 200,
      });
      const optedInUserIds = optIns.map((optIn) => optIn.userId);
      if (optedInUserIds.length === 0) return { partyId: party.id, items: [] };
      // Only surface people who both opted in AND actually checked in.
      const guests = await db.partyGuest.findMany({
        where: { partyId: party.id, userId: { in: optedInUserIds }, accessGranted: true, status: 'checked-in' },
        include: { user: { select: { id: true, name: true } } },
      });
      if (guests.length === 0) return { partyId: party.id, items: [] };
      const attendeeIds = guests.map((guest) => guest.userId);
      const invites = await db.socialInvitation.findMany({
        where: {
          OR: [
            { fromUserId: ctx.user.userId, toUserId: { in: attendeeIds } },
            { fromUserId: { in: attendeeIds }, toUserId: ctx.user.userId },
          ],
        },
        select: { fromUserId: true, toUserId: true, status: true },
      });
      return {
        partyId: party.id,
        items: guests.map((guest) => {
          const status = inviteStatus(invites, ctx.user.userId, guest.userId);
          return {
            userId: guest.userId,
            name: displayName(guest.user.name),
            // Omitted (not null) when no invitation exists — iOS treats a
            // missing inviteStatus as "can send invite".
            ...(status ? { inviteStatus: status } : {}),
            relationshipStatus: relationshipStatus(invites, ctx.user.userId, guest.userId),
          };
        }),
      };
    }),
});

/**
 * Members the caller and they each have in their synced contacts (REA PL2).
 * Both directions use stored, pepper-keyed hashes; nothing raw is compared.
 */
export async function mutualContactMatches(userId: string, myContactHashes?: string[]): Promise<string[]> {
  const mine = myContactHashes ?? (await db.contactHash.findMany({ where: { userId }, select: { hashedContact: true } }))
    .map((row) => row.hashedContact);
  if (mine.length === 0) return [];
  const inMyBook = await db.userIdentityHash.findMany({
    where: { hashedIdentity: { in: mine }, userId: { not: userId } },
    select: { userId: true },
  });
  const candidates = [...new Set(inMyBook.map((row) => row.userId))];
  if (candidates.length === 0) return [];
  const myIdentity = (await db.userIdentityHash.findMany({ where: { userId }, select: { hashedIdentity: true } }))
    .map((row) => row.hashedIdentity);
  if (myIdentity.length === 0) return [];
  const iAmInTheirs = await db.contactHash.findMany({
    where: { userId: { in: candidates }, hashedContact: { in: myIdentity } },
    select: { userId: true },
  });
  return [...new Set(iAmInTheirs.map((row) => row.userId))];
}

export const socialRouter = router({
  invites: socialInvitesRouter,
  friends: socialFriendsRouter,
  groups: socialGroupsRouter,
  peopleMet: socialPeopleMetRouter,

  /**
   * Ranked friend suggestions from the privacy-preserving contact graph.
   *
   * REA review 2026-11-10, PL2: a member is suggested only on a MUTUAL match:
   * the caller has them in their synced contacts AND they have the caller in
   * theirs. One-sided identity matches used to return a member's name for
   * any phone or email hash the caller uploaded, which made suggestions a
   * phone-to-name lookup; contact-book overlaps revealed who knows whom.
   * Neither is returned any more. Declined pairs are never resurfaced.
   */
  suggestions: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'social:suggestions' }))
    .query(async ({ ctx }) => {
    const mutualIds = await mutualContactMatches(ctx.user.userId);
    if (mutualIds.length === 0) return { items: [] };
    const blocked = await blockedUserIds(ctx.user.userId);
    const candidateIds = mutualIds.filter((id) => !blocked.has(id)).slice(0, 50);
    if (candidateIds.length === 0) return { items: [] };
    const [users, invites, circleMemberships] = await Promise.all([
      db.user.findMany({ where: { id: { in: candidateIds }, suspendedAt: null }, select: { id: true, name: true } }),
      db.socialInvitation.findMany({
        where: {
          OR: [
            { fromUserId: ctx.user.userId, toUserId: { in: candidateIds } },
            { fromUserId: { in: candidateIds }, toUserId: ctx.user.userId },
          ],
        },
        select: { fromUserId: true, toUserId: true, status: true },
      }),
      db.socialCircleMember.findMany({
        where: { userId: { in: candidateIds }, circle: { ownerId: ctx.user.userId } },
        select: { userId: true, circleId: true },
      }),
    ]);
    const items = users.flatMap((candidate) => {
      const relationship = relationshipStatus(invites, ctx.user.userId, candidate.id);
      if (relationship === 'declined') return [];
      return [{
        userId: candidate.id,
        name: displayName(candidate.name),
        relationshipStatus: relationship,
        circleIds: circleMemberships.filter((member) => member.userId === candidate.id).map((member) => member.circleId),
      }];
    });
    return { items };
  }),

  /**
   * Syncs the caller's hashed contact book. The stored set is replaced by the
   * submitted set so removed device contacts also disappear server-side.
   * Raw contact data is never accepted or returned — only salted SHA-256
   * digests produced on-device.
   */
  syncCloudContact: protectedProcedure
    // REA PL2: a few full syncs a day is what a real address book needs.
    .use(rateLimitMiddleware({ windowMs: 24 * 60 * 60_000, max: 6, label: 'social:sync-cloud-contact' }))
    .input(z.object({
      source: z.string().min(1).max(40),
      hashes: z.array(hashedContactInput).max(5000),
    }))
    .mutation(async ({ ctx, input }) => {
      const hashes = [...new Set(input.hashes.map(keyContactHash))];
      await db.$transaction([
        db.contactHash.deleteMany({ where: { userId: ctx.user.userId, hashedContact: { notIn: hashes } } }),
        db.contactHash.createMany({
          data: hashes.map((hashedContact) => ({ userId: ctx.user.userId, hashedContact })),
          skipDuplicates: true,
        }),
      ]);
      if (hashes.length === 0) return { synced: 0, matched: 0, mutual: 0 };
      // Only mutual matches are counted: a count of one-sided matches would
      // tell a caller which uploaded hashes belong to members.
      const mutual = (await mutualContactMatches(ctx.user.userId, hashes)).length;
      return { synced: hashes.length, matched: mutual, mutual };
    }),

  /** Follow a user */
  follow: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'social:follow' }))
    .input(z.object({ userId: z.string().max(100) }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.user.userId === input.userId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cannot follow yourself' });
      }
      // Verify target user exists
      const target = await db.user.findUnique({ where: { id: input.userId } });
      if (!target || await isBlockedBetween(ctx.user.userId, target.id)) throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });

      await db.follow.upsert({
        where: { followerId_followingId: { followerId: ctx.user.userId, followingId: input.userId } },
        create: { followerId: ctx.user.userId, followingId: input.userId },
        update: {},
      });
      return { success: true };
    }),

  /** Unfollow a user */
  unfollow: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'social:unfollow' }))
    .input(z.object({ userId: z.string().max(100) }))
    .mutation(async ({ ctx, input }) => {
      await db.follow.deleteMany({
        where: { followerId: ctx.user.userId, followingId: input.userId },
      });
      return { success: true };
    }),

  /** Get users I follow */
  following: protectedProcedure.query(async ({ ctx }) => {
    const rows = await db.follow.findMany({
      where: { followerId: ctx.user.userId },
      include: { following: { select: { id: true, name: true, email: true } } },
    });
    return rows.map((r) => ({ userId: r.following.id, name: r.following.name, followedAt: r.createdAt }));
  }),

  /** Get my followers */
  followers: protectedProcedure.query(async ({ ctx }) => {
    const rows = await db.follow.findMany({
      where: { followingId: ctx.user.userId },
      include: { follower: { select: { id: true, name: true, email: true } } },
    });
    return rows.map((r) => ({ userId: r.follower.id, name: r.follower.name, followedAt: r.createdAt }));
  }),

  /** Friends' recent check-in activity feed */
  feed: protectedProcedure
    .input(z.object({ limit: z.number().min(1).max(50).optional().default(20) }))
    .query(async ({ ctx, input }) => {
      // Get IDs of users I follow
      const following = await db.follow.findMany({
        where: { followerId: ctx.user.userId },
        select: { followingId: true },
      });
      const followingIds = following.map((f) => f.followingId);
      if (followingIds.length === 0) return { items: [] };

      const checkins = await db.checkIn.findMany({
        where: { userId: { in: followingIds } },
        include: {
          user: { select: { id: true, name: true } },
          venue: { select: { id: true, name: true, slug: true, category: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: input.limit,
      });

      return {
        items: checkins.map((c) => ({
          id: c.id,
          userId: c.user.id,
          userName: c.user.name ?? 'Anonymous',
          venueId: c.venue.id,
          venueName: c.venue.name,
          venueSlug: c.venue.slug,
          crowdLevel: c.crowdLevel,
          crowdLabel: c.crowdLabel,
          timestamp: c.createdAt.toISOString(),
        })),
      };
    }),

  /** Leaderboard — top users by lifetime points */
  /** Ranks, to members only. A rank does not need a database key attached:
   *  returning userId hands an enumerator the list to walk. */
  leaderboard: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'social-leaderboard' }))
    .input(z.object({ limit: z.number().min(1).max(50).optional().default(20) }))
    .query(async ({ input }) => {
      // Aggregate points per user
      const rows = await db.pointTransaction.groupBy({
        by: ['userId'],
        _sum: { amount: true },
        where: { type: { not: 'spend' } },
        orderBy: { _sum: { amount: 'desc' } },
        take: input.limit,
      });

      // Fetch user names
      const userIds = rows.map((r) => r.userId);
      const users = await db.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, name: true },
      });
      const userMap = new Map(users.map((u) => [u.id, u.name ?? 'Anonymous']));

      return rows.map((r, i) => ({
        rank: i + 1,
        name: userMap.get(r.userId) ?? 'Anonymous',
        points: r._sum.amount ?? 0,
      }));
    }),

  /** Check if current user follows a specific user */
  isFollowing: protectedProcedure
    .input(z.object({ userId: z.string() }))
    .query(async ({ ctx, input }) => {
      const row = await db.follow.findUnique({
        where: { followerId_followingId: { followerId: ctx.user.userId, followingId: input.userId } },
      });
      return { following: !!row };
    }),

  /** How busy a venue has been, to members only.
   *
   *  This previously answered "who was at this venue, by name and id, with
   *  timestamps" to anyone who asked. Walking the catalog reconstructed a
   *  member's week. A venue's social proof is a count of recent visits, not a
   *  guest list, so the identities are no longer returned at all — closing the
   *  endpoint alone would have left the leak one auth bypass away. */
  venueCheckins: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'venue-checkins' }))
    .input(z.object({ venueId: z.string(), limit: z.number().min(1).max(30).optional().default(10) }))
    .query(async ({ input }) => {
      const checkins = await db.checkIn.findMany({
        where: { venueId: input.venueId },
        select: { id: true, crowdLevel: true, crowdLabel: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: input.limit,
      });
      return {
        count: checkins.length,
        items: checkins.map((c) => ({
          id: c.id,
          crowdLevel: c.crowdLevel,
          crowdLabel: c.crowdLabel,
          timestamp: c.createdAt.toISOString(),
        })),
      };
    }),
});

