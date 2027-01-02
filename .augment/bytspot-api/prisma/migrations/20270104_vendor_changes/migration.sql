-- A change an approved business asked for (its name, or a place) that guests
-- do not see until a Bytspot admin approves it.
CREATE TABLE "vendor_changes" (
  "id" TEXT NOT NULL,
  "seller_id" TEXT NOT NULL,
  "location_id" TEXT,
  "kind" TEXT NOT NULL,
  "data" JSONB NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'pending',
  "note" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decided_at" TIMESTAMP(3),
  "decided_by_user_id" TEXT,
  CONSTRAINT "vendor_changes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "vendor_changes_kind" CHECK ("kind" IN ('name', 'place')),
  CONSTRAINT "vendor_changes_state" CHECK ("state" IN ('pending', 'approved', 'rejected', 'withdrawn')),
  CONSTRAINT "vendor_changes_seller_id_fkey" FOREIGN KEY ("seller_id") REFERENCES "vendor_sellers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "vendor_changes_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "vendor_locations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "vendor_changes_seller_id_state_idx" ON "vendor_changes"("seller_id", "state");
