/**
 * Admin Vendors: every business in the vendor console, and the approval that
 * lets a finished one go live. Only a finished business can be approved, and
 * an approved one that changes its name or a place waits for a second look.
 */
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { router, protectedProcedure, rateLimitMiddleware } from './trpc';
import { db } from '../lib/db';
import { config } from '../config';
import { sendBusinessChangeDecidedEmail, sendVendorInviteEmail, sendVendorPausedEmail, sendVendorRestoredEmail, sendVendorVerifiedEmail } from '../lib/email';
import { assertBytspotAdmin, auditAdminAction } from '../services/adminRbac';
import { advanceSeller, awaitingApproval, markVerified, outstandingRequirements, satisfiedRequirements, takesPayments } from '../vendor/sellerState';
import { requirementsForState, sellerRequirements } from '../vendor/contract';
import { changeDto, decideChange } from '../vendor/changes';
import { mediaUrl } from '../vendor/media';
import { assignBands, bandSummaries, BandRangeRefused, releaseBands } from '../vendor/bands';
import {
  closeSeller, createSellerWithOwner, pauseSeller, PAUSE_REASON_MAX, renewOwnerInvite, restoreSeller, VendorDecisionRefused,
} from '../vendor/adminDecisions';
import { INVITE_EXPIRY_HOURS } from '../vendor/team';
import { queryVendors, vendorsListInput } from '../services/adminLists';
import {
  linkMenuVenue, linkMenuVenueSchema, menuDishDto, menuMediaSelect, MenuEvidenceError,
  reviewMenuDish, reviewMenuDishSchema,
} from '../services/menuEvidence';

function menuAdminError(error: unknown): never {
  if (error instanceof MenuEvidenceError) {
    throw new TRPCError({ code: error.status === 404 ? 'NOT_FOUND' : error.status === 403 ? 'FORBIDDEN' : error.status === 400 ? 'BAD_REQUEST' : 'CONFLICT', message: error.message });
  }
  // Do not expose submitted text or database diagnostics through the RPC error.
  throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Menu review is temporarily unavailable.' });
}

function decisionError(error: unknown): never {
  if (error instanceof VendorDecisionRefused) throw new TRPCError({ code: error.code, message: error.reason });
  throw error;
}

const sellerIdInput = z.object({ sellerId: z.string().min(1).max(64) });

function inviteOwner(email: string, legalName: string | null) {
  void sendVendorInviteEmail(email, {
    legalName: legalName ?? 'A business',
    roleLabel: 'the owner',
    consoleUrl: vendorConsoleOrigin(),
    expiresInDays: Math.round(INVITE_EXPIRY_HOURS / 24),
    fromBytspot: true,
  });
}

/** Where the verified email links: the vendor console's own origin. */
export function vendorConsoleOrigin(origins: string[] = config.corsOrigins): string {
  return origins.find((origin) => /^https:\/\/vendor\./.test(origin)) ?? 'https://vendor.bytspot.app';
}

