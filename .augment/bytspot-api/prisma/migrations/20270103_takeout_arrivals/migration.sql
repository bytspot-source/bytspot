-- One "I'm heading out" message to a restaurant. Kept so a repeated tap never
-- messages it twice; no order name and no location.
CREATE TABLE "takeout_arrivals" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "venue_id" TEXT NOT NULL,
  "drive_minutes" INTEGER NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "takeout_arrivals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "takeout_arrivals_drive_minutes" CHECK ("drive_minutes" BETWEEN 1 AND 180),
  CONSTRAINT "takeout_arrivals_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "takeout_arrivals_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "takeout_arrivals_user_id_venue_id_created_at_idx" ON "takeout_arrivals"("user_id", "venue_id", "created_at");
