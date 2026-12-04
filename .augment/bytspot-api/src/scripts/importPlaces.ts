/**
 * Operator tool: list many places at once from a CSV.
 *
 * Each row is name,address[,provider,url]. The bot matches the name and
 * address to Google and saves only when exactly one result is the same place,
 * filing it under the Discover pill Google's type maps to. Anything unclear is
 * skipped and printed for a person to check. It never guesses.
 *
 *   BYTSPOT_API_URL   the API, default https://api.bytspot.app
 *   BYTSPOT_API_TOKEN a Bytspot admin's bearer token
 *   npm run places:import -- places.csv
 *   npm run places:import -- --dry-run places.csv   (match only, save nothing)
 */
import { readFileSync } from 'node:fs';

const API = (process.env.BYTSPOT_API_URL ?? 'https://api.bytspot.app').replace(/\/$/, '');
const TOKEN = process.env.BYTSPOT_API_TOKEN ?? '';
const BATCH = 25;

interface Entry { name: string; address: string; provider?: string; url?: string }

/** CSV with a header row. Commas inside quotes are part of the field. */
export function readPlaceCsv(text: string): Entry[] {
  const rows = text.replace(/\r\n/g, '\n').split('\n').filter((line) => line.trim());
  const header = splitCsv(rows[0] ?? '').map((cell) => cell.toLowerCase());
  const at = (name: string) => header.indexOf(name);
  return rows.slice(1).map((line) => {
    const cells = splitCsv(line);
    const entry: Entry = { name: cells[at('name')] ?? '', address: cells[at('address')] ?? '' };
    const provider = cells[at('provider')];
    const url = cells[at('url')];
    if (provider) entry.provider = provider;
    if (url) entry.url = url;
    return entry;
  }).filter((entry) => entry.name && entry.address);
}

function splitCsv(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let quoted = false;
  for (const char of line) {
    if (char === '"') { quoted = !quoted; continue; }
    if (char === ',' && !quoted) { cells.push(current.trim()); current = ''; continue; }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

async function send(entries: Entry[], dryRun: boolean): Promise<{ saved: number; results: { name: string; outcome: string; detail?: string }[] }> {
  const response = await fetch(`${API}/trpc/admin.places.importBatch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ json: { entries, dryRun } }),
  });
  if (!response.ok) throw new Error(`Import failed with HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  const body = await response.json() as { result?: { data?: { json?: { saved: number; results: { name: string; outcome: string; detail?: string }[] } } } };
  const data = body.result?.data?.json;
  if (!data) throw new Error('Import returned no result.');
  return data;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const file = args.find((arg) => !arg.startsWith('--'));
  if (!file) throw new Error('Give a CSV file: npm run places:import -- places.csv');
  if (!TOKEN) throw new Error('Set BYTSPOT_API_TOKEN to a Bytspot admin token.');
  const entries = readPlaceCsv(readFileSync(file, 'utf8'));
  console.log(`${entries.length} places${dryRun ? ' (dry run, nothing saved)' : ''}.`);
  let saved = 0;
  for (let start = 0; start < entries.length; start += BATCH) {
    const report = await send(entries.slice(start, start + BATCH), dryRun);
    saved += report.saved;
    for (const row of report.results) console.log(`${row.outcome === 'saved' ? 'saved ' : 'skip  '} ${row.name}${row.detail ? ` — ${row.detail}` : ''}`);
  }
  console.log(`Saved ${saved} of ${entries.length}. Review the skipped rows and add those by hand.`);
}

if (process.argv[1] && process.argv[1].endsWith('importPlaces.ts')) {
  main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
}
