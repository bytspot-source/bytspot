import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import * as trpcExpress from '@trpc/server/adapters/express';
import { config, printConfigDiagnostics } from './config';
import { captureError, initErrorTracking, installProcessGuards, isErrorTrackingEnabled } from './lib/observability';
import { db } from './lib/db';
import { logAdminBootstrapIds } from './services/adminRbac';

// tRPC
import { appRouter } from './trpc/router';
import { createContext, globalRateLimitKey } from './trpc/context';
import { TRPC_HTTP_OPTIONS } from './trpc/httpOptions';
import { originLock } from './middleware/originLock';

// REST Routes — only keep endpoints that have no tRPC equivalent or are used externally
import healthRouter from './routes/health';        // external monitoring / Render health checks
import cronRouter from './routes/cron';             // external cron trigger (Bearer token auth)
import betaSignupRouter from './routes/betaSignup'; // bytspot.com funnel (external)
import venuesRouter from './routes/venues';         // SSE stream (venues/crowd/stream) — no tRPC equivalent
import partyMediaRouter from './routes/partyMedia';
import partyLandingRouter from './routes/partyLanding'; // server-rendered share-link page (link previews need real HTML)
import planLandingRouter from './routes/planLanding';   // server-rendered Plan invite page for non-members
import saleLandingRouter from './routes/saleLanding';   // server-rendered Private Sale share page
import hostPayoutLandingRouter from './routes/hostPayoutLanding';   // where Stripe onboarding returns a host
import paymentSetupLandingRouter from './routes/paymentSetupLanding';   // where Stripe returns a member after saving a card
import diagnosticsRouter from './routes/diagnostics'; // iOS MetricKit crash/hang reports
import mapReportsRouter from './routes/mapReports';     // SSE stream (map/reports/stream) of Traffic Intel reports
import { placesPhotoRouter } from './routes/placesPhoto';
import partyStripeWebhookRouter from './routes/partyStripeWebhook';
import vendorAuthRouter from './routes/vendorAuth';
import vendorSetupRouter from './routes/vendorSetup';   // vendor console sign-in (separate origin, cookie-based refresh)
import vendorPartySessionsRouter from './routes/vendorPartySessions';
import vendorPartyInvitesRouter from './routes/vendorPartyInvites';
import vendorDemandRouter from './routes/vendorDemand';
import vendorMediaRouter from './routes/vendorMedia';
import vendorMenuDishesRouter from './routes/vendorMenuDishes';
import menuEvidenceMediaRouter from './routes/menuEvidenceMedia';
import adminVenueMediaRouter from './routes/adminVenueMedia';
import foodPhotosRouter from './routes/foodPhotos';
import promoPhotosRouter from './routes/promoPhotos';
import vendorWindowsRouter from './routes/vendorWindows';
import vendorTeamRouter from './routes/vendorTeam';
import vendorInsightsRouter from './routes/vendorInsights';
import vendorBookingsRouter from './routes/vendorBookings';
import vendorPatchesRouter from './routes/vendorPatches';
import vendorBandsRouter from './routes/vendorBands';
import vendorTicketsRouter from './routes/vendorTickets';
import vendorWelcomePagesRouter from './routes/vendorWelcomePages';
import welcomeLandingRouter from './routes/welcomeLanding';
import vendorActivitiesRouter from './routes/vendorActivities';

import { startCrowdSimulator } from './services/crowdSimulator';
import { backfillUserIdentityHashes, rekeyStoredContactHashes } from './services/userIdentityHashes';
import { captureApnsSigningState } from './services/apns';

// Initialised before the app so instrumentation wraps everything below it.
initErrorTracking();
installProcessGuards();

const app = express();

// Trust Cloudflare → Render LB (2 proxy hops) so express-rate-limit and req.ip see real client IPs
app.set('trust proxy', 2);
// REA X7: refuse direct-to-Render traffic once ORIGIN_LOCK_SECRET is set (docs/RENDER_ORIGIN_LOCK.md).
app.use(originLock());

// ─── Global Middleware ───────────────────────────────
app.use(helmet());
app.use(
  cors({
    origin: config.corsOrigins,
    credentials: true,
  }),
);
// Stripe signatures are calculated over the exact raw request body. This route
// must remain before express.json(), which would otherwise consume that body.
app.use(partyStripeWebhookRouter);
app.use('/vendor/locations', express.json({ limit: '11mb' }));
app.use('/vendor/bookables', express.json({ limit: '11mb' }));
app.use('/vendor/activities', express.json({ limit: '4mb' }));
app.use('/admin/venues', express.json({ limit: '4mb' }));
app.use('/admin/food', express.json({ limit: '4mb' }));
app.use('/admin/promos', express.json({ limit: '4mb' }));
app.use('/trpc/events.media.cover', express.json({ limit: '11mb' }));
app.use(express.json({ limit: '1mb' }));

