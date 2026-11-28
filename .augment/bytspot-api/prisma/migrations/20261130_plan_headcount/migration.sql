-- Nash N3. How many people a Plan counts as, stored on the Plan.
--
-- Nullable and with no default. A named party size, or the accepted
-- invitees plus the host, is written by the Plan API from here on. Existing
-- rows stay NULL. NULL means unknown: the arrival reading counts that Plan
-- as one person and flags it, and this migration does not invent the 1.
--
-- Re-running is a no-op. This does not rank plans and does not backfill.

ALTER TABLE "plans" ADD COLUMN IF NOT EXISTS "headcount" INTEGER;
