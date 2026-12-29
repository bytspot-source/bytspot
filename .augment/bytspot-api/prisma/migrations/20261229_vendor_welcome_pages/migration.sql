-- A host's welcome page for guests staying at one of their places, opened from
-- a printed QR code. The Wi-Fi password is never stored.
CREATE TABLE "vendor_welcome_pages" (
    "id" TEXT NOT NULL,
    "seller_id" TEXT NOT NULL,
    "location_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "welcome" TEXT,
    "check_in" TEXT,
    "house_rules" TEXT,
    "check_out" TEXT,
    "phone" TEXT,
    "favorites" JSONB NOT NULL DEFAULT '[]',
    "published" BOOLEAN NOT NULL DEFAULT false,
    "views" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_welcome_pages_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "vendor_welcome_pages_location_id_key" ON "vendor_welcome_pages"("location_id");
CREATE UNIQUE INDEX "vendor_welcome_pages_code_key" ON "vendor_welcome_pages"("code");
CREATE INDEX "vendor_welcome_pages_seller_id_idx" ON "vendor_welcome_pages"("seller_id");
ALTER TABLE "vendor_welcome_pages" ADD CONSTRAINT "vendor_welcome_pages_seller_id_fkey" FOREIGN KEY ("seller_id") REFERENCES "vendor_sellers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "vendor_welcome_pages" ADD CONSTRAINT "vendor_welcome_pages_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "vendor_locations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
