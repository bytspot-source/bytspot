import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { db } from '../lib/db';
import { captureError } from '../lib/observability';
import { requireAuth } from '../middleware/auth';
import { auditAdminAction, verifiedAdminGroup } from '../services/adminRbac';
import { foodPhotoUrl } from '../services/tasteOfHome';
import { MEDIA_REFUSALS, mediaHttpStatus, parseVendorMediaDataUri } from '../vendor/media';
import {
  bytesFromRow, deleteVendorObject, nextMediaId, objectStoreConfigured, presignVendorGet, readVendorObject, writeVendorObject,
} from '../vendor/mediaStore';

/** The one photo on a Taste of home listing. Only the Bytspot team uploads it. */
const router = Router();

const uploadBody = z.object({ dataUri: z.string().min(32).max(4_000_000) });

export async function handleFoodPhotoUpload(req: Request, res: Response) {
  const group = verifiedAdminGroup(req.user);
  if (!group) return void res.status(403).json({ error: 'Admin group membership required' });
  try {
    const listing = await db.foodListing.findUnique({
      where: { id: String(req.params.id) }, select: { id: true, photo: { select: { storageKey: true } } },
    });
    if (!listing) return void res.status(404).json({ error: 'Not found' });
    const parsed = uploadBody.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: 'Invalid photo', blockers: ['Attach a JPEG, PNG or WebP photo'] });
    const payload = parseVendorMediaDataUri('cover', parsed.data.dataUri);
    if (!payload.ok) return void res.status(mediaHttpStatus(payload.reason)).json({ error: 'Could not save', blockers: [MEDIA_REFUSALS[payload.reason]] });

    // A new id each time, so a replaced photo is never served from a cache.
    const id = nextMediaId();
    const storageKey = objectStoreConfigured() ? `food/${listing.id}/${id}` : null;
    if (storageKey) await writeVendorObject({ key: storageKey, bytes: payload.bytes, mimeType: payload.mimeType });
    const file = {
      id, mimeType: payload.mimeType, bytes: storageKey ? null : Uint8Array.from(payload.bytes), byteSize: payload.bytes.length, storageKey,
    };
    try {
      await db.foodPhoto.upsert({ where: { listingId: listing.id }, create: { ...file, listingId: listing.id }, update: file });
    } catch (err) {
      if (storageKey) await deleteVendorObject(storageKey);
      throw err;
    }
    if (listing.photo?.storageKey) await deleteVendorObject(listing.photo.storageKey);
    auditAdminAction({ actorId: req.user!.userId, actorEmail: req.user!.email, group, action: 'admin.food.photo', detail: { listingId: listing.id } });
    res.status(201).json({ photoUrl: foodPhotoUrl(id) });
  } catch (err) {
    captureError(err, { route: 'admin/food/:id/photo' });
    res.status(500).json({ error: 'Internal error' });
  }
}
router.post('/admin/food/:id/photo', requireAuth, handleFoodPhotoUpload);

router.get('/media/food/:photoId', async (req, res) => {
  try {
    const photo = await db.foodPhoto.findUnique({
      where: { id: String(req.params.photoId) }, select: { mimeType: true, bytes: true, storageKey: true },
    });
    if (!photo) return void res.status(404).json({ error: 'Not found' });
    // Browsers check this header on the redirect too; same-origin would break <img> on bytspot.app.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (photo.storageKey && objectStoreConfigured()) {
      res.setHeader('Cache-Control', 'public, max-age=60');
      return res.redirect(302, presignVendorGet({ key: photo.storageKey }).url);
    }
    const bytes = bytesFromRow(photo.bytes) ?? (await readVendorObject(photo.storageKey));
    if (!bytes) return void res.status(404).json({ error: 'Not found' });
    res.setHeader('Content-Type', photo.mimeType);
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(200).send(bytes);
  } catch (err) {
    captureError(err, { route: 'media/food/:photoId' });
    res.status(404).json({ error: 'Not found' });
  }
});

export default router;
