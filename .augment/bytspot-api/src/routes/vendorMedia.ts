import type { Request } from 'express';
import { Router, type Response } from 'express';
import { z } from 'zod';
import type { VendorAvailabilityWindow, VendorLocation, VendorMedia } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { db } from '../lib/db';
import type { AuthPayload } from '../middleware/auth';
import { verifiedAdminGroup } from '../services/adminRbac';
import { menuRevisionMatches, menuSourceMime } from '../services/menuEvidence';
import { captureError } from '../lib/observability';
import { requireVendorSeat, type VendorContext } from '../middleware/vendorAuth';
import { verifyVendorAccessToken } from '../vendor/accessToken';
import type { SeatRole, SellerState } from '../vendor/contract';
import {
  MEDIA_MAX_VIDEO_BYTES,
  MEDIA_REFUSALS,
  mediaDto,
  mediaHttpStatus,
  parseVendorMediaDataUri,
  planUpload,
  planVideoUpload,
  seatCanSeeBookable,
  seatCanSeeLocation,
  vendorCanEditMedia,
  guestCanSeeMedia,
  type MediaKind,
  type MediaParent,
} from '../vendor/media';
import {
  bytesFromRow,
  deleteVendorObject,
  headVendorObject,
  nextMediaId,
  objectStoreConfigured,
  presignVendorGet,
  presignVendorPut,
  readVendorObject,
  vendorObjectKey,
  writeVendorObject,
} from '../vendor/mediaStore';

const router = Router();

const uploadBody = z.object({
  kind: z.string().trim().min(1).max(16),
  position: z.number().int().min(0).max(32).optional(),
  // An 8 MB menu PDF is about 10.7 million base64 characters.
  dataUri: z.string().min(32).max(11_000_000),
});

const videoIntentBody = z.object({
  mimeType: z.string().trim().min(1).max(64),
  byteSize: z.number().int().positive(),
});

function notFound(res: Response) {
  return res.status(404).json({ error: 'Not found' });
}

function refuse(res: Response, reason: keyof typeof MEDIA_REFUSALS) {
  res.status(mediaHttpStatus(reason)).json({ error: 'Could not save', blockers: [MEDIA_REFUSALS[reason]] });
}

function canSeeParent(vendor: VendorContext, parent: MediaParent, id: string): boolean {
  const role = vendor.seat.role as SeatRole;
  if (parent === 'location') return seatCanSeeLocation(role, vendor.seat.locationIds, id);
  return seatCanSeeBookable(role, vendor.seat.bookableIds, id);
}

function canWrite(vendor: VendorContext): boolean {
  return vendorCanEditMedia(vendor.seat.role as SeatRole, vendor.seller.state as SellerState);
}

async function loadLocation(sellerId: string, id: string): Promise<VendorLocation | null> {
  return db.vendorLocation.findFirst({ where: { id, sellerId, state: { not: 'CLOSED' } } });
}

async function loadWindow(
  sellerId: string,
  id: string,
): Promise<(VendorAvailabilityWindow & { location: VendorLocation }) | null> {
  return db.vendorAvailabilityWindow.findFirst({
    where: { id, sellerId },
    include: { location: true },
  });
}

function listWhere(parent: MediaParent, id: string) {
  return parent === 'location' ? { locationId: id } : { bookableId: id };
}

/** Video needs the object store and the business's premium video hosting. */
function videoAvailableFor(vendor: VendorContext): boolean {
  return objectStoreConfigured() && Boolean(vendor.seller.videoHostingAt);
}

/** Why video is off: Bytspot's storage is not set up, or the business has no video hosting. */
function videoUnavailableReason(vendor: VendorContext): 'storage' | 'hosting' | null {
  if (!objectStoreConfigured()) return 'storage';
  return vendor.seller.videoHostingAt ? null : 'hosting';
}

/** Every new or replaced file waits for the Bytspot team before guests see it. */
const AWAITING_REVIEW = { reviewStatus: 'pending', reviewedAt: null, reviewedByUserId: null, reviewNote: null } as const;

