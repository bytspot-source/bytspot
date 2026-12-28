import { db } from '../lib/db';
import { captureError } from '../lib/observability';

/** Discover's pills, as the app names them. The table refuses anything else. */
export const DISCOVER_RAILS = [
  'explore', 'eat_drink', 'shop_style', 'experience', 'social', 'events', 'wellness', 'create_learn', 'nightlife', 'stay', 'move', 'celebrate', 'services',
] as const;
export type DiscoverRail = (typeof DISCOVER_RAILS)[number];
/** "open" is the pill, "card" is something opened under it. */
export const DISCOVER_TAP_KINDS = ['open', 'card'] as const;
export type DiscoverTapKind = (typeof DISCOVER_TAP_KINDS)[number];
type Tap = { rail: DiscoverRail; kind: DiscoverTapKind };

/** Counts one tap in Discover. No user, device or place is stored; a failure never reaches the app. */
export async function noteDiscoverTap(tap: Tap, write: (tap: Tap) => Promise<unknown> = (data) => db.discoverTap.create({ data })): Promise<void> {
  try {
    await write(tap);
  } catch (err) {
    captureError(err, { route: 'discover-tap' });
  }
}

/** Taps per pill between `start` and `end`, every pill present. */
export async function discoverTapCounts(start: Date, end: Date): Promise<Record<DiscoverRail, Record<DiscoverTapKind, number>>> {
  const rows = await db.discoverTap.groupBy({ by: ['rail', 'kind'], where: { tappedAt: { gte: start, lt: end } }, _count: { _all: true } });
  const counts = Object.fromEntries(DISCOVER_RAILS.map((rail) => [rail, { open: 0, card: 0 }])) as Record<DiscoverRail, Record<DiscoverTapKind, number>>;
  for (const { rail, kind, _count } of rows) if (rail in counts) counts[rail as DiscoverRail][kind as DiscoverTapKind] = _count._all;
  return counts;
}
