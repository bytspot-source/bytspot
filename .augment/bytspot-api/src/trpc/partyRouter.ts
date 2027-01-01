import { tableBookingLinkFrom } from '../services/tableBookingLinks';
import { randomBytes } from 'crypto';
import { closeShouldRefund, refundParty } from '../services/stripeRisk';
import { PARTY_CHECKOUT_TERMS } from '../lib/checkoutTerms';
import { TRPCError } from '@trpc/server';
import { Prisma } from '@prisma/client';
import Stripe from 'stripe';
import { z } from 'zod';
import { config } from '../config';
import { alertGuestOfDecision, alertGuestsOfArrivalUpdate, alertGuestsOfRecap, alertHostOfDoorArrival, alertHostOfGuestResponse, dispatchPartyAlert } from '../services/partyAlerts';
import { currentPlatformFeeBps, effectiveFeeBps, splitHostAndSellerAmount, splitTicketAmount } from '../services/platformFee';
import { hostCanSellPaidTickets, partySellsPaidTickets } from '../services/hostPayouts';
import { hostPayoutStatus } from '../services/partyPayouts';
import { hostPayoutDelayHours, isNewHost, newHostTierProblem } from '../services/hostTrust';
import { alcoholLicenceProblem, assertHostAge, assertLiveBottleLicences, assertMemberAge, minimumAgeFor, partyAgeRule, sessionSellsAlcohol } from '../services/ageGate';
import { hostTypeDefinition } from '../services/hostTaxonomy';
export { hostTypeIds, hostCategoryIds } from '../services/hostTaxonomy';
import { db } from '../lib/db';
import { parseMotionCover, partyMediaUrl, posterURL } from '../services/partyCovers';
export { partyMediaUrl } from '../services/partyCovers';
import { parseImageDataUri } from '../lib/imageDataUri';
import { serializableTransaction } from '../lib/transactions';
import { includedBottlesProblem, liveClaimWhere, liveGateClaimWhere, liveRemaining, sessionState, sessionStripeDescription, validateSessions } from '../services/partySessions';
import { isMembershipTier, meetsRequiredMembershipTier, type MembershipTier } from '../lib/membershipTier';
import { getRedis } from '../lib/redis';
import { handoffUrl } from './mobilityRouter';
import { resolvePlaceCore } from './placesRouter';
import { protectedProcedure, publicProcedure, rateLimitMiddleware, router } from './trpc';
import { isBlockedBetween } from '../services/safety';
import { MAX_REQUEST_NOTES_PER_TICKET } from '../services/partyRequestNotes';
import { musicInput, musicListing, musicSetTimeProblem, storedMusic } from '../services/partyMusic';
import { assertPaidCheckoutAllowedForTrpc } from '../lib/paidCheckout';
import { filteredText } from '../lib/contentFilter';
import {
  partyWalletPass, walletAgeNotice, walletAppleMapsUrl, walletFrontVenueName,
  walletPassConfigured, walletPublicCoordinates, walletTicketLabel,
} from '../services/walletPass';

const maxAlbumImages = 6;
const partyKinds = ['listening-party', 'comedy-night', 'premiere', 'private-party', 'fan-meetup', 'release-party', 'pop-up'] as const;
const templateConfigKinds = [...partyKinds, 'standard'] as const;
const accessModes = ['free-rsvp', 'paid-ticket', 'private-approval'] as const;
const tiers = ['green', 'platinum', 'black'] as const;
const hostRoles = ['cohost', 'door', 'finance'] as const;
const locationDisclosures = ['public', 'after-approval', 'withheld'] as const;
const hostFormats = ['rooftop', 'house', 'pool', 'lounge', 'patio', 'room', 'garage', 'cafe', 'theater'] as const;
const hostAgeRules = ['all-ages', '18-plus', '21-plus'] as const;

const httpsUrl = z.string().url().refine((value) => new URL(value).protocol === 'https:', 'Official destinations must use HTTPS.');
const ticketTierInput = z.object({
  name: z.string().trim().min(1).max(100), priceCents: z.number().int().min(0).max(10_000_000), quantity: z.number().int().min(1).max(10_000), requiredMembershipTier: z.enum(tiers),
  /// Notes to the lineup this ticket includes. Paid tiers only.
  requestNotes: z.number().int().min(0).max(MAX_REQUEST_NOTES_PER_TICKET).optional(),
});
const hostDestinationsInput = z.object({
  musicUrl: httpsUrl.optional(),
  merchUrl: httpsUrl.optional(),
  websiteUrl: httpsUrl.optional(),
  primarySocial: z.object({ platform: z.string().trim().min(1).max(40), url: httpsUrl }),
});

/**
 * Official Host identity. Socials store handles — Bytspot owns the routing —
 * while music/merch/website store HTTPS URLs that are never shown publicly.
 * The list is ordered (host reorders pills) with at most one primary ⭐.
 */
const socialDestinationKinds = ['instagram', 'tiktok', 'youtube', 'x', 'facebook', 'linkedin'] as const;
const linkDestinationKinds = ['music', 'merch', 'website'] as const;
const destinationKinds = [...socialDestinationKinds, ...linkDestinationKinds] as const;
type DestinationKind = (typeof destinationKinds)[number];

const hostHandle = z.string().trim().regex(/^@?(?=.*[a-z0-9])[a-z0-9._]{2,30}$/i, 'Handles are 2–30 letters, numbers, dots, or underscores.').transform((value) => value.replace(/^@/, '').toLowerCase());

const destinationEntry = z.object({
  kind: z.enum(destinationKinds),
  value: z.string().trim().min(1).max(2048),
  primary: z.boolean().optional(),
}).superRefine((entry, ctx) => {
  if ((socialDestinationKinds as readonly string[]).includes(entry.kind)) {
    // At least one alphanumeric: all-dot handles would route to a social root.
    if (!/^@?(?=.*[a-z0-9])[a-z0-9._\-]{1,80}$/i.test(entry.value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['value'], message: 'Social destinations take a handle, not a link.' });
    }
  } else if (!httpsUrl.safeParse(entry.value).success) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['value'], message: 'Official destinations must use HTTPS.' });
  }
});

const destinationList = z.array(destinationEntry).max(destinationKinds.length).superRefine((list, ctx) => {
  if (new Set(list.map((entry) => entry.kind)).size !== list.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Each destination can only appear once.' });
  }
  if (list.filter((entry) => entry.primary).length > 1) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Only one destination can be primary.' });
  }
});

const profileIdentityInput = z.object({ handle: hostHandle.nullish(), destinations: destinationList });

/** Bytspot owns social routing: handles resolve to canonical profile URLs. */
function socialProfileUrl(kind: DestinationKind, handle: string): string {
  const clean = handle.replace(/^@/, '');
  switch (kind) {
    case 'instagram': return `https://instagram.com/${clean}`;
    case 'tiktok': return `https://tiktok.com/@${clean}`;
    case 'youtube': return `https://youtube.com/@${clean}`;
    case 'x': return `https://x.com/${clean}`;
    case 'facebook': return `https://facebook.com/${clean}`;
    case 'linkedin': return `https://linkedin.com/in/${clean}`;
    default: return clean;
  }
}

const destinationDisplayNames: Record<DestinationKind, string> = {
  instagram: 'Instagram', tiktok: 'TikTok', youtube: 'YouTube', x: 'X', facebook: 'Facebook', linkedin: 'LinkedIn',
  music: 'Music', merch: 'Merch', website: 'Website',
};

/**
 * Public projection: label is the @handle for socials or the display name for
 * links — raw URLs never appear as text, they only power the tap-through.
 */
function projectDestinationList(value: Prisma.JsonValue | null | undefined): Array<{ kind: DestinationKind; label: string; url: string; primary: boolean }> {
  const parsed = destinationList.safeParse(value ?? []);
  if (!parsed.success) return [];
  return parsed.data.map((entry) => {
    const isSocial = (socialDestinationKinds as readonly string[]).includes(entry.kind);
    return {
      kind: entry.kind,
      label: isSocial ? `@${entry.value.replace(/^@/, '')}` : destinationDisplayNames[entry.kind],
      url: isSocial ? socialProfileUrl(entry.kind, entry.value) : entry.value,
      primary: entry.primary === true,
    };
  });
}

const draftInput = z.object({
  idempotencyKey: z.string().uuid(),
  templateId: z.enum(partyKinds),
  // REA X4: member text passes the objectionable-content filter.
  title: filteredText(z.string().trim().min(3).max(140)),
  tagline: filteredText(z.string().trim().max(280)),
  startsAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }).nullish(),
  venueName: z.string().trim().min(1).max(200),
  /// Resolved when the host picked the venue, never geocoded from the free
  /// text above. Both or neither: half a coordinate is not a location, and
  /// 0/0 is the unresolved placeholder rather than a point in the Atlantic.
  lat: z.number().min(-90).max(90).nullish(),
  lng: z.number().min(-180).max(180).nullish(),
  locationDisclosure: z.enum(locationDisclosures).default('public'),
  capacity: z.number().int().min(2).max(10_000),
  accessMode: z.enum(accessModes),
  requiredMembershipTier: z.enum(tiers),
  hostDestinations: hostDestinationsInput.optional(),
  audienceCircleIds: z.array(z.string().min(1).max(128)).max(100),
  itinerary: z.array(z.object({ title: z.string().trim().min(1).max(160), offsetMinutes: z.number().int().min(0).max(10_080) })).max(30),
  ticketTiers: z.array(ticketTierInput).max(10),
  cohosts: z.array(z.object({ email: z.string().email().max(255), role: z.enum(hostRoles) })).max(20),
  templateConfig: z.object({ kind: z.enum(templateConfigKinds) }).passthrough(),
  /// Approval doors only: list on Discover with the location withheld.
  showOnDiscover: z.boolean().optional(),
  /// Null or absent means the host declares no music.
  music: musicInput.nullish(),
  source: z.literal('host-studio'),
}).superRefine((input, ctx) => {
  // The same pairing the database enforces, refused here so the host is told
  // which field is wrong instead of meeting a constraint violation.
  const hasLat = input.lat != null;
  const hasLng = input.lng != null;
  if (hasLat !== hasLng) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [hasLat ? 'lng' : 'lat'], message: 'A location needs both a latitude and a longitude.' });
  } else if (hasLat && input.lat === 0 && input.lng === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lat'], message: 'A location of 0, 0 is an unresolved placeholder, not a venue.' });
  }
  if (input.music?.setStartsAt) {
    // Checked against the end the Party will actually be stored with.
    const problem = musicSetTimeProblem(new Date(input.music.setStartsAt), { startsAt: new Date(input.startsAt), endsAt: derivedEndsAt(input) });
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['music', 'setStartsAt'], message: problem });
  }
  if (input.endsAt) {
    const startsAt = Date.parse(input.startsAt);
    const endsAt = Date.parse(input.endsAt);
    if (endsAt <= startsAt) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endsAt'], message: 'Party end must be after the start.' });
    } else if (endsAt - startsAt > 7 * 24 * 60 * 60 * 1000) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endsAt'], message: 'Party cannot run longer than 7 days.' });
    }
  }
  const allowsStandardConfig = input.templateId === 'comedy-night' || input.templateId === 'premiere';
  if (input.templateConfig.kind === 'standard' && !allowsStandardConfig) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['templateConfig', 'kind'], message: 'Standard configuration is only valid for Comedy Night and Premiere Parties.' });
  } else if (input.templateConfig.kind !== 'standard' && input.templateConfig.kind !== input.templateId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['templateConfig', 'kind'], message: 'Template configuration must match the Party template.' });
  }
  if (input.templateId === 'private-party' && input.accessMode !== 'private-approval') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['accessMode'], message: 'Private Parties require approval access.' });
  }
  // Taxonomy tags ride on the passthrough template config, so they are checked
  // here rather than trusted. An unknown tag is rejected instead of stored.
  const hostType = input.templateConfig.hostType;
  const hostCategory = input.templateConfig.hostCategory;
  if (hostType !== undefined || hostCategory !== undefined) {
    const entry = hostTypeDefinition(hostType);
    if (!entry) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['templateConfig', 'hostType'], message: 'Unknown Host Studio type.' });
    } else if (hostCategory !== entry.category) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['templateConfig', 'hostCategory'], message: 'Host Studio type does not belong to that category.' });
    } else if (!entry.doors.includes(input.accessMode)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['accessMode'], message: 'That Host Studio type cannot open this door.' });
    }
  }
  const hostFormat = input.templateConfig.hostFormat;
  if (hostFormat !== undefined && !(hostFormats as readonly unknown[]).includes(hostFormat)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['templateConfig', 'hostFormat'], message: 'Unknown Host Studio format.' });
  }
  const hostAge = input.templateConfig.hostAge;
  if (hostAge !== undefined && !(hostAgeRules as readonly unknown[]).includes(hostAge)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['templateConfig', 'hostAge'], message: 'Unknown Host Studio age rule.' });
  }
  if (input.locationDisclosure === 'after-approval' && input.accessMode !== 'private-approval') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['accessMode'], message: 'Locations revealed after approval require approval access.' });
  }
  if (input.templateConfig.kind === 'pop-up' && input.templateConfig.locationDisclosure !== 'public' && input.locationDisclosure === 'public') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['locationDisclosure'], message: 'Protected Pop-Up locations cannot be public.' });
  }
  const hasPaidTier = input.ticketTiers.some((tier) => tier.priceCents > 0);
  if (input.accessMode === 'paid-ticket' && !hasPaidTier) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['ticketTiers'], message: 'Paid Parties need a paid ticket tier.' });
  }
  if (input.accessMode !== 'paid-ticket' && hasPaidTier) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['ticketTiers'], message: 'Only paid Parties can include paid ticket tiers.' });
  }
  input.ticketTiers.forEach((tier, index) => {
    if ((tier.requestNotes ?? 0) > 0 && tier.priceCents === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['ticketTiers', index, 'requestNotes'], message: 'Only paid ticket tiers can include requests to the lineup.' });
    }
  });
});

