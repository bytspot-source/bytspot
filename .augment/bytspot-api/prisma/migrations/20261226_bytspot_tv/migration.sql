-- Bytspot TV: screens paired to one venue, and what each one played.
CREATE TABLE "tv_screens" (
    "id" TEXT NOT NULL,
    "venue_id" TEXT,
    "label" TEXT,
    "token_hash" TEXT,
    "pairing_code" TEXT,
    "pairing_expires_at" TIMESTAMP(3),
    "paired_at" TIMESTAMP(3),
    "paired_by_user_id" TEXT,
    "last_seen_at" TIMESTAMP(3),
    "removed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tv_screens_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "tv_screens_removed_check" CHECK ("removed_at" IS NULL OR "token_hash" IS NULL)
);
CREATE UNIQUE INDEX "tv_screens_token_hash_key" ON "tv_screens"("token_hash");
CREATE UNIQUE INDEX "tv_screens_pairing_code_key" ON "tv_screens"("pairing_code");
CREATE INDEX "tv_screens_venue_id_idx" ON "tv_screens"("venue_id");
ALTER TABLE "tv_screens" ADD CONSTRAINT "tv_screens_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "tv_plays" (
    "screen_id" TEXT NOT NULL,
    "play_id" TEXT NOT NULL,
    "promo_id" TEXT NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tv_plays_pkey" PRIMARY KEY ("screen_id", "play_id")
);
CREATE INDEX "tv_plays_promo_id_idx" ON "tv_plays"("promo_id");
CREATE INDEX "tv_plays_screen_id_started_at_idx" ON "tv_plays"("screen_id", "started_at");
ALTER TABLE "tv_plays" ADD CONSTRAINT "tv_plays_screen_id_fkey" FOREIGN KEY ("screen_id") REFERENCES "tv_screens"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "tv_plays" ADD CONSTRAINT "tv_plays_promo_id_fkey" FOREIGN KEY ("promo_id") REFERENCES "venue_promos"("id") ON DELETE CASCADE ON UPDATE CASCADE;
