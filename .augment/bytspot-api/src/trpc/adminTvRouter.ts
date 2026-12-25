import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { db } from '../lib/db';
import { assertBytspotAdmin, auditAdminAction } from '../services/adminRbac';
import { pairScreen, removeScreen, screenList } from '../services/bytspotTv';
import { protectedProcedure, rateLimitMiddleware, router } from './trpc';

const limited = (label: string) => protectedProcedure.use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label }));

/** admin.tv: the TVs playing Bytspot, and which venue each one belongs to. */
export const adminTvRouter = router({
  list: limited('admin-tv-list').query(async ({ ctx }) => {
    assertBytspotAdmin(ctx.user);
    return { screens: await screenList() };
  }),

  pair: limited('admin-tv-pair')
    .input(z.object({
      code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{6}$/, 'Enter the 6-character code on the TV.'),
      venueId: z.string().min(1).max(64), label: z.string().trim().min(1).max(40),
    }).strict())
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const venue = await db.venue.findFirst({ where: { id: input.venueId, discoverable: true, onlineOnly: false }, select: { id: true } });
      if (!venue) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Pick a listed place guests can visit.' });
      if (!(await pairScreen({ ...input, adminId: ctx.user.userId }))) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'No TV is showing that code. Check the TV; the code changes every 30 minutes.' });
      }
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.tv.pair', detail: { venueId: input.venueId } });
      return { ok: true as const };
    }),

  remove: limited('admin-tv-remove')
    .input(z.object({ screenId: z.string().min(1).max(64) }).strict())
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      if (!(await removeScreen(input.screenId))) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such TV.' });
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.tv.remove', detail: { screenId: input.screenId } });
      return { ok: true as const };
    }),
});