const mediaInput = z.object({
  partyId: z.string().min(1),
  kind: z.enum(['cover', 'album']),
  index: z.number().int().min(0).max(maxAlbumImages - 1).optional(),
  dataUri: z.string().max(900_000),
}).superRefine((input, ctx) => {
  if (input.kind === 'album' && input.index === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['index'], message: 'Album images require an index.' });
  }
  if (input.kind === 'cover' && input.index !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['index'], message: 'Cover images cannot specify an index.' });
  }
});

function partyShareUrl(id: string): string {
  return `${config.partyShareBaseUrl}/party/${encodeURIComponent(id)}`;
}

function newPassCode(): string {
  return `BYT-${randomBytes(5).toString('hex').toUpperCase()}`;
}

function isUniqueConstraint(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'P2002';
}

type PartyContent = Pick<Prisma.PartyUncheckedCreateInput,
  'templateId' | 'title' | 'tagline' | 'startsAt' | 'endsAt' | 'venueName' | 'lat' | 'lng' | 'locationDisclosure' | 'capacity' | 'accessMode' |
  'requiredMembershipTier' | 'hostDestinations' | 'audienceCircleIds' | 'itinerary' | 'ticketTiers' | 'cohosts' | 'templateConfig' | 'showOnDiscover' |
  'musicKind' | 'musicGenres' | 'musicSetStartsAt'>;

/**
 * Run of Show slice 1: hosts may set an explicit end; otherwise the last
 * itinerary beat + 60 minutes closes the party. No end and no beats leaves
 * endsAt null (share-link fallback of startsAt + 6h still applies).
 */
function derivedEndsAt(input: z.infer<typeof draftInput>): Date | null {
  if (input.endsAt) return new Date(input.endsAt);
  if (input.itinerary.length === 0) return null;
  const lastOffset = Math.max(...input.itinerary.map((item) => item.offsetMinutes));
  return new Date(Date.parse(input.startsAt) + (lastOffset + 60) * 60 * 1000);
}

function partyContent(input: z.infer<typeof draftInput>): PartyContent {
  return {
    templateId: input.templateId, title: input.title, tagline: input.tagline, startsAt: new Date(input.startsAt), endsAt: derivedEndsAt(input), venueName: input.venueName,
    lat: input.lat ?? null, lng: input.lng ?? null, locationDisclosure: input.locationDisclosure,
    capacity: input.capacity, accessMode: input.accessMode, requiredMembershipTier: input.requiredMembershipTier,
    hostDestinations: (input.hostDestinations ?? null) as Prisma.InputJsonValue, audienceCircleIds: input.audienceCircleIds, itinerary: input.itinerary, ticketTiers: input.ticketTiers,
    cohosts: input.cohosts, templateConfig: input.templateConfig as Prisma.InputJsonValue,
    // An open door is on Discover by definition; the flag only means something
    // for a door that needs approval.
    showOnDiscover: input.accessMode === 'private-approval' && input.showOnDiscover === true,
    ...storedMusic(input.music),
  };
}

async function refreshDraftContent(partyId: string, userId: string, input: z.infer<typeof draftInput>): Promise<void> {
  const updated = await db.party.updateMany({
    where: { id: partyId, hostUserId: userId, status: 'draft' },
    data: partyContent(input),
  });
  if (updated.count === 1) return;

  const party = await db.party.findFirst({ where: { id: partyId, hostUserId: userId } });
  if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party draft not found.' });
  if (party.status !== 'published') throw new TRPCError({ code: 'CONFLICT', message: 'Party cannot be updated from its current state.' });
}

async function mutateDraftMedia<T>(
  partyId: string,
  userId: string,
  mutation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T | null> {
  return db.$transaction(async (tx) => {
    const lockedDraft = await tx.party.updateMany({
      where: { id: partyId, hostUserId: userId, status: 'draft' },
      data: { updatedAt: new Date() },
    });
    if (lockedDraft.count === 1) return mutation(tx);

    const party = await tx.party.findFirst({ where: { id: partyId, hostUserId: userId } });
    if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party draft not found.' });
    if (party.status === 'published') return null;
    throw new TRPCError({ code: 'CONFLICT', message: 'Party cannot be changed from its current state.' });
  });
}

/** A party presents its host to guests, so hosting needs a confirmed account email. */
async function requireConfirmedHost(userId: string) {
  const host = await db.user.findUnique({ where: { id: userId }, select: { emailVerifiedAt: true } });
  if (!host?.emailVerifiedAt) throw new TRPCError({ code: 'FORBIDDEN', message: 'Confirm your email to host a party.' });
}

export const partyDraftsRouter = router({
  create: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'party-draft-create' }))
    .input(draftInput)
    .mutation(async ({ ctx, input }) => {
      await requireConfirmedHost(ctx.user.userId);
      const existing = await db.party.findUnique({ where: { hostUserId_idempotencyKey: { hostUserId: ctx.user.userId, idempotencyKey: input.idempotencyKey } } });
      if (existing) {
        await refreshDraftContent(existing.id, ctx.user.userId, input);
        return { id: existing.id };
      }
      try {
        const party = await db.party.create({
          data: {
            hostUserId: ctx.user.userId, idempotencyKey: input.idempotencyKey,
            ...partyContent(input),
          },
        });
        return { id: party.id };
      } catch (error) {
        if (!isUniqueConstraint(error)) throw error;
        const concurrent = await db.party.findUnique({ where: { hostUserId_idempotencyKey: { hostUserId: ctx.user.userId, idempotencyKey: input.idempotencyKey } } });
        if (concurrent) {
          await refreshDraftContent(concurrent.id, ctx.user.userId, input);
          return { id: concurrent.id };
        }
        throw error;
      }
    }),

  /**
   * Drafts this host abandoned in Host Studio. Without this the rows are
   * unreachable: Party Control lists only published rooms, so an abandoned
   * draft could never be named and never be handed to `delete`.
   * `updatedAt` leads because the host is looking for what they were last
   * working on, not for whenever the party was scheduled to start.
   */
  list: protectedProcedure.query(async ({ ctx }) => {
    const drafts = await db.party.findMany({
      where: { hostUserId: ctx.user.userId, status: 'draft' },
      orderBy: [{ updatedAt: 'desc' }],
      take: HOST_ROOM_PAGE,
      select: {
        id: true, title: true, venueName: true, startsAt: true,
        capacity: true, accessMode: true, updatedAt: true,
      },
    });
    return {
      drafts: drafts.map((draft) => ({
        id: draft.id,
        title: draft.title,
        venueName: draft.venueName,
        startsAt: draft.startsAt.toISOString(),
        capacity: draft.capacity,
        accessMode: draft.accessMode,
        updatedAt: draft.updatedAt.toISOString(),
        // A draft has no share link and no pass code by construction: both are
        // minted at publish. Saying so keeps the host from hunting for one.
        expiresAt: new Date(draft.updatedAt.getTime() + ABANDONED_DRAFT_TTL_MS).toISOString(),
      })),
    };
  }),

  /**
   * Delete a party the caller hosts. Drafts always delete. Published
   * parties delete only while money is not in motion: deletion is refused
   * once any guest is ticketed or checked in, or any Stripe checkout is
   * completed or still inside its reservation window — deleting mid-payment
   * would strip the webhook of the rows it needs to reconcile or refund.
   * Guests, media, checkouts, and encounter opt-ins cascade at the DB level.
   */
  delete: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'party-draft-delete' }))
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .mutation(async ({ ctx, input }) => {
      const party = await db.party.findFirst({
        where: { id: input.partyId, hostUserId: ctx.user.userId },
        select: { id: true, status: true },
      });
      if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party not found.' });
      const committedGuests = { OR: [{ status: 'ticketed' }, { checkedInAt: { not: null } }] };
      const activeCheckouts = {
        OR: [
          { status: 'completed' },
          { status: { in: ['creating', 'pending'] }, reservationExpiresAt: { gt: new Date() } },
        ],
      };
      if (party.status === 'published') {
        const [committedGuest, activeCheckout] = await Promise.all([
          db.partyGuest.findFirst({ where: { partyId: party.id, ...committedGuests }, select: { id: true } }),
          db.partyCheckout.findFirst({ where: { partyId: party.id, ...activeCheckouts }, select: { id: true } }),
        ]);
        if (committedGuest || activeCheckout) {
          throw new TRPCError({ code: 'CONFLICT', message: 'This Party has ticketed, checked-in, or mid-checkout guests and can no longer be deleted.' });
        }
      }
      // Guard against a guest paying between the check and the delete: the
      // conditional deleteMany re-verifies host + deletable state atomically,
      // including in-flight checkouts the webhook may still reconcile.
      const deleted = await db.party.deleteMany({
        where: {
          id: party.id,
          hostUserId: ctx.user.userId,
          guests: { none: committedGuests },
          checkouts: { none: activeCheckouts },
        },
      });
      if (deleted.count === 0) {
        throw new TRPCError({ code: 'CONFLICT', message: 'This Party has ticketed, checked-in, or mid-checkout guests and can no longer be deleted.' });
      }
      return { success: true };
    }),
});

export const partyMediaRouter = router({
  cover: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 4, label: 'party-cover' }))
    .input(z.object({ partyId: z.string().min(1).max(128), poster: z.string().max(801_000),
      thumbnail: z.string().max(161_000), motion: z.string().min(1).max(10_000_000).optional() }))
    .mutation(async ({ ctx, input }) => {
      const { partyId } = input;
      const images = [
        { kind: 'cover', ...parseImageDataUri(input.poster) },
        { kind: 'thumbnail', ...parseImageDataUri(input.thumbnail) },
      ];
      if (input.motion) images.push({ kind: 'motion', mimeType: 'video/mp4', bytes: await parseMotionCover(input.motion) });
      const written = await mutateDraftMedia(partyId, ctx.user.userId, async tx => {
        await tx.partyMedia.deleteMany({ where: { partyId, kind: { in: ['cover', 'thumbnail', 'motion'] } } });
        return tx.partyMedia.createMany({ data: images.map(({ kind, mimeType, bytes }) => ({
          partyId, kind, mimeType, bytes: Uint8Array.from(bytes), byteSize: bytes.length,
        })) });
      });
      return { status: written ? 'ready' as const : 'published' as const };
    }),
  reset: protectedProcedure
    .input(z.object({ partyId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const deleted = await mutateDraftMedia(input.partyId, ctx.user.userId, (tx) => tx.partyMedia.deleteMany({ where: { partyId: input.partyId } }));
      return { status: deleted === null ? 'published' as const : 'ready' as const };
    }),
  upload: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 12, label: 'party-media-upload' }))
    .input(mediaInput)
    .mutation(async ({ ctx, input }) => {
      const { bytes, mimeType } = parseImageDataUri(input.dataUri);
      const imageBytes = Uint8Array.from(bytes);
      const position = input.kind === 'cover' ? 0 : input.index!;
      const media = await mutateDraftMedia(input.partyId, ctx.user.userId, (tx) => tx.partyMedia.upsert({
        where: { partyId_kind_position: { partyId: input.partyId, kind: input.kind, position } },
        create: { partyId: input.partyId, kind: input.kind, position, mimeType, bytes: imageBytes, byteSize: imageBytes.length },
        update: { mimeType, bytes: imageBytes, byteSize: imageBytes.length },
      }));
      if (media === null) {
        const existing = await db.partyMedia.findUnique({ where: { partyId_kind_position: { partyId: input.partyId, kind: input.kind, position } } });
        if (!existing) throw new TRPCError({ code: 'CONFLICT', message: 'Published Party media cannot be changed.' });
        return { url: partyMediaUrl(existing.id) };
      }
      return { url: partyMediaUrl(media.id) };
    }),
});

const maxRecapImages = 12;

const recapInput = z.object({
  partyId: z.string().min(1),
  /**
   * Omit to let the server take the lowest free slot. Two devices holding the
   * same view of an album both compute the same free slot, and an upsert keyed
   * on position lets the second silently overwrite the first; the client cannot
   * close that race on its own. Naming a slot is still allowed, and still means
   * replace, because that is what a deliberate re-shoot of one photo is.
   */
  index: z.number().int().min(0).max(maxRecapImages - 1).optional(),
  dataUri: z.string().max(900_000),
});

/**
 * Who may read a recap. Cover and album ride on the invitation, so holding the
 * URL is the whole test for them. A recap is the room from the inside, so it is
 * a second authorization surface: the host reads it while staging, and after
 * publish only members the door actually admitted.
 *
 * Everyone else — anonymous, stranger, declined, and a guest whose access was
 * withdrawn — gets the same NOT_FOUND a party with no recap gives, so a staged
 * album is indistinguishable from one that does not exist.
 *
 * Admission, not attendance: accessGranted is RSVP, ticket, or approval rather
 * than checkedInAt, so a confirmed no-show can see the photographs. That is the
 * same set the recap alert reaches.
 */
/**
 * A recap is the room from the inside, so there is nothing to recap until the
 * room is over. Without this the whole path is open from the moment a party is
 * published — which is before it happens — and "The recap is up" could reach
 * everyone who RSVP'd to a party whose doors have not opened.
 */
function assertPartyOver(party: { endsAt: Date | null; startsAt: Date }): void {
  if (partyEndedAt(party).getTime() > Date.now()) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'A recap can only be added once the Party is over.' });
  }
}

/**
 * The same rule as a question rather than a refusal, for surfaces that report
 * whether an album is there instead of serving it. One rule, so a surface
 * cannot advertise a recap the bytes route will not hand over.
 */
function canReadRecap(
  party: { status: string; hostUserId: string; recapPublishedAt: Date | null },
  guest: { accessGranted: boolean } | null,
  viewerUserId?: string | null,
): boolean {
  if (viewerUserId && viewerUserId === party.hostUserId) return true;
  return party.status === 'published' && party.recapPublishedAt !== null && guest?.accessGranted === true;
}

function assertRecapReadable(
  party: { status: string; hostUserId: string; recapPublishedAt: Date | null },
  guest: { accessGranted: boolean } | null,
  viewerUserId?: string | null,
): void {
  if (!canReadRecap(party, guest, viewerUserId)) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Party Pass not found.' });
  }
}

