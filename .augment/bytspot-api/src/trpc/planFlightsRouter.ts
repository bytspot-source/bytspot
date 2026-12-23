import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import type { PlanFlight } from '@prisma/client';
import { db } from '../lib/db';
import { airport, findFlight, flightAwareConfigured, localDate } from '../services/flightAware';
import {
  arrivalAt, arrivalDelayMins, departureAt, departureConflict, departureDelayMins, landingConflict, leaveBy, nextCheckAt, type Point,
} from '../services/planFlights';
import { flightSearchConfigured } from '../services/flightSearch';
import { protectedProcedure, rateLimitMiddleware, router } from './trpc';

const MAX_FLIGHTS_PER_PERSON = 6;

/** The Plan, if this member may see it. Removal ends access; declining does not. */
async function planForMember(planId: string, userId: string) {
  const plan = await db.plan.findUnique({
    where: { id: planId },
    select: { id: true, deletedAt: true, startsAt: true, endsAt: true, latitude: true, longitude: true, participants: { select: { userId: true, status: true } } },
  });
  const seat = plan?.participants.find((p) => p.userId === userId);
  if (!plan || plan.deletedAt || !seat || seat.status === 'removed') throw new TRPCError({ code: 'NOT_FOUND', message: 'Plan not found.' });
  return plan;
}

async function ownFlight(flightId: string, userId: string): Promise<PlanFlight> {
  const flight = await db.planFlight.findUnique({ where: { id: flightId } });
  if (!flight || flight.userId !== userId) throw new TRPCError({ code: 'NOT_FOUND', message: 'Flight not found.' });
  return flight;
}

function point(lat: number | null, lng: number | null): Point | null {
  return lat !== null && lng !== null ? { lat, lng } : null;
}

type PlanFacts = Awaited<ReturnType<typeof planForMember>>;

/**
 * The owner sees everything, including when to leave and what it does to the
 * Plan. Anyone else on a shared flight sees the flight's public times only.
 */
export function flightView(flight: PlanFlight, plan: Pick<PlanFacts, 'startsAt' | 'endsAt' | 'latitude' | 'longitude'>, viewerId: string, ownerName: string | null) {
  const mine = flight.userId === viewerId;
  const planPoint = point(plan.latitude, plan.longitude);
  const origin = point(flight.originLat, flight.originLng);
  const destination = point(flight.destinationLat, flight.destinationLng);
  const landing = landingConflict(flight, plan, planPoint, destination);
  const leaving = departureConflict(flight, plan, planPoint, origin);
  return {
    id: flight.id,
    mine,
    ownerName: mine ? null : ownerName,
    ident: flight.ident,
    airline: flight.airline,
    origin: { iata: flight.originIata, name: flight.originName, timeZone: flight.originTimeZone },
    destination: { iata: flight.destinationIata, name: flight.destinationName, timeZone: flight.destinationTimeZone },
    departsAt: departureAt(flight).toISOString(),
    arrivesAt: arrivalAt(flight).toISOString(),
    departureDelayMins: departureDelayMins(flight),
    arrivalDelayMins: arrivalDelayMins(flight),
    status: flight.cancelled ? 'Cancelled' : flight.status,
    cancelled: flight.cancelled,
    landed: flight.actualIn !== null,
    gate: mine ? flight.gateOrigin : null,
    terminal: mine ? flight.terminalOrigin : null,
    leaveBy: mine && !flight.actualOut && !flight.cancelled ? leaveBy(flight, planPoint, origin).toISOString() : null,
    sharedWithPlan: flight.sharedWithPlan,
    /** Live from FlightAware when checked; the published schedule until then. */
    checkedAt: flight.checkedAt?.toISOString() ?? null,
    landsAfterPlanStarts: landing ? { reachAt: landing.reachAt.toISOString() } : null,
    leavesBeforePlanEnds: leaving ? { leaveBy: leaving.leaveBy.toISOString() } : null,
  };
}

