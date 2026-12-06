-- A flight one member takes around a Plan, kept current from FlightAware.
-- Only its owner is reminded; the Plan sees it only while shared_with_plan is
-- true, which it is not by default. Re-running is a no-op.

CREATE TABLE IF NOT EXISTS "plan_flights" (
    "id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "ident" TEXT NOT NULL,
    "fa_flight_id" TEXT,
    "airline" TEXT,
    "origin_iata" TEXT NOT NULL,
    "origin_name" TEXT,
    "origin_time_zone" TEXT,
    "origin_lat" DOUBLE PRECISION,
    "origin_lng" DOUBLE PRECISION,
    "destination_iata" TEXT NOT NULL,
    "destination_name" TEXT,
    "destination_time_zone" TEXT,
    "destination_lat" DOUBLE PRECISION,
    "destination_lng" DOUBLE PRECISION,
    "international" BOOLEAN NOT NULL DEFAULT false,
    "scheduled_out" TIMESTAMP(3) NOT NULL,
    "scheduled_in" TIMESTAMP(3) NOT NULL,
    "estimated_out" TIMESTAMP(3),
    "estimated_in" TIMESTAMP(3),
    "actual_out" TIMESTAMP(3),
    "actual_in" TIMESTAMP(3),
    "gate_origin" TEXT,
    "terminal_origin" TEXT,
    "status" TEXT,
    "cancelled" BOOLEAN NOT NULL DEFAULT false,
    "shared_with_plan" BOOLEAN NOT NULL DEFAULT false,
    "notified_delay_mins" INTEGER,
    "notified_gate" TEXT,
    "checked_at" TIMESTAMP(3),
    "next_check_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "plan_flights_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "plan_flights_plan_id_user_id_ident_scheduled_out_key"
    ON "plan_flights"("plan_id", "user_id", "ident", "scheduled_out");
CREATE INDEX IF NOT EXISTS "plan_flights_next_check_at_idx" ON "plan_flights"("next_check_at");

DO $$ BEGIN
    ALTER TABLE "plan_flights" ADD CONSTRAINT "plan_flights_plan_id_fkey"
        FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    ALTER TABLE "plan_flights" ADD CONSTRAINT "plan_flights_user_id_fkey"
        FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
