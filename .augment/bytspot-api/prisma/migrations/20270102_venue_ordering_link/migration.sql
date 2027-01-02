-- A restaurant's own online ordering page, opened and checked by a Bytspot
-- admin. The link and its check date travel together.
ALTER TABLE "venues" ADD COLUMN IF NOT EXISTS "ordering_url" TEXT;
ALTER TABLE "venues" ADD COLUMN IF NOT EXISTS "ordering_checked_at" TIMESTAMP(3);
DO $$ BEGIN
  ALTER TABLE "venues" ADD CONSTRAINT "venues_ordering_link_shape"
    CHECK (
      ("ordering_url" IS NULL AND "ordering_checked_at" IS NULL)
      OR ("ordering_url" ~ '^https://' AND "ordering_checked_at" IS NOT NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
