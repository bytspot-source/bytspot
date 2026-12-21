ALTER TABLE "plans"
  ADD COLUMN IF NOT EXISTS "shared_estimate_cents" INTEGER,
  ADD COLUMN IF NOT EXISTS "each_estimate_cents" INTEGER;
