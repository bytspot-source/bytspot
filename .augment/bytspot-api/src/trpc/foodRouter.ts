import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { callFoodSeller, FOOD_CALL_SURFACES, guestFoodListings } from '../services/tasteOfHome';
import { publicProcedure, rateLimitMiddleware, router } from './trpc';

/** Taste of home. Public, because a visitor may not have an account. */
export const foodRouter = router({
  list: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'food-list' }))
    .query(async () => ({ listings: await guestFoodListings() })),

  /** The number to dial, for one tap on Call to order. A mutation because every tap is counted. */
  callToOrder: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'food-call' }))
    .input(z.object({ listingId: z.string().min(1).max(64), surface: z.enum(FOOD_CALL_SURFACES) }).strict())
    .mutation(async ({ input }) => {
      const phone = await callFoodSeller(input.listingId, input.surface);
      if (!phone) throw new TRPCError({ code: 'NOT_FOUND', message: 'This seller is not taking orders right now.' });
      return { phone };
    }),
});