export const partyRecapRouter = router({
  /**
   * A recap belongs to a room that already happened, so unlike cover and album
   * it is uploaded after publish and cannot use the draft-media lock.
   */
  upload: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 24, label: 'party-recap-upload' }))
    .input(recapInput)
    .mutation(async ({ ctx, input }) => {
      const { bytes, mimeType } = parseImageDataUri(input.dataUri);
      const imageBytes = Uint8Array.from(bytes);
      const party = await db.party.findFirst({
        where: { id: input.partyId, hostUserId: ctx.user.userId, status: 'published' },
        select: { id: true, startsAt: true, endsAt: true },
      });
      if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party not found.' });
      assertPartyOver(party);

      // An explicit slot replaces; an omitted one is allocated here, where the
      // unique index on (partyId, kind, position) is the arbiter. A create that
      // loses the race violates that index rather than overwriting a photo, so
      // the loser retries against the album as it actually is.
      if (input.index !== undefined) {
        const media = await db.partyMedia.upsert({
          where: { partyId_kind_position: { partyId: party.id, kind: 'recap', position: input.index } },
          create: { partyId: party.id, kind: 'recap', position: input.index, mimeType, bytes: imageBytes, byteSize: imageBytes.length },
          update: { mimeType, bytes: imageBytes, byteSize: imageBytes.length },
        });
        return { id: media.id, position: media.position, url: partyMediaUrl(media.id) };
      }

      for (let attempt = 0; attempt < maxRecapImages; attempt += 1) {
        const taken = new Set(
          (await db.partyMedia.findMany({ where: { partyId: party.id, kind: 'recap' }, select: { position: true } }))
            .map((media) => media.position),
        );
        const free = Array.from({ length: maxRecapImages }, (_, slot) => slot).find((slot) => !taken.has(slot));
        if (free === undefined) {
          throw new TRPCError({ code: 'CONFLICT', message: `A recap holds at most ${maxRecapImages} photos.` });
        }
        try {
          const media = await db.partyMedia.create({
            data: { partyId: party.id, kind: 'recap', position: free, mimeType, bytes: imageBytes, byteSize: imageBytes.length },
          });
          return { id: media.id, position: media.position, url: partyMediaUrl(media.id) };
        } catch (error) {
          if (!isUniqueConstraint(error)) throw error;
        }
      }
      throw new TRPCError({ code: 'CONFLICT', message: 'The recap changed while this photo was being added. Try again.' });
    }),
  publish: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'party-recap-publish' }))
    .input(z.object({ partyId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const party = await db.party.findFirst({
        where: { id: input.partyId, hostUserId: ctx.user.userId, status: 'published' },
        include: { media: { where: { kind: 'recap' }, select: { id: true } } },
      });
      if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party not found.' });
      assertPartyOver(party);
      if (party.media.length === 0) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Add at least one recap photo before publishing.' });
      }

      // Reading recapPublishedAt and then writing it would let a double-tap or
      // two host devices both see null and both notify the room. The write is
      // the test instead: exactly one caller can move the column off null, and
      // only that caller alerts.
      const publishedAt = new Date();
      const claimed = await db.party.updateMany({
        where: { id: party.id, recapPublishedAt: null },
        data: { recapPublishedAt: publishedAt },
      });
      if (claimed.count === 0) {
        const current = await db.party.findUnique({ where: { id: party.id }, select: { recapPublishedAt: true } });
        return { publishedAt: current?.recapPublishedAt?.toISOString() ?? null, photoCount: party.media.length };
      }
      dispatchPartyAlert(alertGuestsOfRecap({ partyId: party.id, partyTitle: party.title, photoCount: party.media.length }));
      return { publishedAt: publishedAt.toISOString(), photoCount: party.media.length };
    }),
  /**
   * Takedown. A recap is photographs of identifiable people, so removal is the
   * one recap operation with no window, no publish-state condition, and no
   * party-status condition: whatever else is true, a host asked for a photo of
   * someone to come down and it comes down. The bytes route re-checks
   * authorization on every read and sends no-store, so this is effective on the
   * next request with no cache to invalidate.
   */
  remove: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 24, label: 'party-recap-remove' }))
    /**
     * Prefer mediaId. A position is a slot, not a photo: remove one and the
     * next upload reuses the hole, so a device acting on a stale album can ask
     * for slot 2 and take down a photo that replaced the one it was looking at.
     * Deleting a photograph of the wrong person is the failure this operation
     * exists to prevent, so identity wins wherever the client can supply it.
     */
    .input(z.object({
      partyId: z.string().min(1),
      mediaId: z.string().min(1).max(128).optional(),
      index: z.number().int().min(0).max(maxRecapImages - 1).optional(),
    }).refine((input) => input.mediaId !== undefined || input.index !== undefined, {
      message: 'Name the photo to remove, by mediaId or index.',
    }))
    .mutation(async ({ ctx, input }) => {
      const party = await db.party.findFirst({
        where: { id: input.partyId, hostUserId: ctx.user.userId },
        select: { id: true, recapPublishedAt: true },
      });
      if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party not found.' });
      const deleted = await db.partyMedia.deleteMany({
        where: input.mediaId !== undefined
          ? { id: input.mediaId, partyId: party.id, kind: 'recap' }
          : { partyId: party.id, kind: 'recap', position: input.index },
      });
      const remaining = await db.partyMedia.count({ where: { partyId: party.id, kind: 'recap' } });
      // Publishing refuses an empty album, so a published empty one must not be
      // reachable from the other direction either: taking down the last photo
      // retracts the recap rather than leaving guests an empty room.
      if (remaining === 0) {
        await db.party.updateMany({ where: { id: party.id, recapPublishedAt: { not: null } }, data: { recapPublishedAt: null } });
      }
      // Whether guests can see the album, not whether photos survived: a staged
      // recap with photos left is still unpublished, and a client that reads
      // this as availability must not be told otherwise.
      return { removed: deleted.count > 0, remaining, published: remaining > 0 && party.recapPublishedAt !== null };
    }),
  /**
   * Retracts the whole album without deleting it, so a host can fix a recap and
   * publish again. Idempotent, and deliberately not gated on the window: a
   * takedown must never be blocked by the state the party is in.
   */
  unpublish: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'party-recap-unpublish' }))
    .input(z.object({ partyId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const party = await db.party.findFirst({
        where: { id: input.partyId, hostUserId: ctx.user.userId },
        select: { id: true },
      });
      if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party not found.' });
      await db.party.updateMany({ where: { id: party.id, recapPublishedAt: { not: null } }, data: { recapPublishedAt: null } });
      return { published: false };
    }),
  get: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'party-public-get' }))
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .query(async ({ ctx, input }) => {
      const party = await db.party.findUnique({
        where: { id: input.partyId },
        include: { media: { where: { kind: 'recap' }, orderBy: { position: 'asc' }, select: { id: true, position: true } } },
      });
      if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party Pass not found.' });
      const guest = ctx.user
        ? await db.partyGuest.findUnique({ where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } }, select: { accessGranted: true } })
        : null;
      assertRecapReadable(party, guest, ctx.user?.userId);
      return {
        publishedAt: party.recapPublishedAt?.toISOString() ?? null,
        photoURLs: party.media.map((media) => partyMediaUrl(media.id)),
        // id is what a takedown should name. A position is a slot, and slots are
        // reused: a host acting on a stale album can ask for slot 2 and take
        // down whatever now sits there. position stays because it still orders
        // the album and still names a deliberate replacement.
        photos: party.media.map((media) => ({ id: media.id, position: media.position, url: partyMediaUrl(media.id) })),
      };
    }),
});

export const partyPublish = protectedProcedure
  .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'party-publish' }))
  .input(z.object({ partyId: z.string().min(1), idempotencyKey: z.string().uuid() }))
  .mutation(async ({ ctx, input }) => {
    await requireConfirmedHost(ctx.user.userId);
    // REA P1 re-review: host 18+ is enforced only when AGE_GATE_ENFORCED is on.
    await assertHostAge(ctx.user.userId);
    const party = await db.party.findFirst({ where: { id: input.partyId, hostUserId: ctx.user.userId } });
    if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party draft not found.' });
    if (party.idempotencyKey !== input.idempotencyKey) throw new TRPCError({ code: 'CONFLICT', message: 'The publish request does not match this Party draft.' });
    if (party.status === 'published' && party.passCode) return { id: party.id, shareUrl: partyShareUrl(party.id), passCode: party.passCode };
    if (party.status !== 'draft') throw new TRPCError({ code: 'CONFLICT', message: 'Party cannot be published from its current state.' });
    if (partySellsPaidTickets(party.ticketTiers) && !(await hostCanSellPaidTickets(ctx.user.userId))) {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Set up payouts before publishing a party with paid tickets. Free parties do not need payouts.' });
    }
    if (partySellsPaidTickets(party.ticketTiers) && await isNewHost(ctx.user.userId)) {
      const problem = newHostTierProblem(party.ticketTiers);
      if (problem) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: problem });
    }
    // Snapshot the Official Host identity so later profile edits never
    // rewrite an already-shared pass. The profile remains the source of truth
    // for the next party.
    const profile = await db.hostProfile.findUnique({ where: { userId: ctx.user.userId }, select: { handle: true, hostDestinations: true } });
    const profileList = destinationList.safeParse(profile?.hostDestinations ?? []);
    // A handle-only identity is still an identity: snapshot whenever the
    // profile carries a handle or at least one valid destination.
    if (profile && profileList.success && (profile.handle || profileList.data.length > 0)) {
      await db.party.updateMany({
        where: { id: party.id, hostUserId: ctx.user.userId, status: 'draft' },
        data: { hostDestinations: { identity: true, handle: profile.handle, destinations: profileList.data } as Prisma.InputJsonValue },
      });
    }
    const shareUrl = partyShareUrl(party.id);
    const redis = getRedis();
    if (redis) {
      const cached = await redis.get(`idem:party-publish:${ctx.user.userId}:${input.idempotencyKey}`).catch(() => null);
      if (cached) return JSON.parse(cached) as { id: string; shareUrl: string; passCode: string };
    }
    // Freeze the fee the host was shown. Changing the market rate later must
    // never reprice a party that is already selling.
    const platformFeeBps = await currentPlatformFeeBps();
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = { id: party.id, shareUrl, passCode: newPassCode() };
      try {
        const published = await db.party.updateMany({
          where: { id: party.id, hostUserId: ctx.user.userId, status: 'draft' },
          data: { status: 'published', passCode: result.passCode, publishedAt: new Date(), platformFeeBps },
        });
        if (published.count === 1) {
          if (redis) redis.set(`idem:party-publish:${ctx.user.userId}:${input.idempotencyKey}`, JSON.stringify(result), 'EX', 86_400).catch(() => {});
          return result;
        }
      } catch (error) {
        if (!isUniqueConstraint(error) || attempt === 2) throw error;
        continue;
      }
      const concurrent = await db.party.findFirst({ where: { id: party.id, hostUserId: ctx.user.userId } });
      if (concurrent?.status === 'published' && concurrent.passCode) {
        return { id: concurrent.id, shareUrl: partyShareUrl(concurrent.id), passCode: concurrent.passCode };
      }
      throw new TRPCError({ code: 'CONFLICT', message: 'Party could not be published. Please retry.' });
    }
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Party pass generation failed.' });
  });

function parsedTicketTiers(value: Prisma.JsonValue): z.infer<typeof ticketTierInput>[] {
  const parsed = z.array(ticketTierInput).safeParse(value);
  return parsed.success ? parsed.data : [];
}

function activityHighlights(value: Prisma.JsonValue): string[] {
  const parsed = z.array(z.object({ title: z.string() })).safeParse(value);
  return parsed.success ? parsed.data.map((item) => item.title) : [];
}

/**
 * Absolute schedule for the Party Pass: each beat's time derives from the
 * party clock (startsAt + offset). The client decides "Now" locally; no cron.
 */
function runOfShow(startsAt: Date, value: Prisma.JsonValue): Array<{ title: string; scheduledAt: string }> {
  const parsed = z.array(z.object({ title: z.string(), offsetMinutes: z.number().int().min(0) })).safeParse(value);
  if (!parsed.success) return [];
  return parsed.data.map((item) => ({ title: item.title, scheduledAt: new Date(startsAt.getTime() + item.offsetMinutes * 60 * 1000).toISOString() }));
}

function safeDestinations(value: Prisma.JsonValue | null): z.infer<typeof hostDestinationsInput> | null {
  const parsed = hostDestinationsInput.safeParse(value ?? {});
  if (!parsed.success) return null;
  // Legacy `primarySocial.platform` is arbitrary stored text that shipped
  // clients render as the public label. Anything URL-like or unrecognized
  // collapses to a known display name so a raw URL can never render as text.
  if (parsed.data.primarySocial) {
    const known = socialDestinationKinds.map((kind) => destinationDisplayNames[kind]).find((name) => name.toLowerCase() === parsed.data.primarySocial.platform.toLowerCase());
    parsed.data.primarySocial.platform = known ?? 'Social';
  }
  return parsed.data;
}

/**
 * Publish-time snapshot of the Official Host identity. Distinguishable from
 * the legacy per-party destinations object by its `identity` marker.
 */
const identitySnapshot = z.object({
  identity: z.literal(true),
  handle: z.string().nullable(),
  destinations: destinationList,
});

function safeIdentitySnapshot(value: Prisma.JsonValue | null): z.infer<typeof identitySnapshot> | null {
  const parsed = identitySnapshot.safeParse(value ?? {});
  return parsed.success ? parsed.data : null;
}

async function publishedParty(partyId: string) {
  const party = await db.party.findFirst({
    where: { id: partyId, status: 'published' },
    include: {
      host: { select: { name: true, suspendedAt: true } },
      media: { orderBy: { position: 'asc' }, select: { id: true, kind: true } },
      arrivalVenue: { select: { id: true, name: true, lat: true, lng: true } },
    },
  });
  if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party Pass not found.' });
  return party;
}

/**
 * Coordinates for the share-link surface. A Party earns them only when the host
 * published the venue *and* attached a real arrival Venue: a free-text venueName
 * has no point on the map, and an after-approval or withheld Party must not leak
 * through a coordinate what its label deliberately hides. Approved guests get
 * richer arrival guidance from events.arrival.context, which is gated on access.
 */
