-- Bands and event fobs a host uses at their own parties. A serial is held by
-- a business (vendor_bands) or a host (host_bands), never both; the API checks
-- both tables when assigning.
-- CreateTable
CREATE TABLE "host_bands" (
    "id" TEXT NOT NULL,
    "serial" TEXT NOT NULL,
    "host_user_id" TEXT NOT NULL,
    "form" TEXT NOT NULL DEFAULT 'band',
    "state" TEXT NOT NULL DEFAULT 'assigned',
    "assigned_by_user_id" TEXT NOT NULL,
    "activated_at" TIMESTAMP(3),
    "lost_at" TIMESTAMP(3),
    "holder_user_id" TEXT,
    "party_id" TEXT,
    "linked_at" TIMESTAMP(3),
    "linked_until" TIMESTAMP(3),
    "sun_uid" TEXT,
    "sun_counter" INTEGER,
    "secured_at" TIMESTAMP(3),
    "last_tap_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "host_bands_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "host_bands_serial_key" ON "host_bands"("serial");

-- CreateIndex
CREATE INDEX "host_bands_host_user_id_state_idx" ON "host_bands"("host_user_id", "state");

-- CreateIndex
CREATE INDEX "host_bands_party_id_holder_user_id_idx" ON "host_bands"("party_id", "holder_user_id");

-- AddForeignKey
ALTER TABLE "host_bands" ADD CONSTRAINT "host_bands_host_user_id_fkey" FOREIGN KEY ("host_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "host_bands" ADD CONSTRAINT "host_bands_holder_user_id_fkey" FOREIGN KEY ("holder_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "host_bands" ADD CONSTRAINT "host_bands_party_id_fkey" FOREIGN KEY ("party_id") REFERENCES "parties"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- A host band is a band or an event fob. A link's end needs its start; deleting
-- the guest or the party clears those columns, so nothing stricter is checked.
ALTER TABLE "host_bands"
  ADD CONSTRAINT "host_bands_form_check" CHECK ("form" IN ('band', 'event_fob')),
  ADD CONSTRAINT "host_bands_state_check" CHECK ("state" IN ('assigned', 'active', 'lost')),
  ADD CONSTRAINT "host_bands_link_shape" CHECK ("linked_until" IS NULL OR "linked_at" IS NOT NULL);
