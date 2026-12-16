-- A ride or car stop the guest books with the provider. It carries no supply,
-- and a ride names its drop-off. The guest may report it booked, like a place.
ALTER TABLE "plan_items"
  ADD COLUMN "handoff_provider" TEXT,
  ADD COLUMN "handoff_label" TEXT,
  ADD COLUMN "handoff_lat" DOUBLE PRECISION,
  ADD COLUMN "handoff_lng" DOUBLE PRECISION;

ALTER TABLE "plan_items"
  ADD CONSTRAINT "plan_items_handoff_shape" CHECK (
    ("handoff_provider" IS NULL AND num_nonnulls("handoff_label", "handoff_lat", "handoff_lng") = 0)
    OR (
      "handoff_provider" IN ('uber', 'lyft', 'turo', 'zipcar', 'enterprise', 'hertz', 'avis')
      AND num_nonnulls("party_id", "coffee_reservation_id", "coffee_spot_id", "offer_id", "place_id") = 0
      AND "capability" = 'details'
      AND (
        ("handoff_provider" IN ('uber', 'lyft') AND num_nonnulls("handoff_label", "handoff_lat", "handoff_lng") = 3
          AND "handoff_lat" BETWEEN -90 AND 90 AND "handoff_lng" BETWEEN -180 AND 180)
        OR ("handoff_provider" NOT IN ('uber', 'lyft') AND num_nonnulls("handoff_label", "handoff_lat", "handoff_lng") = 0)
      )
    )
  );

ALTER TABLE "plan_items"
  DROP CONSTRAINT "plan_items_guest_booking_shape",
  ADD CONSTRAINT "plan_items_guest_booking_shape" CHECK (
    ("guest_booked_at" IS NULL OR "place_id" IS NOT NULL OR "handoff_provider" IS NOT NULL OR (
      "venue_id" IS NOT NULL AND "selection_key" IS NOT NULL
      AND "selection_key" = 'listedPlace:' || "venue_id"
      AND "capability" = 'details'
      AND num_nonnulls("party_id", "coffee_reservation_id", "coffee_spot_id", "offer_id") = 0
    )) AND ("guest_booked_for" IS NULL OR "guest_booked_at" IS NOT NULL)
  );