function publicArrivalCoordinate(party: { locationDisclosure: string; arrivalVenue: { lat: number; lng: number } | null }) {
  if (party.locationDisclosure !== 'public' || !party.arrivalVenue) return { latitude: null, longitude: null };
  return { latitude: party.arrivalVenue.lat, longitude: party.arrivalVenue.lng };
}

/**
 * When the room is over: the host's end time, or a 6-hour grace window after
 * startsAt when no end was set — the same fallback People You Met uses. This is
 * a property of the party itself, so it deliberately ignores the share-link
 * override: a host who keeps the link open for a week has not made the party
 * last a week.
 */
/** How long a room without a stated end is assumed to run. */
export const PARTY_FALLBACK_DURATION_MS = 6 * 60 * 60 * 1000;

export function partyEndedAt(party: { endsAt: Date | null; startsAt: Date }): Date {
  return party.endsAt ?? new Date(party.startsAt.getTime() + PARTY_FALLBACK_DURATION_MS);
}

/**
 * When the share link stops resolving for members without access. The host
 * override wins; otherwise the link dies when the party ends.
 */
export function shareLinkExpiry(party: { shareLinkExpiresAt: Date | null; endsAt: Date | null; startsAt: Date }): Date {
  if (party.shareLinkExpiresAt) return party.shareLinkExpiresAt;
  return partyEndedAt(party);
}

export function shareLinkExpired(party: { shareLinkExpiresAt: Date | null; endsAt: Date | null; startsAt: Date }): boolean {
  return shareLinkExpiry(party).getTime() <= Date.now();
}

/**
 * An expired share link must be indistinguishable from a deleted party for
 * anyone who does not already hold access — confirmed guests keep their pass
 * and the host keeps Party Control (both use host/guest-scoped procedures).
 */
function assertShareLinkUsable(
  party: { shareLinkExpiresAt: Date | null; endsAt: Date | null; startsAt: Date; hostUserId?: string; closedAt?: Date | null },
  guest: { accessGranted: boolean } | null,
  viewerUserId?: string | null,
): void {
  if (guest?.accessGranted) return;
  // A host must always be able to open their own party, including after the
  // share link has stopped admitting new arrivals.
  if (viewerUserId && party.hostUserId && viewerUserId === party.hostUserId) return;
  if (party.closedAt || shareLinkExpired(party)) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Party Pass not found.' });
  }
}

/**
 * A party hidden by reports, hosted by a suspended account, or hosted by
 * someone the viewer blocked or was blocked by reads as gone to anyone not
 * already holding access. Guests keep their passes: taking them would move money.
 */
async function assertPartyReachable(
  party: { hostUserId: string; moderationHiddenAt?: Date | null; host?: { suspendedAt: Date | null } | null },
  guest: { accessGranted: boolean } | null,
  viewerUserId?: string | null,
): Promise<void> {
  if (guest?.accessGranted || (viewerUserId && viewerUserId === party.hostUserId)) return;
  if (party.moderationHiddenAt || party.host?.suspendedAt || (viewerUserId && await isBlockedBetween(viewerUserId, party.hostUserId))) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Party Pass not found.' });
  }
}

async function membershipTierFor(userId: string): Promise<MembershipTier | null> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { membershipTier: true } });
  return isMembershipTier(user?.membershipTier) ? user.membershipTier : null;
}

function passAction(party: { accessMode: string; requiredMembershipTier: string; hostUserId: string }, guest: { status: string; accessGranted: boolean } | null, isAuthenticated: boolean, membershipEligible: boolean, viewerUserId?: string | null) {
  if (!isAuthenticated) return { action: 'authenticate', status: 'anonymous', accessGranted: false } as const;
  // The host holds their own door. Membership tier and access mode gate the
  // guests a host admits, never the host: a host is not a guest of their own
  // party, so without this they fall through to "membership-required" or are
  // asked to buy a ticket to their own room.
  if (viewerUserId && viewerUserId === party.hostUserId) {
    return { action: 'view-pass', status: 'host', accessGranted: true } as const;
  }
  if (!membershipEligible) return { action: 'unavailable', status: 'membership-required', accessGranted: false } as const;
  if (guest?.accessGranted) return { action: 'view-pass', status: guest.status, accessGranted: true } as const;
  if (guest?.status === 'pending') return { action: 'unavailable', status: 'pending', accessGranted: false } as const;
  if (guest?.status === 'declined') return { action: 'unavailable', status: 'declined', accessGranted: false } as const;
  if (guest?.status === 'refund-required') return { action: 'unavailable', status: 'refund-required', accessGranted: false } as const;
  if (party.accessMode === 'paid-ticket') return { action: 'ticket', status: guest?.status ?? 'eligible', accessGranted: false } as const;
  if (party.accessMode === 'private-approval') return { action: 'request-approval', status: guest?.status ?? 'eligible', accessGranted: false } as const;
  return { action: 'rsvp', status: guest?.status ?? 'eligible', accessGranted: false } as const;
}

function normalizedVenueName(value: string): string {
  return value.trim().toLocaleLowerCase().split(/\s+/).join(' ');
}

// A Venue slug is unique, so a place-derived slug carries the place id's tail
// to keep two same-named venues (e.g. two "Rooftop") apart. googlePlaceId is
// the real dedupe key; this only has to avoid a slug collision on first insert.
export function placeVenueSlug(name: string, placeId: string): string {
  const base = name.trim().toLocaleLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'venue';
  const suffix = placeId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-8) || randomBytes(4).toString('hex');
  return `${base}-${suffix}`;
}

async function authorizedPartyArrival(partyId: string, userId: string) {
  const party = await db.party.findFirst({
    where: { id: partyId, status: 'published' },
    include: { arrivalVenue: { select: { id: true, name: true, address: true, lat: true, lng: true, googlePlaceId: true, bookingProvider: true, bookingUrl: true, bookingCheckedAt: true, bookingExpiresAt: true, controlledAt: true } } },
  });
  if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party Pass not found.' });
  const isHost = party.hostUserId === userId;
  if (!isHost && !meetsRequiredMembershipTier(await membershipTierFor(userId), party.requiredMembershipTier)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Your membership tier does not meet this Party requirement.' });
  }
  if (!isHost) {
    const guest = await db.partyGuest.findUnique({ where: { partyId_userId: { partyId: party.id, userId } } });
    if (!guest?.accessGranted) throw new TRPCError({ code: 'FORBIDDEN', message: 'Party access is required before arrival guidance is available.' });
  }
  if (!party.arrivalVenue) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Arrival guidance is not enabled for this Party.' });
  return { ...party, isHost };
}

/**
 * How to book the arrival venue outside Bytspot. Only a listed place has a
 * hand-checked booking link (OpenTable, Resy, Tock, FareHarbor, …); a Bytspot-controlled venue takes asks
 * in the app instead, so it never sends guests elsewhere. The host always
 * sees it; guests only when the host turned it on.
 */
export function partyVenueBooking(
  venue: { googlePlaceId: string | null; bookingProvider: string | null; bookingUrl: string | null; bookingCheckedAt?: Date | null; bookingExpiresAt?: Date | null; controlledAt: Date | null },
  viewer: { isHost: boolean; forGuests: boolean },
) {
  if (!viewer.isHost && !viewer.forGuests) return null;
  const controlled = venue.controlledAt !== null;
  const link = controlled ? null : tableBookingLinkFrom(venue.bookingProvider, venue.bookingUrl, venue.bookingCheckedAt ?? null, venue.bookingExpiresAt ?? null);
  const booking = link ? { provider: link.provider, url: link.url } : null;
  return { placeId: venue.googlePlaceId?.replace(/^places\//, '') ?? null, controlled, booking };
}

async function hasPremiumMobilityEntitlement(userId: string): Promise<boolean> {
  return meetsRequiredMembershipTier(await membershipTierFor(userId), 'platinum');
}

export const partyInvite = publicProcedure
  .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'party-invite' }))
  .input(z.object({ partyId: z.string().min(1).max(128) }))
  .query(async ({ ctx, input }) => {
    const party = await publishedParty(input.partyId);
    const guest = ctx.user
      ? await db.partyGuest.findUnique({ where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } } })
      : null;
    assertShareLinkUsable(party, guest, ctx.user?.userId);
    await assertPartyReachable(party, guest, ctx.user?.userId);
    const identity = safeIdentitySnapshot(party.hostDestinations);
    const destinations = identity ? null : safeDestinations(party.hostDestinations);
    const cover = party.media.find((media) => media.kind === 'cover');
    const motion = party.media.find((media) => media.kind === 'motion');
    const album = party.media.filter((media) => media.kind === 'album');
    // Whoever may read the bytes may know the album is there, and nobody else.
    // A stranger holding the share link was never in the room, so telling them
    // a recap of it exists confirms what the read rule refuses to, and offers
    // the pass an album the server will not serve.
    const recapPhotoCount = canReadRecap(party, guest, ctx.user?.userId)
      ? party.media.filter((media) => media.kind === 'recap').length
      : 0;
    // An approval door listed on Discover reaches people the host never sent
    // a link to, so its place waits for approval like Discover promised.
    const discoverStranger = party.accessMode === 'private-approval' && party.showOnDiscover
      && !guest?.accessGranted && ctx.user?.userId !== party.hostUserId;
    const now = new Date();
    const sessions = await db.partySession.findMany({ where: { partyId: party.id, withdrawnAt: null }, orderBy: [{ position: 'asc' }] });
    // Holds are counted per session so what a guest reads is what checkout
    // will actually sell them.
    const sessionHolds = sessions.length > 0
      ? await db.partyCheckout.groupBy({
        by: ['sessionId'],
        where: { ...liveClaimWhere(party.id, now), sessionId: { in: sessions.map((session) => session.id) } },
        _count: { _all: true },
      })
      : [];
    const holdsBySession = new Map(sessionHolds.map((row) => [row.sessionId, row._count._all]));
    return {
      id: party.id,
      source: 'host-studio-party' as const,
      title: party.title,
      inviteNote: party.tagline,
      templateId: party.templateId,
      tier: party.requiredMembershipTier,
      hostName: party.host.name ?? 'Bytspot Host',
      host: {
        name: party.host.name ?? 'Bytspot Host',
        // Legacy per-party object (shipped clients) — empty when the party
        // carries the new identity snapshot.
        destinations: destinations ?? {},
        handle: identity?.handle ?? null,
        // Ordered public list: label only (never a raw URL); url powers tap-through.
        destinationList: projectDestinationList(identity?.destinations ?? null),
      },
      scheduledDate: party.startsAt.toISOString(),
      endsAt: party.endsAt?.toISOString() ?? null,
      runOfShow: runOfShow(party.startsAt, party.itinerary),
      music: musicListing(party),
      locationLabel: party.locationDisclosure === 'public' && !discoverStranger ? party.venueName : null,
      locationDisclosure: party.locationDisclosure,
      ...(discoverStranger ? { latitude: null, longitude: null } : publicArrivalCoordinate(party)),
      accessMode: party.accessMode,
      // REA P1: printed on the pass and enforced at request and checkout.
      ageRule: partyAgeRule(party.templateConfig),
      ageNotice: partyAgeRule(party.templateConfig) === '21-plus' ? '21+ / ID required' : partyAgeRule(party.templateConfig) === '18-plus' ? '18+ / ID required' : null,
      capacity: party.capacity,
      participantCount: await db.partyGuest.count({ where: { partyId: party.id, accessGranted: true } }),
      ticketTiers: parsedTicketTiers(party.ticketTiers),
      // Bottles are charged on top of the door, never instead of it, so a
      // free-entry Party may still sell priced sessions here. The vendor's
      // unit counts stay on the vendor side; a guest is told what is left,
      // what it costs, and under which terms.
      //
      // `venueName` and the coordinates are null when the session is held
      // where the Party is. An after-hours session states its own address,
      // because telling a guest to stay put would send them to the wrong
      // place.
      sessions: sessions.map((session) => {
        const remaining = liveRemaining(session, holdsBySession.get(session.id) ?? 0);
        // REA location: a session's own address follows the Party's
        // disclosure rule. Withheld or after-approval parties reveal it only
        // to the host and to guests who were let in.
        const revealSessionPlace = (Boolean(ctx.user) && ctx.user?.userId === party.hostUserId) || Boolean(guest?.accessGranted)
          || (party.locationDisclosure === 'public' && !discoverStranger);
        return {
          id: session.id,
          name: session.name,
          kind: session.kind,
          startsAt: session.startsAt.toISOString(),
          endsAt: session.endsAt.toISOString(),
          venueName: revealSessionPlace ? session.venueName : null,
          latitude: revealSessionPlace ? session.lat : null,
          longitude: revealSessionPlace ? session.lng : null,
          placeWithheld: !revealSessionPlace && Boolean(session.venueName || session.lat != null),
          bottleCount: session.bottleCount,
          ageNotice: sessionSellsAlcohol(session) ? '21+ / ID required' : null,
          // `minimum` means the price is not what the guest will pay, so the
          // terms travel beside the number rather than being inferred from it.
          bottleTerms: session.bottleTerms,
          priceCents: session.priceCents,
          remaining,
          state: sessionState(session, remaining, now),
          requiredMembershipTier: session.requiredMembershipTier,
        };
      }),
      activityHighlights: activityHighlights(party.itinerary),
      heroImageURL: cover ? partyMediaUrl(cover.id) : null,
      thumbnailURL: posterURL(party.media) ?? null,
      motionURL: motion ? partyMediaUrl(motion.id) : undefined,
      photoURLs: album.map((media) => partyMediaUrl(media.id)),
      // Existence and a count only — never recap URLs. The bytes come from
      // events.recap.get, which re-checks the guest list. Zero while staging,
      // so an unpublished recap does not leak through the count either.
      recapAvailable: recapPhotoCount > 0,
      recapPhotoCount,
    };
  });

