/**
 * Fill PlanItem.venueId and arrivesAt where supply already states them.
 *
 * Not part of migrate deploy and not run at process start. Production, a
 * Render host, and any database on render.com are refused. Counts are the
 * only thing printed. A column that already has a value is not replaced, so
 * running it again changes nothing the first run wrote.
 *
 * This script does not take a backup. Take one first, yourself, against the
 * database you mean to update. Do not point DATABASE_URL at Render.
 *
 * From .augment/bytspot-api:
 *
 *   1. Confirm the host is not render.com, then copy the table:
 *        psql "$DATABASE_URL" -c 'CREATE TABLE plan_items_backup_YYYYMMDD AS TABLE plan_items;'
 *      Stop if that does not print CREATE TABLE.
 *   2. Count the writes without performing them:
 *        BYTSPOT_BACKFILL_PLAN_STOPS=1 npx tsx src/scripts/backfillPlanStops.ts --dry-run
 *   3. Apply the same fill. NODE_ENV must not be production, and RENDER must
 *      be unset:
 *        BYTSPOT_BACKFILL_PLAN_STOPS=1 npx tsx src/scripts/backfillPlanStops.ts
 *
 * To put the two columns back, before any later edit to those rows:
 *
 *   UPDATE plan_items AS live
 *   SET venue_id = backup.venue_id, arrives_at = backup.arrives_at
 *   FROM plan_items_backup_YYYYMMDD AS backup
 *   WHERE live.id = backup.id;
 */
export {};

process.env.BYTSPOT_RUNTIME = 'job';

function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'plan-stop backfill failed';
  return message.replace(/postgres(?:ql)?:\/\/\S+/gi, 'postgresql://***');
}

async function main(): Promise<void> {
  const { assertBackfillAllowed, backfillPlanStops, planStopStore } = await import('../services/planStops');
  assertBackfillAllowed(process.env);
  const dryRun = process.argv.includes('--dry-run');
  const { db } = await import('../lib/db');
  try {
    const report = await backfillPlanStops(planStopStore(db), { dryRun });
    console.log(JSON.stringify({ dryRun, ...report }));
  } finally {
    await db.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(safeMessage(error));
  process.exit(1);
});
