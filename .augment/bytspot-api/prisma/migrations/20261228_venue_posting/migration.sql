-- Venues post their own activities, which wait for Bytspot's approval, and one can repeat every week.
ALTER TABLE "venue_promos"
    ADD COLUMN "seller_id" TEXT,
    ADD COLUMN "repeats_until" TIMESTAMP(3),
    ADD COLUMN "review_note" TEXT;

ALTER TABLE "venue_promos" DROP CONSTRAINT IF EXISTS "venue_promos_state_check";
ALTER TABLE "venue_promos" ADD CONSTRAINT "venue_promos_state_check" CHECK ("state" IN ('draft', 'pending', 'live', 'paused', 'rejected', 'removed'));
ALTER TABLE "venue_promos" DROP CONSTRAINT IF EXISTS "venue_promos_kind_check";
ALTER TABLE "venue_promos" ADD CONSTRAINT "venue_promos_kind_check" CHECK ("kind" IN ('dj', 'live_music', 'food', 'game_night', 'theme_night', 'event'));
ALTER TABLE "venue_promos" ADD CONSTRAINT "venue_promos_repeats_check" CHECK ("repeats_until" IS NULL OR "repeats_until" > "ends_at");

CREATE INDEX "venue_promos_seller_id_idx" ON "venue_promos"("seller_id");
ALTER TABLE "venue_promos" ADD CONSTRAINT "venue_promos_seller_id_fkey" FOREIGN KEY ("seller_id") REFERENCES "vendor_sellers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