export const planFlightsRouter = router({
  /** Adds the member's own flight, found by number and local departure date. */
  add: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'plan-flight-add' }))
    .input(z.object({
      planId: z.string().min(1),
      flight: z.string().trim().min(3).max(12),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      share: z.boolean().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      if (!flightAwareConfigured()) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Flight tracking is not available right now.' });
      const plan = await planForMember(input.planId, ctx.user.userId);
      const count = await db.planFlight.count({ where: { planId: plan.id, userId: ctx.user.userId } });
      if (count >= MAX_FLIGHTS_PER_PERSON) throw new TRPCError({ code: 'BAD_REQUEST', message: `A Plan holds up to ${MAX_FLIGHTS_PER_PERSON} of your flights.` });
      const now = new Date();
      const found = await findFlight(input.flight, input.date, now);
      if (!found) {
        throw new TRPCError({ code: 'NOT_FOUND', message: `We couldn't find ${input.flight.toUpperCase()} leaving on ${input.date}. Check the flight number and date on your ticket.` });
      }
      if (found.scheduledIn.getTime() < now.getTime()) throw new TRPCError({ code: 'BAD_REQUEST', message: 'That flight has already landed.' });
      const [from, to] = await Promise.all([airport(found.originIata), airport(found.destinationIata)]);
      const fields = {
        faFlightId: found.faFlightId,
        airline: found.airline,
        originIata: found.originIata,
        originName: found.originName ?? from?.name ?? null,
        originTimeZone: found.originTimeZone ?? from?.timeZone ?? null,
        originLat: from?.lat ?? null,
        originLng: from?.lng ?? null,
        destinationIata: found.destinationIata,
        destinationName: found.destinationName ?? to?.name ?? null,
        destinationTimeZone: found.destinationTimeZone ?? to?.timeZone ?? null,
        destinationLat: to?.lat ?? null,
        destinationLng: to?.lng ?? null,
        international: Boolean(from?.country && to?.country && from.country !== to.country),
        scheduledIn: found.scheduledIn,
        estimatedOut: found.estimatedOut,
        estimatedIn: found.estimatedIn,
        actualOut: found.actualOut,
        actualIn: found.actualIn,
        gateOrigin: found.gateOrigin,
        terminalOrigin: found.terminalOrigin,
        status: found.status,
        cancelled: found.cancelled,
        checkedAt: found.estimatedOut || found.status ? now : null,
      };
      const flight = await db.planFlight.upsert({
        where: { planId_userId_ident_scheduledOut: { planId: plan.id, userId: ctx.user.userId, ident: found.ident, scheduledOut: found.scheduledOut } },
        create: { ...fields, planId: plan.id, userId: ctx.user.userId, ident: found.ident, scheduledOut: found.scheduledOut, sharedWithPlan: input.share ?? false, nextCheckAt: nextCheckAt({ ...fields, scheduledOut: found.scheduledOut }, now) },
        update: { ...fields, nextCheckAt: nextCheckAt({ ...fields, scheduledOut: found.scheduledOut }, now) },
      });
      return flightView(flight, plan, ctx.user.userId, null);
    }),

  /** The member's own flights, and the ones others on the Plan chose to share. */
  list: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'plan-flight-list' }))
    .input(z.object({ planId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const plan = await planForMember(input.planId, ctx.user.userId);
      const present = plan.participants.filter((p) => p.status !== 'removed').map((p) => p.userId);
      const flights = await db.planFlight.findMany({
        where: { planId: plan.id, OR: [{ userId: ctx.user.userId }, { sharedWithPlan: true, userId: { in: present } }] },
        include: { user: { select: { name: true } } },
        orderBy: [{ scheduledOut: 'asc' }, { id: 'asc' }],
      });
      return {
        tracking: flightAwareConfigured(),
        /** Whether the app may offer Find a flight. */
        search: flightSearchConfigured(),
        flights: flights.map((flight) => flightView(flight, plan, ctx.user.userId, flight.user.name?.trim().split(/\s+/)[0] ?? 'Someone')),
        today: localDate(new Date(), null),
      };
    }),

  /** Shows or hides the member's flight from everyone else on the Plan. */
  setSharing: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-flight-share' }))
    .input(z.object({ flightId: z.string().min(1), shared: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const flight = await ownFlight(input.flightId, ctx.user.userId);
      await db.planFlight.update({ where: { id: flight.id }, data: { sharedWithPlan: input.shared } });
      return { id: flight.id, sharedWithPlan: input.shared };
    }),

  remove: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-flight-remove' }))
    .input(z.object({ flightId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const flight = await ownFlight(input.flightId, ctx.user.userId);
      await db.planFlight.delete({ where: { id: flight.id } });
      return { removed: true };
    }),
});
