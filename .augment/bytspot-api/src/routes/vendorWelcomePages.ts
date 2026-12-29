import { Router, type NextFunction, type Request, type Response } from 'express';
import { captureError } from '../lib/observability';
import { requireVendorSeat } from '../middleware/vendorAuth';
import type { SeatRole, SellerState } from '../vendor/contract';
import { vendorCanEditMedia } from '../vendor/media';
import { listWelcomePages, saveWelcomePage, welcomePageInput, WelcomePageRefused } from '../vendor/welcomePages';

const router = Router();

/** Owners and managers, by the rule for photos: in setup too, not while suspended. */
function canEdit(req: Request, res: Response, next: NextFunction): void {
  const vendor = req.vendor;
  if (!vendor || !vendorCanEditMedia(vendor.seat.role as SeatRole, vendor.seller.state as SellerState)) {
    res.status(403).json({ error: 'Not permitted', blockers: ['Your role cannot do that'] });
    return;
  }
  next();
}

router.get('/vendor/welcome-pages', requireVendorSeat, canEdit, async (req, res) => {
  try {
    const { seller } = req.vendor!;
    res.status(200).json({ pages: await listWelcomePages(seller.id), approved: Boolean(seller.approvedAt) });
  } catch (err) {
    captureError(err, { route: 'vendor/welcome-pages:get' });
    res.status(500).json({ error: 'Internal error' });
  }
});

router.post('/vendor/welcome-pages', requireVendorSeat, canEdit, async (req, res) => {
  const parsed = welcomePageInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid welcome page', blockers: ['Give the page a name, and keep each box under 2,000 characters'] });
    return;
  }
  try {
    res.status(200).json({ page: await saveWelcomePage(req.vendor!.seller.id, parsed.data) });
  } catch (err) {
    if (err instanceof WelcomePageRefused) {
      res.status(409).json({ error: 'Welcome page refused', blockers: err.blockers });
      return;
    }
    captureError(err, { route: 'vendor/welcome-pages:save' });
    res.status(500).json({ error: 'Internal error' });
  }
});

export default router;
