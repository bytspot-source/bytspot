import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { VendorLocation, VendorSeller } from '@prisma/client';
import { db } from '../lib/db';
import { normalizeEmail } from '../lib/contactHash';
import { captureError } from '../lib/observability';
import { sendBusinessChangeEmail, sendVendorVerifiedEmail } from '../lib/email';
import { requireSetupAccess, requireVendorSeat } from '../middleware/vendorAuth';
import { config } from '../config';
import {
  LOCATION_DEFAULTS,
  businessKind,
  isBookableType,
  locationCanPublish,
  locationKind,
  locationOperation,
  type LocationKindId,
  type LocationOperationId,
  type LocationState,
} from '../vendor/contract';
import { candidateBlockers, geocode, geocodeIsConfigured, knownTimezone, timezoneAt } from '../vendor/geocode';
import { onboardingLink, payoutIsConfigured, refreshPayout, storedPayout } from '../vendor/payout';
import { coverUrlFor } from '../vendor/media';
import { BUSINESS_PAYOUT_REFRESH_PATH, BUSINESS_PAYOUT_RETURN_PATH } from '../services/hostPayouts';
import { VendorDecisionRefused } from '../vendor/adminDecisions';
import { askName, askPlace, isReviewed, pendingChanges, placeIdentityChanged, withdrawChange, type PendingChangeDto } from '../vendor/changes';
import { advanceSeller, markVerified } from '../vendor/sellerState';

const router = Router();

/**
 * Setting up a business. Every write answers with the whole profile rather than
 * the row it touched, because the console's next render depends on derived
 * state — which requirements are met, whether the business may now go live —
 * and a partial response would leave it guessing.
 */

interface ProfileBody {
  legalName?: string;
  contactEmail?: string;
  businessKind?: string;
  extraBookableTypes: string[];
  state: string;
  verifiedAt?: string;
  locations: unknown[];
  payout?: unknown;
  /** Asked for after approval and waiting on Bytspot; guests still see the values above. */
  pendingChanges: PendingChangeDto[];
}

function locationDto(location: VendorLocation, coverUrl?: string) {
  return {
    id: location.id,
    label: location.label,
    kind: location.kind,
    state: location.state,
    address: location.address ?? undefined,
    lat: location.lat,
    lng: location.lng,
    radiusMiles: location.radiusMiles ?? undefined,
    timezone: location.timezone ?? undefined,
    phone: location.phone ?? undefined,
    website: location.website ?? undefined,
    coverUrl,
  };
}

async function profileFor(seller: VendorSeller): Promise<ProfileBody> {
  const locations = await db.vendorLocation.findMany({
    // Closed places are not shown. They are kept for the bookings that
    // reference them, not for the vendor to look at.
    where: { sellerId: seller.id, state: { not: 'CLOSED' } },
    orderBy: { createdAt: 'asc' },
    include: { media: { where: { kind: 'cover' }, select: { id: true, kind: true } } },
  });
  return {
    legalName: seller.legalName ?? undefined,
    contactEmail: seller.contactEmail ?? undefined,
    businessKind: seller.businessKind ?? undefined,
    extraBookableTypes: seller.extraBookableTypes,
    state: seller.state,
    verifiedAt: seller.verifiedAt?.toISOString(),
    locations: locations.map((location) => locationDto(location, coverUrlFor(location.media))),
    payout: storedPayout(seller),
    pendingChanges: await pendingChanges(seller.id),
  };
}

/** Tells the team once that a live business wants a change checked. Never throws. */
function tellTeamOfChange(seller: VendorSeller): void {
  if (config.vendorLeadEmail) void sendBusinessChangeEmail(config.vendorLeadEmail, seller.legalName ?? 'A business');
}

/** The console's own origin, so a link lands in the console rather than on the API's host. */
export function consoleOrigin(req: Request): string {
  return config.corsOrigins.find((entry) => req.headers.origin === entry) ?? config.corsOrigins[0];
}