// Global rate limiting: 300 requests per 15 min per signed-in account, or per IP when signed out
// (tRPC procedures have their own per-endpoint limits for expensive ops)
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    keyGenerator: globalRateLimitKey,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later' },
  }),
);

// ─── tRPC (primary API layer) ─────────────────────────
app.use(
  '/trpc',
  (_req, res, next) => {
    // Account-scoped ledgers, pass credentials and revocable payment links
    // must reach authorization again, never a shared or device cache.
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  },
  trpcExpress.createExpressMiddleware({
    router: appRouter,
    createContext,
    ...TRPC_HTTP_OPTIONS,
  }),
);

// ─── REST Routes (non-duplicated endpoints only) ──────
app.use(healthRouter);
app.use(cronRouter);
app.use(betaSignupRouter);
app.use(venuesRouter); // kept for SSE /venues/crowd/stream
app.use(partyMediaRouter);
app.use(partyLandingRouter);
app.use(planLandingRouter);
app.use(saleLandingRouter);
app.use(welcomeLandingRouter);
app.use(hostPayoutLandingRouter);
app.use(paymentSetupLandingRouter);
app.use(placesPhotoRouter);
app.use(diagnosticsRouter);
app.use(mapReportsRouter);
app.use(vendorAuthRouter);
app.use(vendorSetupRouter);
app.use(vendorDemandRouter);
app.use(vendorPartySessionsRouter);
app.use(vendorPartyInvitesRouter);
app.use(vendorMediaRouter);
app.use(vendorMenuDishesRouter);
app.use(menuEvidenceMediaRouter);
app.use(adminVenueMediaRouter);
app.use(foodPhotosRouter);
app.use(promoPhotosRouter);
app.use(vendorWindowsRouter);
app.use(vendorTeamRouter);
app.use(vendorInsightsRouter);
app.use(vendorBookingsRouter);
app.use(vendorPatchesRouter);
app.use(vendorBandsRouter);
app.use(vendorTicketsRouter);
app.use(vendorWelcomePagesRouter);
app.use(vendorActivitiesRouter);

// ─── 404 catch-all ───────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ─── Error handler ───────────────────────────────────
// Express only reaches this with four parameters, and the response body stays
// generic so an internal failure never describes itself to a caller.
app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // A body over express.json's limit is the caller's to fix, not a server fault.
  if ((err as { type?: string }).type === 'entity.too.large' && !res.headersSent) {
    res.status(413).json({ error: 'Too large', blockers: ['That file is too large. Photos must be under 2 MB, menu PDFs under 8 MB and videos under 80 MB.'] });
    return;
  }
  console.error('[error]', req.method, req.path, err);
  captureError(err, { route: req.path, method: req.method });
  if (res.headersSent) return;
  res.status(500).json({ error: 'Internal server error' });
});

// ─── Start ───────────────────────────────────────────
// Critical env vars (DATABASE_URL, JWT_SECRET) are validated by Zod in config/index.ts
// — the server won't even reach this point if they're missing in production.
app.listen(config.port, () => {
  console.log(`\n🟢 Bytspot API running on port ${config.port}`);
  console.log(`   Environment: ${config.nodeEnv}`);
  console.log(`   Health check: http://localhost:${config.port}/health`);
  console.log(`   Error tracking: ${isErrorTrackingEnabled() ? 'on' : 'off (SENTRY_DSN unset)'}`);
  // Read the signing key once, here, where a missing mount is visible to
  // whoever is watching the deploy rather than to a poll 50 minutes later.
  // Never fatal: a service that cannot announce must still serve.
  console.log(`   Push signing: ${captureApnsSigningState()}`);
  printConfigDiagnostics();
  // Resolution only — prints ids for ADMIN_BOOTSTRAP_EMAILS, grants nothing.
  void logAdminBootstrapIds((emails) =>
    db.user.findMany({ where: { email: { in: emails } }, select: { id: true, email: true } }),
  ).catch(() => {});
  // Typical occupancy: one day-part row per discoverable venue every 15 minutes.
  // Packed alerts run after each pass and skip typical rows.
  startCrowdSimulator();
  // One-shot, best-effort: key rows stored before CONTACT_HASH_PEPPER, then
  // hash identifiers for members created before the identity-hash feature.
  void rekeyStoredContactHashes().then(() => backfillUserIdentityHashes());
});

export default app;