async function listMedia(vendor: VendorContext, parent: MediaParent, id: string) {
  const rows = await db.vendorMedia.findMany({
    where: listWhere(parent, id),
    orderBy: [{ kind: 'asc' }, { position: 'asc' }],
    select: { id: true, kind: true, position: true, mimeType: true, byteSize: true, reviewStatus: true, reviewNote: true, updatedAt: true },
  });
  return { media: rows.map(mediaDto), videoAvailable: videoAvailableFor(vendor), videoUnavailableReason: videoUnavailableReason(vendor) };
}

async function compactKind(parent: MediaParent, parentId: string, kind: MediaKind): Promise<void> {
  const rows = await db.vendorMedia.findMany({
    where: { ...listWhere(parent, parentId), kind },
    orderBy: { position: 'asc' },
    select: { id: true, position: true },
  });
  if (rows.every((row, index) => row.position === index)) return;

  // Unique (parent, kind, position) cannot shuffle in place. Park, then pack.
  await db.$transaction(async (tx) => {
    for (const row of rows) {
      await tx.vendorMedia.update({ where: { id: row.id }, data: { position: row.position + 1_000 } });
    }
    for (const [index, row] of rows.entries()) {
      await tx.vendorMedia.update({ where: { id: row.id }, data: { position: index } });
    }
  });
}

export async function saveUpload(
  req: Request,
  res: Response,
  vendor: VendorContext,
  parent: MediaParent,
  parentId: string,
): Promise<void> {
  if (!canWrite(vendor)) {
    refuse(res, 'forbidden');
    return;
  }
  if (!canSeeParent(vendor, parent, parentId)) {
    notFound(res);
    return;
  }

  const parsed = uploadBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid media', blockers: ['Attach a photo or menu file'] });
    return;
  }

  const existing = await db.vendorMedia.findMany({
    where: listWhere(parent, parentId),
    select: { kind: true, position: true },
  });
  const plan = planUpload({
    parent,
    kind: parsed.data.kind,
    position: parsed.data.position,
    existing,
    storeConfigured: objectStoreConfigured(),
  });
  if (!plan.ok) {
    refuse(res, plan.reason);
    return;
  }

  const payload = parseVendorMediaDataUri(plan.kind, parsed.data.dataUri);
  if (!payload.ok) {
    refuse(res, payload.reason);
    return;
  }

  const previous = plan.replace
    ? await db.vendorMedia.findFirst({
        where: { ...listWhere(parent, parentId), kind: plan.kind, position: plan.position },
        select: { id: true, storageKey: true },
      })
    : null;

  const mediaId = previous?.id ?? nextMediaId();
  const offload = objectStoreConfigured();
  const storageKey = offload
    ? vendorObjectKey({
        sellerId: vendor.seller.id,
        parent,
        parentId,
        kind: plan.kind,
        // The row identity is stable; object identity must never be reused across revisions.
        mediaId: nextMediaId(),
      })
    : null;

  if (storageKey) {
    await writeVendorObject({ key: storageKey, bytes: payload.bytes, mimeType: payload.mimeType });
  }

  const data = {
    id: mediaId,
    sellerId: vendor.seller.id,
    locationId: parent === 'location' ? parentId : null,
    bookableId: parent === 'bookable' ? parentId : null,
    kind: plan.kind,
    position: plan.position,
    mimeType: payload.mimeType,
    bytes: storageKey ? null : Uint8Array.from(payload.bytes),
    byteSize: payload.bytes.length,
    storageKey,
    ...AWAITING_REVIEW,
  };

  try {
    const row = previous
      ? await db.vendorMedia.update({
          where: { id: previous.id },
          data: {
            mimeType: data.mimeType,
            bytes: data.bytes,
            byteSize: data.byteSize,
            storageKey: data.storageKey,
            ...AWAITING_REVIEW,
          },
        })
      : await db.vendorMedia.create({ data });

    if (previous?.storageKey && previous.storageKey !== storageKey) {
      await deleteVendorObject(previous.storageKey);
    }

    res.status(previous ? 200 : 201).json({ media: mediaDto(row) });
  } catch (err) {
    if (storageKey && storageKey !== previous?.storageKey) await deleteVendorObject(storageKey);
    if (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'P2002') {
      refuse(res, 'at-capacity');
      return;
    }
    throw err;
  }
}

