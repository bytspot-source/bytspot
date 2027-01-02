import { z } from 'zod';
import { announceArrival, takesArrivals } from '../services/takeoutArrivals';
import { protectedProcedure, publicProcedure, rateLimitMiddleware, router } from './trpc';

const place = z.object({
  venueId: z.string().min(1).max(64).optional(),
  placeId: z.string().regex(/^(places\/)?[A-Za-z0-9_-]{1,255}$/).optional(),
});
const named = (input: { venueId?: string; placeId?: string }) => Boolean(input.venueId || input.placeId);

/** Takeout is ordered and paid for with the restaurant; this only says when the guest will arrive. */
export const takeoutRouter = router({
  /** Whether this restaurant can be told. */
  recipient: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'takeout-recipient' }))
    .input(place.strict().refine(named, 'Name a place.'))
    .query(({ input }) => takesArrivals(input)),

  /** The guest's own tap on "I'm heading out". */
  headingOut: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60 * 60_000, max: 6, label: 'takeout-heading-out' }))
    .input(place.extend({
      orderName: z.string().trim().min(1).max(40).regex(/^[^\p{C}]+$/u, 'Use letters and numbers.'),
      driveMinutes: z.number().int().min(1).max(180),
    }).strict().refine(named, 'Name a place.'))
    .mutation(({ ctx, input }) => announceArrival({ ...input, userId: ctx.user.userId })),
});
