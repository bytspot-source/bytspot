-- An admin can take an ended promo off the list. The row stays, so its counts are kept.
ALTER TABLE "venue_promos" DROP CONSTRAINT IF EXISTS "venue_promos_state_check";
ALTER TABLE "venue_promos" ADD CONSTRAINT "venue_promos_state_check" CHECK ("state" IN ('draft', 'live', 'paused', 'removed'));
