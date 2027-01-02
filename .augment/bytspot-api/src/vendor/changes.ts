import type { Prisma, VendorChange, VendorLocation, VendorSeller } from '@prisma/client';
import { z } from 'zod';
import { db } from '../lib/db';
import { VendorDecisionRefused, cleanReason } from './adminDecisions';

/**
 * What an admin approved is who a business is and where it is. Once approved,
 * a new name, address, pin or place waits here for an admin; guests keep seeing
 * the approved details, so a busy restaurant is never taken down by an edit.
 * Phone, website, hours and travel distance still change at once.
 */
export const MAX_PENDING_PLACES = 10;

const nameData = z.object({ legalName: z.string().min(1) });
const placeData = z.object({
  label: z.string().min(1), kind: z.string().min(1), address: z.string().nullable(),
  lat: z.number(), lng: z.number(), radiusMiles: z.number().nullable(), timezone: z.string().nullable(),
  phone: z.string().nullable(), website: z.string().nullable(), state: z.enum(['ACTIVE', 'DRAFT']).optional(),
});
export type PlaceFields = Omit<z.infer<typeof placeData>, 'state'>;

export interface PendingChangeDto {
  id: string;
  kind: 'name' | 'place';
  /** Absent for the name, and for a place that is not added yet. */
  locationId?: string;
  legalName?: string;
  label?: string;
  address?: string;
  createdAt: string;
}

/** Whether an admin has already approved who this business is. */
export function isReviewed(seller: Pick<VendorSeller, 'approvedAt' | 'state'>): boolean {
  return Boolean(seller.approvedAt) || seller.state === 'ACTIVE';
}

/** The parts of a place an admin checks: what it is called and where it is. */
export function placeIdentityChanged(before: Pick<VendorLocation, 'label' | 'kind' | 'address' | 'lat' | 'lng'>, after: PlaceFields): boolean {
  return before.label !== after.label || before.kind !== after.kind || (before.address ?? null) !== after.address
    || before.lat !== after.lat || before.lng !== after.lng;
}

export function changeDto(change: Pick<VendorChange, 'id' | 'kind' | 'locationId' | 'data' | 'createdAt'>): PendingChangeDto {
  const base = { id: change.id, createdAt: change.createdAt.toISOString() };
  if (change.kind === 'name') return { ...base, kind: 'name', legalName: nameData.parse(change.data).legalName };
  const place = placeData.parse(change.data);
  return { ...base, kind: 'place', locationId: change.locationId ?? undefined, label: place.label, address: place.address ?? undefined };
}

export async function pendingChanges(sellerId: string): Promise<PendingChangeDto[]> {
  const rows = await db.vendorChange.findMany({ where: { sellerId, state: 'pending' }, orderBy: { createdAt: 'asc' } });
  return rows.map(changeDto);
}

/**
 * Asks for a change. A newer ask for the same thing replaces the older one as
 * a new row, so an admin can only ever approve exactly what they were shown.
 * True when nothing was waiting before, so the team is told once.
 */
async function ask(sellerId: string, target: { kind: 'name' | 'place'; locationId?: string }, data: Prisma.InputJsonObject): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const newPlace = target.kind === 'place' && !target.locationId;
    let replaced = 0;
    if (!newPlace) {
      replaced = (await tx.vendorChange.updateMany({
        where: { sellerId, kind: target.kind, locationId: target.locationId ?? null, state: 'pending' },
        data: { state: 'withdrawn', decidedAt: new Date() },
      })).count;
    } else if (await tx.vendorChange.count({ where: { sellerId, kind: 'place', locationId: null, state: 'pending' } }) >= MAX_PENDING_PLACES) {
      throw new VendorDecisionRefused('Bytspot is still checking your other new places. Wait for those first.', 'CONFLICT');
    }
    await tx.vendorChange.create({ data: { sellerId, kind: target.kind, locationId: target.locationId ?? null, data } });
    return replaced === 0;
  });
}

export function askName(sellerId: string, legalName: string): Promise<boolean> {
  return ask(sellerId, { kind: 'name' }, { legalName });
}

export function askPlace(sellerId: string, locationId: string | undefined, fields: PlaceFields, state?: 'ACTIVE' | 'DRAFT'): Promise<boolean> {
  return ask(sellerId, { kind: 'place', locationId }, { ...fields, ...(state ? { state } : {}) });
}

/** The owner takes back an ask nobody has decided. */
export async function withdrawChange(sellerId: string, id: string): Promise<boolean> {
  const { count } = await db.vendorChange.updateMany({ where: { id, sellerId, state: 'pending' }, data: { state: 'withdrawn', decidedAt: new Date() } });
  return count > 0;
}

/** An admin's answer. Approving applies exactly the change shown, or nothing. */
export async function decideChange(id: string, approve: boolean, note: string | null, actorId: string): Promise<{ sellerId: string; change: PendingChangeDto; note: string | null }> {
  const change = await db.vendorChange.findUnique({ where: { id }, include: { seller: { select: { state: true } } } });
  if (!change || change.seller.state === 'CLOSED') throw new VendorDecisionRefused('No such change.', 'NOT_FOUND');
  const reason = cleanReason(note);
  await db.$transaction(async (tx) => {
    const decided = await tx.vendorChange.updateMany({
      where: { id, state: 'pending' },
      data: { state: approve ? 'approved' : 'rejected', note: reason, decidedAt: new Date(), decidedByUserId: actorId },
    });
    if (decided.count !== 1) throw new VendorDecisionRefused('The business changed or withdrew this. Refresh and look again.', 'CONFLICT');
    if (!approve) return;
    if (change.kind === 'name') {
      await tx.vendorSeller.update({ where: { id: change.sellerId }, data: nameData.parse(change.data) });
      return;
    }
    const { state, phone, website, ...place } = placeData.parse(change.data);
    if (!change.locationId) {
      await tx.vendorLocation.create({ data: { ...place, phone, website, sellerId: change.sellerId, state: state ?? 'ACTIVE' } });
      return;
    }
    // Phone and website changed at once when they were saved, so a newer one is not put back.
    const moved = await tx.vendorLocation.updateMany({ where: { id: change.locationId, sellerId: change.sellerId, state: { not: 'CLOSED' } }, data: place });
    if (moved.count !== 1) throw new VendorDecisionRefused('That place is closed.', 'CONFLICT');
  });
  return { sellerId: change.sellerId, change: changeDto(change), note: reason };
}
