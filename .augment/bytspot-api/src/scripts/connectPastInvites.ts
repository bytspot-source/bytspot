/**
 * One-time: makes friends of members who joined with an invite before joining
 * did that by itself. Sends nothing and prints counts only.
 *
 *   node dist/scripts/connectPastInvites.js --before=2026-12-28T00:00:00Z --dry-run
 *   node dist/scripts/connectPastInvites.js --before=2026-12-28T00:00:00Z
 *
 * `--before` is when the release that connects new members went live.
 */
export {};

process.env.BYTSPOT_RUNTIME = 'job';

async function main(): Promise<void> {
  const raw = process.argv.find((arg) => arg.startsWith('--before='))?.slice('--before='.length);
  const before = new Date(raw ?? '');
  if (Number.isNaN(before.getTime()) || before > new Date()) throw new Error('--before must be a past ISO date.');
  const dryRun = process.argv.includes('--dry-run');
  const { connectPastInvites } = await import('../services/friends');
  const { db } = await import('../lib/db');
  try {
    console.log(`PAST_INVITES ${JSON.stringify({ dryRun, ...await connectPastInvites({ before, dryRun }) })}`);
  } finally {
    await db.$disconnect();
  }
}

main().then(() => process.exit(0)).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'connecting past invites failed';
  console.error(message.replace(/postgres(?:ql)?:\/\/\S+/gi, 'postgresql://***'));
  process.exit(1);
});
