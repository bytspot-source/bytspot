/**
 * Nash N3. How many people plan to arrive at a venue, against its capacity.
 *
 * Server-only. This is not a guest procedure and it does not change Prime
 * Path's order. A Plan counts by its stored headcount. A Plan whose headcount
 * was never stored counts as one person and is flagged; that 1 is not written
 * back. Two stops of one Plan in the same slot count once.
 *
 * The result is `estimated`. It is `live` only when this same slot contains a
 * bytspot, user_report, or sensor reading no older than 30 minutes. The
 * planned headcount is not replaced by that reading.
 */

import { LIVE_CROWD_FRESH_MS } from './latestCrowd';
import { isLiveOccupancySource } from './typicalOccupancy';
import { contributionForStoredHeadcount } from './planHeadcount';
import { resolveVenueCapacity, type CapacitySource } from './venueCapacity';
import {
  nextSlotStart,
  planCountsTowardArrivals,
  slotMinutesOf,
  slotStartContaining,
  slotsInWindow,
  type ArrivalFact,
} from './plannedArrivals';

export interface LoadArrival {
  planId: string;
  venueId: string | null;
  arrivesAt: Date | null;
  status: string;
  headcount: number | null;
  plan: ArrivalFact['plan'];
}

export interface CrowdReading {
  source: string;
  recordedAt: Date | string;
}

export interface ArrivalLoadSlot {
  slotStart: Date;
  people: number;
  unknownPlans: number;
  capacity: { people: number | null; source: CapacitySource };
  /** people / capacity. Null when the venue has no capacity to divide by. */
  fraction: number | null;
  basis: 'estimated' | 'live';
}

export function arrivalLoadSlots(input: {
  rows: readonly LoadArrival[];
  venueId: string;
  category?: string | null;
  capacity?: number | null;
  from: Date;
  to: Date;
  slotMinutes?: number;
  planId?: string;
  now?: Date;
  readings?: readonly CrowdReading[];
}): ArrivalLoadSlot[] {
  const slotMinutes = slotMinutesOf(input.slotMinutes);
  const now = input.now ?? new Date();
  const slots = slotsInWindow(input.from, input.to, slotMinutes);
  const capacity = resolveVenueCapacity({ capacity: input.capacity, category: input.category });
  const bySlot = new Map<number, Map<string, { people: number; assumed: boolean }>>();
  for (const slot of slots) bySlot.set(slot.getTime(), new Map());

  for (const row of input.rows) {
    if (row.venueId !== input.venueId || row.arrivesAt == null) continue;
    if (Number.isNaN(row.arrivesAt.getTime())) continue;
    if (row.status === 'cancelled') continue;
    if (input.planId && row.planId === input.planId) continue;
    if (!planCountsTowardArrivals(row.plan, now)) continue;
    if (row.arrivesAt < input.from || row.arrivesAt >= input.to) continue;
    const slot = slotStartContaining(row.arrivesAt, slotMinutes);
    const plans = bySlot.get(slot.getTime());
    if (!plans || plans.has(row.planId)) continue;
    plans.set(row.planId, contributionForStoredHeadcount(row.headcount));
  }

  const readings = input.readings ?? [];
  return slots.map((slotStart) => {
    const plans = bySlot.get(slotStart.getTime()) ?? new Map();
    let people = 0;
    let unknownPlans = 0;
    for (const contribution of plans.values()) {
      people += contribution.people;
      if (contribution.assumed) unknownPlans += 1;
    }
    const slotEnd = nextSlotStart(slotStart, slotMinutes);
    const basis = slotHasFreshReading(slotStart, slotEnd, readings, now) ? 'live' as const : 'estimated' as const;
    return {
      slotStart,
      people,
      unknownPlans,
      capacity,
      fraction: capacity.people ? people / capacity.people : null,
      basis,
    };
  });
}

function slotHasFreshReading(slotStart: Date, slotEnd: Date, readings: readonly CrowdReading[], now: Date): boolean {
  return readings.some((reading) => {
    if (!isLiveOccupancySource(reading.source)) return false;
    const at = new Date(reading.recordedAt);
    if (Number.isNaN(at.getTime())) return false;
    const age = now.getTime() - at.getTime();
    if (age < 0 || age > LIVE_CROWD_FRESH_MS) return false;
    return at >= slotStart && at < slotEnd;
  });
}