async function startVideoUpload(req: Request, res: Response, vendor: VendorContext, parent: MediaParent, parentId: string): Promise<void> {
  if (!canWrite(vendor)) {
    refuse(res, 'forbidden');
    return;
  }
  if (!canSeeParent(vendor, parent, parentId)) {
    notFound(res);
    return;
  }
  if (!objectStoreConfigured()) {
    refuse(res, 'video-unavailable');
    return;
  }
  if (!vendor.seller.videoHostingAt) {
    refuse(res, 'video-needs-hosting');
    return;
  }

  const parsed = videoIntentBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid media', blockers: ['Attach an MP4, WebM, or QuickTime clip'] });
    return;
  }

  const size = planVideoUpload(parsed.data);
  if (!size.ok) {
    refuse(res, size.reason);
    return;
  }

  const existing = await db.vendorMedia.findMany({
    where: listWhere(parent, parentId),
    select: { kind: true, position: true },
  });
  const plan = planUpload({
    parent,
    kind: 'video',
    existing,
    storeConfigured: true,
  });
  if (!plan.ok) {
    refuse(res, plan.reason);
    return;
  }

  const mediaId = nextMediaId();
  const storageKey = vendorObjectKey({
    sellerId: vendor.seller.id,
    parent,
    parentId,
    kind: 'video',
    mediaId,
  });
  const upload = presignVendorPut({ key: storageKey, mimeType: parsed.data.mimeType });

  res.status(201).json({
    upload: {
      mediaId,
      storageKey,
      mimeType: parsed.data.mimeType,
      byteSize: parsed.data.byteSize,
      url: upload.url,
      method: upload.method,
      headers: upload.headers,
      expiresAt: upload.expiresAt,
    },
  });
}

async function completeVideoUpload(
  req: Request,
  res: Response,
  vendor: VendorContext,
  parent: MediaParent,
  parentId: string,
  mediaId: string,
): Promise<void> {
  if (!canWrite(vendor)) {
    refuse(res, 'forbidden');
    return;
  }
  if (!canSeeParent(vendor, parent, parentId)) {
    notFound(res);
    return;
  }
  if (!objectStoreConfigured()) {
    refuse(res, 'video-unavailable');
    return;
  }
  if (!vendor.seller.videoHostingAt) {
    refuse(res, 'video-needs-hosting');
    return;
  }

  const parsed = videoIntentBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid media', blockers: ['Attach an MP4, WebM, or QuickTime clip'] });
    return;
  }
  const size = planVideoUpload(parsed.data);
  if (!size.ok) {
    refuse(res, size.reason);
    return;
  }

  const storageKey = vendorObjectKey({
    sellerId: vendor.seller.id,
    parent,
    parentId,
    kind: 'video',
    mediaId,
  });
  const object = await headVendorObject(storageKey);
  if (!object) {
    res.status(409).json({ error: 'Could not save', blockers: ['That clip never arrived. Try again.'] });
    return;
  }
  if (object.byteSize <= 0 || object.byteSize > parsed.data.byteSize || object.byteSize > MEDIA_MAX_VIDEO_BYTES) {
    await deleteVendorObject(storageKey);
    refuse(res, 'too-large');
    return;
  }
  const storedMime = object.mimeType?.split(';')[0]?.trim().toLowerCase();
  if (storedMime && storedMime !== parsed.data.mimeType) {
    await deleteVendorObject(storageKey);
    refuse(res, 'bad-payload');
    return;
  }

  const existing = await db.vendorMedia.findMany({
    where: listWhere(parent, parentId),
    select: { kind: true, position: true },
  });
  const plan = planUpload({
    parent,
    kind: 'video',
    existing,
    storeConfigured: true,
  });
  if (!plan.ok) {
    await deleteVendorObject(storageKey);
    refuse(res, plan.reason);
    return;
  }

  const previous = await db.vendorMedia.findFirst({
    where: { ...listWhere(parent, parentId), kind: 'video', position: 0 },
    select: { id: true, storageKey: true },
  });
  const rowId = previous?.id ?? mediaId;

  const data = {
    id: rowId,
    sellerId: vendor.seller.id,
    locationId: parent === 'location' ? parentId : null,
    bookableId: parent === 'bookable' ? parentId : null,
    kind: 'video' as const,
    position: 0,
    mimeType: parsed.data.mimeType,
    bytes: null,
    byteSize: object.byteSize,
    storageKey,
    ...AWAITING_REVIEW,
  };

  try {
    const row = previous
      ? await db.vendorMedia.update({
          where: { id: previous.id },
          data: {
            mimeType: data.mimeType,
            bytes: null,
            byteSize: data.byteSize,
            storageKey,
            ...AWAITING_REVIEW,
          },
        })
      : await db.vendorMedia.create({ data });

    if (previous?.storageKey && previous.storageKey !== storageKey) {
      await deleteVendorObject(previous.storageKey);
    }
    res.status(previous ? 200 : 201).json({ media: mediaDto(row) });
  } catch (err) {
    if (storageKey !== previous?.storageKey) await deleteVendorObject(storageKey);
    if (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'P2002') {
      refuse(res, 'at-capacity');
      return;
    }
    throw err;
  }
}

