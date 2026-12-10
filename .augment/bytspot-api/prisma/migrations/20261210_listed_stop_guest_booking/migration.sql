-- A manual listing has a venue, never a synthetic Google place ID. Permit a
-- guest's external-booking report on that exact details reference only. Keep
-- the original rules for Google references and the report/time pairing.
ALTER TABLE "plan_items"
  DROP CONSTRAINT "plan_items_guest_booking_shape",
  ADD CONSTRAINT "plan_items_guest_booking_shape" CHECK (
    ("guest_booked_at" IS NULL OR "place_id" IS NOT NULL OR (
      "venue_id" IS NOT NULL AND "selection_key" IS NOT NULL
      AND "selection_key" = 'listedPlace:' || "venue_id"
      AND "capability" = 'details'
      AND num_nonnulls("party_id", "coffee_reservation_id", "coffee_spot_id", "offer_id") = 0
    )) AND ("guest_booked_for" IS NULL OR "guest_booked_at" IS NOT NULL)
  );