/** Re-reads the business, moves its lifecycle if it now qualifies, and answers. */
async function respondWithProfile(req: Request, res: Response, sellerId: string): Promise<void> {
  let seller = await db.vendorSeller.findUnique({
    where: { id: sellerId },
    include: { locations: true },
  });
  if (!seller) {
    res.status(404).json({ error: 'No such business' });
    return;
  }
  // A payout still waiting on Stripe is asked again, so a finished Stripe form
  // takes the business live the next time any console screen loads.
  if (seller.payoutReference && seller.payoutStatus !== 'active') {
    const before = seller.payoutStatus;
    const refreshed = await refreshPayout(seller);
    if (refreshed && refreshed.status !== before) {
      seller = { ...seller, payoutStatus: refreshed.status, payoutLast4: refreshed.last4 ?? null, payoutDetail: refreshed.detail ?? null };
    }
  }
  // Advanced on write rather than by a job: the vendor is looking at the screen
  // that told them what was missing, and it has to stop saying so.
  const moved = await advanceSeller(seller, seller.locations);
  const verified = await markVerified(moved);
  if (verified.first && moved.contactEmail) {
    void sendVendorVerifiedEmail(moved.contactEmail, {
      legalName: moved.legalName ?? 'Your business',
      consoleUrl: consoleOrigin(req),
    });
  }
  res.status(200).json(await profileFor(verified.seller));
}

router.get('/vendor/profile', requireVendorSeat, async (req, res) => {
  try {
    await respondWithProfile(req, res, req.vendor!.seller.id);
  } catch (err) {
    captureError(err, { route: 'vendor/profile:get' });
    res.status(500).json({ error: 'Internal error' });
  }
});

const profileWrite = z
  .object({
    legalName: z.string().trim().min(1).max(200).optional(),
    contactEmail: z.string().trim().max(320).optional(),
    businessKind: z.string().trim().max(40).optional(),
    extraBookableTypes: z.array(z.string().trim().max(40)).max(20).optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'Nothing to save',
  });

/** Only kinds and types the console contract lists; an unknown one would narrow Bookables to nothing. */
export function businessBlockers(body: { businessKind?: string; extraBookableTypes?: string[] }): string[] {
  const blockers: string[] = [];
  if (body.businessKind !== undefined && !businessKind(body.businessKind)) blockers.push('Pick one of the kinds listed');
  if (body.extraBookableTypes?.some((id) => !isBookableType(id))) blockers.push('That category does not exist');
  return blockers;
}

router.post('/vendor/profile', requireVendorSeat, requireSetupAccess, async (req, res) => {
  const parsed = profileWrite.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid profile', blockers: ['Enter a value first'] });
    return;
  }

  try {
    const refused = businessBlockers(parsed.data);
    if (refused.length) {
      res.status(400).json({ error: 'Invalid profile', blockers: refused });
      return;
    }

    const data: { legalName?: string; contactEmail?: string; businessKind?: string; extraBookableTypes?: string[] } = {};
    if (parsed.data.legalName !== undefined) data.legalName = parsed.data.legalName;
    if (parsed.data.businessKind !== undefined) data.businessKind = parsed.data.businessKind;
    if (parsed.data.extraBookableTypes !== undefined) data.extraBookableTypes = [...new Set(parsed.data.extraBookableTypes)];
    if (parsed.data.contactEmail !== undefined) {
      const email = normalizeEmail(parsed.data.contactEmail);
      if (!email) {
        res.status(400).json({ error: 'Invalid email', blockers: ['That is not an email address'] });
        return;
      }
      data.contactEmail = email;
    }

    const seller = req.vendor!.seller;
    // An approved name is what Bytspot checked, so a new one waits for an admin.
    if (data.legalName !== undefined && isReviewed(seller)) {
      if (data.legalName !== seller.legalName && await askName(seller.id, data.legalName)) tellTeamOfChange(seller);
      delete data.legalName;
    }
    if (Object.keys(data).length) await db.vendorSeller.update({ where: { id: seller.id }, data });
    await respondWithProfile(req, res, req.vendor!.seller.id);
  } catch (err) {
    captureError(err, { route: 'vendor/profile:post' });
    res.status(500).json({ error: 'Internal error' });
  }
});

