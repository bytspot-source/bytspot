import { TRPCError } from '@trpc/server';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { db } from '../lib/db';
import { normalizePhone } from '../lib/contactHash';
import { assertBytspotAdmin, auditAdminAction } from '../services/adminRbac';
import { foodListingInput, foodPhotoUrl, foodStatus, needsNewCheck, readItems } from '../services/tasteOfHome';
import { protectedProcedure, rateLimitMiddleware, router } from './trpc';
import type { Context } from './context';

const listingId = z.string().min(1).max(64);
const limited = (label: string) => protectedProcedure.use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label }));

function audit(user: NonNullable<Context['user']>, action: string, detail: Record<string, string | number | boolean>): void {
  auditAdminAction({ actorId: user.userId, actorEmail: user.email, group: assertBytspotAdmin(user), action, detail });
}

const notFound = () => new TRPCError({ code: 'NOT_FOUND', message: 'No such seller.' });

/** admin.food: Taste of home sellers and the cultures guests filter by. */
export const adminFoodRouter = router({
  list: limited('admin-food-list').query(async ({ ctx }) => {
    assertBytspotAdmin(ctx.user);
    const now = new Date();
    const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const [cultures, rows, recent] = await Promise.all([
      db.foodCulture.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true, active: true } }),
      db.foodListing.findMany({
        orderBy: { name: 'asc' },
        include: { culture: true, photo: { select: { id: true } }, _count: { select: { taps: true } } },
      }),
      db.foodCallTap.groupBy({ by: ['listingId'], where: { tappedAt: { gte: since } }, _count: { _all: true } }),
    ]);
    const last30 = new Map(recent.map((row) => [row.listingId, row._count._all]));
    return {
      cultures,
      listings: rows.map((row) => ({
        id: row.id, name: row.name, cultureId: row.cultureId, cultureName: row.culture.name, kind: row.kind,
        items: readItems(row.items), orderDays: row.orderDays, noticeHours: row.noticeHours, area: row.area,
        phone: row.phone, permitNumber: row.permitNumber, status: foodStatus(row, now),
        confirmedAt: row.confirmedAt?.toISOString() ?? null,
        photoUrl: row.photo ? foodPhotoUrl(row.photo.id) : null,
        calls: { total: row._count.taps, last30: last30.get(row.id) ?? 0 },
      })),
    };
  }),

  /** Adds a culture, renames it, or hides it with its sellers. */
  saveCulture: limited('admin-food-culture')
    .input(z.object({ id: listingId.optional(), name: z.string().trim().min(2).max(40), active: z.boolean().default(true) }).strict())
    .mutation(async ({ ctx, input }) => {
      assertBytspotAdmin(ctx.user);
      const { id, ...data } = input;
      try {
        const row = id ? await db.foodCulture.update({ where: { id }, data }) : await db.foodCulture.create({ data });
        audit(ctx.user, 'admin.food.saveCulture', { cultureId: row.id, active: row.active });
        return { id: row.id };
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError) {
          if (err.code === 'P2002') throw new TRPCError({ code: 'CONFLICT', message: 'That culture is already listed.' });
          if (err.code === 'P2025') throw new TRPCError({ code: 'NOT_FOUND', message: 'No such culture.' });
        }
        throw err;
      }
    }),

  /** Adds or edits a seller. A new one stays hidden until it is approved. */
  save: limited('admin-food-save')
    .input(foodListingInput)
    .mutation(async ({ ctx, input }) => {
      assertBytspotAdmin(ctx.user);
      const digits = normalizePhone(input.phone);
      if (!digits || digits.length < 11 || digits.length > 15) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Enter the full phone number, with area code.' });
      }
      const permitNumber = input.kind === 'licensed' ? input.permitNumber || null : null;
      if (input.kind === 'licensed' && !permitNumber) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'A licensed kitchen needs its permit number.' });
      }
      const culture = await db.foodCulture.findUnique({ where: { id: input.cultureId }, select: { id: true } });
      if (!culture) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Pick a culture.' });

      const { id, ...fields } = input;
      const data = { ...fields, phone: `+${digits}`, permitNumber };
      if (!id) {
        const created = await db.foodListing.create({ data });
        audit(ctx.user, 'admin.food.save', { listingId: created.id, created: true });
        return { id: created.id, needsApproval: true };
      }
      const existing = await db.foodListing.findUnique({ where: { id }, select: { kind: true, permitNumber: true, items: true, state: true } });
      if (!existing) throw notFound();
      const recheck = needsNewCheck(existing, data);
      await db.foodListing.update({
        where: { id },
        data: { ...data, ...(recheck ? { state: 'draft', checkedAt: null, checkedByUserId: null } : {}) },
      });
      audit(ctx.user, 'admin.food.save', { listingId: id, created: false, recheck });
      return { id, needsApproval: recheck || existing.state === 'draft' };
    }),

  /** Puts a seller on guest screens. `checked` is the admin's word that the permit, or the food list, was checked. */
  approve: limited('admin-food-approve')
    .input(z.object({ listingId, checked: z.literal(true) }).strict())
    .mutation(async ({ ctx, input }) => {
      assertBytspotAdmin(ctx.user);
      const now = new Date();
      const { count } = await db.foodListing.updateMany({
        where: { id: input.listingId, state: { in: ['draft', 'paused'] } },
        data: { state: 'active', checkedAt: now, checkedByUserId: ctx.user.userId, confirmedAt: now },
      });
      if (!count) throw notFound();
      audit(ctx.user, 'admin.food.approve', { listingId: input.listingId });
      return { ok: true as const };
    }),

  pause: limited('admin-food-pause')
    .input(z.object({ listingId }).strict())
    .mutation(async ({ ctx, input }) => {
      assertBytspotAdmin(ctx.user);
      const { count } = await db.foodListing.updateMany({ where: { id: input.listingId, state: 'active' }, data: { state: 'paused' } });
      if (!count) throw notFound();
      audit(ctx.user, 'admin.food.pause', { listingId: input.listingId });
      return { ok: true as const };
    }),

  /** The seller said the listing is still right, so it stays up another two weeks. */
  confirm: limited('admin-food-confirm')
    .input(z.object({ listingId }).strict())
    .mutation(async ({ ctx, input }) => {
      assertBytspotAdmin(ctx.user);
      const { count } = await db.foodListing.updateMany({ where: { id: input.listingId, state: 'active' }, data: { confirmedAt: new Date() } });
      if (!count) throw notFound();
      audit(ctx.user, 'admin.food.confirm', { listingId: input.listingId });
      return { ok: true as const };
    }),
});
