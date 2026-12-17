import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { db } from '../lib/db';
import {
  BandRangeRefused,
  BandRefused,
  NOT_A_SERIAL,
  acceptTap,
  bandRange,
  bandRuns,
  parseBandSerial,
  secureChip,
  type SecureBandInput,
  type SecureStep,
} from '../vendor/bands';

/**
 * Bands and event fobs a host uses at their own parties, with no business
 * behind them. Bytspot assigns a range of serials to a host; the host activates
 * each one as a band or an event fob and secures its chip from Party Control.
 * At the door a band is linked to one guest of one party from that guest's
 * pass, and a later tap finds them. The link ends when the party does.
 */

export const HOST_BAND_FORMS = ['band', 'event_fob'] as const;
export type HostBandForm = (typeof HOST_BAND_FORMS)[number];
export type HostBandState = 'assigned' | 'active' | 'lost';

const NOUN: Record<HostBandForm, string> = { band: 'band', event_fob: 'event fob' };

export const activateHostBandInput = z.object({
  band: z.string().trim().min(1).max(300),
  form: z.enum(HOST_BAND_FORMS),
}).strict();

export interface HostBandDto {
  id: string;
  serial: string;
  form: HostBandForm;
  state: HostBandState;
  activatedAt: string | null;
  lostAt: string | null;
  /** First name of the guest it is linked to now. */
  holder: string | null;
  /** The party that link is for. */
  partyId: string | null;
  partyTitle: string | null;
  linkedUntil: string | null;
  /** Its chip makes a fresh code on every tap, and the door checks it. */
  secured: boolean;
}

const INCLUDE = { holder: { select: { name: true } }, party: { select: { title: true } } } as const;
type HostBandRow = Prisma.HostBandGetPayload<{ include: typeof INCLUDE }>;

function hostBandForm(raw: string): HostBandForm {
  return raw === 'event_fob' ? 'event_fob' : 'band';
}

function hostBandState(raw: string): HostBandState {
  return raw === 'active' || raw === 'lost' ? raw : 'assigned';
}

/** The guest a band is linked to now, or null once its party has ended. */
export function hostBandHolder(row: { holderUserId: string | null; linkedUntil: Date | null }, now: Date): string | null {
  return row.holderUserId && row.linkedUntil && row.linkedUntil > now ? row.holderUserId : null;
}

export function toHostBandDto(row: HostBandRow, now: Date = new Date()): HostBandDto {
  const linked = hostBandHolder(row, now) !== null;
  return {
    id: row.id,
    serial: row.serial,
    form: hostBandForm(row.form),
    state: hostBandState(row.state),
    activatedAt: row.activatedAt?.toISOString() ?? null,
    lostAt: row.lostAt?.toISOString() ?? null,
    holder: linked ? row.holder?.name?.trim().split(/\s+/)[0] || 'Guest' : null,
    partyId: linked ? row.partyId : null,
    partyTitle: linked ? row.party?.title ?? null : null,
    linkedUntil: linked ? row.linkedUntil!.toISOString() : null,
    secured: Boolean(row.securedAt),
  };
}

function overlap(serials: string[], whose: string): string {
  const sorted = [...serials].sort();
  const shown = sorted.slice(0, 5).join(', ');
  return `${sorted.length === 1 ? 'This band belongs' : `${sorted.length} of these bands belong`} to ${whose}: ${shown}${sorted.length > 5 ? '…' : '.'}`;
}

/**
 * Assigns a range to one host. Refused whole if any band in it belongs to a
 * business or another host, so a typo cannot quietly split a range.
 */
export async function assignHostBands(hostUserId: string, adminUserId: string, from: unknown, to: unknown) {
  const serials = bandRange(from, to);
  const [businesses, hosts] = await Promise.all([
    db.vendorBand.findMany({ where: { serial: { in: serials } }, select: { serial: true } }),
    db.hostBand.findMany({ where: { serial: { in: serials } }, select: { serial: true, hostUserId: true } }),
  ]);
  if (businesses.length) throw new BandRangeRefused(overlap(businesses.map((row) => row.serial), 'a business'));
  const elsewhere = hosts.filter((row) => row.hostUserId !== hostUserId).map((row) => row.serial);
  if (elsewhere.length) throw new BandRangeRefused(overlap(elsewhere, 'another host'));
  const { count } = await db.hostBand.createMany({
    data: serials.map((serial) => ({ serial, hostUserId, assignedByUserId: adminUserId })),
    skipDuplicates: true,
  });
  return { added: count, alreadyHere: serials.length - count };
}