router.get('/vendor/locations/:id/media', requireVendorSeat, async (req, res) => {
  try {
    const location = await loadLocation(req.vendor!.seller.id, String(req.params.id));
    if (!location || !canSeeParent(req.vendor!, 'location', location.id)) {
      notFound(res);
      return;
    }
    res.json(await listMedia(req.vendor!, 'location', location.id));
  } catch (err) {
    captureError(err, { route: 'vendor/locations/:id/media:get' });
    res.status(500).json({ error: 'Internal error' });
  }
});

router.post('/vendor/locations/:id/media', requireVendorSeat, async (req, res) => {
  try {
    const location = await loadLocation(req.vendor!.seller.id, String(req.params.id));
    if (!location) {
      notFound(res);
      return;
    }
    await saveUpload(req, res, req.vendor!, 'location', location.id);
  } catch (err) {
    captureError(err, { route: 'vendor/locations/:id/media:post' });
    res.status(500).json({ error: 'Internal error' });
  }
});

router.post('/vendor/locations/:id/media/uploads', requireVendorSeat, async (req, res) => {
  try {
    const location = await loadLocation(req.vendor!.seller.id, String(req.params.id));
    if (!location) {
      notFound(res);
      return;
    }
    await startVideoUpload(req, res, req.vendor!, 'location', location.id);
  } catch (err) {
    captureError(err, { route: 'vendor/locations/:id/media/uploads:post' });
    res.status(500).json({ error: 'Internal error' });
  }
});

router.post('/vendor/locations/:id/media/uploads/:mediaId', requireVendorSeat, async (req, res) => {
  try {
    const location = await loadLocation(req.vendor!.seller.id, String(req.params.id));
    if (!location) {
      notFound(res);
      return;
    }
    await completeVideoUpload(req, res, req.vendor!, 'location', location.id, String(req.params.mediaId));
  } catch (err) {
    captureError(err, { route: 'vendor/locations/:id/media/uploads:complete' });
    res.status(500).json({ error: 'Internal error' });
  }
});

router.delete('/vendor/locations/:id/media/:mediaId', requireVendorSeat, async (req, res) => {
  try {
    if (!canWrite(req.vendor!)) {
      refuse(res, 'forbidden');
      return;
    }
    const location = await loadLocation(req.vendor!.seller.id, String(req.params.id));
    if (!location || !canSeeParent(req.vendor!, 'location', location.id)) {
      notFound(res);
      return;
    }
    const existing = await db.vendorMedia.findFirst({
      where: { id: String(req.params.mediaId), sellerId: req.vendor!.seller.id, locationId: location.id },
      select: { id: true, kind: true, storageKey: true },
    });
    if (!existing) {
      notFound(res);
      return;
    }
    await db.vendorMedia.delete({ where: { id: existing.id } });
    await deleteVendorObject(existing.storageKey);
    if (existing.kind === 'gallery' || existing.kind === 'menu') {
      await compactKind('location', location.id, existing.kind);
    }
    res.json(await listMedia(req.vendor!, 'location', location.id));
  } catch (err) {
    captureError(err, { route: 'vendor/locations/:id/media:delete' });
    res.status(500).json({ error: 'Internal error' });
  }
});

router.get('/vendor/bookables/:id/media', requireVendorSeat, async (req, res) => {
  try {
    const window = await loadWindow(req.vendor!.seller.id, String(req.params.id));
    if (!window || !canSeeParent(req.vendor!, 'bookable', window.id)) {
      notFound(res);
      return;
    }
    res.json(await listMedia(req.vendor!, 'bookable', window.id));
  } catch (err) {
    captureError(err, { route: 'vendor/bookables/:id/media:get' });
    res.status(500).json({ error: 'Internal error' });
  }
});