export const hostDestinationsRouter = router({
  get: protectedProcedure.query(async ({ ctx }) => {
    const profile = await db.hostProfile.findUnique({ where: { userId: ctx.user.userId }, select: { handle: true, hostDestinations: true } });
    const parsed = destinationList.safeParse(profile?.hostDestinations ?? []);
    return { handle: profile?.handle ?? null, destinations: parsed.success ? parsed.data : [] };
  }),
  save: protectedProcedure
    .input(profileIdentityInput)
    .mutation(async ({ ctx, input }) => {
      // Host Studio no longer collects a handle — the verified host name is
      // the sign-in identity. Only overwrite handle when the client sent one.
      const handle = input.handle === undefined ? undefined : input.handle ?? null;
      try {
        await db.hostProfile.upsert({
          where: { userId: ctx.user.userId },
          update: {
            ...(handle !== undefined ? { handle } : {}),
            hostDestinations: input.destinations as Prisma.InputJsonValue,
          },
          create: { userId: ctx.user.userId, handle: handle ?? null, hostDestinations: input.destinations as Prisma.InputJsonValue },
        });
      } catch (error) {
        if (isUniqueConstraint(error)) throw new TRPCError({ code: 'CONFLICT', message: 'That handle is already taken.' });
        throw error;
      }
      return { handle, destinations: input.destinations };
    }),
});

const GUEST_ROOM_PAGE = 50;

/** A published party and this user's admitted guest row, or the refusal the guest sees. */
async function admittedGuest(partyId: string, userId: string) {
  const party = await db.party.findFirst({
    where: { id: partyId, status: 'published' },
    select: { id: true, title: true, startsAt: true, endsAt: true, venueName: true, locationDisclosure: true },
  });
  if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party Pass not found.' });
  const guest = await db.partyGuest.findUnique({ where: { partyId_userId: { partyId: party.id, userId } } });
  if (!guest?.accessGranted) throw new TRPCError({ code: 'FORBIDDEN', message: 'Party access is required before an attendee credential is issued.' });
  return { party, guest };
}

/**
 * The guest's opaque bearer credential (32 random bytes, base64url — exactly
 * 43 characters), issued once and then reused. Only the host consumes it at
 * the door through events.control.checkIn.
 */
export async function issueAttendeeCredential(guest: { id: string; credential: string | null }): Promise<string> {
  if (guest.credential) return guest.credential;
  for (let attempt = 0; attempt < 3; attempt++) {
    const credential = randomBytes(32).toString('base64url');
    try {
      const updated = await db.partyGuest.updateMany({ where: { id: guest.id, credential: null }, data: { credential } });
      if (updated.count === 1) return credential;
      break;
    } catch (error) {
      if (!isUniqueConstraint(error) || attempt === 2) throw error;
    }
  }
  const issued = await db.partyGuest.findUnique({ where: { id: guest.id } });
  if (issued?.credential) return issued.credential;
  throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Attendee credential issuance failed.' });
}

export const partyPassRouter = router({
  /**
   * Rooms this guest was admitted to and that are now over: the way back to a
   * Party Pass once the room has closed. Without it a recap is reachable only
   * by whoever still has the original invitation link.
   *
   * Admission is the whole filter. `accessGranted` with a published party is
   * the same pair `canReadRecap` requires, so a room can never be listed as
   * holding a recap that `events.recap.get` would then refuse.
   *
   * The location obeys the same disclosure the Party Pass obeys. A room the
   * host kept unplaced stays unplaced in the list that leads back to it.
   */
  history: protectedProcedure.query(async ({ ctx }) => {
    const now = new Date();
    const guests = await db.partyGuest.findMany({
      where: {
        userId: ctx.user.userId,
        accessGranted: true,
        party: {
          status: 'published',
          // `partyEndedAt` as a query rather than a pass over the results.
          // Filtering afterwards would let a guest with a full page of rooms
          // still to come push their finished rooms out of reach.
          OR: [
            { endsAt: { lte: now } },
            { endsAt: null, startsAt: { lte: new Date(now.getTime() - PARTY_FALLBACK_DURATION_MS) } },
          ],
        },
      },
      orderBy: { party: { startsAt: 'desc' } },
      take: GUEST_ROOM_PAGE,
      select: {
        status: true,
        checkedInAt: true,
        party: {
          select: {
            id: true, title: true, venueName: true, locationDisclosure: true,
            startsAt: true, endsAt: true,
            recapPublishedAt: true,
            media: { where: { kind: 'recap' }, select: { id: true } },
          },
        },
      },
    });

    const rooms = guests
      .map((guest) => {
        // Staged photos are not a recap to anyone but the host, so an
        // unpublished album counts as zero here rather than as a locked one.
        const recapPhotoCount = guest.party.recapPublishedAt !== null ? guest.party.media.length : 0;
        return {
          id: guest.party.id,
          title: guest.party.title,
          // The same rule as the pass: a venue is named only where the host
          // made it public. Anything else is the disclosure, not the place.
          locationLabel: guest.party.locationDisclosure === 'public' ? guest.party.venueName : null,
          locationDisclosure: guest.party.locationDisclosure,
          startsAt: guest.party.startsAt.toISOString(),
          endsAt: guest.party.endsAt?.toISOString() ?? null,
          status: guest.status,
          attended: guest.checkedInAt !== null,
          recapAvailable: recapPhotoCount > 0,
          recapPhotoCount,
        };
      });

    return { rooms };
  }),

  resolve: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'party-resolve' }))
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .query(async ({ ctx, input }) => {
      const party = await publishedParty(input.partyId);
      const guest = ctx.user
        ? await db.partyGuest.findUnique({ where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } } })
        : null;
      assertShareLinkUsable(party, guest, ctx.user?.userId);
      const membershipTier = ctx.user ? await membershipTierFor(ctx.user.userId) : null;
      const state = passAction(party, guest, Boolean(ctx.user), meetsRequiredMembershipTier(membershipTier, party.requiredMembershipTier), ctx.user?.userId);
      const premiumMobilityEligible = Boolean(ctx.user && state.accessGranted && party.arrivalVenueId && meetsRequiredMembershipTier(membershipTier, 'platinum'));
      return { partyId: party.id, action: state.action, guest: { status: state.status, accessGranted: state.accessGranted }, premiumMobilityEligible };
    }),

  /**
   * Issues the guest's opaque bearer credential (32 random bytes, base64url —
   * exactly 43 characters). Only the authorized guest may fetch it; only the
   * host consumes it at the door through events.control.checkIn.
   */
  attendeeCredential: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'party-attendee-credential' }))
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .mutation(async ({ ctx, input }) => {
      const { party, guest } = await admittedGuest(input.partyId, ctx.user.userId);
      return { partyId: party.id, attendeeCredential: await issueAttendeeCredential(guest) };
    }),

  /**
   * The guest's pass for Apple Wallet, as a signed .pkpass in base64. It
   * carries the same credential as the app's door QR, so the door admits
   * either one, once. The serial is the guest row, so adding it again
   * replaces the pass in Wallet rather than adding a second one.
   */
  walletPass: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'party-wallet-pass' }))
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .mutation(async ({ ctx, input }) => {
      if (!walletPassConfigured()) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Apple Wallet is not available yet.' });
      const party = await db.party.findFirst({
        where: { id: input.partyId, status: 'published' },
        select: {
          id: true, title: true, startsAt: true, endsAt: true, venueName: true, locationDisclosure: true,
          cancelledAt: true, accessMode: true, templateConfig: true, lat: true, lng: true, hostUserId: true,
          arrivalVenue: { select: { name: true, address: true, lat: true, lng: true } },
        },
      });
      if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party Pass not found.' });
      // Cancelled rooms stay `published` so payment records survive, but the
      // night is off: a door pass must not be issued for it.
      if (party.cancelledAt) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'This party was cancelled.' });
      const guest = await db.partyGuest.findUnique({ where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } } });
      const lostAccess = !guest?.accessGranted
        || guest.status === 'refunded'
        || guest.status === 'refund-required'
        || guest.status === 'disputed'
        || guest.status === 'declined'
        || guest.status === 'removed';
      if (!guest || lostAccess) throw new TRPCError({ code: 'FORBIDDEN', message: 'Party access is required before an attendee credential is issued.' });
      if (await isBlockedBetween(ctx.user.userId, party.hostUserId)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Party access is required before an attendee credential is issued.' });
      }
      const credential = await issueAttendeeCredential(guest);
      const locationLabel = walletFrontVenueName(party, true);
      const publicPlace = party.locationDisclosure === 'public';
      const coordinates = walletPublicCoordinates(party);
      const address = publicPlace ? party.arrivalVenue?.address ?? null : null;
      const mapsUrl = publicPlace && (address || coordinates)
        ? walletAppleMapsUrl(coordinates ?? { address: address! }, party.arrivalVenue?.name ?? party.venueName)
        : null;
      const pkpass = await partyWalletPass({
        serialNumber: guest.id,
        partyId: party.id,
        title: party.title,
        startsAt: party.startsAt,
        expiresAt: partyEndedAt(party),
        locationLabel,
        credential,
        ticketLabel: walletTicketLabel(party.accessMode, guest.ticketTierName),
        ticketTierName: party.accessMode === 'paid-ticket' ? guest.ticketTierName : null,
        ageNotice: walletAgeNotice(party.templateConfig),
        address,
        mapsUrl,
        latitude: coordinates?.latitude ?? null,
        longitude: coordinates?.longitude ?? null,
        voided: guest.checkedInAt != null || guest.status === 'checked-in',
      });
      return { partyId: party.id, pkpass: pkpass.toString('base64') };
    }),
});

/**
 * ── Party Control (host console) ────────────────────────
 * Every procedure is host-only: the authenticated user must own the
 * published Party or the request fails closed with NOT_FOUND.
 */
/**
 * A room leaves the host console once it has been closed, or once its share
 * link has been dead for a day. The stale rule is derived, never written: a
 * host who never taps Close still gets a clean list, and no scheduled job or
 * write-on-read is needed. A day of grace keeps a late-running party visible
 * while it is still happening.
 */
const HOST_ROOM_STALE_MS = 24 * 60 * 60 * 1000;
const HOST_ROOM_PAGE = 50;
// How long an untouched Host Studio draft survives before the sweeper takes
// it. Long enough that a host who walks away mid-build still finds the work
// next week; short enough that abandoned rows stop accumulating forever.
export const ABANDONED_DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

type HostRoomRow = {
  id: string; title: string; venueName: string; startsAt: Date; endsAt: Date | null;
  admissionPaused: boolean; shareLinkExpiresAt: Date | null; closedAt: Date | null;
  passCode: string | null; capacity: number; accessMode: string; showOnDiscover: boolean;
  recapPublishedAt: Date | null; media: { id: string }[];
};

// The recap ids rather than a count: an album is capped at `maxRecapImages`,
// so this stays a handful of rows per room and needs no relation aggregate.
const hostRoomSelect = {
  id: true, title: true, venueName: true, startsAt: true, endsAt: true,
  admissionPaused: true, shareLinkExpiresAt: true, closedAt: true,
  passCode: true, capacity: true, accessMode: true, showOnDiscover: true, recapPublishedAt: true,
  media: { where: { kind: 'recap' }, select: { id: true } },
} as const;

function hostRoomIsOpen(party: HostRoomRow): boolean {
  if (party.closedAt) return false;
  return shareLinkExpiry(party).getTime() > Date.now() - HOST_ROOM_STALE_MS;
}

function hostRoomView(party: HostRoomRow) {
  return {
    id: party.id,
    title: party.title,
    venueName: party.venueName,
    startsAt: party.startsAt.toISOString(),
    endsAt: party.endsAt?.toISOString() ?? null,
    admissionPaused: party.admissionPaused,
    shareUrl: partyShareUrl(party.id),
    passCode: party.passCode ?? null,
    shareLinkExpiresAt: shareLinkExpiry(party).toISOString(),
    shareLinkExpired: shareLinkExpired(party),
    closedAt: party.closedAt?.toISOString() ?? null,
    capacity: party.capacity,
    // Staged and published are separate facts to the host, because only the
    // second one is the fact the guests can see.
    recapPhotoCount: party.media.length,
    recapPublished: party.recapPublishedAt !== null,
    showOnDiscover: discoverListing(party),
  };
}

/** An open door is always listed; an approval door only when the host opted in. */
function discoverListing(party: { accessMode: string; showOnDiscover: boolean }): boolean {
  return party.accessMode !== 'private-approval' || party.showOnDiscover;
}

/**
 * What guests thought, as the host may see it: a count and an average. Notes
 * and who wrote them stay private, so a guest can be honest about a room
 * whose host knows them.
 */
async function partyFeedbackAggregate(partyId: string): Promise<{ count: number; average: number | null }> {
  const agg = await db.feedback.aggregate({
    where: { targetKind: 'party', targetId: partyId, user: { suspendedAt: null } },
    _avg: { rating: true },
    _count: { _all: true },
  });
  const average = agg._avg.rating;
  return { count: agg._count._all, average: average === null ? null : Math.round(average * 10) / 10 };
}

export async function hostControlledParty(partyId: string, userId: string) {
  const party = await db.party.findFirst({ where: { id: partyId, hostUserId: userId, status: 'published' } });
  if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Published Party not found for this host.' });
  return party;
}

export const attendeeCredentialInput = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Attendee credentials are 43 base64url characters.');

/**
 * The door's one check-in, shared by a pass scan and a band tap, so a guest is
 * admitted once whichever they show. A guest of another Party is
 * indistinguishable from an unknown one.
 */
export async function admitAtDoor(party: Awaited<ReturnType<typeof hostControlledParty>>, where: Prisma.PartyGuestWhereUniqueInput) {
  const { arrivedName, ...result } = await serializableTransaction(async (tx) => {
    const guest = await tx.partyGuest.findUnique({ where, include: { user: { select: { name: true } } } });
    if (!guest || guest.partyId !== party.id || !guest.accessGranted) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'That attendee credential is not recognized for this Party.' });
    }
    if (guest.status === 'checked-in') throw new TRPCError({ code: 'CONFLICT', message: 'This attendee has already been checked in.' });
    await assertMemberAge(guest.userId, minimumAgeFor(partyAgeRule(party.templateConfig)));
    await assertLiveBottleLicences(party.id);
    const updated = await tx.partyGuest.updateMany({
      where: { id: guest.id, status: { not: 'checked-in' }, accessGranted: true },
      data: { status: 'checked-in', checkedInAt: new Date() },
    });
    if (updated.count !== 1) throw new TRPCError({ code: 'CONFLICT', message: 'This attendee has already been checked in.' });
    return { status: 'checked-in' as const, guestName: guest.user.name ?? 'Bytspot member', arrivedName: guest.user.name ?? null };
  }, 'Door check-in conflicted. Please retry.');
  dispatchPartyAlert(alertHostOfDoorArrival({ partyId: party.id, guestName: arrivedName }));
  return result;
}

