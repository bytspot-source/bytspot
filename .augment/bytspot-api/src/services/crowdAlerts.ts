/**
 * Crowd Alert Service
 *
 * Checks *live* crowd levels (door / user_report / sensor) every 15
 * minutes and sends push notifications for two key transitions.
 * Typical / simulation rows are ignored — a day-part curve is not a sensor.
 *   1. Venue just hit Packed (level ≥ 4)  → alert saved-spot owners who allow reminder pushes
 *   2. Venue dropped from Packed to Active/Chill (level ≤ 2) → "spot opened up" alert
 *
 * Previous levels are cached in Redis (or skipped on first run).
 */

import { db } from '../lib/db';
import { getRedis } from '../lib/redis';
import { sendVenueCrowdAlert } from './notificationDelivery';
import { isLiveOccupancySource } from './typicalOccupancy';
import { withLatestCrowd } from './latestCrowd';
import { isQuietHours } from './quietHours';

const prevKey = (venueId: string) => `crowd:prev:${venueId}`;

export interface CrowdAlertResult {
  venuesChecked: number;
  alertsSent: number;
  alerts: { venue: string; type: string }[];
  checkedAt: string;
}

export async function runCrowdAlerts(now = new Date()): Promise<CrowdAlertResult> {
  const redis = getRedis();
  const alerts: { venue: string; type: string }[] = [];
  // Quiet hours still advance the previous level, so morning does not send
  // the transition that happened overnight. The push itself is dropped.
  const quiet = isQuietHours(now);

  const venues = await withLatestCrowd(await db.venue.findMany({
    where: { discoverable: true },
    select: { id: true, name: true, slug: true },
  }));

  for (const venue of venues) {
    const current = venue.crowdLevels[0];
    if (!current) continue;
    // Typical / leftover simulation rows are a catalog, not a sensor.
    // Never push "Packed" or "spot opened up" off a day-part curve.
    if (!isLiveOccupancySource(current.source)) continue;

    const currentLevel = current.level;
    let prevLevel: number | null = null;

    if (redis) {
      const cached = await redis.get(prevKey(venue.id)).catch(() => null);
      if (cached !== null) prevLevel = parseInt(cached, 10);
    }

    // ── Transition: any → Packed ─────────────────────
    if (!quiet && currentLevel >= 4 && (prevLevel === null || prevLevel < 4)) {
      await sendVenueCrowdAlert({
        venueId: venue.id,
        venueName: venue.name,
        venueSlug: venue.slug,
        title: '🔴 Packed Alert — Bytspot',
        body: `${venue.name} just hit Packed. Check it out or find alternatives nearby.`,
        type: 'packed',
        now,
      }).catch(() => {});
      alerts.push({ venue: venue.name, type: 'packed' });
      console.log(`[crowd-alerts] Packed alert sent for ${venue.name}`);
    }

    // ── Transition: Packed → Active/Chill ────────────
    if (!quiet && prevLevel !== null && prevLevel >= 4 && currentLevel <= 2) {
      await sendVenueCrowdAlert({
        venueId: venue.id,
        venueName: venue.name,
        venueSlug: venue.slug,
        title: '🟢 Your Spot Opened Up — Bytspot',
        body: `${venue.name} just dropped to ${current.label}. Head over now!`,
        type: 'opened-up',
        now,
      }).catch(() => {});
      alerts.push({ venue: venue.name, type: 'opened-up' });
      console.log(`[crowd-alerts] Opened-up alert sent for ${venue.name}`);
    }

    // ── Persist current level ─────────────────────────
    if (redis) {
      await redis.set(prevKey(venue.id), String(currentLevel), 'EX', 1200).catch(() => {});
    }
  }

  return {
    venuesChecked: venues.length,
    alertsSent: alerts.length,
    alerts,
    checkedAt: new Date().toISOString(),
  };
}