router.post('/vendor/bookables/:id/media', requireVendorSeat, async (req, res) => {
  try {
    const window = await loadWindow(req.vendor!.seller.id, String(req.params.id));
    if (!window) {
      notFound(res);
      return;
    }
    await saveUpload(req, res, req.vendor!, 'bookable', window.id);
  } catch (err) {
    captureError(err, { route: 'vendor/bookables/:id/media:post' });
    res.status(500).json({ error: 'Internal error' });
  }
});

router.post('/vendor/bookables/:id/media/uploads', requireVendorSeat, async (req, res) => {
  try {
    const window = await loadWindow(req.vendor!.seller.id, String(req.params.id));
    if (!window) {
      notFound(res);
      return;
    }
    await startVideoUpload(req, res, req.vendor!, 'bookable', window.id);
  } catch (err) {
    captureError(err, { route: 'vendor/bookables/:id/media/uploads:post' });
    res.status(500).json({ error: 'Internal error' });
  }
});

router.post('/vendor/bookables/:id/media/uploads/:mediaId', requireVendorSeat, async (req, res) => {
  try {
    const window = await loadWindow(req.vendor!.seller.id, String(req.params.id));
    if (!window) {
      notFound(res);
      return;
    }
    await completeVideoUpload(req, res, req.vendor!, 'bookable', window.id, String(req.params.mediaId));
  } catch (err) {
    captureError(err, { route: 'vendor/bookables/:id/media/uploads:complete' });
    res.status(500).json({ error: 'Internal error' });
  }
});

router.delete('/vendor/bookables/:id/media/:mediaId', requireVendorSeat, async (req, res) => {
  try {
    if (!canWrite(req.vendor!)) {
      refuse(res, 'forbidden');
      return;
    }
    const window = await loadWindow(req.vendor!.seller.id, String(req.params.id));
    if (!window || !canSeeParent(req.vendor!, 'bookable', window.id)) {
      notFound(res);
      return;
    }
    const existing = await db.vendorMedia.findFirst({
      where: { id: String(req.params.mediaId), sellerId: req.vendor!.seller.id, bookableId: window.id },
      select: { id: true, kind: true, storageKey: true },
    });
    if (!existing) {
      notFound(res);
      return;
    }
    await db.vendorMedia.delete({ where: { id: existing.id } });
    await deleteVendorObject(existing.storageKey);
    if (existing.kind === 'gallery') {
      await compactKind('bookable', window.id, existing.kind);
    }
    res.json(await listMedia(req.vendor!, 'bookable', window.id));
  } catch (err) {
    captureError(err, { route: 'vendor/bookables/:id/media:delete' });
    res.status(500).json({ error: 'Internal error' });
  }
});

function sendMedia(res: Response, media: { mimeType: string; bytes: Buffer }, cacheControl: string, crossOrigin: boolean) {
  res.setHeader('Content-Type', media.mimeType);
  res.setHeader('Content-Length', String(media.bytes.length));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', cacheControl);
  if (crossOrigin) res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  return res.status(200).send(media.bytes);
}

async function bytesFor(media: { bytes: Uint8Array | null; storageKey: string | null }): Promise<Buffer | null> {
  const inline = bytesFromRow(media.bytes);
  if (inline) return inline;
  return readVendorObject(media.storageKey);
}

function requestVendorUserId(authorization: string | undefined): string | null {
  if (!authorization?.startsWith('Bearer ')) return null;
  const claims = verifyVendorAccessToken(authorization.slice('Bearer '.length).trim());
  return claims?.userId ?? null;
}

function requestIsAdmin(authorization: string | undefined): boolean {
  if (!authorization?.startsWith('Bearer ')) return false;
  try {
    const payload = jwt.verify(authorization.slice('Bearer '.length).trim(), config.jwtSecret) as AuthPayload;
    return verifiedAdminGroup(payload) !== null;
  } catch {
    return false;
  }
}