export const partyControlRouter = router({
  /**
   * Rooms this host can reopen in Party Control. Drafts are omitted —
   * Control is a published-party console. Newest first so the room they
   * just left is on top.
   */
  /**
   * The fee a host would be charged if they published now. Surfaced before
   * publish so nobody sells a ticket without having been told the rate.
   * `payoutsEnabled` is true only when party payouts are on and this host's
   * Stripe account can receive them: until then a host can be told the split
   * honestly, but must not be told the money is on its way.
   */
  ticketFeeQuote: protectedProcedure.query(async ({ ctx }) => {
    const feeBps = await currentPlatformFeeBps();
    const payout = config.partyPayoutsEnabled
      ? await db.hostPayoutAccount.findUnique({ where: { userId: ctx.user.userId }, select: { status: true } })
      : null;
    return {
      feeBps,
      feePercent: feeBps / 100,
      hostSharePercent: (10_000 - feeBps) / 100,
      payoutsEnabled: payout?.status === 'active',
      payoutDelayHours: await hostPayoutDelayHours(ctx.user.userId),
      newHostLimits: (await isNewHost(ctx.user.userId))
        ? { maxTicketCents: config.newHostMaxTicketCents, maxTicketQuantity: config.newHostMaxTicketQuantity, trustedAfterParties: config.newHostTrustedAfterParties }
        : null,
      note: 'This rate is locked to your party when you publish. Later changes to the platform rate do not affect a party that is already live.',
    };
  }),

  hosted: protectedProcedure.query(async ({ ctx }) => {
    const parties = await db.party.findMany({
      where: { hostUserId: ctx.user.userId, status: 'published', closedAt: null },
      orderBy: [{ startsAt: 'desc' }],
      take: HOST_ROOM_PAGE * 2,
      select: hostRoomSelect,
    });
    return { parties: parties.filter((party) => hostRoomIsOpen(party)).slice(0, HOST_ROOM_PAGE).map(hostRoomView) };
  }),

  /**
   * Rooms the host closed, plus rooms that fell off the console on their own.
   * Closing never deletes: the guest list and payment records are exactly why
   * a party with ticketed or checked-in guests cannot be deleted, so they stay
   * reachable here.
   */
  closedRooms: protectedProcedure.query(async ({ ctx }) => {
    const [closed, openCandidates] = await Promise.all([
      db.party.findMany({
        where: { hostUserId: ctx.user.userId, status: 'published', closedAt: { not: null } },
        orderBy: [{ closedAt: 'desc' }],
        take: HOST_ROOM_PAGE,
        select: hostRoomSelect,
      }),
      db.party.findMany({
        where: { hostUserId: ctx.user.userId, status: 'published', closedAt: null },
        orderBy: [{ startsAt: 'desc' }],
        take: HOST_ROOM_PAGE * 2,
        select: hostRoomSelect,
      }),
    ]);
    const seen = new Set(closed.map((party) => party.id));
    const stale = openCandidates.filter((party) => !hostRoomIsOpen(party) && !seen.has(party.id));
    return { parties: [...closed, ...stale].slice(0, HOST_ROOM_PAGE).map(hostRoomView) };
  }),

  /**
   * Close a room. Two writes, both reversible: `closedAt` takes it off the
   * host console, and expiring the share link stops new arrivals through the
   * machinery that already exempts confirmed guests and the host. `status` is
   * deliberately untouched — every other party query reads `published`, so a
   * terminal status here would revoke every guest's pass.
   *
   * REA X2 re-review: if the night was not delivered (no check-ins and the
   * party has not ended), paid guests are refunded, same as cancel. Closing
   * after a check-in or after endsAt keeps the money; the host must cancel
   * to refund then. A retry uses the original closedAt so the choice stays
   * put, and refundParty is idempotent.
   */
  close: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'party-control-close' }))
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .mutation(async ({ ctx, input }) => {
      const party = await hostControlledParty(input.partyId, ctx.user.userId);
      let closedAt = party.closedAt;
      if (!closedAt) {
        closedAt = new Date();
        const updated = await db.party.updateMany({
          where: { id: party.id, hostUserId: ctx.user.userId, status: 'published', closedAt: null },
          data: { closedAt, shareLinkExpiresAt: closedAt },
        });
        if (updated.count !== 1) {
          const current = await hostControlledParty(input.partyId, ctx.user.userId);
          if (!current.closedAt) throw new TRPCError({ code: 'NOT_FOUND', message: 'Published Party not found for this host.' });
          closedAt = current.closedAt;
        }
      }
      const checkedIn = await db.partyGuest.count({ where: { partyId: party.id, status: 'checked-in' } });
      const refunds = closeShouldRefund(party, checkedIn, closedAt)
        ? await refundParty(party.id, 'Host closed the party before it was delivered')
        : { refunded: 0, skipped: 0, failed: 0 };
      return { partyId: party.id, closedAt: closedAt.toISOString(), refunds };
    }),

  /**
   * Undo a close. The share link returns to its default policy rather than a
   * fresh window: reopening a party that already ended puts the room back on
   * the console without silently re-admitting strangers. The host extends the
   * link from the expiry control if they want new arrivals again.
   */
  reopen: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'party-control-close' }))
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .mutation(async ({ ctx, input }) => {
      const party = await hostControlledParty(input.partyId, ctx.user.userId);
      if (!party.closedAt) {
        const effective = shareLinkExpiry(party);
        return { partyId: party.id, closedAt: null, shareLinkExpiresAt: effective.toISOString(), shareLinkExpired: effective.getTime() <= Date.now() };
      }
      const updated = await db.party.updateMany({
        where: { id: party.id, hostUserId: ctx.user.userId, status: 'published', closedAt: { not: null } },
        data: { closedAt: null, shareLinkExpiresAt: null },
      });
      if (updated.count !== 1) {
        const current = await hostControlledParty(input.partyId, ctx.user.userId);
        if (!current.closedAt) {
          const effective = shareLinkExpiry(current);
          return { partyId: current.id, closedAt: null, shareLinkExpiresAt: effective.toISOString(), shareLinkExpired: effective.getTime() <= Date.now() };
        }
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Published Party not found for this host.' });
      }
      const effective = shareLinkExpiry({ shareLinkExpiresAt: null, endsAt: party.endsAt, startsAt: party.startsAt });
      return { partyId: party.id, closedAt: null, shareLinkExpiresAt: effective.toISOString(), shareLinkExpired: effective.getTime() <= Date.now() };
    }),

  /**
   * REA X2. Cancel a party: the room closes, the link stops working, and every
   * paid guest is refunded in full from Bytspot's balance before any host
   * payout (the payout run skips cancelled parties). Not reversible; a host
   * who wants the night back publishes a new party. Re-running retries any
   * refund that failed, and Stripe's idempotency key stops a double refund.
   */
  cancel: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 5, label: 'party-control-cancel' }))
    .input(z.object({ partyId: z.string().min(1).max(128), reason: z.string().trim().min(1).max(500).optional() }))
    .mutation(async ({ ctx, input }) => {
      const party = await hostControlledParty(input.partyId, ctx.user.userId);
      const now = new Date();
      if (!party.cancelledAt) {
        await db.party.updateMany({
          where: { id: party.id, hostUserId: ctx.user.userId, cancelledAt: null },
          data: { cancelledAt: now, closedAt: party.closedAt ?? now, shareLinkExpiresAt: now },
        });
      }
      const refunds = await refundParty(party.id, input.reason ? `Host cancelled: ${input.reason}` : 'Host cancelled the party');
      return { partyId: party.id, cancelledAt: (party.cancelledAt ?? now).toISOString(), refunds };
    }),

  summary: protectedProcedure
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .query(async ({ ctx, input }) => {
      const party = await hostControlledParty(input.partyId, ctx.user.userId);
      const [confirmed, pending, checkedIn, feedback, payout] = await Promise.all([
        db.partyGuest.count({ where: { partyId: party.id, accessGranted: true } }),
        db.partyGuest.count({ where: { partyId: party.id, status: 'pending' } }),
        db.partyGuest.count({ where: { partyId: party.id, status: 'checked-in' } }),
        partyFeedbackAggregate(party.id),
        hostPayoutStatus(party),
      ]);
      return {
        partyId: party.id,
        title: party.title,
        admissionPaused: party.admissionPaused,
        capacity: party.capacity,
        confirmed,
        spacesRemaining: Math.max(party.capacity - confirmed, 0),
        pending,
        checkedIn,
        shareUrl: partyShareUrl(party.id),
        passCode: party.passCode ?? null,
        shareLinkExpiresAt: shareLinkExpiry(party).toISOString(),
        shareLinkExpired: shareLinkExpired(party),
        shareLinkExpiryIsDefault: party.shareLinkExpiresAt === null,
        closedAt: party.closedAt?.toISOString() ?? null,
        door: party.accessMode === 'private-approval' ? 'approval' as const : 'open' as const,
        showOnDiscover: discoverListing(party),
        startsAt: party.startsAt.toISOString(),
        endsAt: party.endsAt?.toISOString() ?? null,
        music: musicListing(party),
        feedback,
        payout,
      };
    }),

  /**
   * The host's music declaration after publish. Null clears it, which takes
   * the Party off every music surface. The set time must fall inside the
   * Party as it is stored now.
   */
  setMusic: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'party-control-set-music' }))
    .input(z.object({ partyId: z.string().min(1).max(128), music: musicInput.nullable() }).strict())
    .mutation(async ({ ctx, input }) => {
      const party = await hostControlledParty(input.partyId, ctx.user.userId);
      const stored = storedMusic(input.music);
      const problem = musicSetTimeProblem(stored.musicSetStartsAt, party);
      if (problem) throw new TRPCError({ code: 'BAD_REQUEST', message: problem });
      const updated = await db.party.updateMany({
        where: { id: party.id, hostUserId: ctx.user.userId, status: 'published', startsAt: party.startsAt, endsAt: party.endsAt },
        data: stored,
      });
      if (updated.count !== 1) throw new TRPCError({ code: 'CONFLICT', message: 'This Party changed. Refresh and try again.' });
      return { partyId: party.id, music: musicListing(stored) };
    }),

  /**
   * Host opt-in for an approval door to be listed on Discover. The listing
   * never carries the location; approval still decides who learns it.
   */
  setShowOnDiscover: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'party-control-show-on-discover' }))
    .input(z.object({ partyId: z.string().min(1).max(128), show: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const party = await hostControlledParty(input.partyId, ctx.user.userId);
      if (party.accessMode !== 'private-approval') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Open doors are always listed on Discover.' });
      }
      const updated = await db.party.updateMany({
        where: { id: party.id, hostUserId: ctx.user.userId, status: 'published', accessMode: 'private-approval' },
        data: { showOnDiscover: input.show },
      });
      if (updated.count !== 1) throw new TRPCError({ code: 'NOT_FOUND', message: 'Published Party not found for this host.' });
      return { partyId: party.id, showOnDiscover: input.show };
    }),

  /**
   * Host override for when the share link stops resolving. Null restores the
   * default: the link dies when the party ends. Confirmed guests and the
   * host are never affected — expiry only gates new arrivals via the link.
   */
  setShareLinkExpiry: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'party-control-share-expiry' }))
    .input(z.object({ partyId: z.string().min(1).max(128), expiresAt: z.string().datetime().nullable() }))
    .mutation(async ({ ctx, input }) => {
      const party = await hostControlledParty(input.partyId, ctx.user.userId);
      if (party.closedAt) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Reopen this room before changing the share link expiry.' });
      }
      const expiresAt = input.expiresAt === null ? null : new Date(input.expiresAt);
      if (expiresAt && expiresAt.getTime() <= Date.now()) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'The share link expiry must be in the future. To stop new arrivals now, pause admissions instead.' });
      }
      const updated = await db.party.updateMany({
        where: { id: party.id, hostUserId: ctx.user.userId, status: 'published', closedAt: null },
        data: { shareLinkExpiresAt: expiresAt },
      });
      if (updated.count !== 1) throw new TRPCError({ code: 'NOT_FOUND', message: 'Published Party not found for this host.' });
      const effective = shareLinkExpiry({ shareLinkExpiresAt: expiresAt, endsAt: party.endsAt, startsAt: party.startsAt });
      return { partyId: party.id, shareLinkExpiresAt: effective.toISOString(), shareLinkExpiryIsDefault: expiresAt === null };
    }),

  guests: protectedProcedure
    .input(z.object({
      partyId: z.string().min(1).max(128),
      status: z.enum(['all', 'pending', 'rsvp', 'ticketed', 'approved', 'declined', 'checked-in', 'refund-required', 'checkout-pending']).default('all'),
    }))
    .query(async ({ ctx, input }) => {
      const party = await hostControlledParty(input.partyId, ctx.user.userId);
      const guests = await db.partyGuest.findMany({
        where: { partyId: party.id, ...(input.status === 'all' ? {} : { status: input.status }) },
        include: { user: { select: { id: true, name: true, profileImage: true } } },
        orderBy: { createdAt: 'asc' },
      });
      return {
        guests: guests.map((guest) => ({
          id: guest.id,
          status: guest.status,
          source: guest.ticketTierName ? 'ticket' : 'rsvp',
          ticketTierName: guest.ticketTierName,
          accessGranted: guest.accessGranted,
          checkedInAt: guest.checkedInAt?.toISOString() ?? null,
          person: { userId: guest.user.id, name: guest.user.name ?? 'Bytspot member', profileImage: guest.user.profileImage },
        })),
      };
    }),

  setAdmissionPaused: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'party-control-pause' }))
    .input(z.object({ partyId: z.string().min(1).max(128), paused: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const updated = await db.party.updateMany({
        where: { id: input.partyId, hostUserId: ctx.user.userId, status: 'published' },
        data: { admissionPaused: input.paused },
      });
      if (updated.count !== 1) throw new TRPCError({ code: 'NOT_FOUND', message: 'Published Party not found for this host.' });
      return { partyId: input.partyId, admissionPaused: input.paused };
    }),

  decide: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'party-control-decide' }))
    .input(z.object({
      partyId: z.string().min(1).max(128),
      guestId: z.string().min(1).max(128),
      decision: z.enum(['approved', 'declined']),
    }))
    .mutation(async ({ ctx, input }) => {
      const party = await hostControlledParty(input.partyId, ctx.user.userId);
      return serializableTransaction(async (tx) => {
        const guest = await tx.partyGuest.findFirst({ where: { id: input.guestId, partyId: party.id } });
        if (!guest) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party guest not found.' });
        if (guest.status !== 'pending') throw new TRPCError({ code: 'CONFLICT', message: 'Only pending guests can be decided.' });
        if (input.decision === 'approved') {
          await assertMemberAge(guest.userId, minimumAgeFor(partyAgeRule(party.templateConfig)));
          await assertLiveBottleLicences(party.id);
          const grantedCount = await tx.partyGuest.count({ where: { partyId: party.id, accessGranted: true } });
          if (grantedCount >= party.capacity) throw new TRPCError({ code: 'CONFLICT', message: 'This Party is at capacity.' });
        }
        const updated = await tx.partyGuest.update({
          where: { id: guest.id },
          data: { status: input.decision, accessGranted: input.decision === 'approved' },
        });
        return { guestId: updated.id, status: updated.status, accessGranted: updated.accessGranted, guestUserId: updated.userId };
      }, 'Party capacity changed. Please retry.').then(({ guestUserId, ...result }) => {
        dispatchPartyAlert(alertGuestOfDecision({
          partyId: party.id, guestUserId, partyTitle: party.title ?? null, decision: input.decision,
        }));
        return result;
      });
    }),

  checkIn: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'party-control-checkin' }))
    .input(z.object({ partyId: z.string().min(1).max(128), attendeeCredential: attendeeCredentialInput }))
    .mutation(async ({ ctx, input }) => {
      const party = await hostControlledParty(input.partyId, ctx.user.userId);
      return admitAtDoor(party, { credential: input.attendeeCredential });
    }),
});