const locationWrite = z.object({
  id: z.string().trim().max(64).optional(),
  label: z.string().trim().min(1).max(120),
  kind: z.enum(['fixed', 'zone', 'mobile', 'visiting']),
  address: z.string().trim().max(400).optional(),
  lat: z.coerce.number(),
  lng: z.coerce.number(),
  radiusMiles: z.coerce.number().optional(),
  timezone: z.string().trim().max(64).optional(),
  phone: z.string().trim().max(40).optional(),
  website: z.string().trim().max(200).optional(),
  state: z.string().trim().max(16).optional(),
});

/** "+" and digits, or undefined when it cannot be a dialable number. */
function normalizePhone(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const digits = raw.replace(/[^\d+]/g, '');
  const plus = digits.startsWith('+');
  const bare = digits.replace(/\+/g, '');
  if (bare.length < 7 || bare.length > 15) return undefined;
  return plus ? `+${bare}` : bare;
}

/** An absolute http(s) URL with a real host, or undefined. A bare domain gets https. */
function normalizeWebsite(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const value = /^[a-z][a-z0-9+.-]*:/i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (!url.hostname.includes('.') || url.username || url.password) return undefined;
    const href = url.toString();
    return href.length <= 200 ? href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Everything wrong with a place, as the vendor would read it.
 *
 * The console checks the same things before it lets the button light up. This
 * checks them again because a client-side rule is a courtesy: the request can
 * be made without the client.
 */
function locationBlockers(input: z.infer<typeof locationWrite>): string[] {
  const kind = locationKind(input.kind as LocationKindId);
  if (!kind) return ['That is not a kind of place'];

  const blockers: string[] = [];
  if (kind.requiresAddress && !input.address?.trim()) {
    blockers.push('This kind of place needs an address');
  }
  if (!Number.isFinite(input.lat) || !Number.isFinite(input.lng)) {
    blockers.push('Pick an address so we can place the pin');
  } else if (Math.abs(input.lat) > 90 || Math.abs(input.lng) > 180) {
    blockers.push('That pin is not a real coordinate');
  } else if (input.lat === 0 && input.lng === 0) {
    // A failed geocode that nobody checked looks exactly like this.
    blockers.push('Pick an address so we can place the pin');
  }

  if (input.phone?.trim() && !normalizePhone(input.phone)) {
    blockers.push('That phone number does not look right');
  }
  if (input.website?.trim() && !normalizeWebsite(input.website)) {
    blockers.push('That website does not look right');
  }

  if (kind.requiresRadius) {
    const radius = input.radiusMiles ?? LOCATION_DEFAULTS.radiusMiles;
    if (!Number.isFinite(radius) || radius <= 0) {
      blockers.push('Say how far you travel');
    } else if (radius > LOCATION_DEFAULTS.maxRadiusMiles) {
      blockers.push(`We cap travel at ${LOCATION_DEFAULTS.maxRadiusMiles} miles`);
    }
  }
  return blockers;
}

router.post('/vendor/locations', requireVendorSeat, requireSetupAccess, async (req, res) => {
  const parsed = locationWrite.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid place', blockers: ['Fill in the name and address'] });
    return;
  }

  const blockers = locationBlockers(parsed.data);
  if (blockers.length > 0) {
    res.status(422).json({ error: 'Invalid place', blockers });
    return;
  }

  try {
    const sellerId = req.vendor!.seller.id;
    const kind = locationKind(parsed.data.kind as LocationKindId)!;
    const fields = {
      label: parsed.data.label,
      kind: parsed.data.kind,
      address: kind.requiresAddress ? (parsed.data.address ?? null) : null,
      lat: parsed.data.lat,
      lng: parsed.data.lng,
      radiusMiles: kind.requiresRadius ? (parsed.data.radiusMiles ?? LOCATION_DEFAULTS.radiusMiles) : null,
      // The pin decides the zone when the console did not send a real one: a
      // place without a zone yields no slots and cannot be published.
      timezone: knownTimezone(parsed.data.timezone) ?? (await timezoneAt(parsed.data.lat, parsed.data.lng)) ?? null,
      phone: normalizePhone(parsed.data.phone) ?? null,
      website: normalizeWebsite(parsed.data.website) ?? null,
    };

    const seller = req.vendor!.seller;
    if (isReviewed(seller)) {
      const place = parsed.data.id
        ? await db.vendorLocation.findFirst({ where: { id: parsed.data.id, sellerId, state: { not: 'CLOSED' } } }) : null;
      const moved = !place || placeIdentityChanged(place, fields);
      if (place) {
        // What an admin never checked changes at once.
        const now = { phone: fields.phone, website: fields.website, ...(moved ? {} : { radiusMiles: fields.radiusMiles, timezone: fields.timezone }) };
        await db.vendorLocation.updateMany({ where: { id: place.id, sellerId }, data: now });
      }
      // A phone-only save leaves an address already waiting where it is.
      const asked = moved && await askPlace(sellerId, place?.id, fields, place ? undefined : parsed.data.state === 'ACTIVE' ? 'ACTIVE' : 'DRAFT');
      if (asked) tellTeamOfChange(seller);
      await respondWithProfile(req, res, sellerId);
      return;
    }

    // Scoped by seller as well as id, so an id belonging to another business
    // updates nothing rather than updating theirs.
    const updated = parsed.data.id
      ? await db.vendorLocation.updateMany({ where: { id: parsed.data.id, sellerId }, data: fields })
      : { count: 0 };
    if (updated.count === 0) {
      // Places are closed, never deleted, so an id we do not hold is the
      // console's placeholder for a new place, never a stale edit. The id is
      // ours to assign; a new place may start live since DRAFT → ACTIVE is legal.
      const state = parsed.data.state === 'ACTIVE' ? 'ACTIVE' : 'DRAFT';
      await db.vendorLocation.create({ data: { ...fields, sellerId, state } });
    }

    await respondWithProfile(req, res, sellerId);
  } catch (err) {
    if (err instanceof VendorDecisionRefused) {
      res.status(409).json({ error: 'Not saved', blockers: [err.message] });
      return;
    }
    captureError(err, { route: 'vendor/locations' });
    res.status(500).json({ error: 'Internal error' });
  }
});

