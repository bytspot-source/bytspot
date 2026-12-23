import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { fareHint, flightPlaces, flightSearchConfigured, MAX_TRAVELERS, tripProblem, tripUrl } from '../services/flightSearch';
import { protectedProcedure, rateLimitMiddleware, router } from './trpc';

const code = z.string().regex(/^[A-Z]{3}$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

function assertOn() {
  if (!flightSearchConfigured()) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Flight search is not available right now.' });
}

export const flightSearchRouter = router({
  places: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'flight-search-places' }))
    .input(z.object({ term: z.string().trim().min(2).max(60) }))
    .query(async ({ input }) => {
      assertOn();
      try {
        return { places: await flightPlaces(input.term) };
      } catch {
        throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: "We couldn't look up airports. Please try again." });
      }
    }),

  /** The link to live fares for a trip, with a recent fare when one is known. */
  trip: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'flight-search-trip' }))
    .input(z.object({ from: code, to: code, departOn: day, returnOn: day.optional(), travelers: z.number().int().min(1).max(MAX_TRAVELERS) }))
    .query(async ({ input }) => {
      assertOn();
      const problem = tripProblem(input, new Date());
      if (problem) throw new TRPCError({ code: 'BAD_REQUEST', message: problem });
      return { url: tripUrl(input), hint: await fareHint(input) };
    }),
});