export const partyArrivalRouter = router({
  bindDestination: protectedProcedure
    .input(z.object({ partyId: z.string().min(1).max(128), venueId: z.string().min(1).max(128) }))
    .mutation(async ({ ctx, input }) => {
      const party = await db.party.findFirst({ where: { id: input.partyId, hostUserId: ctx.user.userId, status: 'published' }, select: { id: true, title: true, venueName: true, arrivalVenueId: true } });
      if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Published Party not found for this host.' });
      const venue = await db.venue.findUnique({ where: { id: input.venueId }, select: { id: true, name: true, address: true } });
      if (!venue) throw new TRPCError({ code: 'NOT_FOUND', message: 'Registered arrival venue not found.' });
      if (normalizedVenueName(venue.name) !== normalizedVenueName(party.venueName)) {
        throw new TRPCError({ code: 'CONFLICT', message: 'The registered venue must match the Party venue name.' });
      }
      const updated = await db.party.updateMany({
        where: { id: party.id, hostUserId: ctx.user.userId, status: 'published' },
        data: { arrivalVenueId: venue.id },
      });
      if (updated.count !== 1) throw new TRPCError({ code: 'CONFLICT', message: 'The Party changed before its arrival destination could be saved.' });
      if (party.arrivalVenueId !== venue.id) {
        dispatchPartyAlert(alertGuestsOfArrivalUpdate({ partyId: party.id, partyTitle: party.title, firstSet: party.arrivalVenueId === null }));
      }
      return { partyId: party.id, venue: { id: venue.id, name: venue.name, address: venue.address } };
    }),

  /**
   * Bind the arrival destination from a place the host searched (Google Places
   * id), the path a real host takes when their venue is not in the seeded
   * catalog that bindDestination requires. A Venue is created from the place
   * once and reused on every later bind of the same place; unlike
   * bindDestination this does not require the venue name to match venueName —
   * the host has explicitly chosen this place as the door.
   */
  bindPlace: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'party-arrival-bind-place' }))
    .input(z.object({ partyId: z.string().min(1).max(128), placeId: z.string().min(1).max(256) }))
    .mutation(async ({ ctx, input }) => {
      const party = await db.party.findFirst({ where: { id: input.partyId, hostUserId: ctx.user.userId, status: 'published' }, select: { id: true, title: true, arrivalVenueId: true } });
      if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Published Party not found for this host.' });

      const venueSelect = { id: true, name: true, address: true, lat: true, lng: true };
      let venue = await db.venue.findUnique({ where: { googlePlaceId: input.placeId }, select: venueSelect });
      if (!venue) {
        const place = await resolvePlaceCore(input.placeId);
        if (!place || !place.name || (place.lat === 0 && place.lng === 0)) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'That place could not be resolved. Pick another from the search results.' });
        }
        // Google may canonicalize the id; dedupe on what it actually returned
        // before creating anything.
        if (place.placeId !== input.placeId) {
          venue = await db.venue.findUnique({ where: { googlePlaceId: place.placeId }, select: venueSelect });
        }
        // A host arrival destination is created non-discoverable: it must never
        // surface a private party's address through the public venue catalog.
        for (let attempt = 0; !venue && attempt < 2; attempt++) {
          const slug = attempt === 0 ? placeVenueSlug(place.name, place.placeId) : `${placeVenueSlug(place.name, place.placeId)}-${randomBytes(3).toString('hex')}`;
          try {
            venue = await db.venue.create({
              data: {
                name: place.name, slug, googlePlaceId: place.placeId, discoverable: false,
                address: place.address || place.name, lat: place.lat, lng: place.lng, category: place.primaryType ?? 'venue',
              },
              select: venueSelect,
            });
            // Match seed.ts: populate the PostGIS point so distance math works.
            // Arrival only needs lat/lng, so a PostGIS-less database must not
            // fail the bind.
            try {
              await db.$executeRawUnsafe('UPDATE "venues" SET "location" = ST_SetSRID(ST_MakePoint($1, $2), 4326) WHERE id = $3', place.lng, place.lat, venue.id);
            } catch { /* PostGIS optional */ }
          } catch (err) {
            if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
            // Either a concurrent bind of the same place won the unique
            // googlePlaceId race (reuse it), or the generated slug collided
            // (loop once more with a randomized slug).
            venue = await db.venue.findUnique({ where: { googlePlaceId: place.placeId }, select: venueSelect });
          }
        }
        if (!venue) throw new TRPCError({ code: 'CONFLICT', message: 'The arrival destination could not be saved. Please retry.' });
      }

      const updated = await db.party.updateMany({
        where: { id: party.id, hostUserId: ctx.user.userId, status: 'published' },
        data: { arrivalVenueId: venue.id },
      });
      if (updated.count !== 1) throw new TRPCError({ code: 'CONFLICT', message: 'The Party changed before its arrival destination could be saved.' });
      if (party.arrivalVenueId !== venue.id) {
        dispatchPartyAlert(alertGuestsOfArrivalUpdate({ partyId: party.id, partyTitle: party.title, firstSet: party.arrivalVenueId === null }));
      }
      return { partyId: party.id, venue: { id: venue.id, name: venue.name, address: venue.address } };
    }),

  context: protectedProcedure
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .query(async ({ ctx, input }) => {
      const party = await authorizedPartyArrival(input.partyId, ctx.user.userId);
      const venue = party.arrivalVenue!;
      const directions = new URL('https://maps.apple.com/');
      directions.searchParams.set('daddr', `${venue.lat},${venue.lng}`);
      directions.searchParams.set('q', venue.name);
      directions.searchParams.set('dirflg', 'd');
      return {
        partyId: party.id,
        destination: { venueId: venue.id, name: venue.name, address: venue.address, latitude: venue.lat, longitude: venue.lng },
        map: { provider: 'apple-maps', directionsUrl: directions.toString() },
        isHost: party.isHost,
        bookingForGuests: party.venueBookingForGuests,
        venueBooking: partyVenueBooking(venue, { isHost: party.isHost, forGuests: party.venueBookingForGuests }),
      };
    }),

  setBookingForGuests: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'party-arrival-booking-for-guests' }))
    .input(z.object({ partyId: z.string().min(1).max(128), enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const updated = await db.party.updateMany({
        where: { id: input.partyId, hostUserId: ctx.user.userId, status: 'published', arrivalVenueId: { not: null } },
        data: { venueBookingForGuests: input.enabled },
      });
      if (updated.count !== 1) throw new TRPCError({ code: 'NOT_FOUND', message: 'Published Party with an arrival venue not found for this host.' });
      return { partyId: input.partyId, bookingForGuests: input.enabled };
    }),

  handoff: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 6, label: 'party-arrival-handoff' }))
    .input(z.object({ partyId: z.string().min(1).max(128), provider: z.enum(['uber', 'lyft']) }))
    .mutation(async ({ ctx, input }) => {
      const party = await authorizedPartyArrival(input.partyId, ctx.user.userId);
      if (!await hasPremiumMobilityEntitlement(ctx.user.userId)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Premium Party arrival handoff is available to Black and Platinum members only.' });
      }
      return { partyId: party.id, provider: input.provider, handoffUrl: handoffUrl(input.provider, party.arrivalVenue!), trackingMode: 'handoff-only' as const };
    }),
});

export const partyRsvpRouter = router({
  create: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'party-rsvp-create' }))
    .input(z.object({ partyId: z.string().min(1).max(128), idempotencyKey: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const party = await publishedParty(input.partyId);
      const callerGuest = await db.partyGuest.findUnique({ where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } } });
      assertShareLinkUsable(party, callerGuest);
      await assertPartyReachable(party, callerGuest, ctx.user.userId);
      if (party.accessMode === 'paid-ticket') throw new TRPCError({ code: 'BAD_REQUEST', message: 'Paid Parties require ticket checkout.' });
      if (!meetsRequiredMembershipTier(await membershipTierFor(ctx.user.userId), party.requiredMembershipTier)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Your membership tier does not meet this Party requirement.' });
      }
      // REA P1: the host's age rule is enforced, not just stored.
      if (ctx.user.userId !== party.hostUserId) await assertMemberAge(ctx.user.userId, minimumAgeFor(partyAgeRule(party.templateConfig)));
      const approvalRequired = party.accessMode === 'private-approval';
      const status = approvalRequired ? 'pending' : 'rsvp';
      const accessGranted = !approvalRequired;
      return serializableTransaction(async (tx) => {
        const existing = await tx.partyGuest.findUnique({ where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } } });
        if (existing?.status === 'declined') throw new TRPCError({ code: 'FORBIDDEN', message: 'The host has declined this Party request.' });
        if (existing?.accessGranted) return { status: existing.status, accessGranted: true, joinedGuestList: false };
        if (party.admissionPaused) throw new TRPCError({ code: 'CONFLICT', message: 'The host has paused new admissions for this Party.' });
        if (accessGranted) {
          const grantedCount = await tx.partyGuest.count({ where: { partyId: party.id, accessGranted: true } });
          if (grantedCount >= party.capacity) throw new TRPCError({ code: 'CONFLICT', message: 'This Party is at capacity.' });
        }
        const guest = await tx.partyGuest.upsert({
          where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } },
          create: { partyId: party.id, userId: ctx.user.userId, status, accessGranted },
          update: { status, accessGranted },
        });
        return { status: guest.status, accessGranted: guest.accessGranted, joinedGuestList: !existing };
      }, 'Party capacity changed. Please retry.').then(({ joinedGuestList, ...result }) => {
        // Only joining the guest list is worth a push, and that decision is
        // read inside the transaction: a pre-read taken before it could let
        // two concurrent first RSVPs both look new and ring the host twice.
        if (joinedGuestList) {
          dispatchPartyAlert(alertHostOfGuestResponse({
            partyId: party.id, guestUserId: ctx.user.userId, approvalRequired,
          }));
        }
        return result;
      });
    }),
});