export const adminVendorsRouter = router({
  menuQueue: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-menu-queue' }))
    .input(z.object({ reviewStatus: z.enum(['pending', 'approved', 'rejected']).optional() }).strict().optional())
    .query(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const rows = await db.vendorMenuDish.findMany({ where: { reviewStatus: input?.reviewStatus ?? 'pending' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 200,
        include: { media: { select: menuMediaSelect }, location: { select: {
          id: true, label: true, address: true, sellerId: true, menuVenueId: true,
          seller: { select: { legalName: true } }, menuVenue: { select: { name: true, address: true, discoverable: true } },
        } } },
      });
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.menuQueue' });
      return { dishes: rows.map((row) => ({ ...menuDishDto(row), locationId: row.location.id,
        locationLabel: row.location.label, address: row.location.address, sellerId: row.location.sellerId,
        business: row.location.seller.legalName?.trim() || 'Unnamed business', venueId: row.location.menuVenueId,
        venueName: row.location.menuVenue?.name ?? null, venueAddress: row.location.menuVenue?.address ?? null,
        venueDiscoverable: row.location.menuVenue?.discoverable ?? false })) };
    }),

  menuVenues: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-menu-venues' }))
    .input(z.object({ query: z.string().trim().min(2).max(100) }).strict())
    .query(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const venues = await db.venue.findMany({ where: { discoverable: true, OR: [
        { name: { contains: input.query, mode: 'insensitive' } }, { address: { contains: input.query, mode: 'insensitive' } },
      ] }, select: { id: true, name: true, address: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: 20 });
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.menuVenues' });
      return { venues: venues.map((venue) => ({ venueId: venue.id, name: venue.name, address: venue.address })) };
    }),

  linkMenuVenue: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-link-menu-venue' }))
    .input(linkMenuVenueSchema)
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      try {
        const result = await linkMenuVenue(input);
        auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.linkMenuVenue',
          detail: { locationId: input.locationId, venueId: input.venueId ?? 'unbound', previousVenueId: input.expectedVenueId ?? 'unbound' } });
        return result;
      } catch (error) { return menuAdminError(error); }
    }),

  reviewMenuDish: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 120, label: 'admin-vendors-review-menu-dish' }))
    .input(reviewMenuDishSchema)
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      try {
        const result = await reviewMenuDish(input, ctx.user.userId);
        auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.reviewMenuDish',
          detail: { dishId: input.dishId, reviewStatus: result.reviewStatus, venueId: input.expectedVenueId ?? 'unbound' } });
        return result;
      } catch (error) { return menuAdminError(error); }
    }),

  /**
   * Businesses, one page at a time: waiting on approval first by default, then
   * newest. Searched, filtered and sorted on the server, with A-Z letters and
   * the "Needs attention" counts.
   */
  list: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'admin-vendors-list' }))
    .input(vendorsListInput.optional())
    .query(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.list' });
      const sellers = await db.vendorSeller.findMany({
        where: { state: { not: 'CLOSED' } },
        include: {
          locations: { include: { menuVenue: { select: { name: true, address: true } } } },
          seats: { where: { role: 'owner' }, select: { id: true, state: true, userId: true, invitedAt: true } },
          changes: { where: { state: 'pending' }, orderBy: { createdAt: 'asc' } },
        },
        orderBy: { createdAt: 'desc' },
        take: 10_000,
      });
      const live = new Set(requirementsForState('ACTIVE'));
      const light = sellers.map((seller) => ({
        seller,
        sellerId: seller.id,
        legalName: seller.legalName?.trim() || 'Unnamed business',
        contactEmail: seller.contactEmail,
        state: seller.state,
        awaitingApproval: awaitingApproval(seller, seller.locations),
        changesWaiting: seller.changes.length,
        pausedAt: seller.pausedAt,
        createdAt: seller.createdAt,
        ownerInvitedAt: seller.seats.find((seat) => seat.state === 'INVITED')?.invitedAt ?? null,
        locations: seller.locations.filter((l) => l.state !== 'CLOSED').map((l) => ({ label: l.label, address: l.address })),
      }));
      const found = queryVendors(light, input ?? {});
      const parsed = vendorsListInput.parse(input ?? {});
      const bands = await bandSummaries(found.page.map((row) => row.sellerId));
      const rows = found.page.map(({ seller }) => {
        const satisfied = satisfiedRequirements(seller, seller.locations);
        return {
          sellerId: seller.id,
          legalName: seller.legalName?.trim() || 'Unnamed business',
          contactEmail: seller.contactEmail,
          businessKind: seller.businessKind,
          state: seller.state,
          awaitingApproval: awaitingApproval(seller, seller.locations),
          approvedAt: seller.approvedAt,
          verifiedAt: seller.verifiedAt,
          videoHostingAt: seller.videoHostingAt,
          alcoholLicence: seller.alcoholLicenceVerifiedAt
            ? { number: seller.alcoholLicenceNumber, verifiedAt: seller.alcoholLicenceVerifiedAt }
            : null,
          pausedAt: seller.pausedAt,
          pausedReason: seller.pausedReason,
          ownerInvitePending: seller.seats.some((seat) => seat.state === 'INVITED'),
          createdAt: seller.createdAt,
          locations: seller.locations.filter((l) => l.state !== 'CLOSED').map((l) => ({
            id: l.id, label: l.label, address: l.address, state: l.state,
            venueId: l.menuVenueId, venueName: l.menuVenue?.name ?? null, venueAddress: l.menuVenue?.address ?? null,
          })),
          missing: [...live].filter((id) => !satisfied.includes(id)),
          outstanding: outstandingRequirements(seller, seller.locations),
          takesPayments: takesPayments(seller),
          // What an approved business wants instead of what guests see now.
          changes: seller.changes.map(changeDto),
          // Nobody at Bytspot invited it, so an admin has to check who it is.
          selfRegistered: seller.seats.some((seat) => seat.userId === seller.createdByUserId),
          bands: bands.get(seller.id) ?? { total: 0, active: 0, lost: 0, ranges: [] },
        };
      });
      return {
        sellers: rows, awaiting: found.attention.waiting,
        total: found.total, offset: parsed.offset, limit: parsed.limit, letters: found.letters, attention: found.attention,
      };
    }),

  /**
   * Approves a business, which goes live. Refused until its name, email and
   * place are all there: an admin approves what they can see, and nothing
   * added later goes live unchecked.
   */
  approve: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-approve' }))
    .input(z.object({ sellerId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const seller = await db.vendorSeller.findUnique({ where: { id: input.sellerId }, include: { locations: true } });
      if (!seller || seller.state === 'CLOSED') throw new TRPCError({ code: 'NOT_FOUND', message: 'No such business.' });

      const met = satisfiedRequirements(seller, seller.locations);
      const missing = sellerRequirements().filter((entry) => requirementsForState('ACTIVE').includes(entry.id) && !met.includes(entry.id));
      if (missing.length) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: `Not ready to approve. Still missing: ${missing.map((entry) => entry.label).join(', ')}.` });
      }

      // Conditional, so two admins approving at once record one approver.
      await db.vendorSeller.updateMany({
        where: { id: seller.id, approvedAt: null },
        data: { approvedAt: new Date(), approvedByUserId: ctx.user.userId, pausedAt: null, pausedByUserId: null, pausedReason: null },
      });
      const approved = await db.vendorSeller.findUniqueOrThrow({ where: { id: seller.id } });
      const moved = await advanceSeller(approved, seller.locations);
      const verified = await markVerified(moved);
      if (verified.first && moved.contactEmail) {
        void sendVendorVerifiedEmail(moved.contactEmail, {
          legalName: moved.legalName ?? 'Your business',
          consoleUrl: vendorConsoleOrigin(),
        });
      }
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.approve',
        detail: { sellerId: seller.id, state: verified.seller.state },
      });
      return { state: verified.seller.state, live: verified.seller.state === 'ACTIVE' };
    }),

  /** Answers a change an approved business asked for. Approving shows it to guests; either way the owner is emailed. */
  decideChange: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-decide-change' }))
    .input(z.object({ changeId: z.string().min(1).max(64), approve: z.boolean(), note: z.string().max(PAUSE_REASON_MAX).optional() }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const { sellerId, change, note } = await decideChange(input.changeId, input.approve, input.note ?? null, ctx.user.userId).catch(decisionError);
      if (input.approve) {
        const seller = await db.vendorSeller.findUnique({ where: { id: sellerId }, include: { locations: true } });
        if (seller) await advanceSeller(seller, seller.locations);
      }
      const owner = await db.vendorSeller.findUnique({ where: { id: sellerId }, select: { contactEmail: true } });
      if (owner?.contactEmail) {
        const what = change.kind === 'name' ? change.legalName! : [change.label, change.address].filter(Boolean).join(', ');
        void sendBusinessChangeDecidedEmail(owner.contactEmail, { what, approved: input.approve, note });
      }
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.decideChange',
        detail: { sellerId, changeId: change.id, kind: change.kind, approved: input.approve },
      });
      return { decided: true as const };
    }),

  /**
   * Takes a business off guest screens: a live one is suspended, one not yet
   * live loses its approval. The owner is emailed, with the reason if given.
   */
  pause: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-pause' }))
    .input(sellerIdInput.extend({ reason: z.string().max(PAUSE_REASON_MAX).optional() }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const seller = await pauseSeller(input.sellerId, ctx.user.userId, input.reason ?? null).catch(decisionError);
      if (seller.contactEmail) {
        void sendVendorPausedEmail(seller.contactEmail, {
          legalName: seller.legalName ?? 'Your business', reason: seller.pausedReason, consoleUrl: vendorConsoleOrigin(),
        });
      }
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.pause',
        detail: { sellerId: seller.id, state: seller.state, withReason: Boolean(seller.pausedReason) },
      });
      return { state: seller.state };
    }),

  /**
   * REA P1/V2. Records that a Bytspot admin checked this business's on-premise
   * alcohol licence (number, name match, expiry) outside the app. Without it
   * the business cannot author or sell bottle sessions.
   */
  verifyAlcoholLicence: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-alcohol-licence' }))
    .input(sellerIdInput.extend({ licenceNumber: z.string().trim().min(3).max(80) }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const seller = await db.vendorSeller.update({
        where: { id: input.sellerId },
        data: { alcoholLicenceNumber: input.licenceNumber, alcoholLicenceVerifiedAt: new Date(), alcoholLicenceVerifiedByUserId: ctx.user.userId },
        select: { id: true, alcoholLicenceVerifiedAt: true },
      });
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.verifyAlcoholLicence', detail: { sellerId: seller.id } });
      return { verifiedAt: seller.alcoholLicenceVerifiedAt!.toISOString() };
    }),

  revokeAlcoholLicence: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-alcohol-licence' }))
    .input(sellerIdInput)
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      await db.vendorSeller.update({
        where: { id: input.sellerId },
        data: { alcoholLicenceVerifiedAt: null, alcoholLicenceVerifiedByUserId: ctx.user.userId },
      });
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.revokeAlcoholLicence', detail: { sellerId: input.sellerId } });
      return { revoked: true as const };
    }),

  /** Lifts a pause on a live business, and tells the owner. */
  restore: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-restore' }))
    .input(sellerIdInput)
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const seller = await restoreSeller(input.sellerId).catch(decisionError);
      if (seller.contactEmail) {
        void sendVendorRestoredEmail(seller.contactEmail, { legalName: seller.legalName ?? 'Your business', consoleUrl: vendorConsoleOrigin() });
      }
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.restore',
        detail: { sellerId: seller.id, state: seller.state },
      });
      return { state: seller.state };
    }),

  /**
   * Closes a business for good once nothing still needs it. Its history is
   * kept. `blockers` lists what to finish first; nothing changes while any remain.
   */
  close: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'admin-vendors-close' }))
    .input(sellerIdInput.extend({ confirmName: z.string().max(200) }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const { seller, blockers, deleted } = await closeSeller(input.sellerId, ctx.user.userId, input.confirmName).catch(decisionError);
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.close',
        detail: { sellerId: seller.id, legalName: seller.legalName ?? '', closed: blockers.length === 0, deleted, blockers: blockers.length },
      });
      return { closed: blockers.length === 0, deleted, blockers };
    }),

  /** Creates a business and emails its owner an invite to finish setting it up. */
  create: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'admin-vendors-create' }))
    .input(z.object({ legalName: z.string().trim().min(1).max(200), email: z.string().trim().min(3).max(254) }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const { seller, email } = await createSellerWithOwner(input, ctx.user.userId).catch(decisionError);
      inviteOwner(email, seller.legalName);
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.create',
        detail: { sellerId: seller.id },
      });
      return { sellerId: seller.id };
    }),

  /** Sends the owner invite again, with a fresh expiry. */
  resendInvite: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'admin-vendors-resend-invite' }))
    .input(sellerIdInput)
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const { seller, email } = await renewOwnerInvite(input.sellerId).catch(decisionError);
      inviteOwner(email, seller.legalName);
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.resendInvite',
        detail: { sellerId: seller.id },
      });
      return { sent: true };
    }),

  /** Vendor photos, menus and videos waiting for the team, oldest first. */
  mediaQueue: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-media-queue' }))
    .query(async ({ ctx }) => {
      const group = assertBytspotAdmin(ctx.user);
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.mediaQueue' });
      const rows = await db.vendorMedia.findMany({
        where: { reviewStatus: 'pending' },
        orderBy: { createdAt: 'asc' },
        take: 200,
        select: {
          id: true, kind: true, mimeType: true, byteSize: true, createdAt: true,
          seller: { select: { id: true, legalName: true, videoHostingAt: true } },
          location: { select: { label: true } },
          bookable: { select: { skuTemplateId: true, location: { select: { label: true } } } },
        },
      });
      return {
        media: rows.map((row) => ({
          mediaId: row.id, kind: row.kind, mimeType: row.mimeType, byteSize: row.byteSize, createdAt: row.createdAt,
          url: mediaUrl(row.id),
          sellerId: row.seller.id, business: row.seller.legalName?.trim() || 'Unnamed business',
          place: row.location?.label ?? row.bookable?.location.label ?? null,
          offering: row.bookable?.skuTemplateId ?? null,
          videoHosting: Boolean(row.seller.videoHostingAt),
        })),
      };
    }),

  /** Approves a vendor file so guests see it, or rejects it with a note the vendor reads. */
  reviewMedia: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 120, label: 'admin-vendors-review-media' }))
    .input(z.object({
      mediaId: z.string().min(1).max(64),
      approve: z.boolean(),
      note: z.string().trim().max(280).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const reviewStatus = input.approve ? 'approved' : 'rejected';
      const updated = await db.vendorMedia.updateMany({
        where: { id: input.mediaId },
        data: { reviewStatus, reviewedAt: new Date(), reviewedByUserId: ctx.user.userId, reviewNote: input.approve ? null : input.note || null },
      });
      if (updated.count === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'That file no longer exists.' });
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.reviewMedia',
        detail: { mediaId: input.mediaId, reviewStatus },
      });
      return { reviewStatus };
    }),

  /**
   * Premium video hosting, granted free by the team. On: the business can upload a video and guests see
   * it once approved. Off: uploads stop and guests stop seeing video; the
   * stored clip is kept so switching back on restores it.
   */
  setVideoHosting: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-video-hosting' }))
    .input(z.object({ sellerId: z.string().min(1).max(64), enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const seller = await db.vendorSeller.findUnique({ where: { id: input.sellerId }, select: { id: true } });
      if (!seller) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such business.' });
      await db.vendorSeller.update({
        where: { id: seller.id },
        data: input.enabled
          ? { videoHostingAt: new Date(), videoHostingByUserId: ctx.user.userId }
          : { videoHostingAt: null, videoHostingByUserId: null },
      });
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.setVideoHosting',
        detail: { sellerId: seller.id, enabled: input.enabled },
      });
      return { enabled: input.enabled };
    }),

  /**
   * Gives a business a range of Bytspot bands, e.g. BYT424-0301 to BYT424-0400.
   * Refused whole if any band in it belongs to another business.
   */
  assignBands: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-assign-bands' }))
    .input(z.object({ sellerId: z.string().min(1).max(64), from: z.string().trim().min(1).max(40), to: z.string().trim().min(1).max(40) }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const seller = await db.vendorSeller.findUnique({ where: { id: input.sellerId }, select: { id: true, state: true } });
      if (!seller || seller.state === 'CLOSED') throw new TRPCError({ code: 'NOT_FOUND', message: 'No such business.' });
      try {
        const result = await assignBands(seller.id, ctx.user.userId, input.from, input.to);
        auditAdminAction({
          actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.assignBands',
          detail: { sellerId: seller.id, from: input.from, to: input.to, added: result.added },
        });
        return result;
      } catch (err) {
        if (err instanceof BandRangeRefused) throw new TRPCError({ code: 'BAD_REQUEST', message: err.reason });
        throw err;
      }
    }),

  /** Takes back the bands in a range that the business never activated. */
  releaseBands: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-vendors-release-bands' }))
    .input(z.object({ sellerId: z.string().min(1).max(64), from: z.string().trim().min(1).max(40), to: z.string().trim().min(1).max(40) }))
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      try {
        const result = await releaseBands(input.sellerId, input.from, input.to);
        auditAdminAction({
          actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.vendors.releaseBands',
          detail: { sellerId: input.sellerId, from: input.from, to: input.to, released: result.released },
        });
        return result;
      } catch (err) {
        if (err instanceof BandRangeRefused) throw new TRPCError({ code: 'BAD_REQUEST', message: err.reason });
        throw err;
      }
    }),
});
