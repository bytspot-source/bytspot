/**
 * Nash N2: how many people a venue is treated as holding.
 *
 * Daniel has not chosen these numbers. A venue may set its own capacity.
 * When that value is absent, the proposed category estimate below is used.
 * Either side reverses without a ranking change: clear the venue value and
 * the estimate returns, or edit the map. This module does not rank plans
 * and does not speak to guests.
 *
 * `live` is allowed only for a bytspot, user_report, or sensor reading no
 * older than 30 minutes. A day-part curve is `typical`. A capacity figure,
 * a stale reading, and anything else are `estimated`.
 */

import { LIVE_CROWD_FRESH_MS } from './latestCrowd';
import { dayPartCategory, isLiveOccupancySource, type DayPartCategory } from './typicalOccupancy';

/**
 * Proposed estimates of how many people a place of this kind might hold.
 * Not measured, not a sensor, and not a promise to a guest. Replace any
 * figure here when Daniel picks real numbers. `null` means this kind has
 * no proposed headcount, so Nash must not invent one.
 */
export const PROPOSED_CATEGORY_CAPACITY: Record<DayPartCategory, number | null> = {
  coffee: 40,
  golf: null,
  fitness: 80,
  workspace: 60,
  restaurant: 80,
  bar: 120,
  club: 300,
  park: null,
  market: 200,
  parking: null,
  venue: null,
};

export const VENUE_CAPACITY_MAX = 20_000;

export type CapacitySource = 'venue' | 'category-estimate' | 'unknown';
export type BusynessBasis = 'live' | 'typical' | 'estimated';

export function isStoredVenueCapacity(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= VENUE_CAPACITY_MAX;
}

/** The venue's own number when it is a real headcount, otherwise the proposed estimate. */
export function resolveVenueCapacity(input: {
  capacity?: number | null;
  category?: string | null;
}): { people: number | null; source: CapacitySource } {
  if (isStoredVenueCapacity(input.capacity)) return { people: input.capacity, source: 'venue' };
  const proposed = PROPOSED_CATEGORY_CAPACITY[dayPartCategory(input.category)];
  if (typeof proposed === 'number') return { people: proposed, source: 'category-estimate' };
  return { people: null, source: 'unknown' };
}

export interface BusynessReading {
  source: string;
  recordedAt: Date | string;
}

/**
 * The only busyness word Nash may use.
 *
 * A future timestamp is not live. A reading older than
 * `LIVE_CROWD_FRESH_MS` is not live. `typical` and `simulation` rows are
 * never live, however new they are.
 */
export function busynessBasis(input: {
  reading?: BusynessReading | null;
  now?: Date;
  /** The only number on hand came from a capacity, not from a crowd curve. */
  fromCapacityEstimate?: boolean;
}): BusynessBasis {
  const now = input.now ?? new Date();
  const reading = input.reading ?? null;
  if (reading && isLiveOccupancySource(reading.source)) {
    const at = new Date(reading.recordedAt);
    const age = now.getTime() - at.getTime();
    if (!Number.isNaN(at.getTime()) && age >= 0 && age <= LIVE_CROWD_FRESH_MS) return 'live';
    return 'estimated';
  }
  if (reading?.source === TYPICAL_READING) return 'typical';
  if (!reading && !input.fromCapacityEstimate) return 'typical';
  return 'estimated';
}

const TYPICAL_READING = 'typical';
