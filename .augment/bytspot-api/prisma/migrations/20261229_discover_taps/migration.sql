-- Growth tab: how often each Discover pill is opened, and a card tapped under it. Pill, kind and time only.
CREATE TABLE "discover_taps" (
  "id" TEXT NOT NULL,
  "rail" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "tapped_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "discover_taps_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "discover_taps_rail" CHECK ("rail" IN ('explore', 'eat_drink', 'shop_style', 'experience', 'social', 'events', 'wellness', 'create_learn', 'nightlife', 'stay', 'move', 'celebrate', 'services')),
  CONSTRAINT "discover_taps_kind" CHECK ("kind" IN ('open', 'card'))
);
CREATE INDEX "discover_taps_tapped_at_idx" ON "discover_taps"("tapped_at");

-- Activities show in Discover too.
ALTER TABLE "venue_promo_events" DROP CONSTRAINT IF EXISTS "venue_promo_events_surface_check";
ALTER TABLE "venue_promo_events" ADD CONSTRAINT "venue_promo_events_surface_check" CHECK ("surface" IN ('home', 'map', 'discover', 'link', 'tv'));
