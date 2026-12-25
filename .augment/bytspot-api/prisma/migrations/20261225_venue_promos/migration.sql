-- Promos the Bytspot team posts for a listed bar or restaurant, shown on Home,
-- the Map and Bytspot TV until they end.
CREATE TABLE "venue_promos" (
    "id" TEXT NOT NULL,
    "venue_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "details" TEXT,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "ends_at" TIMESTAMP(3) NOT NULL,
    "action" TEXT NOT NULL DEFAULT 'none',
    "action_url" TEXT,
    "state" TEXT NOT NULL DEFAULT 'draft',
    "created_by_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "venue_promos_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "venue_promos_kind_check" CHECK ("kind" IN ('dj', 'live_music', 'food', 'game_night', 'theme_night')),
    CONSTRAINT "venue_promos_state_check" CHECK ("state" IN ('draft', 'live', 'paused')),
    CONSTRAINT "venue_promos_action_check" CHECK ("action" IN ('none', 'rsvp', 'tickets', 'table')),
    CONSTRAINT "venue_promos_action_url_check" CHECK (("action" IN ('rsvp', 'tickets')) = ("action_url" IS NOT NULL)),
    CONSTRAINT "venue_promos_times_check" CHECK ("ends_at" > "starts_at")
);
CREATE INDEX "venue_promos_state_ends_at_idx" ON "venue_promos"("state", "ends_at");
CREATE INDEX "venue_promos_venue_id_ends_at_idx" ON "venue_promos"("venue_id", "ends_at");
ALTER TABLE "venue_promos" ADD CONSTRAINT "venue_promos_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "venue_promo_photos" (
    "id" TEXT NOT NULL,
    "promo_id" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "bytes" BYTEA,
    "byte_size" INTEGER NOT NULL,
    "storage_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "venue_promo_photos_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "venue_promo_photos_promo_id_key" ON "venue_promo_photos"("promo_id");
CREATE UNIQUE INDEX "venue_promo_photos_storage_key_key" ON "venue_promo_photos"("storage_key");
ALTER TABLE "venue_promo_photos" ADD CONSTRAINT "venue_promo_photos_promo_id_fkey" FOREIGN KEY ("promo_id") REFERENCES "venue_promos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "venue_promo_events" (
    "id" TEXT NOT NULL,
    "promo_id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "venue_promo_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "venue_promo_events_event_check" CHECK ("event" IN ('view', 'open', 'action')),
    CONSTRAINT "venue_promo_events_surface_check" CHECK ("surface" IN ('home', 'map', 'link', 'tv'))
);
CREATE INDEX "venue_promo_events_promo_id_event_surface_idx" ON "venue_promo_events"("promo_id", "event", "surface");
ALTER TABLE "venue_promo_events" ADD CONSTRAINT "venue_promo_events_promo_id_fkey" FOREIGN KEY ("promo_id") REFERENCES "venue_promos"("id") ON DELETE CASCADE ON UPDATE CASCADE;
