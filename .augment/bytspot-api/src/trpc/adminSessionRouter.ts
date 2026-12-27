import { TRPCError } from '@trpc/server';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../config';
import { db } from '../lib/db';
import { mailerIsConfigured, sendAdminSignInCode } from '../lib/email';
import { captureError } from '../lib/observability';
import type { AuthPayload } from '../middleware/auth';
import { ADMIN_SESSION_SECS, adminGroupFor, adminSessionVerified, auditAdminAction, type AdminGroup } from '../services/adminRbac';
import { maskEmail } from '../services/providerLink';
import { AUTH } from '../vendor/contract';
import { createChallenge, ipSubmitCooldownSecs, recordIpSubmit, recordSend, sendCooldownSecs, verifyChallenge } from '../vendor/otp';
import { protectedProcedure, rateLimitMiddleware, router } from './trpc';

/** Membership only: these two calls are how an admin earns the verified session every other admin call needs. */
function adminMember(user: AuthPayload): AdminGroup {
  const group = adminGroupFor(user.userId);
  if (!group) throw new TRPCError({ code: 'FORBIDDEN', message: 'Admin group membership required' });
  return group;
}

/** admin.session: the emailed code asked for after an admin's password. */
export const adminSessionRouter = router({
  sendCode: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 5, label: 'admin-session-send' }))
    .mutation(async ({ ctx }) => {
      const group = adminMember(ctx.user);
      if (adminSessionVerified(ctx.user)) return { required: false as const };
      if (!mailerIsConfigured()) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Admin codes are temporarily unavailable' });
      const user = await db.user.findUnique({ where: { id: ctx.user.userId }, select: { email: true } });
      if (!user) throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      const cooldown = await sendCooldownSecs(user.email, 'admin');
      if (cooldown > 0) {
        throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: `Wait ${cooldown} seconds before asking for another code` });
      }
      const challenge = await createChallenge(user.email, ctx.user.userId, 'admin');
      try {
        await sendAdminSignInCode(user.email, challenge.code, Math.round(AUTH.code.ttlSecs / 60));
      } catch (error) {
        captureError(error, { flow: 'admin-session-send' });
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: "The code couldn't be sent. Try again." });
      }
      await recordSend(user.email, 'admin');
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: user.email, group, action: 'admin.session.sendCode' });
      return { required: true as const, challengeId: challenge.id, sentTo: maskEmail(user.email) };
    }),

  verify: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'admin-session-verify' }))
    .input(z.object({
      challengeId: z.string().min(1).max(100),
      code: z.string().regex(/^\d+$/, 'Enter the code from the email').length(AUTH.code.length, 'Enter the code from the email'),
    }).strict())
    .mutation(async ({ ctx, input }) => {
      const group = adminMember(ctx.user);
      if (await ipSubmitCooldownSecs(ctx.clientRateLimitKey, 'admin') > 0) {
        throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'Too many attempts. Try again later.' });
      }
      await recordIpSubmit(ctx.clientRateLimitKey, 'admin');
      const verdict = await verifyChallenge(input.challengeId, input.code, 'admin');
      if (!verdict.ok || verdict.userId !== ctx.user.userId) {
        const mismatch = !verdict.ok && verdict.reason === 'mismatch';
        auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.session.refused' });
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: mismatch ? "That code isn't right. Check the email and try again." : 'This code has expired. Send a new one.',
        });
      }
      const claims: AuthPayload = { userId: ctx.user.userId, email: ctx.user.email, adminVerified: true };
      const token = jwt.sign(claims, config.jwtSecret, { expiresIn: ADMIN_SESSION_SECS });
      auditAdminAction({ actorId: ctx.user.userId, actorEmail: ctx.user.email, group, action: 'admin.session.verified' });
      return { token };
    }),
});
