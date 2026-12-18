import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { db } from '../lib/db';
import {
  activateHostBand,
  activateHostBandInput,
  guestForHostBand,
  linkHostBand,
  listHostBands,
  markHostBandLost,
  secureHostBand,
} from '../services/hostBands';
import { BandRefused, secureBandInput } from '../vendor/bands';
import { admitAtDoor, attendeeCredentialInput, hostControlledParty, partyEndedAt } from './partyRouter';
import { protectedProcedure, rateLimitMiddleware, router } from './trpc';

/** A band refusal as the host's screen shows it. */
function refused(err: unknown): never {
  if (err instanceof BandRefused) {
    throw new TRPCError({ code: err.status === 404 ? 'NOT_FOUND' : 'CONFLICT', message: err.blockers.join('. ') });
  }
  throw err;
}

const bandInput = z.string().trim().min(1).max(300);
const partyIdInput = z.string().min(1).max(128);

/**
 * events.bands: a host's own bands and event fobs, set up and used from Party
 * Control. Every band procedure acts only on bands assigned to the caller, and
 * the door procedures only on a published Party the caller hosts.
 */
export const hostBandsRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => ({ bands: await listHostBands(ctx.user.userId) })),

  activate: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'host-bands-activate' }))
    .input(activateHostBandInput)
    .mutation(({ ctx, input }) => activateHostBand(ctx.user.userId, input).catch(refused)),

  /** One round of securing the chip; the phone relays the APDUs. */
  secure: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 120, label: 'host-bands-secure' }))
    .input(secureBandInput)
    .mutation(({ ctx, input }) => secureHostBand(ctx.user.userId, input).catch(refused)),

  lost: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'host-bands-lost' }))
    .input(z.object({ id: z.string().min(1).max(64) }).strict())
    .mutation(async ({ ctx, input }) => ({ band: await markHostBandLost(ctx.user.userId, input.id).catch(refused) })),

  /** Links a tapped band to the guest whose pass was just scanned, until the Party ends. */
  link: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 60, label: 'host-bands-link' }))
    .input(z.object({ partyId: partyIdInput, attendeeCredential: attendeeCredentialInput, band: bandInput }).strict())
    .mutation(async ({ ctx, input }) => {
      const party = await hostControlledParty(input.partyId, ctx.user.userId);
      const guest = await db.partyGuest.findUnique({
        where: { credential: input.attendeeCredential },
        select: { partyId: true, userId: true, accessGranted: true, user: { select: { name: true } } },
      });
      if (!guest || guest.partyId !== party.id || !guest.accessGranted) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'That attendee credential is not recognized for this Party.' });
      }
      const band = await linkHostBand({
        hostUserId: ctx.user.userId, partyId: party.id, partyEndsAt: partyEndedAt(party), guestUserId: guest.userId, band: input.band,
      }).catch(refused);
      return { band, guestName: guest.user.name ?? 'Bytspot member' };
    }),

  /**
   * A tap at the door. A linked guest not yet in is checked in, through the
   * same single check-in as their pass. One already in reads as already in,
   * with when, so the host can let them back in.
   */
  checkIn: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 120, label: 'host-bands-checkin' }))
    .input(z.object({ partyId: partyIdInput, band: bandInput }).strict())
    .mutation(async ({ ctx, input }) => {
      const party = await hostControlledParty(input.partyId, ctx.user.userId);
      const { band, guestUserId } = await guestForHostBand({ hostUserId: ctx.user.userId, partyId: party.id, band: input.band }).catch(refused);
      const guest = await db.partyGuest.findUnique({
        where: { partyId_userId: { partyId: party.id, userId: guestUserId } },
        select: { id: true, status: true, accessGranted: true, checkedInAt: true, user: { select: { name: true } } },
      });
      if (!guest?.accessGranted) throw new TRPCError({ code: 'NOT_FOUND', message: 'That guest no longer has access to this Party.' });
      const guestName = guest.user.name ?? 'Bytspot member';
      const alreadyIn = (checkedInAt: Date | null) => ({ status: 'already-in' as const, guestName, checkedInAt: checkedInAt?.toISOString() ?? null, band });
      if (guest.status === 'checked-in') return alreadyIn(guest.checkedInAt);
      try {
        await admitAtDoor(party, { id: guest.id });
        return { status: 'checked-in' as const, guestName, checkedInAt: null, band };
      } catch (err) {
        // Their pass was scanned a moment before the tap.
        if (err instanceof TRPCError && err.code === 'CONFLICT') {
          const fresh = await db.partyGuest.findUnique({ where: { id: guest.id }, select: { status: true, checkedInAt: true } });
          if (fresh?.status === 'checked-in') return alreadyIn(fresh.checkedInAt);
        }
        throw err;
      }
    }),
});