/** Takes back a change Bytspot has not decided yet. */
router.post('/vendor/changes/:id/withdraw', requireVendorSeat, requireSetupAccess, async (req, res) => {
  try {
    const sellerId = req.vendor!.seller.id;
    if (!(await withdrawChange(sellerId, String(req.params.id)))) {
      res.status(409).json({ error: 'Already decided', blockers: ['Bytspot already answered this one. Refresh to see it'] });
      return;
    }
    await respondWithProfile(req, res, sellerId);
  } catch (err) {
    captureError(err, { route: 'vendor/changes/withdraw' });
    res.status(500).json({ error: 'Internal error' });
  }
});

const stateWrite = z.object({
  operation: z.enum(['ACTIVATE_LOCATION', 'PAUSE_LOCATION', 'CLOSE_LOCATION']),
});

/**
 * Moves one place through its lifecycle.
 *
 * Takes the operation the vendor pressed, not the state to land in, so the
 * transition table in the catalog is the only thing that decides what is legal.
 */
router.post('/vendor/locations/:id/state', requireVendorSeat, requireSetupAccess, async (req, res) => {
  const parsed = stateWrite.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Unknown operation' });
    return;
  }

  try {
    const sellerId = req.vendor!.seller.id;
    const location = await db.vendorLocation.findFirst({ where: { id: String(req.params.id), sellerId } });
    if (!location) {
      res.status(404).json({ error: 'No such place' });
      return;
    }

    const operation = locationOperation(parsed.data.operation as LocationOperationId)!;
    if (!operation.from.includes(location.state as LocationState)) {
      res.status(409).json({
        error: 'Not allowed from here',
        blockers: [`A ${location.state.toLowerCase()} place cannot do that`],
      });
      return;
    }

    // Going live is the one transition with a precondition beyond the table:
    // the place itself has to be publishable.
    if (operation.to === 'ACTIVE') {
      const blockers = locationBlockers({
        label: location.label,
        kind: location.kind as LocationKindId,
        address: location.address ?? undefined,
        lat: location.lat,
        lng: location.lng,
        radiusMiles: location.radiusMiles ?? undefined,
      });
      if (blockers.length > 0) {
        res.status(422).json({ error: 'Not ready', blockers });
        return;
      }
    }

    await db.vendorLocation.update({ where: { id: location.id }, data: { state: operation.to } });
    await respondWithProfile(req, res, sellerId);
  } catch (err) {
    captureError(err, { route: 'vendor/locations/state' });
    res.status(500).json({ error: 'Internal error' });
  }
});

