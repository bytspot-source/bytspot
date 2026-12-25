import { z } from 'zod';
import { startScreen, syncScreen, tvPlayInput } from '../services/bytspotTv';
import { publicProcedure, rateLimitMiddleware, router } from './trpc';

/** Bytspot TV. A TV has no account: the secret from `start` is its credential. */
export const tvRouter = router({
  start: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'tv-start' }))
    .mutation(() => startScreen()),

  /** A mutation, so the secret stays out of URLs and logs. */
  sync: publicProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 120, label: 'tv-sync' }))
    .input(z.object({ token: z.string().min(20).max(100), plays: z.array(tvPlayInput).max(100).default([]) }).strict())
    .mutation(({ input }) => syncScreen(input.token, input.plays)),
});