export const partyTicketsRouter = router({
  createCheckout: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 5, label: 'party-ticket-checkout' }))
    .input(z.object({
      partyId: z.string().min(1).max(128),
      // Both optional, at least one required: a gate ticket, a table, or both
      // in one charge. A checkout for neither is a charge for nothing.
      ticketTierName: z.string().trim().min(1).max(100).optional(),
      sessionId: z.string().min(1).max(128).optional(),
      idempotencyKey: z.string().uuid(),
    }).refine((value) => value.ticketTierName || value.sessionId, {
      message: 'A checkout must buy a ticket, a session, or both.',
    }))
    .mutation(async ({ ctx, input }) => {
      const party = await publishedParty(input.partyId);
      if (party.cancelledAt) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'This party was cancelled. Nothing was charged.' });
      const knownGuest = await db.partyGuest.findUnique({ where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } } });
      assertShareLinkUsable(party, knownGuest);
      await assertPartyReachable(party, knownGuest, ctx.user.userId);

      // The gate. Only a paid-ticket Party has one; a free-entry Party is
      // still allowed to sell sessions inside it.
      let ticketTier: { name: string; priceCents: number; quantity: number; requiredMembershipTier?: string | null } | null = null;
      if (input.ticketTierName) {
        if (party.accessMode !== 'paid-ticket') throw new TRPCError({ code: 'BAD_REQUEST', message: 'This Party does not use paid tickets.' });
        ticketTier = parsedTicketTiers(party.ticketTiers).find((tier) => tier.name === input.ticketTierName && tier.priceCents > 0) ?? null;
        if (!ticketTier) throw new TRPCError({ code: 'NOT_FOUND', message: 'That ticket tier is no longer available.' });
      }

      // The session, which is charged on top of the gate rather than instead
      // of it.
      const partySession = input.sessionId
        ? await db.partySession.findFirst({ where: { id: input.sessionId, partyId: party.id, withdrawnAt: null } })
        : null;
      if (input.sessionId && !partySession) throw new TRPCError({ code: 'NOT_FOUND', message: 'That session is no longer available.' });
      if (partySession && partySession.priceCents <= 0) throw new TRPCError({ code: 'BAD_REQUEST', message: 'That session is free and does not go through checkout.' });
      // A session the pass already reads as `passed` must not still be
      // payable. The card stops offering it, but a guest holding a usable
      // link could post straight here and be sent to Stripe for a table
      // whose hour has gone.
      if (partySession && partySession.startsAt.getTime() <= Date.now()) {
        throw new TRPCError({ code: 'CONFLICT', message: 'That session has already started.' });
      }
      // REA re-review 2026-11-10: bottles cannot be part of the Stripe charge.
      // Existing "included" sessions must be re-authored as a venue-settled
      // minimum (or a table with no bottles) before they can be sold.
      const bottlesProblem = includedBottlesProblem(partySession);
      if (bottlesProblem) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: bottlesProblem });
      // REA P1: 21+ parties and any bottle session need a 21+ birth date, and
      // bottles are only sold by a business with a verified alcohol licence.
      const buysAlcohol = sessionSellsAlcohol(partySession);
      if (buysAlcohol) {
        const seller = await db.vendorSeller.findUnique({ where: { id: partySession!.sellerId }, select: { alcoholLicenceVerifiedAt: true } });
        if (alcoholLicenceProblem(seller)) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'This session is not available to buy in the app.' });
      }
      await assertMemberAge(ctx.user.userId, minimumAgeFor(partyAgeRule(party.templateConfig), buysAlcohol));

      const membershipTier = await membershipTierFor(ctx.user.userId);
      if (!meetsRequiredMembershipTier(membershipTier, party.requiredMembershipTier)
        || (ticketTier && !meetsRequiredMembershipTier(membershipTier, ticketTier.requiredMembershipTier))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Your membership tier does not meet this Party ticket requirement.' });
      }
      if (partySession?.requiredMembershipTier && !meetsRequiredMembershipTier(membershipTier, partySession.requiredMembershipTier)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Your membership tier does not meet this partySession requirement.' });
      }

      const sessionAmountCents = partySession?.priceCents ?? 0;
      const amountCents = (ticketTier?.priceCents ?? 0) + sessionAmountCents;
      if (amountCents <= 0) throw new TRPCError({ code: 'BAD_REQUEST', message: 'There is nothing to pay for here.' });
      if (knownGuest?.status === 'declined') throw new TRPCError({ code: 'FORBIDDEN', message: 'The host has declined this Party request.' });
      if (knownGuest?.status === 'refund-required') throw new TRPCError({ code: 'CONFLICT', message: 'This checkout requires a host refund before another ticket can be requested.' });
      // A confirmed pass blocks buying the door twice and nothing else. The
      // ordinary sale is a promoter reaching someone already inside who paid
      // the door an hour ago, so refusing them for being admitted would
      // refuse the sale the night is built on.
      if (input.ticketTierName && knownGuest?.accessGranted) {
        throw new TRPCError({ code: 'CONFLICT', message: 'This Party Pass is already confirmed.' });
      }
      if (!config.stripeSecretKey) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Party Checkout is not configured.' });
      assertPaidCheckoutAllowedForTrpc();

      const now = new Date();
      const reservation = await serializableTransaction(async (tx) => {
        const existing = await tx.partyCheckout.findUnique({ where: { partyId_userId_idempotencyKey: { partyId: party.id, userId: ctx.user.userId, idempotencyKey: input.idempotencyKey } } });
        if (existing) {
          if ((existing.ticketTierName ?? null) !== (ticketTier?.name ?? null) || (existing.sessionId ?? null) !== (partySession?.id ?? null) || existing.amountCents !== amountCents || existing.currency !== 'usd') throw new TRPCError({ code: 'CONFLICT', message: 'This checkout retry does not match what it originally bought.' });
          if (existing.status === 'completed') throw new TRPCError({ code: 'CONFLICT', message: 'This ticket is already confirmed.' });
          // A retry is not a new inventory hold. Never resurrect an elapsed
          // creating reservation or send refunded/cancelled rows back to Stripe.
          if (!['creating', 'pending'].includes(existing.status) || existing.reservationExpiresAt <= new Date()) {
            throw new TRPCError({ code: 'CONFLICT', message: 'This Checkout is no longer active. Refresh your purchases before starting a new checkout.' });
          }
          return existing;
        }

        const guest = await tx.partyGuest.findUnique({ where: { partyId_userId: { partyId: party.id, userId: ctx.user.userId } } });
        if (guest?.status === 'declined') throw new TRPCError({ code: 'FORBIDDEN', message: 'The host has declined this Party request.' });
        if (guest?.status === 'refund-required') throw new TRPCError({ code: 'CONFLICT', message: 'This checkout requires a host refund before another ticket can be requested.' });
        // Re-read under the lock, and on the same terms as the check above:
        // a confirmed pass blocks a second door purchase, never a session.
        if (input.ticketTierName && guest?.accessGranted) {
          throw new TRPCError({ code: 'CONFLICT', message: 'This Party Pass is already confirmed.' });
        }
        await tx.partyCheckout.updateMany({
          where: { partyId: party.id, userId: ctx.user.userId, status: { in: ['creating', 'pending'] }, reservationExpiresAt: { lte: now } },
          data: { status: 'expired' },
        });
        const existingActiveCheckout = await tx.partyCheckout.findFirst({
          where: { partyId: party.id, userId: ctx.user.userId, status: { in: ['creating', 'pending'] }, reservationExpiresAt: { gt: now } },
          orderBy: { createdAt: 'desc' },
        });
        if (existingActiveCheckout) throw new TRPCError({ code: 'CONFLICT', message: 'An active checkout already exists for this Party.' });

        // Re-read the session inside the transaction. The check above was
        // made before it began, so a seller retiring the floor between the
        // two would have sold a table that no longer exists; reading it here
        // puts both writers on the same row and lets serialization pick one.
        if (partySession) {
          const stillOnFloor = await tx.partySession.findFirst({
            where: { id: partySession.id, partyId: party.id, withdrawnAt: null },
            select: { id: true },
          });
          if (!stillOnFloor) throw new TRPCError({ code: 'NOT_FOUND', message: 'That session is no longer available.' });
        }

        const activeReservationWhere = liveClaimWhere(party.id, now);
        const [activeGateReservations, activeTierReservations, activeSessionClaims] = await Promise.all([
          // Only the door counts against the door, and only a checkout
          // buying the door is measured against it. A guest already inside
          // buying bottles takes no space they are not already occupying.
          ticketTier ? tx.partyCheckout.count({ where: liveGateClaimWhere(party.id, now) }) : 0,
          ticketTier ? tx.partyCheckout.count({ where: { ...activeReservationWhere, ticketTierName: ticketTier.name } }) : 0,
          // Units already settled plus payments still in flight. Counting
          // only the settled ones would sell the last session twice while
          // the first guest was still on Stripe.
          partySession ? tx.partyCheckout.count({ where: { ...activeReservationWhere, sessionId: partySession.id } }) : 0,
        ]);
        if (ticketTier && activeGateReservations >= party.capacity) throw new TRPCError({ code: 'CONFLICT', message: 'This Party is at capacity.' });
        if (ticketTier && activeTierReservations >= ticketTier.quantity) throw new TRPCError({ code: 'CONFLICT', message: 'That ticket tier is sold out.' });
        if (partySession && activeSessionClaims >= partySession.quantity) throw new TRPCError({ code: 'CONFLICT', message: 'That session is taken.' });

        // Only a gate purchase may move the admission row. Writing
        // `accessGranted: false` for a session purchase took the door away
        // from a guest who had already paid it and was standing in the room.
        // A guest buying bottles keeps whatever pass they walked in with.
        const partyGuest = guest
          ? (input.ticketTierName
            ? await tx.partyGuest.update({
              where: { id: guest.id },
              data: { status: 'checkout-pending', accessGranted: false, ticketTierName: ticketTier?.name ?? null },
            })
            : guest)
          : await tx.partyGuest.create({
            data: {
              partyId: party.id,
              userId: ctx.user.userId,
              // A guest who has bought only bottles has not been admitted.
              // The row exists to hang the checkout from, and says so.
              status: input.ticketTierName ? 'checkout-pending' : 'pending',
              accessGranted: false,
              ticketTierName: ticketTier?.name ?? null,
            },
          });
        return tx.partyCheckout.create({
          data: {
            partyId: party.id, partyGuestId: partyGuest.id, userId: ctx.user.userId, idempotencyKey: input.idempotencyKey,
            ticketTierName: ticketTier?.name ?? null, sessionId: partySession?.id ?? null,
            amountCents, sessionAmountCents, currency: 'usd', status: 'creating',
            reservationExpiresAt: new Date(now.getTime() + 10 * 60 * 1000),
          },
        });
      }, 'Party ticket or table inventory changed. Please retry.');

      if (reservation.checkoutUrl && reservation.status === 'pending') return { url: reservation.checkoutUrl };
      // The party's frozen rate, so a mid-sale rate change cannot alter what
      // this host was promised. Bytspot holds the whole charge; the recorded
      // split is paid out by transfer after the party ends (partyPayouts).
      const ticketFeeBps = effectiveFeeBps(party.platformFeeBps, await currentPlatformFeeBps());
      // A session from a business the host asked is owed to that business;
      // one from the host's own team stays inside the host's net, as before.
      const invitedSellerId = reservation.sessionId && partySession
        && (await db.vendorSeat.count({ where: { userId: party.hostUserId, sellerId: partySession.sellerId, state: 'ACTIVE' } })) === 0
        ? partySession.sellerId
        : null;
      const { feeCents, hostNetCents, sellerNetCents } = invitedSellerId
        ? splitHostAndSellerAmount(reservation.amountCents - reservation.sessionAmountCents, reservation.sessionAmountCents, ticketFeeBps)
        : { ...splitTicketAmount(reservation.amountCents, ticketFeeBps), sellerNetCents: null };
      const stripe = new Stripe(config.stripeSecretKey);
      // A member's Stripe customer lets Checkout offer the cards they saved.
      const buyer = await db.user.findUnique({ where: { id: ctx.user.userId }, select: { stripeCustomerId: true } });
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        payment_method_types: ['card'],
        // REA X3: refund terms on the payment page itself.
        custom_text: { submit: { message: PARTY_CHECKOUT_TERMS } },
        ...(buyer?.stripeCustomerId ? { customer: buyer.stripeCustomerId } : {}),
        // Itemised, so the guest sees the door and the table as the two
        // separate things they are rather than one unexplained total.
        line_items: [
          ...(reservation.ticketTierName ? [{
            price_data: {
              currency: 'usd',
              unit_amount: reservation.amountCents - reservation.sessionAmountCents,
              product_data: { name: `${party.title} · ${reservation.ticketTierName}`, description: party.tagline },
            },
            quantity: 1,
          }] : []),
          ...(partySession ? [{
            price_data: {
              currency: 'usd',
              unit_amount: reservation.sessionAmountCents,
              product_data: {
                name: `${party.title} · ${partySession.name}`,
                // Reservation/admission only. Bottles are never described as
                // part of what Stripe is collecting (REA bottle terms).
                description: sessionStripeDescription(partySession),
              },
            },
            quantity: 1,
          }] : []),
        ],
        metadata: {
          kind: 'party-ticket', checkoutId: reservation.id, partyId: party.id, userId: ctx.user.userId,
          ticketTierName: reservation.ticketTierName ?? '', sessionId: reservation.sessionId ?? '',
          idempotencyKey: input.idempotencyKey,
          platformFeeBps: String(ticketFeeBps), platformFeeCents: String(feeCents), hostNetCents: String(hostNetCents),
          sellerId: invitedSellerId ?? '', sellerNetCents: sellerNetCents === null ? '' : String(sellerNetCents),
        },
        success_url: `${partyShareUrl(party.id)}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${partyShareUrl(party.id)}?checkout=cancelled`,
      }, { idempotencyKey: input.idempotencyKey });
      if (!session.url) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Stripe Checkout did not return a hosted URL.' });
      await db.partyCheckout.update({
        where: { id: reservation.id },
        data: {
          stripeSessionId: session.id, checkoutUrl: session.url, status: 'pending',
          platformFeeBps: ticketFeeBps, platformFeeCents: feeCents, hostNetCents, sellerId: invitedSellerId, sellerNetCents,
          reservationExpiresAt: session.expires_at ? new Date(session.expires_at * 1000) : reservation.reservationExpiresAt,
        },
      });
      return { url: session.url };
    }),
});
const tableInput = z.object({
  // Present means "this is the table I already have"; absent means a new
  // one. Matching on name instead would make a rename look like a deletion
  // and unseat everyone holding it.
  id: z.string().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(80),
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime(),
  capacity: z.number().int().positive().max(100_000),
  priceCents: z.number().int().min(0).max(1_000_000),
  requiredMembershipTier: z.enum(tiers).nullish(),
});

/**
 * Sessions attached to a Party, read-only from here.
 *
 * Authoring deliberately does not live on this router. A session is a
 * vendor's inventory, and vendors authenticate on the vendor rail through
 * `requireVendorSeat` rather than as a Party's host. A host selects supply;
 * they do not create it, so a host-owned write here would contradict who owns
 * the row.
 */
export const partySessionsRouter = router({
  /**
   * The sessions on this host's Party, in the order the floor was arranged.
   * The host sees the unit counts a guest is not shown.
   */
  list: protectedProcedure
    .input(z.object({ partyId: z.string().min(1).max(128) }))
    .query(async ({ ctx, input }) => {
      const party = await db.party.findFirst({
        where: { id: input.partyId, hostUserId: ctx.user.userId },
        select: { id: true },
      });
      if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'Party not found.' });

      const now = new Date();
      const sessions = await db.partySession.findMany({
        where: { partyId: input.partyId, withdrawnAt: null },
        orderBy: [{ position: 'asc' }],
      });
      return {
        sessions: sessions.map((session) => ({
          id: session.id,
          name: session.name,
          kind: session.kind,
          startsAt: session.startsAt.toISOString(),
          endsAt: session.endsAt.toISOString(),
          venueName: session.venueName,
          latitude: session.lat,
          longitude: session.lng,
          bottleCount: session.bottleCount,
          bottleTerms: session.bottleTerms,
          priceCents: session.priceCents,
          quantity: session.quantity,
          committed: session.committed,
          remaining: Math.max(0, session.quantity - session.committed),
          state: sessionState(session, Math.max(0, session.quantity - session.committed), now),
          requiredMembershipTier: session.requiredMembershipTier,
        })),
      };
    }),
});