/** Takes back bands in a range that the host never activated. Active and lost bands stay. */
export async function releaseHostBands(hostUserId: string, from: unknown, to: unknown) {
  const serials = bandRange(from, to);
  const held = await db.hostBand.count({ where: { hostUserId, serial: { in: serials } } });
  const { count } = await db.hostBand.deleteMany({ where: { hostUserId, serial: { in: serials }, state: 'assigned' } });
  return { released: count, kept: held - count };
}

export interface HostBandSummary {
  hostUserId: string;
  email: string;
  name: string | null;
  total: number;
  active: number;
  lost: number;
  ranges: string[];
}

/** What each host holds, for the admin list. */
export async function hostBandSummaries(): Promise<HostBandSummary[]> {
  const rows = await db.hostBand.findMany({
    select: { serial: true, state: true, hostUserId: true, host: { select: { email: true, name: true } } },
    orderBy: { serial: 'asc' },
  });
  const byHost = new Map<string, { email: string; name: string | null; serials: string[]; active: number; lost: number }>();
  for (const row of rows) {
    const entry = byHost.get(row.hostUserId) ?? { email: row.host.email, name: row.host.name, serials: [], active: 0, lost: 0 };
    entry.serials.push(row.serial);
    if (row.state === 'active') entry.active += 1;
    if (row.state === 'lost') entry.lost += 1;
    byHost.set(row.hostUserId, entry);
  }
  return [...byHost.entries()]
    .map(([hostUserId, entry]) => ({
      hostUserId, email: entry.email, name: entry.name,
      total: entry.serials.length, active: entry.active, lost: entry.lost, ranges: bandRuns(entry.serials),
    }))
    .sort((a, b) => a.email.localeCompare(b.email));
}

export async function listHostBands(hostUserId: string, now: Date = new Date()): Promise<HostBandDto[]> {
  const rows = await db.hostBand.findMany({ where: { hostUserId }, include: INCLUDE, orderBy: { serial: 'asc' } });
  return rows.map((row) => toHostBandDto(row, now));
}

async function ownBand(hostUserId: string, raw: string): Promise<HostBandRow> {
  const serial = parseBandSerial(raw);
  if (!serial) throw new BandRefused([NOT_A_SERIAL]);
  // Anyone else's band reads as unknown, so serials cannot be probed.
  const band = await db.hostBand.findFirst({ where: { serial, hostUserId }, include: INCLUDE });
  if (!band) throw new BandRefused([`${serial} is not one of your bands`], 404);
  return band;
}

/**
 * Activates a band as a band or an event fob. Activating it again with the
 * same form is not an error; a band linked to a guest keeps its form until its
 * party ends.
 */
export async function activateHostBand(hostUserId: string, input: z.infer<typeof activateHostBandInput>, now: Date = new Date()) {
  const band = await ownBand(hostUserId, input.band);
  if (band.state === 'lost') throw new BandRefused([`${band.serial} was marked lost and cannot be used again`]);
  if (band.state === 'active' && band.form === input.form) return { band: toHostBandDto(band, now), alreadyActive: true };
  if (band.state === 'active' && hostBandHolder(band, now)) {
    throw new BandRefused([`${band.serial} is linked to a guest until the party ends, so it stays a ${NOUN[hostBandForm(band.form)]} for now`]);
  }
  const { count } = await db.hostBand.updateMany({
    where: { id: band.id, hostUserId, state: { not: 'lost' } },
    data: { state: 'active', form: input.form, activatedAt: band.activatedAt ?? now },
  });
  if (count === 0) throw new BandRefused([`${band.serial} was marked lost and cannot be used again`]);
  return { band: toHostBandDto(await db.hostBand.findUniqueOrThrow({ where: { id: band.id }, include: INCLUDE }), now), alreadyActive: false };
}

/** Stops a band opening anything, for good. */
export async function markHostBandLost(hostUserId: string, id: string, now: Date = new Date()): Promise<HostBandDto> {
  const { count } = await db.hostBand.updateMany({ where: { id, hostUserId, state: { not: 'lost' } }, data: { state: 'lost', lostAt: now } });
  const row = await db.hostBand.findFirst({ where: { id, hostUserId }, include: INCLUDE });
  if (!row) throw new BandRefused(['That band is not one of yours'], 404);
  if (count === 0 && row.state !== 'lost') throw new BandRefused(['That did not go through. Try again']);
  return toHostBandDto(row, now);
}

