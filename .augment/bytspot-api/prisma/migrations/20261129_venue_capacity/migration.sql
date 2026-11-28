-- Nash N2. Optional people-capacity a venue sets for itself.
--
-- NULL means the venue has not chosen a number. Callers then use the
-- proposed category estimate in src/services/venueCapacity.ts, which is a
-- placeholder, not a measurement. There is no default and no backfill:
-- existing rows stay NULL, and this statement does not rewrite them.
--
-- Clearing the column later restores the estimate. Re-running is a no-op.
-- This migration does not rank plans and is not a guest-facing change.

ALTER TABLE "venues" ADD COLUMN IF NOT EXISTS "capacity" INTEGER;
