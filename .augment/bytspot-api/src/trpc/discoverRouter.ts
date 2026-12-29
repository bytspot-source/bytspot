import { z } from 'zod';
import { publicProcedure, rateLimitMiddleware, router } from './trpc';
import { DISCOVER_RAILS, DISCOVER_TAP_KINDS, noteDiscoverTap } from '../services/discoverTaps';

/** The app's Discover screen. */
export const discoverRouter = router({
  /** One tap on a pill or on a card under it, counted for the admin Growth tab. Anonymous: a guest browses before signing in. */
  tap: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'discover-tap' }))
    .input(z.object({ rail: z.enum(DISCOVER_RAILS), kind: z.enum(DISCOVER_TAP_KINDS) }).strict())
    .mutation(async ({ input }) => {
      await noteDiscoverTap(input);
      return { ok: true as const };
    }),
});
