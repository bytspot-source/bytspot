import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { notePlate, openPlate, plateCode } from '../services/travelerPlates';
import { publicProcedure, rateLimitMiddleware, router } from './trpc';

const code = z.string().max(40).transform(plateCode);

/** The page a printed code at a guest's stay opens. Public: a traveler has no account. */
export const platesRouter = router({
  open: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'plates-open' }))
    .input(z.object({ code }).strict())
    .query(async ({ input }) => {
      const page = input.code && await openPlate(input.code);
      if (!page) throw new TRPCError({ code: 'NOT_FOUND', message: 'This code is not in use.' });
      return page;
    }),

  /** Counts a visit, or a tap on directions, tickets or a booking link. */
  note: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'plates-note' }))
    .input(z.object({ code, event: z.enum(['scan', 'tap']) }).strict())
    .mutation(async ({ input }) => ({ counted: Boolean(input.code && await notePlate(input.code, input.event)) })),
});
