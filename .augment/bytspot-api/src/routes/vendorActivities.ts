import { Router, type NextFunction, type Request, type Response } from 'express';
import { captureError } from '../lib/observability';
import { requireVendorSeat } from '../middleware/vendorAuth';
import { ActivityRefused, activityInput, createActivity, editActivity, listActivities, removeActivity } from '../vendor/activities';
import type { SeatRole, SellerState } from '../vendor/contract';
import { vendorCanEditMedia } from '../vendor/media';

const router = Router();

/**
 * Owners and managers, by the rule for photos: before the business can sell
 * too, because Bytspot approves each activity and no money moves. Not while it
 * is suspended.
 */
function canPost(req: Request, res: Response, next: NextFunction): void {
  const vendor = req.vendor;
  if (!vendor || !vendorCanEditMedia(vendor.seat.role as SeatRole, vendor.seller.state as SellerState)) {
    res.status(403).json({ error: 'Not permitted', blockers: ['Your role cannot do that'] });
    return;
  }
  next();
}

function refuse(res: Response, err: unknown, route: string): void {
  if (err instanceof ActivityRefused) {
    res.status(err.status).json({ error: 'Activity refused', blockers: err.blockers });
    return;
  }
  captureError(err, { route });
  res.status(500).json({ error: 'Internal error' });
}

const INCOMPLETE = { error: 'Invalid activity', blockers: ['Choose a place, a date and times, and give it a name'] };

router.get('/vendor/activities', requireVendorSeat, canPost, async (req, res) => {
  try {
    res.status(200).json(await listActivities(req.vendor!.seller.id));
  } catch (err) {
    refuse(res, err, 'vendor/activities:get');
  }
});

router.post('/vendor/activities', requireVendorSeat, canPost, async (req, res) => {
  const parsed = activityInput.safeParse(req.body);
  if (!parsed.success) return void res.status(400).json(INCOMPLETE);
  try {
    const { seller, userId } = req.vendor!;
    res.status(201).json({ activity: await createActivity(seller.id, userId, parsed.data) });
  } catch (err) {
    refuse(res, err, 'vendor/activities:create');
  }
});

router.post('/vendor/activities/:id', requireVendorSeat, canPost, async (req, res) => {
  const parsed = activityInput.safeParse(req.body);
  if (!parsed.success) return void res.status(400).json(INCOMPLETE);
  try {
    res.status(200).json({ activity: await editActivity(req.vendor!.seller.id, String(req.params.id), parsed.data) });
  } catch (err) {
    refuse(res, err, 'vendor/activities:edit');
  }
});

router.post('/vendor/activities/:id/remove', requireVendorSeat, canPost, async (req, res) => {
  try {
    if (!(await removeActivity(req.vendor!.seller.id, String(req.params.id)))) throw new ActivityRefused(['That activity is not here.'], 404);
    res.status(200).json({ removed: true });
  } catch (err) {
    refuse(res, err, 'vendor/activities:remove');
  }
});

export default router;
