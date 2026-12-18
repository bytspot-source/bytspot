import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { normalizeEmail } from '../lib/contactHash';
import { db } from '../lib/db';
import { assertBytspotAdmin, auditAdminAction } from '../services/adminRbac';
import { assignHostBands, hostBandSummaries, releaseHostBands } from '../services/hostBands';
import { BandRangeRefused } from '../vendor/bands';
import { protectedProcedure, rateLimitMiddleware, router } from './trpc';

const rangeInput = z.object({
  email: z.string().trim().min(3).max(320),
  from: z.string().trim().min(1).max(40),
  to: z.string().trim().min(1).max(40),
}).strict();

/** The member a range is for, found by the email on their account. */
async function hostByEmail(raw: string) {
  const email = normalizeEmail(raw);
  const host = email ? await db.user.findFirst({ where: { email, deletedAt: null }, select: { id: true, email: true } }) : null;
  if (!host) throw new TRPCError({ code: 'NOT_FOUND', message: 'No Bytspot member uses that email.' });
  return host;
}

function rangeRefused(err: unknown): never {
  if (err instanceof BandRangeRefused) throw new TRPCError({ code: 'BAD_REQUEST', message: err.reason });
  throw err;
}

/** admin.hostBands: band ranges assigned to hosts for their own parties. */
export const adminHostBandsRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => {
    assertBytspotAdmin(ctx.user);
    return { hosts: await hostBandSummaries() };
  }),

  assign: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-host-bands-assign' }))
    .input(rangeInput)
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const host = await hostByEmail(input.email);
      const result = await assignHostBands(host.id, ctx.user.userId, input.from, input.to).catch(rangeRefused);
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.hostBands.assign',
        detail: { hostUserId: host.id, from: input.from, to: input.to, added: result.added },
      });
      return result;
    }),

  release: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'admin-host-bands-release' }))
    .input(rangeInput)
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const host = await hostByEmail(input.email);
      const result = await releaseHostBands(host.id, input.from, input.to).catch(rangeRefused);
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.hostBands.release',
        detail: { hostUserId: host.id, from: input.from, to: input.to, released: result.released },
      });
      return result;
    }),
});
