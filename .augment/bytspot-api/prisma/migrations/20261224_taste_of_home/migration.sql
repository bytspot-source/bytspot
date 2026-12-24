-- Taste of home: cultural food sellers guests call to order from. Bytspot takes
-- no payment and stores no street address.
CREATE TABLE "food_cultures" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "food_cultures_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "food_cultures_name_key" ON "food_cultures"("name");

CREATE TABLE "food_listings" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "culture_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "items" JSONB NOT NULL,
    "order_days" INTEGER[],
    "notice_hours" INTEGER NOT NULL DEFAULT 0,
    "area" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "permit_number" TEXT,
    "state" TEXT NOT NULL DEFAULT 'draft',
    "checked_at" TIMESTAMP(3),
    "checked_by_user_id" TEXT,
    "confirmed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "food_listings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "food_listings_kind_check" CHECK ("kind" IN ('home', 'licensed')),
    CONSTRAINT "food_listings_state_check" CHECK ("state" IN ('draft', 'active', 'paused')),
    CONSTRAINT "food_listings_permit_check" CHECK ("kind" = 'home' OR "permit_number" IS NOT NULL),
    CONSTRAINT "food_listings_active_check" CHECK ("state" <> 'active' OR ("checked_at" IS NOT NULL AND "confirmed_at" IS NOT NULL))
);
CREATE INDEX "food_listings_state_confirmed_at_idx" ON "food_listings"("state", "confirmed_at");
ALTER TABLE "food_listings" ADD CONSTRAINT "food_listings_culture_id_fkey" FOREIGN KEY ("culture_id") REFERENCES "food_cultures"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "food_photos" (
    "id" TEXT NOT NULL,
    "listing_id" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "bytes" BYTEA,
    "byte_size" INTEGER NOT NULL,
    "storage_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "food_photos_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "food_photos_listing_id_key" ON "food_photos"("listing_id");
CREATE UNIQUE INDEX "food_photos_storage_key_key" ON "food_photos"("storage_key");
ALTER TABLE "food_photos" ADD CONSTRAINT "food_photos_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "food_listings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "food_call_taps" (
    "id" TEXT NOT NULL,
    "listing_id" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "tapped_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "food_call_taps_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "food_call_taps_surface_check" CHECK ("surface" IN ('home', 'discover', 'search'))
);
CREATE INDEX "food_call_taps_listing_id_tapped_at_idx" ON "food_call_taps"("listing_id", "tapped_at");
ALTER TABLE "food_call_taps" ADD CONSTRAINT "food_call_taps_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "food_listings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "food_cultures" ("id", "name") VALUES
  ('ghanaian', 'Ghanaian'), ('nigerian', 'Nigerian'), ('jamaican', 'Jamaican'), ('ethiopian', 'Ethiopian');

ALTER TABLE "home_taps" DROP CONSTRAINT IF EXISTS "home_taps_block";
ALTER TABLE "home_taps" ADD CONSTRAINT "home_taps_block" CHECK ("block" IN ('todays_pick', 'featured_service', 'start_here', 'near_you_now', 'weather', 'music', 'explore', 'pick_your_pace', 'tonight_events', 'local_services', 'taste_of_home'));
