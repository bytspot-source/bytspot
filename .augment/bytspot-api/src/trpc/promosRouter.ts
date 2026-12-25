import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { notePromoEvents, PROMO_EVENTS, PROMO_SURFACES, promoById, tonightPromos } from '../services/venuePromos';
import { publicProcedure, rateLimitMiddleware, router } from './trpc';

/** Bar and restaurant promos. Public, because guests browse before signing in. */
export const promosRouter = router({
  tonight: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'promos-tonight' }))
    .query(async () => ({ promos: await tonightPromos() })),

  get: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'promos-get' }))
    .input(z.object({ id: z.string().min(1).max(64) }).strict())
    .query(async ({ input }) => {
      const promo = await promoById(input.id);
      if (!promo) throw new TRPCError({ code: 'NOT_FOUND', message: 'This promo has ended.' });
      return promo;
    }),

  /** Counts what was seen, opened or tapped, with nothing about the guest. */
  note: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'promos-note' }))
    .input(z.object({
      events: z.array(z.object({
        promoId: z.string().min(1).max(64), event: z.enum(PROMO_EVENTS), surface: z.enum(PROMO_SURFACES),
      }).strict()).min(1).max(20),
    }).strict())
    .mutation(async ({ input }) => ({ counted: await notePromoEvents(input.events) })),
});
