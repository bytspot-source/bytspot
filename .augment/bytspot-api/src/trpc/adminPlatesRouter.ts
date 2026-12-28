import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { assertBytspotAdmin, auditAdminAction } from '../services/adminRbac';
import { areaTimeZone } from '../services/areaTimeZone';
import { plateInput, plateList, removePlate, savePlate } from '../services/travelerPlates';
import { manualPlaceGeocoder } from './adminPlacesRouter';
import { protectedProcedure, rateLimitMiddleware, router } from './trpc';

const limited = (label: string) => protectedProcedure.use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label }));

async function spotAt(address: string) {
  const found = await manualPlaceGeocoder.geocode(address);
  const busy = new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Could not check the address right now. Try again in a minute.' });
  if (!found.ok) throw busy;
  const match = found.candidates[0];
  if (!match || (match.precision !== 'rooftop' && match.precision !== 'street')) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Google could not find that street address. Check the street, city and ZIP.' });
  }
  const timeZone = (await areaTimeZone(match)) ?? match.timezone;
  if (!timeZone) throw busy;
  return { lat: match.lat, lng: match.lng, timeZone, formatted: match.formatted };
}

/** admin.plates: the codes printed for guests' stays, and how often each is used. */
export const adminPlatesRouter = router({
  list: limited('admin-plates-list').query(async ({ ctx }) => {
    assertBytspotAdmin(ctx.user);
    return { plates: await plateList() };
  }),

  /** Adds a plate, or changes one. The reply names the address found, so a wrong match is seen before printing. */
  save: limited('admin-plates-save')
    .input(plateInput)
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      const { id, label, area, address } = input;
      if (!id && !address) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Enter the street address, so distances are right.' });
      const spot = address ? await spotAt(address) : null;
      const plate = await savePlate({ id, label, area, spot, adminId: ctx.user.userId });
      if (!plate) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such plate.' });
      auditAdminAction({
        actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.plates.save',
        detail: { plateId: plate.id, created: !id, moved: Boolean(id && spot) },
      });
      return { ...plate, address: spot?.formatted ?? null };
    }),

  remove: limited('admin-plates-remove')
    .input(z.object({ plateId: z.string().min(1).max(64) }).strict())
    .mutation(async ({ ctx, input }) => {
      const group = assertBytspotAdmin(ctx.user);
      if (!(await removePlate(input.plateId))) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such plate.' });
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.plates.remove', detail: { plateId: input.plateId } });
      return { ok: true as const };
    }),
});