function parentIsPublic(
  media: VendorMedia & {
    location: VendorLocation | null;
    bookable: (VendorAvailabilityWindow & { location: VendorLocation }) | null;
  },
): boolean {
  if (media.location) return media.location.state === 'ACTIVE';
  if (media.bookable) return media.bookable.active && media.bookable.location.state === 'ACTIVE';
  return false;
}

/** Exact revision preview: never redirect to a capability URL that outlives authorization. */
export async function handleMenuSource(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const revision = String(req.params.revision);
  async function authorizedSource() {
    const media = await db.vendorMedia.findUnique({
      where: { id: String(req.params.mediaId) },
      include: { location: true, bookable: { include: { location: true } }, seller: { select: { videoHostingAt: true, state: true } } },
    });
    if (!media || media.kind !== 'menu' || !menuRevisionMatches(revision, media.updatedAt)
      || !menuSourceMime(media.mimeType)) return null;
    const published = media.seller.state === 'ACTIVE' && parentIsPublic(media) && guestCanSeeMedia(media, media.seller);
    if (!published && !requestIsAdmin(req.headers.authorization)) {
      const userId = requestVendorUserId(req.headers.authorization);
      if (!userId) return null;
      const seat = await db.vendorSeat.findFirst({
        where: { sellerId: media.sellerId, userId, state: 'ACTIVE' },
        select: { role: true, locationIds: true, bookableIds: true },
      });
      if (!seat || (media.locationId
        ? !seatCanSeeLocation(seat.role as SeatRole, seat.locationIds, media.locationId)
        : !media.bookableId || !seatCanSeeBookable(seat.role as SeatRole, seat.bookableIds, media.bookableId))) return null;
    }
    return media;
  }
  try {
    if (!/^(0|[1-9]\d*)$/.test(revision) || !Number.isSafeInteger(Number(revision))) return notFound(res);
    const media = await authorizedSource();
    if (!media) return notFound(res);
    const bytes = await bytesFor(media);
    if (!bytes?.length) return notFound(res);
    const current = await authorizedSource();
    if (!current || current.storageKey !== media.storageKey || current.mimeType !== media.mimeType) return notFound(res);
    return sendMedia(res, { mimeType: current.mimeType, bytes }, 'private, no-store', true);
  } catch {
    return notFound(res);
  }
}
router.get('/media/menu-source/:mediaId/:revision', handleMenuSource);

/**
 * A guest's <img> follows a redirect to the store. A signed-in vendor or admin
 * fetches with a bearer token and reads the body in script; a cross-origin
 * redirect would reach the store with Origin: null, which its CORS refuses, so
 * those requests get the bytes from here.
 */
export async function handleVendorMedia(req: Request, res: Response) {
  try {
    const media = await db.vendorMedia.findUnique({
      where: { id: String(req.params.mediaId) },
      include: { location: true, bookable: { include: { location: true } }, seller: { select: { state: true, videoHostingAt: true } } },
    });
    if (!media) return notFound(res);

    // A paused, closed or not-yet-live business shows guests nothing.
    const published = media.seller.state === 'ACTIVE' && parentIsPublic(media) && guestCanSeeMedia(media, media.seller);
    // The Bytspot team previews files waiting for review.
    if (!published && !requestIsAdmin(req.headers.authorization)) {
      const userId = requestVendorUserId(req.headers.authorization);
      if (!userId) return notFound(res);
      const seat = await db.vendorSeat.findFirst({
        where: { sellerId: media.sellerId, userId, state: 'ACTIVE' },
        select: { id: true },
      });
      if (!seat) return notFound(res);
    }

    if (media.storageKey && objectStoreConfigured() && !req.headers.authorization) {
      const signed = presignVendorGet({ key: media.storageKey });
      res.setHeader('Cache-Control', published ? 'public, max-age=60' : 'private, no-store');
      // Browsers check this header on the redirect too; same-origin would break <img> on bytspot.app.
      if (published) res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      return res.redirect(302, signed.url);
    }

    const bytes = await bytesFor(media);
    if (!bytes) return notFound(res);
    return sendMedia(
      res,
      { mimeType: media.mimeType, bytes },
      published && !req.headers.authorization ? 'public, max-age=86400' : 'private, no-store',
      published,
    );
  } catch (err) {
    captureError(err, { route: 'media/vendor/:mediaId' });
    return notFound(res);
  }
}
router.get('/media/vendor/:mediaId', handleVendorMedia);

export default router;
