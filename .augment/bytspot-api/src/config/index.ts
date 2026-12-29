import { z } from 'zod';

const isDev = (process.env.NODE_ENV || 'development') === 'development';

/**
 * Scheduled jobs share this config but not the server's job. The purge cron
 * needs a database and nothing else, so requiring the API's request-signing
 * and contact-hashing secrets there would spread them to a process that never
 * uses them. Job mode drops those requirements; reading one anyway throws
 * rather than quietly signing with an empty secret.
 */
export const isJobRuntime = process.env.BYTSPOT_RUNTIME === 'job';
const httpsUrl = z.string().url().refine((value) => new URL(value).protocol === 'https:', 'Must use HTTPS');

/**
 * Env var schema — parsed and validated at import time.
 *
 * Categories:
 *   CRITICAL  — server MUST NOT start without these in production
 *   IMPORTANT — features degrade without these (push, email, payments)
 *   OPTIONAL  — nice-to-have integrations
 */
const envSchema = z.object({
  // ── CRITICAL ──────────────────────────────────────────
  PORT:           z.string().default('4000'),
  NODE_ENV:       z.string().default('development'),
  DATABASE_URL:   z.string().min(1, 'DATABASE_URL is required'),
  JWT_SECRET:     isJobRuntime ? z.string().default('') : z.string().min(1, 'JWT_SECRET is required'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  CORS_ORIGINS:   z.string().default('http://localhost:3000'),

  // ── IMPORTANT (degraded features without) ─────────────
  REDIS_URL:              z.string().default(''),
  SENTRY_DSN:             z.string().default(''),
  RESEND_API_KEY:         z.string().default(''),
  STRIPE_SECRET_KEY:      z.string().default(''),
  STRIPE_WEBHOOK_SECRET:  z.string().default(''),
  // The Connect endpoint's signing secret, for account.updated about vendor payout accounts. Optional.
  STRIPE_CONNECT_WEBHOOK_SECRET: z.string().default(''),
  STRIPE_PREMIUM_PRICE_ID:z.string().default(''),
  // Starting rate only. The live rate is the newest PlatformFeeSetting row,
  // which admins change without a deploy.
  DEFAULT_PLATFORM_FEE_BPS: z.coerce.number().int().min(0).max(5_000).default(0),
  // Bytspot's share of an offer paid in the app, taken from the seller's
  // transfer. Same override path: the newest `vendor-booking` fee row wins.
  VENDOR_BOOKING_FEE_BPS: z.coerce.number().int().min(0).max(5_000).default(1_000),
  VENDOR_BOOKING_FEE_MIN_CENTS: z.coerce.number().int().min(0).default(100),
  // Party sales are paid to hosts by Stripe transfer after the party ends.
  // Off until hosts can onboard; while off, paid parties publish as before.
  PARTY_PAYOUTS_ENABLED:  z.enum(['true', 'false']).default('false'),
  PARTY_PAYOUT_DELAY_HOURS: z.coerce.number().int().min(0).max(24 * 30).default(48),
  // New-host limits (services/hostTrust.ts, REA X1). Proposed conservative
  // defaults; raise them per Daniel's risk appetite.
  NEW_HOST_TRUSTED_AFTER_PARTIES: z.coerce.number().int().min(0).max(100).default(3),
  NEW_HOST_MAX_TICKET_CENTS: z.coerce.number().int().min(0).max(10_000_000).default(20_000),
  NEW_HOST_MAX_TICKET_QUANTITY: z.coerce.number().int().min(1).max(10_000).default(200),
  NEW_HOST_PAYOUT_DELAY_HOURS: z.coerce.number().int().min(0).max(24 * 60).default(168),
  // Kill switch for every paid flow (party passes, sessions, vendor tickets,
  // tips, Platinum). Production also refuses paid checkout on a Stripe test
  // key whatever this says (lib/paidCheckout.ts, REA X5).
  PAID_CHECKOUT_ENABLED:  z.enum(['true', 'false']).default('true'),
  // REA X2: refund a payment the webhook could not honour without waiting on the host.
  // REA: Google-billed Places proxies need a signed-in member.
  // REA PS1: private-sale guard rails.
  PRIVATE_SALE_MAX_CENTS: z.coerce.number().int().min(100).max(10_000_000).default(500_000),
  PRIVATE_SALE_NEW_SELLER_MAX_CENTS: z.coerce.number().int().min(100).max(10_000_000).default(200_000),
  PRIVATE_SALE_TRUSTED_AFTER_SALES: z.coerce.number().int().min(0).max(1000).default(3),
  PRIVATE_SALES_REQUIRE_VERIFIED_EMAIL: z.enum(['true', 'false']).default('true'),
  // 0 = face value or less. Raising it is a counsel decision (O.C.G.A. 43-4B-25).
  TICKET_RESALE_MAX_MARKUP_BPS: z.coerce.number().int().min(0).max(100_000).default(0),
  // REA X7: shared secret Cloudflare adds to every request; unset = origin lock off.
  ORIGIN_LOCK_SECRET: z.string().default('').refine((v) => v === '' || v.length >= 32, 'ORIGIN_LOCK_SECRET must be at least 32 characters'),
  PLACES_REQUIRE_AUTH: z.enum(['true', 'false']).default('true'),
  // Off so shipped clients can still load <img src="/places/photo?..."> without
  // a signature. When on, the URL must carry a short-lived HMAC (minted by
  // photoProxyUrl). Turn on after clients only use URLs from the API.
  PLACES_PHOTO_REQUIRE_AUTH: z.enum(['true', 'false']).default('false'),
  AUTO_REFUND_UNHONOURED_PAYMENTS: z.enum(['true', 'false']).default('true'),
  // REA X6/P1. A birth date under this refuses signup. 13 matches the
  // current published terms; counsel may move the floor to 18.
  MIN_SIGNUP_AGE:         z.coerce.number().int().min(13).max(21).default(13),
  // Off until the iOS/web builds that send age + terms consent ship; when on,
  // auth.signup refuses a request without them.
  SIGNUP_REQUIRE_AGE_AND_TERMS: z.enum(['true', 'false']).default('false'),
  // Sign-up bot defences. Off until the iOS build that sends an App Attest
  // attestation is the one members have; when on, an iOS sign-up without a
  // valid attestation is refused. Web sign-ups are capped per network instead.
  SIGNUP_REQUIRE_APP_ATTEST: z.enum(['true', 'false']).default('false'),
  SIGNUP_UNATTESTED_DAILY_PER_NETWORK: z.coerce.number().int().min(0).max(1_000).default(5),
  SIGNUP_ATTESTED_DAILY_PER_NETWORK: z.coerce.number().int().min(0).max(10_000).default(30),
  // Comma-separated TEAMID.bundle ids allowed to attest.
  APP_ATTEST_APP_IDS: z.string().trim().min(1).default('MK4J6M36S8.com.bytspot.app'),
  // Xcode builds attest against Apple's sandbox. Never on in production.
  APP_ATTEST_ALLOW_SANDBOX: z.enum(['true', 'false']).default('false'),
  // REA P1 re-review: 18+/21+ request, checkout, approve, check-in and host
  // age gates. Default off so shipping the API before a client that can call
  // consent.setAge does not lock existing members out of age-gated parties.
  // Turn on together with the client DOB screen (see bytspot-fixes/XCODE-TODO.md).
  AGE_GATE_ENFORCED: z.enum(['true', 'false']).default('false'),
  // The Terms version a member must accept. Bump on every published change.
  TERMS_VERSION:          z.string().trim().min(1).max(40).default('2026-10-10'),
  // Inbox told when a payout or a reversal fails. Empty: Sentry only.
  PAYOUT_ALERT_EMAIL:     z.string().default(''),
  ADMIN_PASSWORD:         z.string().default(''),
  ADMIN_USER_IDS:         z.string().default(''),
  // Admin asks for an emailed code after the password. "off" is only for when
  // email is down and an admin would otherwise be locked out.
  ADMIN_SIGNIN_CODE:      z.enum(['on', 'off']).default('on'),
  ADMIN_BOOTSTRAP_EMAILS: z.string().default(''),
  // Inbox told about every new member report, so reports are acted on within
  // 24 hours without someone watching the admin console.
  SAFETY_ALERT_EMAIL:     z.string().default(''),
  // Inbox told when a business asks to join from a pitch link. Empty: the safety inbox.
  VENDOR_LEAD_EMAIL:      z.string().default(''),
  // REA X4: the proposed, published response time for a report (Apple 1.2
  // "timely responses"). Shown on each admin queue item as respondBy/overdue.
  MODERATION_RESPONSE_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  // 32 hex characters. Every band's, card's and fob's chip keys are derived
  // from it, so it must never change once items are secured.
  BAND_SUN_MASTER_KEY:    z.string().regex(/^([0-9a-fA-F]{32})?$/, 'BAND_SUN_MASTER_KEY must be 32 hex characters').default(''),
  CRON_SECRET:            z.string().default(isDev ? 'dev-cron-secret' : ''),

  // ── OPTIONAL (integrations) ───────────────────────────
  FRONTEND_URL:           z.string().default('https://beta.bytspot.com'),
  // Release A is opt-in until the paired native build is validated in TestFlight.
  CONCIERGE_DISCOVERY_ENABLED: z.enum(['true', 'false']).default('false'),
  // Photo identification also requires discovery; opt-in separately for the pilot.
  CONCIERGE_PHOTO_ENABLED: z.enum(['true', 'false']).default('false'),
  // `pilot` (default) opens Concierge only to CONCIERGE_PILOT_USER_IDS; an empty list opens it to no one.
  CONCIERGE_AUDIENCE: z.enum(['pilot', 'everyone']).default('pilot'),
  // Comma-separated user ids, never emails.
  CONCIERGE_PILOT_USER_IDS: z.string().default(''),
  // BYTT-SI concierge.plan (proposed Plans). Off by default; when on, open to every signed-in user.
  CONCIERGE_PLAN_ENABLED: z.enum(['true', 'false']).default('false'),
  // REA C1-C3. Per-user daily quota and a global daily breaker for every
  // LLM-backed concierge call; consent is enforced once clients ship the sheet.
  CONCIERGE_DAILY_QUOTA: z.coerce.number().int().min(1).max(10_000).default(20),
  CONCIERGE_GLOBAL_DAILY_MAX: z.coerce.number().int().min(0).max(10_000_000).default(2000),
  CONCIERGE_REQUIRE_AI_CONSENT: z.enum(['true', 'false']).default('false'),
  CONCIERGE_CHAT_ENABLED: z.enum(['true', 'false']).default('true'),
  CONCIERGE_PLAN_MODEL:   z.string().trim().min(1).default('gpt-4o-mini'),
  OPENAI_API_KEY:         z.string().default(''),
  TICKETMASTER_API_KEY:   z.string().default(''),
  GOOGLE_PLACES_API_KEY:  z.string().default(''),
  FLIGHTAWARE_API_KEY:    z.string().default(''),
  TRAVELPAYOUTS_TOKEN:    z.string().default(''),
  TRAVELPAYOUTS_MARKER: z.string().default('827993'),
  APNS_KEY_ID:            z.string().default(''),
  APNS_TEAM_ID:           z.string().default(''),
  APNS_KEY_PATH:          z.string().default(''),
  APNS_BUNDLE_ID:         z.string().default('com.bytspot.app'),
  APNS_ENVIRONMENT:       z.enum(['production', 'sandbox']).default('production'),
  APPLE_CLIENT_ID:        z.string().default(''),
  APPLE_PASS_CERT_P12_BASE64: z.string().default(''),
  APPLE_PASS_CERT_PASSWORD: z.string().default(''),
  GOOGLE_SERVER_CLIENT_ID:z.string().default(''),
  PUBLIC_API_URL:         httpsUrl.default('https://bytspot-api.onrender.com'),
  PARTY_SHARE_BASE_URL:   httpsUrl.default('https://bytspot.app'),
  // Printed on hosts' welcome cards, so this address has to keep answering.
  WELCOME_PAGE_BASE_URL:  httpsUrl.default('https://api.bytspot.app'),
  MOBILITY_AGGREGATOR_BASE_URL: z.union([z.literal(''), httpsUrl]).default(''),
  MOBILITY_AGGREGATOR_API_KEY: z.string().default(''),
  MOBILITY_AGGREGATOR_MODE: z.enum(['handoff', 'live']).default('handoff'),
  // Shared salt for the privacy-preserving contact graph. MUST match the iOS
  // build's `BytspotContactHashSalt` (Info.plist) or device contact hashes
  // will never match member identity hashes. The dev default is public in
  // this repo, so production refuses to start with it (checked below).
  CONTACT_HASH_SALT:      z.string().default(isDev ? 'dev-contact-salt-change-me' : ''),
  // Server-only key. The salt above ships inside the app and website, so a
  // salted hash alone can be reversed by trying every phone number. Contact
  // and identity hashes are keyed again with this before they are stored, and
  // vendor sign-in codes are keyed with it. Never sent to a client.
  CONTACT_HASH_PEPPER:    z.string().default(isDev ? 'dev-contact-pepper-change-me' : ''),
  // S3-compatible media bucket (R2, S3, MinIO). Unset keeps stills in Postgres
  // and refuses video. All four of bucket + keys must be set before writes leave
  // the database; endpoint/region have safe defaults for R2.
  MEDIA_S3_ENDPOINT: z.string().default(''),
  // R2 and AWS both name regions in lowercase; R2 refuses 'Auto' outright.
  MEDIA_S3_REGION: z.string().default('auto').transform((value) => value.trim().toLowerCase() || 'auto'),
  MEDIA_S3_BUCKET: z.string().default(''),
  MEDIA_S3_ACCESS_KEY_ID: z.string().default(''),
  MEDIA_S3_SECRET_ACCESS_KEY: z.string().default(''),
});

// In dev mode, allow missing DATABASE_URL and JWT_SECRET with fallbacks
const devOverrides: Partial<Record<string, string>> = isDev
  ? {
      DATABASE_URL: process.env.DATABASE_URL || 'postgresql://localhost:5432/bytspot_dev',
      JWT_SECRET: process.env.JWT_SECRET || 'dev-secret-change-me',
    }
  : {};

const parseResult = envSchema.safeParse({ ...process.env, ...devOverrides });

if (!parseResult.success) {
  const formatted = parseResult.error.issues
    .map((i) => `  ❌ ${i.path.join('.')}: ${i.message}`)
    .join('\n');
  console.error(`\n╔══════════════════════════════════════════════╗`);
  console.error(`║  FATAL: Environment variable validation failed  ║`);
  console.error(`╚══════════════════════════════════════════════╝\n`);
  console.error(formatted);
  console.error(`\nSet these in your .env file or Render dashboard.\n`);
  process.exit(1);
}

const env = parseResult.data;

// The dev salt is public in this repo; running production with it would make
// contact-graph hashes precomputable for common emails. Fail closed instead
// of silently degrading the privacy guarantee.
if (!isDev && !isJobRuntime && env.NODE_ENV !== 'test' && (!env.CONTACT_HASH_SALT || env.CONTACT_HASH_SALT === 'dev-contact-salt-change-me')) {
  console.error('\n❌ FATAL: CONTACT_HASH_SALT must be set to a private value in production (it must match the iOS BytspotContactHashSalt).\n');
  process.exit(1);
}

if (!isDev && !isJobRuntime && env.NODE_ENV !== 'test' && (env.CONTACT_HASH_PEPPER.length < 32 || env.CONTACT_HASH_PEPPER === env.CONTACT_HASH_SALT)) {
  console.error('\n❌ FATAL: CONTACT_HASH_PEPPER must be a private value of at least 32 characters in production, different from CONTACT_HASH_SALT.\n');
  process.exit(1);
}

export const config = {
  port: parseInt(env.PORT, 10),
  nodeEnv: env.NODE_ENV,
  sentryDsn: env.SENTRY_DSN,
  releaseVersion: process.env.RENDER_GIT_COMMIT ?? 'dev',
  isDev,
  databaseUrl: env.DATABASE_URL,
  redisUrl: env.REDIS_URL,
  get jwtSecret(): string {
    if (!env.JWT_SECRET) throw new Error('JWT_SECRET is not configured in this runtime (job mode does not sign tokens).');
    return env.JWT_SECRET;
  },
  jwtExpiresIn: env.JWT_EXPIRES_IN,
  // The address on printed codes is always allowed, whatever the environment lists.
  corsOrigins: env.CORS_ORIGINS.split(',').concat('https://go.bytspot.app').map((s) => s.trim()),
  stripeSecretKey: env.STRIPE_SECRET_KEY,
  stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET,
  stripeConnectWebhookSecret: env.STRIPE_CONNECT_WEBHOOK_SECRET,
  stripePremiumPriceId: env.STRIPE_PREMIUM_PRICE_ID,
  defaultPlatformFeeBps: env.DEFAULT_PLATFORM_FEE_BPS,
  vendorBookingFeeBps: env.VENDOR_BOOKING_FEE_BPS,
  vendorBookingFeeMinCents: env.VENDOR_BOOKING_FEE_MIN_CENTS,
  partyPayoutsEnabled: env.PARTY_PAYOUTS_ENABLED === 'true',
  partyPayoutDelayHours: env.PARTY_PAYOUT_DELAY_HOURS,
  newHostTrustedAfterParties: env.NEW_HOST_TRUSTED_AFTER_PARTIES,
  newHostMaxTicketCents: env.NEW_HOST_MAX_TICKET_CENTS,
  newHostMaxTicketQuantity: env.NEW_HOST_MAX_TICKET_QUANTITY,
  newHostPayoutDelayHours: env.NEW_HOST_PAYOUT_DELAY_HOURS,
  paidCheckoutEnabled: env.PAID_CHECKOUT_ENABLED === 'true',
  privateSaleMaxCents: env.PRIVATE_SALE_MAX_CENTS,
  privateSaleNewSellerMaxCents: env.PRIVATE_SALE_NEW_SELLER_MAX_CENTS,
  privateSaleTrustedAfterSales: env.PRIVATE_SALE_TRUSTED_AFTER_SALES,
  privateSalesRequireVerifiedEmail: env.PRIVATE_SALES_REQUIRE_VERIFIED_EMAIL === 'true',
  ticketResaleMaxMarkupBps: env.TICKET_RESALE_MAX_MARKUP_BPS,
  originLockSecret: env.ORIGIN_LOCK_SECRET,
  placesRequireAuth: env.PLACES_REQUIRE_AUTH === 'true',
  placesPhotoRequireAuth: env.PLACES_PHOTO_REQUIRE_AUTH === 'true',
  autoRefundUnhonouredPayments: env.AUTO_REFUND_UNHONOURED_PAYMENTS === 'true',
  minSignupAge: env.MIN_SIGNUP_AGE,
  signupRequireAgeAndTerms: env.SIGNUP_REQUIRE_AGE_AND_TERMS === 'true',
  signupRequireAppAttest: env.SIGNUP_REQUIRE_APP_ATTEST === 'true',
  signupUnattestedDailyPerNetwork: env.SIGNUP_UNATTESTED_DAILY_PER_NETWORK,
  signupAttestedDailyPerNetwork: env.SIGNUP_ATTESTED_DAILY_PER_NETWORK,
  appAttestAppIds: env.APP_ATTEST_APP_IDS.split(',').map((id) => id.trim()).filter(Boolean),
  appAttestAllowSandbox: env.APP_ATTEST_ALLOW_SANDBOX === 'true',
  ageGateEnforced: env.AGE_GATE_ENFORCED === 'true',
  termsVersion: env.TERMS_VERSION,
  payoutAlertEmail: env.PAYOUT_ALERT_EMAIL,
  frontendUrl: env.FRONTEND_URL,
  conciergeDiscoveryEnabled: env.CONCIERGE_DISCOVERY_ENABLED === 'true',
  conciergePhotoEnabled: env.CONCIERGE_PHOTO_ENABLED === 'true',
  conciergeAudience: env.CONCIERGE_AUDIENCE,
  conciergePilotUserIds: env.CONCIERGE_PILOT_USER_IDS,
  conciergePlanEnabled: env.CONCIERGE_PLAN_ENABLED === 'true',
  conciergeDailyQuota: env.CONCIERGE_DAILY_QUOTA,
  conciergeGlobalDailyMax: env.CONCIERGE_GLOBAL_DAILY_MAX,
  conciergeRequireAiConsent: env.CONCIERGE_REQUIRE_AI_CONSENT === 'true',
  conciergeChatEnabled: env.CONCIERGE_CHAT_ENABLED === 'true',
  conciergePlanModel: env.CONCIERGE_PLAN_MODEL,
  resendApiKey: env.RESEND_API_KEY,
  adminPassword: env.ADMIN_PASSWORD,
  adminUserIds: env.ADMIN_USER_IDS,
  adminSigninCode: env.ADMIN_SIGNIN_CODE === 'on',
  adminBootstrapEmails: env.ADMIN_BOOTSTRAP_EMAILS,
  safetyAlertEmail: env.SAFETY_ALERT_EMAIL,
  vendorLeadEmail: env.VENDOR_LEAD_EMAIL || env.SAFETY_ALERT_EMAIL,
  moderationResponseHours: env.MODERATION_RESPONSE_HOURS,
  openaiApiKey: env.OPENAI_API_KEY,
  cronSecret: env.CRON_SECRET,
  bandSunMasterKey: env.BAND_SUN_MASTER_KEY,
  ticketmasterApiKey: env.TICKETMASTER_API_KEY,
  googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY,
  flightAwareApiKey: env.FLIGHTAWARE_API_KEY,
  travelpayoutsToken: env.TRAVELPAYOUTS_TOKEN.trim(),
  /** Bytspot's public partner ID, carried in every flight link. */
  travelpayoutsMarker: env.TRAVELPAYOUTS_MARKER.trim(),
  apnsKeyId: env.APNS_KEY_ID,
  apnsTeamId: env.APNS_TEAM_ID,
  apnsKeyPath: env.APNS_KEY_PATH,
  apnsBundleId: env.APNS_BUNDLE_ID,
  apnsEnvironment: env.APNS_ENVIRONMENT,
  appleClientId: env.APPLE_CLIENT_ID,
  /** The Pass Type ID certificate and its key, exported from Keychain as a .p12. */
  applePassCertP12Base64: env.APPLE_PASS_CERT_P12_BASE64,
  applePassCertPassword: env.APPLE_PASS_CERT_PASSWORD,
  googleServerClientId: env.GOOGLE_SERVER_CLIENT_ID,
  publicApiUrl: env.PUBLIC_API_URL.replace(/\/$/, ''),
  partyShareBaseUrl: env.PARTY_SHARE_BASE_URL.replace(/\/$/, ''),
  welcomePageBaseUrl: env.WELCOME_PAGE_BASE_URL.replace(/\/$/, ''),
  mobilityAggregatorBaseUrl: env.MOBILITY_AGGREGATOR_BASE_URL.replace(/\/$/, ''),
  mobilityAggregatorApiKey: env.MOBILITY_AGGREGATOR_API_KEY,
  mobilityAggregatorMode: env.MOBILITY_AGGREGATOR_MODE,
  get contactHashSalt(): string {
    if (!env.CONTACT_HASH_SALT) throw new Error('CONTACT_HASH_SALT is not configured in this runtime (job mode does not hash contacts).');
    return env.CONTACT_HASH_SALT;
  },
  get contactHashPepper(): string {
    if (!env.CONTACT_HASH_PEPPER) throw new Error('CONTACT_HASH_PEPPER is not configured in this runtime (job mode does not hash contacts).');
    return env.CONTACT_HASH_PEPPER;
  },
  mediaS3Endpoint: env.MEDIA_S3_ENDPOINT.replace(/\/$/, ''),
  mediaS3Region: env.MEDIA_S3_REGION,
  mediaS3Bucket: env.MEDIA_S3_BUCKET,
  mediaS3AccessKeyId: env.MEDIA_S3_ACCESS_KEY_ID,
  mediaS3SecretAccessKey: env.MEDIA_S3_SECRET_ACCESS_KEY,
} as const;

/**
 * Prints a startup diagnostic table showing which optional services are configured.
 * Called from index.ts after server starts listening.
 */
export function printConfigDiagnostics(): void {
  const check = (val: string, label: string, impact: string) =>
    console.log(`   ${val ? '✅' : '⚠️ '} ${label}${val ? '' : ` — ${impact}`}`);

  console.log('   ── Service Configuration ──');
  check(config.resendApiKey, 'Resend (email)', 'transactional emails will not send');
  check(config.stripeSecretKey, 'Stripe', 'payments in demo mode');
  check(config.openaiApiKey, 'OpenAI', 'concierge AI will not work');
  check(config.redisUrl, 'Redis', 'caching disabled, using in-memory fallback');
  check(config.cronSecret, 'Cron secret', 'cron endpoints unprotected');
  check(config.bandSunMasterKey, 'Band fresh codes', 'secured bands, cards and fobs will be refused at the door');
  check(config.ticketmasterApiKey, 'Ticketmaster', 'events feed will be empty');
  check(config.googlePlacesApiKey, 'Google Places', 'venue photos unavailable');
  check(config.flightAwareApiKey, 'FlightAware', 'flight status and delays unavailable');
  check(config.travelpayoutsToken, 'Travelpayouts', 'Find a flight is unavailable');
  check(config.mobilityAggregatorMode === 'live' && config.mobilityAggregatorBaseUrl && config.mobilityAggregatorApiKey ? 'ok' : '', 'Mobility aggregator', 'premium rides will use Uber/Lyft handoff only');
  check(config.adminPassword, 'Admin password', 'invite gating disabled — all signups allowed');
  check(config.adminUserIds, 'Admin allowlist', 'no one can reach admin surfaces');
  check(config.adminSigninCode ? 'on' : '', 'Admin sign-in code', 'Admin opens with a password alone');
  check(config.safetyAlertEmail, 'Safety alert inbox', 'new reports are not emailed to anyone');
  if (config.adminUserIds.includes('@')) {
    // auth.signup is public and unverified, so an email-keyed allowlist would
    // let anyone register an unclaimed admin address and escalate.
    throw new Error('ADMIN_USER_IDS must contain user ids, not email addresses');
  }
  if (config.conciergePilotUserIds.includes('@')) {
    throw new Error('CONCIERGE_PILOT_USER_IDS must contain user ids, not email addresses');
  }
  if (config.conciergeDiscoveryEnabled && config.conciergeAudience === 'pilot') {
    check(config.conciergePilotUserIds, 'Concierge pilot list', 'Concierge is enabled but open to no one');
  }
  check(config.apnsKeyId && config.apnsTeamId && config.apnsKeyPath && config.apnsBundleId ? 'ok' : '', 'APNs', 'native push will not send');
  check(config.appleClientId, 'Sign in with Apple', 'native Apple sign-in will not work');
  check(config.googleServerClientId, 'Google Sign-In', 'native Google sign-in will not work');
  check(
    config.mediaS3Bucket && config.mediaS3AccessKeyId && config.mediaS3SecretAccessKey ? 'ok' : '',
    'Media object store',
    'vendor stills stay in Postgres; video stays closed',
  );
  console.log('');
}
