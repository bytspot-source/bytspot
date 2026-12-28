import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { db } from '../lib/db';
import { assertBytspotAdmin, auditAdminAction } from '../services/adminRbac';
import { tableBookingLinkFrom } from '../services/tableBookingLinks';
import { currentRun, notOver, promoFields, promoInput, promoNumbers, promoPhotoUrl, promoPlaceProblem } from '../services/venuePromos';
import type { Context } from './context';
import { protectedProcedure, rateLimitMiddleware, router } from './trpc';

const promoId = z.string().min(1).max(64);
const limited = (label: string) => protectedProcedure.use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label }));

function audit(user: NonNullable<Context['user']>, action: string, detail: Record<string, string | number | boolean>): void {
  auditAdminAction({ actorId: user.userId, actorEmail: user.email, group: assertBytspotAdmin(user), action, detail });
}

/** admin.promos: promos for listed places, and what guests did with them. */
export const adminPromosRouter = router({
  /** What venues sent for approval, then promos that have not ended, then the last 30 days of ended ones an admin has not removed. */
  list: limited('admin-promos-list').query(async ({ ctx }) => {
    assertBytspotAdmin(ctx.user);
    const now = new Date();
    const rows = await db.venuePromo.findMany({
      where: { ...notOver(new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)), state: { not: 'removed' } },
      include: { venue: { select: { name: true, discoverable: true } }, photo: { select: { id: true } }, seller: { select: { legalName: true } } },
      take: 1000,
    });
    const numbers = await promoNumbers(rows);
    const promos = rows.map((row) => currentRun(row, now)).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime()).map((row) => ({
      id: row.id, venueId: row.venueId, venueName: row.venue.name, venueHidden: !row.venue.discoverable,
      kind: row.kind, title: row.title, details: row.details, startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(),
      repeatsUntil: row.repeatsUntil?.toISOString() ?? null, action: row.action, actionUrl: row.actionUrl,
      state: row.endsAt <= now ? 'ended' : row.state, postedBy: row.sellerId ? row.seller?.legalName ?? row.venue.name : null, reviewNote: row.reviewNote,
      version: row.updatedAt.toISOString(), photoUrl: row.photo ? promoPhotoUrl(row.photo.id) : null, numbers: numbers.get(row.id)!,
    }));
    const [waiting, ended] = [promos.filter((p) => p.state === 'pending'), promos.filter((p) => p.state === 'ended')];
    return { promos: [...waiting, ...promos.filter((p) => p.state !== 'pending' && p.state !== 'ended'), ...ended.reverse()] };
  }),

  /** How many activities venues sent are waiting for approval. */
  waiting: limited('admin-promos-waiting').query(async ({ ctx }) => {
    assertBytspotAdmin(ctx.user);
    return { waiting: await db.venuePromo.count({ where: { state: 'pending', ...notOver(new Date()) } }) };
  }),

  /** Places a promo can be posted for, by name. */
  venues: limited('admin-promos-venues')
    .input(z.object({ query: z.string().trim().min(2).max(100) }).strict())
    .query(async ({ ctx, input }) => {
      assertBytspotAdmin(ctx.user);
      const rows = await db.venue.findMany({
        where: { discoverable: true, onlineOnly: false, name: { contains: input.query, mode: 'insensitive' } },
        select: { id: true, name: true, address: true, bookingProvider: true, bookingUrl: true, bookingCheckedAt: true, bookingExpiresAt: true },
        orderBy: { name: 'asc' }, take: 10,
      });
      return { venues: rows.map((v) => ({
        id: v.id, name: v.name, address: v.address,
        takesTables: Boolean(tableBookingLinkFrom(v.bookingProvider, v.bookingUrl, v.bookingCheckedAt, v.bookingExpiresAt)),
      })) };
    }),

  /** Adds or edits a promo. A new one is a draft until it is made live. */
  save: limited('admin-promos-save')
    .input(promoInput)
    .mutation(async ({ ctx, input }) => {
      assertBytspotAdmin(ctx.user);
      const { id } = input;
      if (input.endsAt <= new Date()) throw new TRPCError({ code: 'BAD_REQUEST', message: 'That end time has passed.' });
      const problem = await promoPlaceProblem(input.venueId, input.action);
      if (problem) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: problem === 'not-listed' ? 'Pick a listed place guests can visit.'
          : 'This place has no current booking link. Add or recheck it in Places first.' });
      }
      const data = promoFields(input);
      if (id) {
        const { count } = await db.venuePromo.updateMany({ where: { id }, data });
        if (!count) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such promo.' });
        audit(ctx.user, 'admin.promos.save', { promoId: id, created: false });
        return { id };
      }
      const created = await db.venuePromo.create({ data: { ...data, createdByUserId: ctx.user.userId } });
      audit(ctx.user, 'admin.promos.save', { promoId: created.id, created: true });
      return { id: created.id };
    }),

  setLive: limited('admin-promos-live')
    .input(z.object({ promoId, live: z.boolean() }).strict())
    .mutation(async ({ ctx, input }) => {
      assertBytspotAdmin(ctx.user);
      const { count } = await db.venuePromo.updateMany({
        where: { id: input.promoId, state: { in: ['draft', 'live', 'paused'] }, ...notOver(new Date()) }, data: { state: input.live ? 'live' : 'paused' },
      });
      if (!count) throw new TRPCError({ code: 'NOT_FOUND', message: 'This promo has ended.' });
      audit(ctx.user, 'admin.promos.setLive', { promoId: input.promoId, live: input.live });
      return { ok: true as const };
    }),

  /** Approves what a venue sent, or turns it down with a reason the venue sees. */
  review: limited('admin-promos-review')
    .input(z.object({
      promoId, approve: z.boolean(), note: z.string().trim().max(200).optional(),
      /** The version on the admin's screen. One the venue has changed since is refused, so nothing unseen goes live. */
      version: z.iso.datetime().transform((value) => new Date(value)),
    }).strict())
    .mutation(async ({ ctx, input }) => {
      assertBytspotAdmin(ctx.user);
      const { count } = await db.venuePromo.updateMany({
        where: { id: input.promoId, state: 'pending', updatedAt: input.version },
        data: input.approve ? { state: 'live', reviewNote: null } : { state: 'rejected', reviewNote: input.note || null },
      });
      if (!count) throw new TRPCError({ code: 'CONFLICT', message: 'The venue changed or removed this since you opened the list. Look at it again.' });
      audit(ctx.user, 'admin.promos.review', { promoId: input.promoId, approved: input.approve });
      return { ok: true as const };
    }),

  /** Takes an ended promo off the list. Its row stays, so its views and TV plays are kept. */
  remove: limited('admin-promos-remove')
    .input(z.object({ promoId }).strict())
    .mutation(async ({ ctx, input }) => {
      assertBytspotAdmin(ctx.user);
      const { count } = await db.venuePromo.updateMany({
        where: { id: input.promoId, NOT: notOver(new Date()) }, data: { state: 'removed' },
      });
      if (!count) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only a promo that has ended can be removed.' });
      audit(ctx.user, 'admin.promos.remove', { promoId: input.promoId });
      return { ok: true as const };
    }),
});