const geocodeWrite = z.object({
  query: z.string().trim().min(3).max(400),
  kind: z.enum(['fixed', 'zone', 'mobile', 'visiting']),
});

/**
 * POST, not GET with a query string: an address a vendor is still typing would
 * otherwise land in access logs, browser history and Referer headers.
 */
router.post('/vendor/geocode', requireVendorSeat, async (req, res) => {
  const parsed = geocodeWrite.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid lookup', blockers: ['Type more of the address'] });
    return;
  }

  if (!geocodeIsConfigured()) {
    // Loud rather than an empty list, which would read to the vendor as "your
    // address does not exist".
    res.status(503).json({ error: 'Address lookup is unavailable', blockers: ['Address lookup is down'] });
    return;
  }

  try {
    const outcome = await geocode(parsed.data.query);
    if (!outcome.ok) {
      res.status(502).json({ error: 'Address lookup failed', blockers: ['Address lookup is down'] });
      return;
    }

    // Unusable candidates are returned, not filtered, each carrying why. A
    // vendor who typed a real address and got a town centroid needs to be told
    // that is what happened, not shown an empty list.
    const kind = parsed.data.kind as LocationKindId;
    res.status(200).json({
      candidates: outcome.candidates.map((candidate) => ({
        ...candidate,
        blockers: candidateBlockers(kind, candidate),
      })),
    });
  } catch (err) {
    captureError(err, { route: 'vendor/geocode' });
    res.status(500).json({ error: 'Internal error' });
  }
});

router.post('/vendor/payout/onboarding', requireVendorSeat, requireSetupAccess, async (req, res) => {
  if (!payoutIsConfigured()) {
    res.status(503).json({ error: 'Payouts are unavailable', blockers: ['Payout setup is down'] });
    return;
  }

  try {
    const handoff = await onboardingLink(req.vendor!.seller, req.body?.returnTo === 'app'
      ? { refresh: `${config.publicApiUrl}${BUSINESS_PAYOUT_REFRESH_PATH}`, return: `${config.publicApiUrl}${BUSINESS_PAYOUT_RETURN_PATH}` }
      : consoleOrigin(req));
    if (!handoff) {
      res.status(502).json({ error: 'Payout setup failed', blockers: ['Payout setup is down'] });
      return;
    }
    res.status(200).json(handoff);
  } catch (err) {
    captureError(err, { route: 'vendor/payout/onboarding' });
    res.status(502).json({ error: 'Payout setup failed', blockers: ['Payout setup is down'] });
  }
});

/**
 * Reads back what the processor decided.
 *
 * Pulled live because onboarding finishes on the processor's domain: the vendor
 * lands back here and the stored status is a step behind until the webhook
 * arrives.
 */
router.get('/vendor/payout', requireVendorSeat, async (req, res) => {
  try {
    const payout = await refreshPayout(req.vendor!.seller);
    if (payout?.status === 'active') await advanceSellerById(req.vendor!.seller.id);
    res.status(200).json({ payout });
  } catch (err) {
    captureError(err, { route: 'vendor/payout' });
    res.status(500).json({ error: 'Internal error' });
  }
});

export default router;
/** Re-reads a business and moves its lifecycle if it now qualifies. Used where nobody is waiting on a profile. */
export async function advanceSellerById(sellerId: string): Promise<void> {
  const seller = await db.vendorSeller.findUnique({ where: { id: sellerId }, include: { locations: true } });
  if (!seller) return;
  const moved = await advanceSeller(seller, seller.locations);
  const verified = await markVerified(moved);
  if (verified.first && moved.contactEmail) {
    void sendVendorVerifiedEmail(moved.contactEmail, { legalName: moved.legalName ?? 'Your business', consoleUrl: config.corsOrigins[0] });
  }
}

export { locationBlockers, locationCanPublish, normalizePhone, normalizeWebsite };