/** One round of securing a host's band, the same way a business's is secured. */
export async function secureHostBand(hostUserId: string, input: SecureBandInput, now: Date = new Date()): Promise<SecureStep | { band: HostBandDto }> {
  const step = await secureChip({
    key: `host:${hostUserId}`,
    find: (serial) => db.hostBand.findFirst({ where: { serial, hostUserId }, select: { id: true, state: true, securedAt: true } }),
    notFound: (serial) => `${serial} is not one of your bands`,
    markSecured: async (id, tap, at) => {
      await db.hostBand.updateMany({
        where: { id, hostUserId, state: { not: 'lost' }, securedAt: null },
        data: { sunUid: tap.uid, sunCounter: tap.counter, securedAt: at },
      });
      return Boolean((await db.hostBand.findUniqueOrThrow({ where: { id }, select: { securedAt: true } })).securedAt);
    },
  }, input, now);
  if ('apdus' in step) return step;
  return { band: toHostBandDto(await db.hostBand.findUniqueOrThrow({ where: { id: step.securedId }, include: INCLUDE }), now) };
}

/** An active band of this host, with its tap accepted, or the refusal the door shows. */
async function hostBandAtTheDoor(hostUserId: string, raw: string, now: Date): Promise<HostBandRow> {
  const band = await ownBand(hostUserId, raw);
  const noun = NOUN[hostBandForm(band.form)];
  if (band.state === 'lost') throw new BandRefused([`${band.serial} was marked lost. Scan the guest's pass instead`]);
  if (band.state !== 'active') throw new BandRefused([`${band.serial} is not set up yet. Set it up under Bands in Party Control`]);
  return acceptTap(band, raw, noun, now, false, async (expected, data) => (await db.hostBand.updateMany({
    where: {
      id: band.id,
      state: 'active',
      sunUid: expected.sunUid ?? null,
      sunCounter: expected.sunCounter == null ? null : { lt: data.sunCounter },
    },
    data,
  })).count);
}

/**
 * Links a tapped band to an admitted guest of the party, until the party ends.
 * Linking the same guest again keeps the link; a band linked to someone else
 * for a party that has not ended is refused.
 */
export async function linkHostBand(input: {
  hostUserId: string;
  partyId: string;
  partyEndsAt: Date;
  guestUserId: string;
  band: string;
  now?: Date;
}): Promise<HostBandDto> {
  const now = input.now ?? new Date();
  if (input.partyEndsAt <= now) throw new BandRefused(['This party has ended, so a band cannot be linked to it']);
  const band = await hostBandAtTheDoor(input.hostUserId, input.band, now);
  const noun = NOUN[hostBandForm(band.form)];
  const holder = hostBandHolder(band, now);
  if (holder === input.guestUserId && band.partyId === input.partyId) return toHostBandDto(band, now);
  if (holder) throw new BandRefused([`${band.serial} is linked to another guest. Give this guest another ${noun}`]);
  const { count } = await db.hostBand.updateMany({
    where: { id: band.id, hostUserId: input.hostUserId, state: 'active', holderUserId: band.holderUserId, linkedUntil: band.linkedUntil },
    data: { holderUserId: input.guestUserId, partyId: input.partyId, linkedAt: now, linkedUntil: input.partyEndsAt },
  });
  if (count === 0) throw new BandRefused(['That did not go through. Try again']);
  return toHostBandDto(await db.hostBand.findUniqueOrThrow({ where: { id: band.id }, include: INCLUDE }), now);
}

/** The guest a tapped band is linked to for this party, or the refusal the door shows. */
export async function guestForHostBand(input: { hostUserId: string; partyId: string; band: string; now?: Date }) {
  const now = input.now ?? new Date();
  const band = await hostBandAtTheDoor(input.hostUserId, input.band, now);
  const holder = hostBandHolder(band, now);
  if (!holder || band.partyId !== input.partyId) {
    const noun = NOUN[hostBandForm(band.form)];
    throw new BandRefused([`${band.serial} is not linked to a guest of this party. Scan the guest's pass, then tap the ${noun} to link it`]);
  }
  return { band: toHostBandDto(band, now), guestUserId: holder };
}
