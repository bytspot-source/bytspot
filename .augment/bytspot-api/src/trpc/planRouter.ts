import { coarseCoordinate } from '../lib/geoPrivacy';
import { createHash, randomBytes } from 'crypto';
import { TRPCError } from '@trpc/server';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { db } from '../lib/db';
import { blockedUserIds, isBlockedBetween } from '../services/safety';
import { serializableTransaction, serializableTransactionWithRetry } from '../lib/transactions';
import { membershipTierRank, meetsRequiredMembershipTier } from '../lib/membershipTier';
import { bookableCreateData, capabilityForAccessMode, coffeeToBookableSnapshot, googlePlaceToBookableSnapshot, listedPlaceToBookableSnapshot, partyToBookableSnapshot, type BookableSnapshot } from '../services/bookableProjection';
import { rankPrimePath } from '../services/primePath';
import { hostDiscoveryTags } from '../services/hostTaxonomy';
import { candidatesFromPlan, candidatesFromDiscovery, dayPartForNeed, discoverablePartyWhere, filterDiscoverableParties, partySessionPriceFloors, type PartyFacts, type PlanItemFacts, type PrimePathTiming, type DiscoverablePartyFacts } from '../services/primePathCandidates';
import { latestCrowdByVenue } from '../services/latestCrowd';
import { boundingBoxWhere } from '../services/geoBox';
import { legsForPlan, sequenceForAppend, type PlanLegSource } from '../services/planLegs';
import { stampForPlanItem } from '../services/planStops';
import { mediaUrl as vendorMediaUrl } from '../vendor/media';
import { linkedVendorMedia } from '../services/venueMedia';
import { listedBooking, listedCover, listedStopsInput, listedVenueSelect, listPlanStops, planVenueSelect, publicListing, publicListingWhere, stopContact, type ListedVenue } from '../services/planListedStops';
import { listedStopNeed } from '../services/discoveryTaxonomy';
import { googleIdentity } from '../services/conciergeDiscovery';
import { derivePlanHeadcount } from '../services/planHeadcount';
import { planFeasibility } from '../services/planFeasibility';
import { buildItinerary, openAt, type ItineraryStopInput, type TimeSource } from '../services/itinerary';
import { providerForUrl, stopBooking } from '../services/bookingProviders';
import { areaTimeZone } from '../services/areaTimeZone';
import { ensureTableBookingLinks, tableBookingLinkFor } from '../services/tableBookingLinks';
import { protectedProcedure, rateLimitMiddleware, router } from './trpc';
import { resolveCardFacts, resolvePlaceContact, resolvePlaceHours, resolvePlaceLocation } from './placesRouter';
import { partyCovers, posterSelect, posterURL } from '../services/partyCovers';
import { dispatchPlanChanged, dispatchPlanDecided, dispatchPlanInvited, dispatchPlanItemAdded, dispatchPlanJoined, type PlanChange } from '../services/planAlerts';
import { filteredText } from '../lib/contentFilter';
import { claimPlanInvite, settleReferralsQuietly } from '../services/referrals';
import { connectInvitedMemberQuietly } from '../services/friends';
import { CAR_PROVIDERS, HANDOFF_NEED, RIDE_PROVIDERS, carTitle, handoffView, rideTitle } from '../services/planHandoffs';

/**
 * Plan — the control plane.
 *
 * A Plan is a structured representation of user intent that Bytspot
 * progressively turns into an executable real-world experience. It holds no
 * inventory and no money; it only references them.
 *
 * Three confirmations, three owners, never collapsed:
 *   - the creator confirms the Plan,
 *   - each participant confirms their own attendance,
 *   - a booking confirms inventory.
 *
 * Because nothing about a confirmed Plan costs anything, no participant quorum
 * gates it. What costs something — a hold, a payment — carries its own consent.
 */

const PROPOSED_PLAN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** A confirmed Plan with a start and no stated end is over this long after it starts. */
export const PLAN_DEFAULT_LENGTH_MS = 12 * 60 * 60 * 1000;
/** Clock skew a client may carry when it sends a start of "now". */
const PAST_START_GRACE_MS = 60 * 1000;

const PARTICIPANT_RESPONSES = ['accepted', 'maybe', 'declined'] as const;

/** A Plan is a coordination object, not a mailing list. */
const MAX_PLAN_PARTICIPANTS = 50;

/**
 * Capability is a fact about who controls fulfilment, so it is derived from the
 * room, never accepted from the caller. A room Bytspot settles is bookable; one
 * that only forwards a request is requestable; anything with no room behind it
 * is a reference the user resolves themselves.
 */
export { capabilityForAccessMode } from '../services/bookableProjection';

/**
 * Phase 2: the same rule generalized across supply kinds. A coffee
 * reservation is a hold ask, not a payment, so it derives to `request`.
 * Neither supply present is a reference the user resolves themselves.
 */
export function capabilityForSupply(supply: { party?: { accessMode: string } | null; reservation?: unknown }): 'book' | 'request' | 'details' {
  if (supply.party) return capabilityForAccessMode(supply.party.accessMode);
  if (supply.reservation) return 'request';
  return 'details';
}

type PlanRecord = {
  lifecycle: string;
  startsAt: Date | null;
  endsAt: Date | null;
  expiresAt: Date | null;
  needs: string[];
};
type ParticipantRecord = { status: string };
type ItemRecord = { needKind: string; status: string; capability?: string; partyId?: string | null; coffeeSpotId?: string | null; coffeeReservation?: { status: string } | null };

/**
 * Booked is derived from the supply, never taken from a stored flag alone: a
 * Plan may only claim an item is booked when the execution layer actually
 * settled the thing behind it. A details reference is never booked — the user
 * resolves it themselves. A coffee hold is booked once its reservation is
 * confirmed. An explicit stored `booked` is still honored so a future
 * settlement write (or the detach guard) has a durable terminal to point at.
 *
 * Party-backed booking derives from the guest's granted access. The settling
 * identity is the Plan creator (exactly right for a Plan of one; the reasonable
 * reading for a shared Plan, whose supply the creator attached), passed in as
 * the set of that creator's granted partyIds so this stays a pure function.
 */
export function itemIsBooked(item: ItemRecord, bookedPartyIds?: ReadonlySet<string>): boolean {
  if (item.status === 'cancelled') return false;
  if (item.coffeeSpotId) return false; // An unreserved selection guarantees nothing.
  if (item.capability === 'details') return false;
  if (item.status === 'booked') return true;
  if (item.partyId && bookedPartyIds?.has(item.partyId)) return true;
  if (item.coffeeReservation?.status === 'confirmed') return true;
  return false;
}

/** When a confirmed Plan is over: its stated end, else a default length after its start. */
export function planEffectiveEnd(plan: { startsAt: Date | null; endsAt: Date | null }): Date | null {
  if (plan.endsAt) return plan.endsAt;
  return plan.startsAt ? new Date(plan.startsAt.getTime() + PLAN_DEFAULT_LENGTH_MS) : null;
}

/** When the Plan and its invite link stop working, or null when nothing ends it. */
export function planClosesAt(plan: PlanRecord): Date | null {
  if (plan.lifecycle === 'proposed') return plan.expiresAt;
  if (plan.lifecycle === 'confirmed') return planEffectiveEnd(plan);
  return null;
}

/** A proposed Plan that ran out of time is expired on read; there is no sweep. */
export function isProposedPlanExpired(plan: PlanRecord, now: Date): boolean {
  return plan.lifecycle === 'proposed' && plan.expiresAt !== null && now >= plan.expiresAt;
}

/**
 * Booked, active, and completed are never stored. Deriving them is what stops
 * the control plane from claiming something the execution layer never did.
 */
export function planDisplayState(plan: PlanRecord, items: ItemRecord[], now: Date, bookedPartyIds?: ReadonlySet<string>): string {
  if (plan.lifecycle === 'cancelled') return 'cancelled';
  if (plan.lifecycle === 'proposed') return isProposedPlanExpired(plan, now) ? 'expired' : 'proposed';
  // A lifecycle the database should not be able to hold is clamped to the
  // least-claiming state rather than echoed, so a bad row cannot render as
  // "booked" merely by being stored that way.
  if (plan.lifecycle !== 'confirmed') return 'proposed';

  const end = planEffectiveEnd(plan);
  if (end && now >= end) return 'completed';
  if (plan.startsAt && now >= plan.startsAt) return 'active';

  // A reference the user resolves themselves is not something Bytspot booked,
  // so a details item can never carry the Plan into `booked`; every other live
  // item must be booked, derived from its supply rather than a stored flag.
  const live = items.filter((item) => item.status !== 'cancelled');
  if (live.length > 0 && live.every((item) => item.capability !== 'details' && itemIsBooked(item, bookedPartyIds))) return 'booked';
  return 'confirmed';
}

/** Draft coffee references cannot fill a need; legacy attach semantics stay intact. */
export function openNeeds(plan: PlanRecord, items: ItemRecord[]): string[] {
  const filled = new Set(items.filter((item) => item.status !== 'cancelled' && (!item.coffeeSpotId || itemIsBooked(item))).map((item) => item.needKind));
  return plan.needs.filter((need) => !filled.has(need));
}

/**
 * Readiness always travels beside the Plan's state. "Confirmed" alone would
 * overstate a creator's decision; "Confirmed · 2 going · 1 pending" cannot.
 */
export function planReadiness(participants: ParticipantRecord[]) {
  const count = (status: string) => participants.filter((p) => p.status === status).length;
  return {
    going: count('accepted'),
    maybe: count('maybe'),
    pending: count('invited'),
    declined: count('declined'),
    total: participants.filter((p) => p.status !== 'removed').length,
  };
}

const destinationSpotSelect = { name: true, latitude: true, longitude: true } as const;

export type PlanItemDestination = { name: string; address: string | null; lat: number; lng: number };

type DestinationSources = {
  selectionKey?: string | null;
  venue?: Pick<ListedVenue, 'id' | 'listedAt' | 'discoverable' | 'onlineOnly' | 'name' | 'address' | 'lat' | 'lng'> | null;
  offer?: { location: { label: string; address: string | null; lat: number; lng: number } } | null;
  coffeeSpot?: { name: string; latitude: number | null; longitude: number | null } | null;
  coffeeReservation?: { spot?: { name: string; latitude: number | null; longitude: number | null } | null } | null;
  party?: {
    venueName: string;
    locationDisclosure: string;
    arrivalVenue: { name: string; address: string; lat: number; lng: number } | null;
  } | null;
  placeName?: string | null;
  placeAddress?: string | null;
  placeLat?: number | null;
  placeLng?: number | null;
  placeResolvedAt?: Date | null;
};

/** Google place locations may be kept for 30 days; after that a reference has no point. */
export const PLACE_DESTINATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

let placeLocationResolver = resolvePlaceLocation;
/** Tests only: swap the Google lookup behind place references. Returns a restore function. */
export function usePlaceLocationResolverForTest(resolver: typeof resolvePlaceLocation): () => void {
  const previous = placeLocationResolver;
  placeLocationResolver = resolver;
  return () => { placeLocationResolver = previous; };
}

let placeHoursResolver = resolvePlaceHours;
/** Tests only: swap the Google opening-hours lookup. Returns a restore function. */
export function usePlaceHoursResolverForTest(resolver: typeof resolvePlaceHours): () => void {
  const previous = placeHoursResolver;
  placeHoursResolver = resolver;
  return () => { placeHoursResolver = previous; };
}

let cardFactsResolver = resolveCardFacts;
let placeContactResolver = resolvePlaceContact;
/** Tests only: swap the Google photo/rating and website/phone lookups. Returns a restore function. */
export function useStopDetailResolversForTest(resolvers: { cardFacts?: typeof resolveCardFacts; contact?: typeof resolvePlaceContact }): () => void {
  const previous = { cardFacts: cardFactsResolver, contact: placeContactResolver };
  if (resolvers.cardFacts) cardFactsResolver = resolvers.cardFacts;
  if (resolvers.contact) placeContactResolver = resolvers.contact;
  return () => { cardFactsResolver = previous.cardFacts; placeContactResolver = previous.contact; };
}

/**
 * The point a ride app is sent to, or null when the item has none it may
 * share. A Party gives one only under the rule its share link obeys: the host
 * published the venue and attached a real one, so an after-approval or
 * withheld room never leaks its place through a Plan.
 */
export function itemDestination(item: DestinationSources, now: Date = new Date()): PlanItemDestination | null {
  const location = item.offer?.location;
  if (location) return { name: location.label, address: location.address, lat: location.lat, lng: location.lng };
  const spot = item.coffeeReservation?.spot ?? item.coffeeSpot;
  if (spot && spot.latitude != null && spot.longitude != null) {
    return { name: spot.name, address: null, lat: spot.latitude, lng: spot.longitude };
  }
  const party = item.party;
  if (party?.locationDisclosure === 'public' && party.arrivalVenue) {
    const venue = party.arrivalVenue;
    return { name: venue.name, address: venue.address, lat: venue.lat, lng: venue.lng };
  }
  if (item.venue?.onlineOnly) return null;
  if (isListedSelection(item)) {
    const v = item.venue;
    return v && publicListing(v)
      ? { name: v.name, address: v.address || null, lat: v.lat, lng: v.lng } : null;
  }
  // A place reference, as the server resolved it. Never a client-supplied point.
  if (item.placeName && item.placeLat != null && item.placeLng != null && item.placeResolvedAt
    && now.getTime() - item.placeResolvedAt.getTime() >= 0
    && now.getTime() - item.placeResolvedAt.getTime() < PLACE_DESTINATION_TTL_MS) {
    return { name: item.placeName, address: item.placeAddress || null, lat: item.placeLat, lng: item.placeLng };
  }
  return null;
}

const planInclude = {
  participants: { orderBy: { createdAt: 'asc' } },
  // Items include the reservation summary they point at so the client can
  // render a hold countdown without a second round-trip. Only fields a
  // Plans row actually paints are selected; owner and idempotency stay
  // server-side, and the reservation summary is null for room-backed items.
  items: {
    // Stored order first. createdAt and id break ties so two items attached in
    // one transaction, which can share a timestamp, still read back in a
    // stable, total order rather than whatever the planner returns.
    //
    // Postgres sorts NULLs last on ASC, which is what an item with no stated
    // position should get: appended, in the order it was attached. legsForPlan
    // sorts on the same three keys so feasibility judges the sequence the
    // guest is actually looking at.
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    include: {
      coffeeReservation: {
        select: { holdExpiresAt: true, status: true, coffeeSpotId: true, spot: { select: destinationSpotSelect } },
      },
      // Where each item is, for "Get there". Only a point and a label.
      coffeeSpot: { select: destinationSpotSelect },
      venue: { select: planVenueSelect },
      offer: { select: { priceCents: true, location: { select: {
        label: true, address: true, lat: true, lng: true, state: true,
        seller: listedVenueSelect.menuLocation.select.seller, media: listedVenueSelect.menuLocation.select.media,
      } } } },
      party: {
        select: {
          venueName: true,
          media: posterSelect, status: true, moderationHiddenAt: true,
          locationDisclosure: true,
          arrivalVenue: { select: { name: true, address: true, lat: true, lng: true } },
        },
      },
    },
  },
} satisfies Prisma.PlanInclude;

// Load curated media and public business contacts only for endpoints that
// actually use them, not on every Plan open or inside every write transaction.
const stopDetailsInclude = { ...planInclude, items: { ...planInclude.items,
  include: { ...planInclude.items.include, venue: { select: listedVenueSelect } },
} } satisfies Prisma.PlanInclude;

type LoadedPlan = Prisma.PlanGetPayload<{ include: typeof planInclude }>;
type LoadedItem = LoadedPlan['items'][number];

function isListedSelection(item: { selectionKey?: string | null }) {
  return item.selectionKey?.startsWith('listedPlace:') === true;
}

// venueId also stamps rooms/offers for forecasting. Never expose the venue
// behind those items (in particular an after-approval room) as a place stop.
function isPlaceReference(item: LoadedItem) {
  return !item.partyId && !item.offerId && !item.coffeeReservationId && !item.coffeeSpotId;
}

function stopVenue<T extends LoadedItem>(item: T): T['venue'] | null {
  return isPlaceReference(item) && (isListedSelection(item) || item.placeId) && publicListing(item.venue) ? item.venue : null;
}

function stopPlaceId(item: LoadedItem): string | null {
  if (!isPlaceReference(item)) return null;
  return googleIdentity(isListedSelection(item) ? stopVenue(item)?.googlePlaceId ?? null : item.placeId);
}

function stopTableLink(item: LoadedItem) {
  const venue = stopVenue(item);
  return venue ? listedBooking(venue) : tableBookingLinkFor(stopPlaceId(item));
}

/** A place reference's point while Google's 30-day storage window is open. */
function placeWithinTtl(item: DestinationSources, now: Date): { lat: number; lng: number } | null {
  if (item.placeLat == null || item.placeLng == null || !item.placeResolvedAt) return null;
  const age = now.getTime() - item.placeResolvedAt.getTime();
  return age >= 0 && age < PLACE_DESTINATION_TTL_MS ? { lat: item.placeLat, lng: item.placeLng } : null;
}

/**
 * The supply facts behind each live item, read once for both the Quick check
 * and the timeline so the two never judge different facts.
 */
async function planLegSources(live: LoadedPlan['items'], now: Date = new Date()): Promise<PlanLegSource[]> {
  const partyIds = [...new Set(live.flatMap((item) => (item.partyId ? [item.partyId] : [])))];
  const offerIds = [...new Set(live.flatMap((item) => (item.offerId ? [item.offerId] : [])))];
  const coffeeSpotIds = [...new Set(live.flatMap((item) =>
    [item.coffeeSpotId, item.coffeeReservation?.coffeeSpotId].filter((id): id is string => !!id)))];

  const [parties, occupancy, offers, coffeeSpots] = await Promise.all([
    partyIds.length === 0 ? [] : db.party.findMany({
      where: { id: { in: partyIds } },
      select: { id: true, startsAt: true, endsAt: true, lat: true, lng: true, capacity: true },
    }),
    partyIds.length === 0 ? [] : db.partyGuest.groupBy({
      by: ['partyId'], where: { partyId: { in: partyIds }, accessGranted: true }, _count: { _all: true },
    }),
    offerIds.length === 0 ? [] : db.offer.findMany({
      where: { id: { in: offerIds } },
      // capacity comes from the offer, never from its Bookable snapshot.
      select: { id: true, startsAt: true, durationMins: true, priceCents: true, capacity: true },
    }),
    coffeeSpotIds.length === 0 ? [] : db.coffeeSpot.findMany({
      where: { id: { in: coffeeSpotIds } }, select: { id: true, latitude: true, longitude: true },
    }),
  ]);

  const partyMap = new Map(parties.map((party) => [party.id, party]));
  const grantedMap = new Map(occupancy.map((row) => [row.partyId, row._count._all]));
  const offerMap = new Map(offers.map((offer) => [offer.id, offer]));
  const spotMap = new Map(coffeeSpots.map((spot) => [spot.id, spot]));

  const sources: PlanLegSource[] = live.map((item) => {
    const party = item.partyId ? partyMap.get(item.partyId) : undefined;
    const spotId = item.coffeeSpotId ?? item.coffeeReservation?.coffeeSpotId ?? null;
    const spot = spotId ? spotMap.get(spotId) : undefined;
    return {
      id: item.id,
      position: item.position,
      createdAt: item.createdAt,
      needKind: item.needKind,
      title: item.title,
      // Seats are read Live — capacity minus guests already granted — so a
      // room that filled up since it was attached reports what is actually
      // left rather than what it once held.
      party: party ? {
        startsAt: party.startsAt, endsAt: party.endsAt, lat: party.lat, lng: party.lng,
        capacity: party.capacity === null ? null
          : Math.max(0, party.capacity - (grantedMap.get(party.id) ?? 0)),
      } : null,
      offer: (item.offerId && offerMap.get(item.offerId)) || null,
      coffeeSpot: spot ? { latitude: spot.latitude, longitude: spot.longitude } : null,
      place: isListedSelection(item) ? itemDestination(item, now) : item.venue?.onlineOnly ? null : placeWithinTtl(item, now),
      guestBookedFor: item.guestBookedAt ? item.guestBookedFor : null,
    };
  });
  return sources;
}

/** The invite-link credential. 192 bits of randomness, url-safe for the path. */
function newJoinToken(): string {
  return randomBytes(24).toString('base64url');
}

type PartyBookingFacts = { granted: ReadonlySet<string>; deletionBlocked: ReadonlySet<string> };

/** Creator-scoped supply facts only, never guest credentials or checkout URLs.
 * Include cancelled items: stale item status cannot hide live fulfillment.
 */
async function partyBookingFacts(plans: LoadedPlan[], client: TxClient = db): Promise<PartyBookingFacts> {
  const seen = new Set<string>();
  const pairs: { partyId: string; userId: string }[] = [];
  for (const plan of plans) {
    for (const item of plan.items) {
      if (!item.partyId) continue;
      const key = `${item.partyId}:${plan.creatorUserId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ partyId: item.partyId, userId: plan.creatorUserId });
    }
  }
  const granted = new Set<string>();
  const deletionBlocked = new Set<string>();
  if (pairs.length === 0) return { granted, deletionBlocked };
  const rows = await client.partyGuest.findMany({
    where: { OR: pairs },
    select: { partyId: true, userId: true, accessGranted: true, status: true },
  });
  for (const row of rows) {
    const key = `${row.partyId}:${row.userId}`;
    if (row.accessGranted) granted.add(key);
    // Checkout-pending is the existing durable payment-in-flight marker.
    // Do not expire it here or invoke payment/release paths to resolve it.
    if (row.accessGranted || row.status === 'confirmed' || row.status === 'checkout-pending') deletionBlocked.add(key);
  }
  return { granted, deletionBlocked };
}

/** The creator's granted partyIds on this Plan — the set itemIsBooked reads. */
function bookedPartyIdsForPlan(plan: LoadedPlan, grantedKeys: ReadonlySet<string>): Set<string> {
  const ids = new Set<string>();
  for (const item of plan.items) {
    if (item.partyId && grantedKeys.has(`${item.partyId}:${plan.creatorUserId}`)) ids.add(item.partyId);
  }
  return ids;
}

/** More conservative than display booked: pending holds and stale/cancelled
 * items still protect real supply. Bare references and selections do not.
 */
function planHasProtectedSupply(plan: LoadedPlan, facts: PartyBookingFacts): boolean {
  return plan.items.some((item) =>
    item.coffeeReservation?.status === 'pending'
    || item.coffeeReservation?.status === 'confirmed'
    || Boolean(item.partyId && facts.deletionBlocked.has(`${item.partyId}:${plan.creatorUserId}`))
    || itemIsBooked(item)
    || (item.status === 'held' && Boolean(item.partyId || item.coffeeReservationId)));
}

/** Adds the zone the Plan's area keeps, so the app shows and picks times there. Null without a location. */
async function withPlanTimeZone<T extends { latitude: number | null; longitude: number | null }>(plan: T): Promise<T & { timeZone: string | null }> {
  return { ...plan, timeZone: await areaTimeZone({ lat: plan.latitude, lng: plan.longitude }) };
}

function itemThumbnail(item: LoadedItem) {
  if (item.partyId) {
    return item.party?.status === 'published' && !item.party.moderationHiddenAt ? posterURL(item.party.media) : undefined;
  }
  const photo = linkedVendorMedia(item.offer?.location)?.rows[0];
  return photo && vendorMediaUrl(photo.id);
}

function serializePlan(plan: LoadedPlan, now: Date, viewerUserId: string,
  facts: PartyBookingFacts = { granted: new Set(), deletionBlocked: new Set() }) {
  const bookedPartyIds = bookedPartyIdsForPlan(plan, facts.granted);
  return {
    id: plan.id,
    title: plan.title,
    intent: plan.intent,
    creatorUserId: plan.creatorUserId,
    canDelete: !plan.deletedAt && plan.creatorUserId === viewerUserId && !planHasProtectedSupply(plan, facts),
    // The join link is a bearer secret, so only the creator is handed it; a
    // guest sees the Plan but cannot silently reshare a seat to it.
    joinToken: plan.creatorUserId === viewerUserId ? plan.joinToken : undefined,
    startsAt: plan.startsAt,
    endsAt: plan.endsAt,
    expiresAt: planClosesAt(plan),
    areaLabel: plan.areaLabel,
    // REA location: only the creator sees their own precise point.
    latitude: plan.creatorUserId === viewerUserId ? plan.latitude : coarseCoordinate(plan.latitude),
    longitude: plan.creatorUserId === viewerUserId ? plan.longitude : coarseCoordinate(plan.longitude),
    partySize: plan.partySize,
    budgetCents: plan.budgetCents,
    sharedEstimateCents: plan.sharedEstimateCents,
    eachEstimateCents: plan.eachEstimateCents,
    needs: plan.needs,
    lifecycle: plan.lifecycle,
    state: planDisplayState(plan, plan.items, now, bookedPartyIds),
    readiness: planReadiness(plan.participants),
    openNeeds: openNeeds(plan, plan.items),
    participants: plan.participants.map((p) => ({ userId: p.userId, role: p.role, status: p.status })),
    items: plan.items.map((item) => ({
      id: item.id,
      needKind: item.needKind,
      title: item.title,
      partyId: item.partyId,
      thumbnailURL: itemThumbnail(item),
      coffeeReservationId: item.coffeeReservationId,
      coffeeSpotId: item.coffeeSpotId ?? undefined,
      selectionKey: item.selectionKey ?? undefined,
      capability: item.capability,
      status: item.status,
      // Booked is derived, never echoed off the stored column, so the client
      // and Prime Path read the same truth the state roll-up does.
      booked: itemIsBooked(item, bookedPartyIds),
      // A room item has no reservation summary; the field is always null in
      // that case so the client can key hold-countdown rendering off it.
      reservation: item.coffeeReservation
        ? { holdExpiresAt: item.coffeeReservation.holdExpiresAt, status: item.coffeeReservation.status }
        : null,
      destination: itemDestination(item, now),
      // A listed OpenTable or Resy handoff for a reference item, joined on read
      // so a pulled link leaves every Plan at once.
      tableBooking: stopTableLink(item),
      placeId: stopPlaceId(item),
      /** The accepted Bytspot offer behind a booked item, so the guest can cancel it. */
      offerId: item.offerId ?? null,
      offerPriceCents: item.status === 'cancelled' ? null : item.offer?.priceCents ?? null,
      // The guest's own word that they booked it there. Deliberately apart from
      // `booked`, which only ever reflects supply Bytspot settled.
      guestBooking: item.guestBookedAt ? { reportedAt: item.guestBookedAt, bookedFor: item.guestBookedFor } : null,
      // A ride or car booked with the provider. The link carries the Plan's
      // precise point, so only the creator, who books it, is handed one.
      handoff: plan.creatorUserId === viewerUserId ? handoffView(item, plan) : null,
    })),
  };
}

/** A Plan is indistinguishable from a deleted one to anyone not on it. */
/** Feasibility issues several supply queries sized by the Plan's item count.
 *  Nothing else caps that count, so this is the ceiling the endpoint refuses
 *  above. Far beyond any real evening. */
const FEASIBILITY_MAX_ITEMS = 100;
/** Google lookups one timeline may cause; stops past this show hours as unknown. */
const ITINERARY_MAX_HOURS_LOOKUPS = 10;

/** Settle items a previous deploy left unpositioned. Runs in the caller's
 *  transaction: a half-renumbered Plan is worse than an unnumbered one. */
async function applyPositionRepairs(client: TxClient, repairs: { id: string; position: number }[]) {
  for (const repair of repairs) {
    await client.planItem.update({ where: { id: repair.id }, data: { position: repair.position } });
  }
}

const planNotFound = () => new TRPCError({ code: 'NOT_FOUND', message: 'Plan not found.' });

/** Keep the original unique key occupied; an ambiguous create retry must not
 * return a usable deleted Plan or recreate it under a new identity.
 */
function existingPlanResult(plan: { id: string; deletedAt: Date | null }) {
  if (plan.deletedAt) throw new TRPCError({ code: 'CONFLICT', message: 'This Plan was deleted. Use a new idempotency key for a new Plan.' });
  return { id: plan.id };
}

type TxClient = Prisma.TransactionClient | typeof db;

/**
 * Removal ends access; declining does not. Someone who said no should still be
 * able to see the Plan and change their mind.
 */
function forParticipant<T extends LoadedPlan>(plan: T | null, userId: string): T {
  if (!plan || plan.deletedAt) throw planNotFound();
  const seat = plan.participants.find((p) => p.userId === userId);
  if (!seat || seat.status === 'removed') throw planNotFound();
  return plan;
}

function forCreator<T extends LoadedPlan>(plan: T | null, userId: string): T {
  if (!plan || plan.deletedAt || plan.creatorUserId !== userId) throw planNotFound();
  return plan;
}

async function loadPlanForParticipant(planId: string, userId: string, tx: TxClient = db) {
  return forParticipant(await tx.plan.findUnique({ where: { id: planId }, include: planInclude }), userId);
}

async function loadPlanForCreator(planId: string, userId: string, tx: TxClient = db) {
  return forCreator(await tx.plan.findUnique({ where: { id: planId }, include: planInclude }), userId);
}

function isPlanOver(plan: { startsAt: Date | null; endsAt: Date | null }, now: Date): boolean {
  const end = planEffectiveEnd(plan);
  return Boolean(end && now >= end);
}

function assertPlanRange(startsAt?: Date | null, endsAt?: Date | null) {
  if (endsAt && !startsAt) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose a start before setting an end.' });
  if (startsAt && endsAt && endsAt <= startsAt) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'A Plan cannot end before it starts.' });
  }
}

function assertStartNotPast(startsAt: Date | null | undefined, now: Date) {
  if (startsAt && startsAt.getTime() < now.getTime() - PAST_START_GRACE_MS) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'A Plan cannot start in the past.' });
  }
}

/** A coordinate pair is all or nothing, and Null Island is a failed fix, not a place. */
function assertLocation(latitude: number | null | undefined, longitude: number | null | undefined) {
  if ((latitude === undefined) !== (longitude === undefined) || (latitude === null) !== (longitude === null)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Send latitude and longitude together.' });
  }
  if (latitude === 0 && longitude === 0) throw new TRPCError({ code: 'BAD_REQUEST', message: 'That location is not valid.' });
}

/** The creator may only reshape a Plan that is still going somewhere. */
type PlanWhenWhere = {
  startsAt: Date | null; endsAt: Date | null;
  areaLabel: string | null; latitude: number | null; longitude: number | null;
};

/** What the other people on a Plan would notice. Party size alone is not news. */
export function planChangeOf(before: PlanWhenWhere, input: Partial<PlanWhenWhere>): PlanChange | null {
  const sameTime = (a: Date | null, b: Date | null | undefined) => b === undefined || (a?.getTime() ?? null) === (b?.getTime() ?? null);
  const same = <T>(a: T, b: T | undefined) => b === undefined || a === b;
  const time = !sameTime(before.startsAt, input.startsAt) || !sameTime(before.endsAt, input.endsAt);
  const place = !same(before.areaLabel, input.areaLabel) || !same(before.latitude, input.latitude) || !same(before.longitude, input.longitude);
  return time && place ? 'time_and_place' : time ? 'time' : place ? 'place' : null;
}

function assertPlanMutable(plan: LoadedPlan, now: Date) {
  if (plan.deletedAt) throw planNotFound();
  if (plan.lifecycle === 'cancelled') throw new TRPCError({ code: 'CONFLICT', message: 'This Plan was cancelled.' });
  if (isProposedPlanExpired(plan, now)) throw new TRPCError({ code: 'CONFLICT', message: 'This Plan expired.' });
}

// The single site where supply becomes a capability and a Bookable snapshot,
// shared by attach and createSolo so control derives from capability in exactly
// one place (contract §8). No supply behind it → a details reference that
// promises nothing. The caller never states the capability: it is derived.
async function resolveSupply(
  userId: string,
  input: { partyId: string | null; coffeeReservationId: string | null; title?: string },
  client: TxClient = db,
): Promise<{
  capability: 'book' | 'request' | 'details';
  title: string;
  snapshot: BookableSnapshot | null;
  partyId: string | null;
  coffeeReservationId: string | null;
  reservationCoffeeSpotId: string | null;
  attachedItem: { id: string; planId: string } | null;
  partyStartsAt: Date | null;
  partyArrivalVenueId: string | null;
}> {
  const { partyId, coffeeReservationId } = input;
  if (partyId && coffeeReservationId) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'An item can carry only one supply.' });
  }

  let capability: 'book' | 'request' | 'details' = 'details';
  let title = input.title;
  let snapshot: BookableSnapshot | null = null;
  let reservationCoffeeSpotId: string | null = null;
  let attachedItem: { id: string; planId: string } | null = null;
  let partyStartsAt: Date | null = null;
  let partyArrivalVenueId: string | null = null;

  if (partyId) {
    const party = await client.party.findFirst({
      where: { id: partyId, status: 'published' },
      select: { id: true, title: true, accessMode: true, requiredMembershipTier: true, startsAt: true, arrivalVenueId: true },
    });
    if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'That room could not be found.' });
    capability = capabilityForSupply({ party });
    partyStartsAt = party.startsAt;
    partyArrivalVenueId = party.arrivalVenueId;
    // The room names itself; a caller-supplied title cannot misrepresent it.
    title = party.title;
    snapshot = partyToBookableSnapshot({ partyId: party.id, title: party.title, capability, accessMode: party.accessMode, requiredMembershipTier: party.requiredMembershipTier });
  } else if (coffeeReservationId) {
    const reservation = await client.coffeeReservation.findFirst({
      where: { id: coffeeReservationId, requestedByUserId: userId, spot: { active: true },
        OR: [{ status: 'confirmed' }, { status: 'pending', holdExpiresAt: { gt: new Date() } }] },
      select: { id: true, coffeeSpotId: true, spot: { select: { name: true } },
        planItem: { select: { id: true, planId: true } } },
    });
    // Not-yours and not-found read the same, mirroring the party rule so one
    // caller cannot enumerate another caller's reservations.
    if (!reservation) throw new TRPCError({ code: 'NOT_FOUND', message: 'That coffee reservation could not be found.' });
    reservationCoffeeSpotId = reservation.coffeeSpotId;
    attachedItem = reservation.planItem ?? null;
    capability = capabilityForSupply({ reservation });
    title = reservation.spot.name;
    snapshot = coffeeToBookableSnapshot({ coffeeReservationId: reservation.id, title: reservation.spot.name });
  }

  if (!title) throw new TRPCError({ code: 'BAD_REQUEST', message: 'This item needs a title.' });
  return { capability, title, snapshot, partyId, coffeeReservationId, reservationCoffeeSpotId, attachedItem, partyStartsAt, partyArrivalVenueId };
}

// The Bookable snapshot as Prisma create data — one mapping, so attach and
// createSolo cannot drift.

const planAmount = z.number().int().min(0).max(10_000_000);
const planAmounts = {
  budgetCents: planAmount.optional(),
  sharedEstimateCents: planAmount.optional(),
  eachEstimateCents: planAmount.optional(),
};
const createPlanInput = z.object({
  ...planAmounts,
  idempotencyKey: z.string().uuid(),
  title: filteredText(z.string().trim().min(1).max(80)),
  intent: filteredText(z.string().trim().min(1).max(280)),
  startsAt: z.coerce.date().optional(),
  endsAt: z.coerce.date().optional(),
  areaLabel: z.string().trim().max(80).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  partySize: z.number().int().min(1).max(200).optional(),
  needs: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
});
const rideLineInput = z.object({
  kind: z.literal('ride'),
  provider: z.enum(RIDE_PROVIDERS),
  dropoff: z.object({
    label: filteredText(z.string().trim().min(1).max(80)),
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
  }).strict(),
});
const carLineInput = z.object({ kind: z.literal('car'), provider: z.enum(CAR_PROVIDERS) });
type HandoffLine = z.infer<typeof rideLineInput> | z.infer<typeof carLineInput>;

/** Ride and car lines chosen while starting a Plan, with the guest's own report if they booked during it. */
const draftHandoffsInput = z.array(z.discriminatedUnion('kind', [
  rideLineInput.extend({ booked: z.boolean().optional(), bookedFor: z.coerce.date().optional() }).strict(),
  carLineInput.extend({ booked: z.boolean().optional(), bookedFor: z.coerce.date().optional() }).strict(),
])).max(4).default([]);

function sameHandoffLine(item: { handoffProvider: string | null; handoffLabel: string | null; handoffLat: number | null; handoffLng: number | null }, line: HandoffLine) {
  if (item.handoffProvider !== line.provider) return false;
  return line.kind === 'car'
    || (item.handoffLabel === line.dropoff.label && item.handoffLat === line.dropoff.latitude && item.handoffLng === line.dropoff.longitude);
}

/** A ride or car line as a reference item: no supply, no place, never booked. */
function handoffItemData(line: HandoffLine, areaLabel: string | null) {
  const ride = line.kind === 'ride' ? line.dropoff : null;
  return {
    needKind: HANDOFF_NEED, capability: 'details', status: 'available',
    title: line.kind === 'ride' ? rideTitle(line.provider, line.dropoff.label) : carTitle(line.provider, areaLabel),
    handoffProvider: line.provider,
    handoffLabel: ride?.label ?? null, handoffLat: ride?.latitude ?? null, handoffLng: ride?.longitude ?? null,
  };
}

const bookableSelectionsInput = z.array(z.object({
  sourceKind: z.enum(['coffeeSpot', 'party', 'listedPlace', 'googlePlace']),
  sourceId: z.string().trim().min(1).max(255),
}).strict().refine(
  (s) => s.sourceKind === 'googlePlace' ? googleIdentity(s.sourceId) === s.sourceId : s.sourceId.length <= 128,
  'That offering is not available.',
)).max(12).refine(
  (selections) => new Set(selections.map((s) => `${s.sourceKind}:${s.sourceId}`)).size === selections.length,
  'An offering may be selected only once.',
);
type BookableSelection = z.infer<typeof bookableSelectionsInput>[number];
const selectionKeyFor = (selection: BookableSelection) => `${selection.sourceKind}:${selection.sourceId}`;
type ResolvedPlace = NonNullable<Awaited<ReturnType<typeof resolvePlaceLocation>>>;

/** Google is asked before the write transaction opens, so a slow lookup never holds it. */
async function resolveGooglePlaceSelections(selections: BookableSelection[]): Promise<Map<string, ResolvedPlace>> {
  const ids = selections.filter((s) => s.sourceKind === 'googlePlace').map((s) => s.sourceId);
  const found = await Promise.all(ids.map(async (id) => [id, await placeLocationResolver(id)] as const));
  const resolved = new Map<string, ResolvedPlace>();
  for (const [id, place] of found) {
    if (!place) throw new TRPCError({ code: 'NOT_FOUND', message: 'That place could not be found. Pick another.' });
    resolved.set(id, place);
  }
  return resolved;
}

const BOOKABLE_CATEGORIES = ['coffee', 'events', 'nightlife', 'dining', 'wellness', 'fitness', 'automotive', 'stay', 'stall', 'green', 'shopping'] as const;
type BookableCategory = typeof BOOKABLE_CATEGORIES[number];

/** Host Studio's printer is not its category. Type refines broad costumes
 * (outdoor yoga vs fitness vs hike); untagged/unknown public rooms are events. */
export function categoryForParty(config: Prisma.JsonValue): BookableCategory {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return 'events';
  const type = typeof config.hostType === 'string' ? config.hostType : '';
  const category = typeof config.hostCategory === 'string' ? config.hostCategory : '';
  const types: Record<string, BookableCategory> = {
    afrobeats: 'nightlife', club: 'nightlife', lounge: 'nightlife', 'after-hours': 'nightlife',
    dinner: 'dining', brunch: 'dining', 'pop-up-table': 'dining',
    cruise: 'automotive', 'garage-meet': 'automotive', yoga: 'wellness',
    fitness: 'fitness', hike: 'green', market: 'shopping',
  };
  if (Object.prototype.hasOwnProperty.call(types, type)) return types[type];
  if ((BOOKABLE_CATEGORIES as readonly string[]).includes(category)) return category as BookableCategory;
  if (category === 'food-drink') return 'dining';
  if (category === 'cars') return 'automotive';
  if (category === 'outdoor') return 'green';
  return 'events';
}

/** Hash exactly the persisted intent, not property insertion order, generated
 * dates/ids, or an optional field's presence. Selections and needs are sets. */
function normalizedPlanPayload(input: z.infer<typeof createPlanInput>) {
  return {
    title: input.title, intent: input.intent,
    startsAt: input.startsAt ?? null, endsAt: input.endsAt ?? null,
    areaLabel: input.areaLabel ?? null, latitude: input.latitude ?? null,
    longitude: input.longitude ?? null, partySize: input.partySize ?? null,
    needs: [...new Set(input.needs)].sort(),
    // Keep retries of older requests byte-for-byte identical, including omitted amounts.
    ...(input.budgetCents !== undefined && { budgetCents: input.budgetCents }),
    ...(input.sharedEstimateCents !== undefined && { sharedEstimateCents: input.sharedEstimateCents }),
    ...(input.eachEstimateCents !== undefined && { eachEstimateCents: input.eachEstimateCents }),
  };
}

/** Public inventory only. This is deliberately stricter than circle discovery:
 * no private-approval, invite-only, protected location, or circle-only rooms.
 * Reuse Prime Path's membership/audience check, and its published/open/time
 * gates. With no Plan location/date in this contract there is no bbox/overlap.
 * A missing end uses the existing party share-link six-hour expiry policy.
 */
async function publicBookableParties(client: TxClient, userId: string, now: Date, ids?: string[]) {
  const user = await client.user.findUnique({ where: { id: userId }, select: { membershipTier: true } });
  const userTier = user?.membershipTier ?? '';
  const allowedTiers = Object.keys(membershipTierRank).filter((tier) => meetsRequiredMembershipTier(userTier, tier));
  const blocked = await blockedUserIds(userId);
  const parties = await client.party.findMany({
    where: {
      ...(ids ? { id: { in: ids } } : {}),
      ...discoverablePartyWhere(now, [...blocked]),
      // Stricter than discovery on purpose: an attachable party must be open
      // to anyone, not merely to a circle this user happens to be in.
      audienceCircleIds: { isEmpty: true },
      requiredMembershipTier: { in: allowedTiers },
    },
    select: {
      id: true, title: true, capacity: true, status: true, admissionPaused: true,
      closedAt: true, endsAt: true, startsAt: true, accessMode: true,
      requiredMembershipTier: true, audienceCircleIds: true,
      templateId: true, templateConfig: true, locationDisclosure: true, shareLinkExpiresAt: true,
      venueName: true, lat: true, lng: true, arrivalVenueId: true,
      arrivalVenue: { select: { lat: true, lng: true } },
    },
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }], take: ids ? 12 : 50,
  });
  // Defense in depth: every eligibility fact must survive the shared pure
  // gate, which now owns the whole rule. The extra circle clause is checked
  // here because the gate deliberately does not own it.
  const publicParties = parties.filter((party) => party.audienceCircleIds.length === 0);
  const eligibleIds = new Set(filterDiscoverableParties(publicParties.map((party) => ({ ...party, latitude: null, longitude: null })), {
    userTier, userCircleIds: new Set<string>(), attachedPartyIds: new Set<string>(), now,
  }).map((party) => party.id));
  return publicParties.filter((party) => eligibleIds.has(party.id));
}

/** Resolve every identity before writing anything, on the transaction client.
 * Never invoke reservation, RSVP, checkout, or payment paths here.
 */
async function resolveBookableSelections(client: TxClient, userId: string, selections: BookableSelection[], now: Date,
  places: Map<string, ResolvedPlace> = new Map()) {
  const coffeeIds = selections.filter((s) => s.sourceKind === 'coffeeSpot').map((s) => s.sourceId);
  const partyIds = selections.filter((s) => s.sourceKind === 'party').map((s) => s.sourceId);
  const venueIds = selections.filter((s) => s.sourceKind === 'listedPlace').map((s) => s.sourceId);
  const placeIds = selections.filter((s) => s.sourceKind === 'googlePlace').map((s) => s.sourceId);
  const [spots, parties, venues, placeVenues] = await Promise.all([
    coffeeIds.length ? client.coffeeSpot.findMany({ where: { id: { in: coffeeIds }, active: true }, select: { id: true, name: true, active: true }, take: 12 }) : [],
    partyIds.length ? publicBookableParties(client, userId, now, partyIds) : [],
    venueIds.length ? client.venue.findMany({ where: { ...publicListingWhere, id: { in: venueIds } },
      select: { id: true, name: true, category: true, googlePlaceId: true, listedAt: true, discoverable: true } }) : [],
    // As with a single attach: the venue Bytspot has for that place, listed or not, is what Nash counts.
    placeIds.length ? client.venue.findMany({ where: { googlePlaceId: { in: placeIds } }, select: { id: true, googlePlaceId: true } }) : [],
  ]);
  return selections.map((selection) => {
    const selectionKey = selectionKeyFor(selection);
    if (selection.sourceKind === 'googlePlace') {
      const place = places.get(selection.sourceId);
      if (!place) throw new TRPCError({ code: 'NOT_FOUND', message: 'That place could not be found. Pick another.' });
      const venueId = placeVenues.find((v) => v.googlePlaceId === selection.sourceId)?.id ?? null;
      return { selectionKey, needKind: listedStopNeed(place.primaryType ?? ''), title: place.name, capability: 'details' as const,
        partyId: null, coffeeSpotId: null, placeId: selection.sourceId, ...stampForPlanItem({ placeVenueId: venueId }),
        placeName: place.name, placeAddress: place.address, placeLat: place.lat, placeLng: place.lng, placeResolvedAt: now,
        snapshot: googlePlaceToBookableSnapshot({ placeId: selection.sourceId, name: place.name }) };
    }
    if (selection.sourceKind === 'listedPlace') {
      const venue = venues.find(v => v.id === selection.sourceId && publicListing(v));
      if (!venue) throw new TRPCError({ code: 'NOT_FOUND', message: 'That offering is not available.' });
      return { selectionKey, needKind: listedStopNeed(venue.category), title: venue.name, capability: 'details' as const,
        partyId: null, coffeeSpotId: null, placeId: googleIdentity(venue.googlePlaceId), ...stampForPlanItem({ placeVenueId: venue.id }),
        snapshot: listedPlaceToBookableSnapshot(venue) };
    }
    if (selection.sourceKind === 'coffeeSpot') {
      const spot = spots.find((s) => s.id === selection.sourceId && s.active);
      if (!spot) throw new TRPCError({ code: 'NOT_FOUND', message: 'That offering is not available.' });
      return { selectionKey, needKind: 'coffee', title: spot.name, capability: 'request' as const,
        coffeeSpotId: spot.id, partyId: null,
        ...stampForPlanItem({}),
        snapshot: coffeeToBookableSnapshot({ coffeeSpotId: spot.id, title: spot.name }) };
    }
    const party = parties.find((p) => p.id === selection.sourceId);
    if (!party) throw new TRPCError({ code: 'NOT_FOUND', message: 'That offering is not available.' });
    const capability = capabilityForSupply({ party });
    return { selectionKey, needKind: categoryForParty(party.templateConfig), title: party.title, capability,
      coffeeSpotId: null, partyId: party.id,
      ...stampForPlanItem({ partyStartsAt: party.startsAt, partyArrivalVenueId: party.arrivalVenueId }),
      snapshot: partyToBookableSnapshot({ partyId: party.id, title: party.title, capability, accessMode: party.accessMode, requiredMembershipTier: party.requiredMembershipTier }) };
  });
}

async function insertBookableSelections(client: TxClient, planId: string,
  supplies: Awaited<ReturnType<typeof resolveBookableSelections>>,
  existing: LoadedPlan['items'] = []) {
  const ids: string[] = [];
  const addedTitles: string[] = [];
  // Append after whatever the Plan already holds. Reusing an existing item
  // leaves the count alone, so a retry cannot walk the order forward.
  //
  // Any item left unpositioned by a previous deploy is settled first, in the
  // same transaction and into the slot readers were already giving it, so the
  // append cannot overtake it.
  const sequence = sequenceForAppend(existing);
  await applyPositionRepairs(client, sequence.repairs);
  let position = sequence.position;
  for (const { snapshot, ...supply } of supplies) {
    // Include pre-picker attaches: a NULL/old selection key must not cause a
    // second item for the same party or already-linked coffee spot.
    const listed = 'placeId' in supply;
    const matches = existing.filter((item) => item.selectionKey === supply.selectionKey
      || (listed && isPlaceReference(item) && ((supply.venueId !== null && item.venueId === supply.venueId)
        || (supply.placeId && item.placeId === supply.placeId)))
      || (supply.partyId !== null && item.partyId === supply.partyId)
      || (supply.coffeeSpotId !== null && (item.coffeeSpotId === supply.coffeeSpotId
        || item.coffeeReservation?.coffeeSpotId === supply.coffeeSpotId)));
    if (matches.length > 1) throw new TRPCError({ code: 'CONFLICT', message: 'This offering has multiple existing items. Resolve them before adding it.' });
    const previous = matches[0];
    // Keep cancelled history too: a delayed retry must never revive a detach.
    if (previous) {
      // A listing already holding this Google place keeps its richer listed identity.
      const keepsListing = isListedSelection(previous) && supply.selectionKey.startsWith('googlePlace:');
      if (listed && !keepsListing && previous.status !== 'cancelled' && previous.selectionKey !== supply.selectionKey) {
        // Adopt an older attach in place (including its position and any guest
        // report). A non-null picker key requires a snapshot in the database.
        if (!previous.bookableId) await client.bookable.create({ data: bookableCreateData(snapshot) });
        await client.planItem.update({ where: { id: previous.id }, data: {
          selectionKey: supply.selectionKey, title: supply.title, needKind: supply.needKind, venueId: supply.venueId,
          placeId: supply.placeId, bookableId: previous.bookableId ?? snapshot.id,
        } });
      }
      ids.push(previous.id);
      continue;
    }
    await client.bookable.create({ data: bookableCreateData(snapshot) });
    const item = await client.planItem.create({ data: {
      planId, ...supply, bookableId: snapshot.id, status: 'available', position: position++,
    } });
    ids.push(item.id);
    addedTitles.push(supply.title);
  }
  return { ids, addedTitles };
}

function primeTiming(plan: { startsAt: Date | null; endsAt: Date | null }, now: Date, needKind: string): PrimePathTiming {
  const startsAt = plan.startsAt ?? now;
  const endsAt = plan.endsAt && plan.endsAt > startsAt ? plan.endsAt : new Date(startsAt.getTime() + 6 * 60 * 60 * 1000);
  return { window: { startsAt, endsAt }, category: dayPartForNeed(needKind), driveMinutes: null };
}

export const planRouter = router({
  listedStops: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 90, label: 'plan-listed-stops' }))
    .input(listedStopsInput)
    .query(({ input }) => listPlanStops(input)),

  bookables: protectedProcedure
    // Accept catalog/native category strings without treating templates as stock.
    // Categories without a real supply adapter (including unknown ones) are empty.
    .input(z.object({ category: z.string() }))
    .query(async ({ ctx, input }) => {
      if (input.category === 'coffee') {
        const spots = await db.coffeeSpot.findMany({ where: { active: true },
          select: { id: true, name: true, areaLabel: true, active: true },
          orderBy: [{ name: 'asc' }, { id: 'asc' }], take: 50 });
        return { offerings: spots.filter((spot) => spot.active).map((spot) => ({ id: `coffeeSpot:${spot.id}`, sourceKind: 'coffeeSpot' as const,
          sourceId: spot.id, category: 'coffee', title: spot.name, subtitle: spot.areaLabel ?? undefined,
          capability: 'request' as const })) };
      }
      if ((BOOKABLE_CATEGORIES as readonly string[]).includes(input.category)) {
        const parties = await publicBookableParties(db, ctx.user.userId, new Date());
        // Events is the all-public-ROOM umbrella, at any hour, not a synonym
        // for nightlife. Each row still carries its actual canonical category.
        const shown = parties.filter((party) => input.category === 'events' || categoryForParty(party.templateConfig) === input.category);
        // Seats are live occupancy, never Typical, and a full room still
        // browses: being full is a fact about the room, not grounds to imply
        // it does not exist.
        const granted = shown.length
          ? await db.partyGuest.groupBy({ by: ['partyId'], where: { partyId: { in: shown.map((party) => party.id) }, accessGranted: true }, _count: { _all: true } })
          : [];
        const grantedMap = new Map(granted.map((row) => [row.partyId, row._count._all]));
        const sessionFloors = await partySessionPriceFloors(shown.map((party) => party.id), new Date());
        const coverMap = await partyCovers(shown.map((party) => party.id));
        return { offerings: shown
          .map((party) => {
            // The shared gate already refuses any room that withholds its
            // address, so anything here is public and may state where it is.
            // It falls back to the venue it arrives at rather than inventing
            // a coordinate, and stays null when neither is known.
            const placed = party.lat !== null && party.lng !== null
              ? { lat: party.lat, lng: party.lng }
              : (party.arrivalVenue?.lat != null && party.arrivalVenue?.lng != null
                ? { lat: party.arrivalVenue.lat, lng: party.arrivalVenue.lng }
                : null);
            return {
              id: `party:${party.id}`, sourceKind: 'party' as const,
              sourceId: party.id, category: categoryForParty(party.templateConfig), title: party.title,
              ...hostDiscoveryTags(party.templateConfig),
              capability: capabilityForSupply({ party }),
              startsAt: party.startsAt.toISOString(),
              endsAt: party.endsAt?.toISOString() ?? null,
              capacity: party.capacity,
              spacesRemaining: Math.max(0, party.capacity - (grantedMap.get(party.id) ?? 0)),
              requiredMembershipTier: party.requiredMembershipTier,
              venueName: party.venueName,
              latitude: placed?.lat ?? null,
              longitude: placed?.lng ?? null,
              // Null when this Party sells no session a guest could still
              // take, which is a different fact from one that costs nothing.
              sessionsFrom: sessionFloors.get(party.id) ?? null,
              ...(coverMap.get(party.id) ?? { coverURL: null }),
            };
          }) };
      }
      return { offerings: [] };
    }),

  createWithBookables: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 12, label: 'plan-create' }))
    .input(createPlanInput.extend({ bookableSelections: bookableSelectionsInput, handoffs: draftHandoffsInput }).strict())
    .mutation(async ({ ctx, input }) => {
      assertPlanRange(input.startsAt, input.endsAt);
      assertLocation(input.latitude, input.longitude);
      const { bookableSelections, handoffs: requestedHandoffs, ...planFields } = input;
      const handoffs = requestedHandoffs.filter((line, index) =>
        requestedHandoffs.findIndex((other) => other.kind === line.kind && sameHandoffLine(handoffItemData(other, null), line)) === index);
      const planInput = normalizedPlanPayload(planFields);
      // Lines join the hash only when sent, so a request from an app without them hashes as before.
      const bookableCreationHash = createHash('sha256').update(JSON.stringify({
        version: 1, ...planInput,
        bookableSelections: bookableSelections.map(selectionKeyFor).sort(),
        ...(handoffs.length ? { handoffs } : {}),
      })).digest('hex');
      let places = new Map<string, ResolvedPlace>();
      if (bookableSelections.some((s) => s.sourceKind === 'googlePlace')) {
        // A retry after a lost reply must find its Plan even if Google is down now.
        const prior = await db.plan.findUnique({ where: { creatorUserId_idempotencyKey: {
          creatorUserId: ctx.user.userId, idempotencyKey: input.idempotencyKey,
        } } });
        if (prior) {
          if (prior.bookableCreationHash !== bookableCreationHash) {
            throw new TRPCError({ code: 'CONFLICT', message: 'This idempotency key was used for a different Plan request.' });
          }
          return existingPlanResult(prior);
        }
        places = await resolveGooglePlaceSelections(bookableSelections);
      }
      return serializableTransactionWithRetry(async (tx) => {
        const existing = await tx.plan.findUnique({ where: { creatorUserId_idempotencyKey: {
          creatorUserId: ctx.user.userId, idempotencyKey: input.idempotencyKey,
        } } });
        if (existing) {
          const result = existingPlanResult(existing);
          if (existing.bookableCreationHash !== bookableCreationHash) {
            throw new TRPCError({ code: 'CONFLICT', message: 'This idempotency key was used for a different Plan request.' });
          }
          // Legacy keys have no comparable payload: conflict rather than
          // silently discarding selections. Matching retries write nothing.
          return result;
        }
        assertStartNotPast(input.startsAt, new Date());
        const supplies = await resolveBookableSelections(tx, ctx.user.userId, bookableSelections, new Date(), places);
        const plan = await tx.plan.create({ data: {
          ...planInput, idempotencyKey: input.idempotencyKey, creatorUserId: ctx.user.userId,
          bookableCreationHash, joinToken: newJoinToken(),
          headcount: derivePlanHeadcount({
            partySize: planInput.partySize,
            hostUserId: ctx.user.userId,
            participants: [{ userId: ctx.user.userId, status: 'accepted' }],
          }),
          expiresAt: input.startsAt ?? new Date(Date.now() + PROPOSED_PLAN_TTL_MS),
          participants: { create: { userId: ctx.user.userId, role: 'creator', status: 'accepted', respondedAt: new Date() } },
        } });
        const inserted = await insertBookableSelections(tx, plan.id, supplies);
        if (handoffs.length) {
          const reportedAt = new Date();
          // A new Plan's selections take positions 0..n-1; its lines follow them.
          const first = inserted.ids.length;
          for (const [index, line] of handoffs.entries()) {
            await tx.planItem.create({ data: {
              planId: plan.id, ...handoffItemData(line, plan.areaLabel), position: first + index,
              guestBookedAt: line.booked ? reportedAt : null,
              guestBookedFor: line.booked ? line.bookedFor ?? null : null,
            } });
          }
        }
        return { id: plan.id };
      }, 'Another change to this Plan is in flight. Retry with the same idempotency key.');
    }),

  addBookables: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-add-bookables' }))
    .input(z.object({ planId: z.string().min(1), bookableSelections: bookableSelectionsInput }).strict())
    .mutation(async ({ ctx, input }) => {
      // Only the creator's request may spend a Google lookup.
      if (input.bookableSelections.some((s) => s.sourceKind === 'googlePlace')) await loadPlanForCreator(input.planId, ctx.user.userId);
      const places = await resolveGooglePlaceSelections(input.bookableSelections);
      const { ids, addedTitles } = await serializableTransactionWithRetry(async (tx) => {
        const plan = await loadPlanForCreator(input.planId, ctx.user.userId, tx);
        assertPlanMutable(plan, new Date());
        const supplies = await resolveBookableSelections(tx, ctx.user.userId, input.bookableSelections, new Date(), places);
        return insertBookableSelections(tx, plan.id, supplies, plan.items);
      }, 'Another change to this Plan is in flight. Retry the same selections.');
      dispatchPlanItemAdded({ planId: input.planId, actorUserId: ctx.user.userId, itemTitles: addedTitles });
      return { ids };
    }),

  create: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 12, label: 'plan-create' }))
    .input(createPlanInput)
    .mutation(async ({ ctx, input }) => {
      assertPlanRange(input.startsAt, input.endsAt);
      const key = { creatorUserId_idempotencyKey: { creatorUserId: ctx.user.userId, idempotencyKey: input.idempotencyKey } };
      assertLocation(input.latitude, input.longitude);
      const existing = await db.plan.findUnique({ where: key });
      if (existing) return existingPlanResult(existing);
      // After the idempotent read: a retry of a Plan that has since started still returns it.
      assertStartNotPast(input.startsAt, new Date());

      const expiresAt = input.startsAt ?? new Date(Date.now() + PROPOSED_PLAN_TTL_MS);
      try {
        const plan = await db.plan.create({
          data: {
            creatorUserId: ctx.user.userId,
            idempotencyKey: input.idempotencyKey,
            title: input.title,
            intent: input.intent,
            startsAt: input.startsAt ?? null,
            endsAt: input.endsAt ?? null,
            areaLabel: input.areaLabel ?? null,
            latitude: input.latitude ?? null,
            longitude: input.longitude ?? null,
            partySize: input.partySize ?? null,
            budgetCents: input.budgetCents,
            sharedEstimateCents: input.sharedEstimateCents,
            eachEstimateCents: input.eachEstimateCents,
            headcount: derivePlanHeadcount({
              partySize: input.partySize ?? null,
              hostUserId: ctx.user.userId,
              participants: [{ userId: ctx.user.userId, status: 'accepted' }],
            }),
            joinToken: newJoinToken(),
            needs: [...new Set(input.needs)],
            expiresAt,
            // The creator is on their own Plan, and is already going.
            participants: { create: { userId: ctx.user.userId, role: 'creator', status: 'accepted', respondedAt: new Date() } },
          },
        });
        return { id: plan.id };
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
        const concurrent = await db.plan.findUnique({ where: key });
        if (concurrent) return existingPlanResult(concurrent);
        throw error;
      }
    }),

  get: protectedProcedure
    .input(z.object({ planId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const plan = await loadPlanForParticipant(input.planId, ctx.user.userId);
      await ensureTableBookingLinks();
      return withPlanTimeZone(serializePlan(plan, new Date(), ctx.user.userId, await partyBookingFacts([plan])));
    }),

  /**
   * Does this Plan actually work? Read-only: it answers the question and
   * changes nothing, so a guest can ask it as often as they like while they
   * are still moving things around.
   *
   * Unlike Prime Path, a missing party size is NOT filled in from the count of
   * people who have said yes. Prime Path uses that floor to rank, where
   * understating the group only mis-orders a list. Here it would total a
   * per-person price for too few people and tell the guest their budget fits
   * when it does not, so the checks refuse and name what is missing instead.
   */
  feasibility: protectedProcedure
    .input(z.object({ planId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const plan = await loadPlanForParticipant(input.planId, ctx.user.userId);
      // Cancelled items are history. Judging a Plan against something the group
      // already dropped would report clashes nobody can act on.
      const live = plan.items.filter((item) => item.status !== 'cancelled');

      // Nothing caps how many items a Plan may hold, and every seated
      // participant can reach this. Rather than let one Plan dictate the size
      // of five supply queries, an oversized one is refused outright. Saying
      // so is honest; silently judging the first N would not be.
      if (live.length > FEASIBILITY_MAX_ITEMS) {
        throw new TRPCError({
          code: 'PAYLOAD_TOO_LARGE',
          message: `This Plan holds ${live.length} items. Feasibility is measured for up to ${FEASIBILITY_MAX_ITEMS}.`,
        });
      }

      const sources = await planLegSources(live);

      return planFeasibility(legsForPlan(sources), {
        startsAt: plan.startsAt, endsAt: plan.endsAt,
        partySize: plan.partySize, budgetCents: plan.budgetCents,
        sharedEstimateCents: plan.sharedEstimateCents, eachEstimateCents: plan.eachEstimateCents,
      });
    }),

  /**
   * A suggested timeline in the Plan's own order: arrive and leave times per
   * stop, each labelled set or estimated, with opening hours where Google
   * lists them. It writes nothing; the Quick check stays the judge of facts.
   */
  itinerary: protectedProcedure
    .input(z.object({ planId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const plan = await loadPlanForParticipant(input.planId, ctx.user.userId);
      const live = plan.items.filter((item) => item.status !== 'cancelled');
      if (live.length > FEASIBILITY_MAX_ITEMS) {
        throw new TRPCError({
          code: 'PAYLOAD_TOO_LARGE',
          message: `This Plan holds ${live.length} items. A timeline is built for up to ${FEASIBILITY_MAX_ITEMS}.`,
        });
      }
      const sources = await planLegSources(live);
      const placeIds = [...new Set(live.map(stopPlaceId).filter((id): id is string => !!id))].slice(0, ITINERARY_MAX_HOURS_LOOKUPS);
      const hours = new Map(await Promise.all(placeIds.map(async (placeId) =>
        [placeId, await placeHoursResolver(placeId)] as const)));
      const itemById = new Map(live.map((item) => [item.id, item]));
      const sourceById = new Map(sources.map((source) => [source.id, source]));

      const stops: ItineraryStopInput[] = legsForPlan(sources).map((leg) => {
        const source = sourceById.get(leg.itemId)!;
        const item = itemById.get(leg.itemId)!;
        const timeSource: TimeSource | null = source.offer?.startsAt ? 'offer'
          : source.party?.startsAt ? 'party'
            : source.guestBookedFor ? 'guestBooking' : null;
        return { leg, timeSource, hours: hours.get(stopPlaceId(item) ?? '') ?? null };
      });
      const timeZone = await areaTimeZone({ lat: plan.latitude, lng: plan.longitude });
      return buildItinerary(stops, { startsAt: plan.startsAt, endsAt: plan.endsAt, timeZone });
    }),

  /**
   * What a group sees about each place on the Plan: its photo, rating and
   * price, whether it is open at the stop's time, and how to book it outside
   * Bytspot. Separate from plans.get so a Plan opens without waiting on
   * Google. Rooms and Bytspot offers are skipped: they have their own pages.
   */
  stopDetails: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-stop-details' }))
    .input(z.object({ planId: z.string().min(1), includeManualListings: z.boolean().optional() }))
    .query(async ({ ctx, input }) => {
      const now = new Date();
      const plan = forParticipant(await db.plan.findUnique({ where: { id: input.planId }, include: stopDetailsInclude }), ctx.user.userId);
      // Through iOS 1.1.27, one null placeId prevents decoding details for every stop.
      const references = plan.items.filter(item => item.status !== 'cancelled' && (stopPlaceId(item) || (input.includeManualListings && stopVenue(item))));
      const googleItems = new Set(references.filter(stopPlaceId).slice(0, ITINERARY_MAX_HOURS_LOOKUPS).map(item => item.id));
      // Listed venues already have local handoff facts. Don't lose them just
      // because earlier stops used up the separate budget for Google lookups.
      const places = references.filter(item => isListedSelection(item) || googleItems.has(item.id)).slice(0, FEASIBILITY_MAX_ITEMS);
      if (places.length === 0) return { stops: [], timeZone: null };
      await ensureTableBookingLinks();
      const firstPoint = places.map((item) => itemDestination(item, now)).find(Boolean) ?? null;
      const timeZone = await areaTimeZone(plan.latitude !== null ? { lat: plan.latitude, lng: plan.longitude } : firstPoint)
        ?? 'America/New_York';
      const stops = await Promise.all(places.map(async (item) => {
        const placeId = stopPlaceId(item);
        const venue = stopVenue(item);
        const listed = stopTableLink(item);
        const lookup = googleItems.has(item.id) ? placeId : null;
        const [facts, hours, google] = await Promise.all([
          lookup ? cardFactsResolver(lookup, 200) : null, lookup ? placeHoursResolver(lookup) : null,
          lookup && !listed ? placeContactResolver(lookup) : null,
        ]);
        const contact = stopContact(venue, google);
        const cover = venue && listedCover(venue);
        const at = item.guestBookedFor ?? item.arrivesAt ?? plan.startsAt ?? null;
        return {
          itemId: item.id,
          placeId,
          photoUrl: cover ?? facts?.photoUrl ?? null,
          photoAttribution: cover ? undefined : facts?.photoAttribution,
          rating: facts?.rating ?? null,
          price: facts?.price ?? null,
          // At the stop's own time when the Plan has one; otherwise unknown, never "now".
          openAtStop: at ? { at: at.toISOString(), open: openAt(hours, at, timeZone) } : null,
          booking: stopBooking({
            listed: listed ? { provider: listed.provider, url: listed.url } : null,
            website: contact.website,
            phone: contact.phone,
            plan: { at, partySize: plan.partySize ?? null, timeZone },
          }),
        };
      }));
      return { stops, timeZone };
    }),

  /**
   * Prime Path (§5): per need, the one defaulted, explained, confirmable path
   * for this Plan plus the alternates a decline auto-promotes into. Ranking is
   * per need — a nightlife room is never weighed against a coffee hold — and
   * candidates are the Plan's own attached supply, so no discovery or
   * visibility surface is invented here. Party seats are read Live (capacity
   * minus granted guests), never Typical. Rules-only; the ranker carries the
   * contract.
   */
  primePath: protectedProcedure
    .input(z.object({ planId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const now = new Date();
      const plan = await loadPlanForParticipant(input.planId, ctx.user.userId);
      const live = plan.items.filter((item) => item.status !== 'cancelled');
      const partyIds = [...new Set(live.filter((item) => item.partyId).map((item) => item.partyId as string))];
      const [parties, occupancy] = partyIds.length === 0
        ? [[] as PartyFacts[], [] as { partyId: string; _count: { _all: number } }[]]
        : await Promise.all([
            db.party.findMany({ where: { id: { in: partyIds } }, select: { id: true, capacity: true, status: true, admissionPaused: true, closedAt: true, endsAt: true, startsAt: true, arrivalVenueId: true } }),
            db.partyGuest.groupBy({ by: ['partyId'], where: { partyId: { in: partyIds }, accessGranted: true }, _count: { _all: true } }),
          ]);
      const venueIds = [...new Set(parties.flatMap((party) => party.arrivalVenueId ? [party.arrivalVenueId] : []))];
      const liveByVenue = venueIds.length > 0 ? await latestCrowdByVenue(venueIds, now) : new Map();
      const partyMap = new Map(parties.map((party) => {
        const row = liveByVenue.get(party.arrivalVenueId ?? '');
        const facts: PartyFacts = {
          ...party,
          live: row ? { level: row.level, label: row.label, source: row.source, recordedAt: row.recordedAt } : null,
        };
        return [party.id, facts] as const;
      }));
      const occupancyMap = new Map(occupancy.map((row) => [row.partyId, row._count._all]));
      const readiness = planReadiness(plan.participants);
      // A Plan with no stated size still has to seat the people going, so the
      // committed count is the honest floor when partySize is unset.
      const partySize = plan.partySize ?? Math.max(1, readiness.going);

      // ─── B4c: Discovery candidate pool (Option B — membership-gated) ───
      // Surface published parties the user is eligible for but hasn't attached.
      // Only when the Plan declares 'nightlife' as a need and has a location.
      const wantsNightlife = (plan.needs as string[]).includes('nightlife');
      let discoveredCandidates: import('../services/primePath').PrimePathCandidate[] = [];
      if (wantsNightlife && plan.latitude != null && plan.longitude != null) {
        const attachedPartyIds = new Set(partyIds);
        const DISCOVERY_RADIUS_MILES = 3.5;
        // A Party's own coordinates lead; a bound arrival venue answers for
        // parties published before they existed. Neither means Bytspot does
        // not know where the Party is, so it reaches no geographic surface.
        // The box is the shared spherical one: a flat degree offset is
        // narrower than the circle it stands for, and narrower hides rows.
        const withinBox = boundingBoxWhere(plan.latitude, plan.longitude, DISCOVERY_RADIUS_MILES);
        // Identity is read before the parties, not beside them: tier and
        // circles belong in the query so an ineligible row cannot take a slot
        // under `take` from one the user could actually be shown.
        const [user, userCircles, blocked] = await Promise.all([
          db.user.findUnique({ where: { id: ctx.user.userId }, select: { membershipTier: true } }),
          db.socialCircleMember.findMany({ where: { userId: ctx.user.userId }, select: { circleId: true } }),
          blockedUserIds(ctx.user.userId),
        ]);
        const discoverableGate = discoverablePartyWhere(now, [...blocked]);
        const discoveryTier = user?.membershipTier ?? '';
        const discoveryCircleIds = userCircles.map((m) => m.circleId);
        const discoverableParties = await db.party.findMany({
            where: {
              ...discoverableGate,
              id: { notIn: [...attachedPartyIds] },
              requiredMembershipTier: { in: Object.keys(membershipTierRank).filter((tier) => meetsRequiredMembershipTier(discoveryTier, tier)) },
              // Two ORs cannot share one `where`, so both clauses are ANDed.
              AND: [
                ...discoverableGate.AND,
                { OR: [withinBox, { lat: null, arrivalVenue: withinBox }] },
                { OR: [{ audienceCircleIds: { isEmpty: true } }, ...(discoveryCircleIds.length > 0 ? [{ audienceCircleIds: { hasSome: discoveryCircleIds } }] : [])] },
                // Time overlap: party hasn't ended and starts within 24h of Plan
                plan.startsAt ? {
                  startsAt: { lte: new Date(plan.startsAt.getTime() + 24 * 60 * 60 * 1000) },
                  OR: [{ endsAt: null }, { endsAt: { gte: now } }],
                } : {
                  OR: [{ endsAt: null }, { endsAt: { gte: now } }],
                },
              ],
            },
            select: {
              id: true, title: true, capacity: true, status: true, admissionPaused: true,
              closedAt: true, endsAt: true, startsAt: true, accessMode: true,
              requiredMembershipTier: true, audienceCircleIds: true,
              templateId: true, locationDisclosure: true, shareLinkExpiresAt: true,
              lat: true, lng: true,
              arrivalVenue: { select: { lat: true, lng: true } },
            },
            take: 20,
        });
        // Occupancy for discovered parties only — not the whole system.
        const discoveredIds = discoverableParties.map((p) => p.id);
        const discoveryOccupancy = discoveredIds.length > 0
          ? await db.partyGuest.groupBy({ by: ['partyId'], where: { partyId: { in: discoveredIds }, accessGranted: true }, _count: { _all: true } })
          : [];
        // Fail closed when the user row is missing: an absent tier is not
        // evidence of green, and this is the same default the browse
        // endpoint uses.
        const userTier = discoveryTier;
        const userCircleIds = new Set(discoveryCircleIds);
        const discoveryOccMap = new Map(discoveryOccupancy.map((row) => [row.partyId, row._count._all]));
        const discoverable: DiscoverablePartyFacts[] = discoverableParties.map((p) => ({
          id: p.id, title: p.title, capacity: p.capacity, status: p.status,
          admissionPaused: p.admissionPaused, closedAt: p.closedAt, endsAt: p.endsAt,
          startsAt: p.startsAt, accessMode: p.accessMode,
          requiredMembershipTier: p.requiredMembershipTier,
          audienceCircleIds: p.audienceCircleIds,
          templateId: p.templateId,
          locationDisclosure: p.locationDisclosure,
          shareLinkExpiresAt: p.shareLinkExpiresAt,
          latitude: p.lat ?? p.arrivalVenue?.lat ?? null,
          longitude: p.lng ?? p.arrivalVenue?.lng ?? null,
        }));
        discoveredCandidates = candidatesFromDiscovery(discoverable, discoveryOccMap, { userTier, userCircleIds, attachedPartyIds }, now, primeTiming(plan, now, 'nightlife'));
      }

      // Rank within each need, preserving item (createdAt) order across needs.
      const byNeed = new Map<string, PlanItemFacts[]>();
      for (const item of live) {
        const group = byNeed.get(item.needKind) ?? [];
        group.push(item as unknown as PlanItemFacts);
        byNeed.set(item.needKind, group);
      }
      const needs = [...byNeed.entries()].map(([needKind, items]) => {
        const attached = candidatesFromPlan(items, partyMap, occupancyMap, { partySize }, now, primeTiming(plan, now, needKind));
        // B4c: merge discovered candidates into the nightlife need.
        const pool = needKind === 'nightlife' ? [...attached, ...discoveredCandidates] : attached;
        return { needKind, ...rankPrimePath(pool, { partySize, goingCount: readiness.going }) };
      });
      // If the Plan has a nightlife need but no attached nightlife items,
      // byNeed won't have an entry — surface discovered-only candidates.
      if (wantsNightlife && !byNeed.has('nightlife') && discoveredCandidates.length > 0) {
        needs.push({ needKind: 'nightlife', ...rankPrimePath(discoveredCandidates, { partySize, goingCount: readiness.going }) });
      }
      return { needs };
    }),

  list: protectedProcedure.query(async ({ ctx }) => {
    const now = new Date();
    const plans = await db.plan.findMany({
      where: { deletedAt: null, participants: { some: { userId: ctx.user.userId, status: { not: 'removed' } } } },
      include: planInclude,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const visible = plans.filter((plan) => !plan.deletedAt);
    const facts = await partyBookingFacts(visible);
    await ensureTableBookingLinks();
    return { plans: await Promise.all(visible.map((plan) => withPlanTimeZone(serializePlan(plan, now, ctx.user.userId, facts)))) };
  }),

  /**
   * Join by link. The token is the credential the creator shared out-of-band
   * — a text they sent from their own device — so holding it is what seats you.
   * This is the one Plan write that does not start from an existing seat. You
   * join as a guest with status `invited`: you are on the Plan, but your own
   * attendance is still yours to confirm.
   */
  joinByToken: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'plan-join' }))
    .input(z.object({ token: z.string().min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      await ensureTableBookingLinks();
      let seatedPlanId: string | null = null;
      let creditedCreatorId: string | null = null;
      // Reading the cap and then writing against it has to say Serializable out
      // loud, exactly as invite does: concurrent joins could each pass a stale
      // cap check and push the Plan past MAX_PLAN_PARTICIPANTS.
      const joined = await serializableTransaction(async (tx) => {
        seatedPlanId = null;
        creditedCreatorId = null;
        const plan = await tx.plan.findUnique({ where: { joinToken: input.token }, include: planInclude });
        // A closed or unknown link is indistinguishable from a Plan that never
        // existed — the same wall a non-participant hits everywhere else.
        if (
          !plan ||
          plan.deletedAt ||
          plan.lifecycle === 'cancelled' ||
          isProposedPlanExpired(plan, now) ||
          (plan.lifecycle === 'confirmed' && isPlanOver(plan, now))
        ) {
          throw planNotFound();
        }

        // Scoped to this one Plan's creator, read on the transaction client so
        // the returned state matches the row just written.
        const granted = await partyBookingFacts([plan], tx);

        const seat = plan.participants.find((p) => p.userId === ctx.user.userId);
        if (seat) {
          // A removed guest does not get back in by reusing the link.
          if (seat.status === 'removed') throw planNotFound();
          return serializePlan(plan, now, ctx.user.userId, granted);
        }
        // A link forwarded to someone the creator blocked, or who blocked them, seats nobody.
        if (await isBlockedBetween(ctx.user.userId, plan.creatorUserId)) throw planNotFound();

        if (plan.participants.filter((p) => p.status !== 'removed').length >= MAX_PLAN_PARTICIPANTS) {
          throw new TRPCError({ code: 'CONFLICT', message: 'This Plan is full.' });
        }

        try {
          await tx.planParticipant.create({
            data: { planId: plan.id, userId: ctx.user.userId, role: 'guest', status: 'invited' },
          });
        } catch (error) {
          // A concurrent join of the same user raced us; Serializable turns it
          // into a retryable conflict rather than a duplicate seat.
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            throw new TRPCError({ code: 'CONFLICT', message: 'Another change to this Plan is in flight. Try again.' });
          }
          throw error;
        }

        // The loaded snapshot plus the seat just written is the current state;
        // returning it avoids a second read of a row we already know.
        plan.participants.push({
          id: 'pending', planId: plan.id, userId: ctx.user.userId, role: 'guest',
          status: 'invited', respondedAt: null, createdAt: now, updatedAt: now,
        } as LoadedPlan['participants'][number]);
        seatedPlanId = plan.id;
        if (await claimPlanInvite(tx, ctx.user.userId, plan.creatorUserId, now)) creditedCreatorId = plan.creatorUserId;
        return serializePlan(plan, now, ctx.user.userId, granted);
      }, 'Another change to this Plan is in flight. Try again.');
      if (seatedPlanId) dispatchPlanJoined({ planId: seatedPlanId, joinerUserId: ctx.user.userId });
      if (creditedCreatorId) {
        await settleReferralsQuietly(creditedCreatorId);
        // An unconfirmed member is connected by payInviterOf once they confirm.
        await connectInvitedMemberQuietly(ctx.user.userId, creditedCreatorId);
      }
      return withPlanTimeZone(joined);
    }),

  /** Soft removal only: retain all supply/history and the create key. Never
   * release a hold, cancel fulfillment, or call a payment/refund path here.
   */
  delete: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'plan-delete' }))
    .input(z.object({ planId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => serializableTransactionWithRetry(async (tx) => {
      // Do not use the normal loader: only this endpoint may see a tombstone,
      // and only its creator may receive an idempotent success for it.
      const plan = await tx.plan.findUnique({ where: { id: input.planId }, include: planInclude });
      if (!plan || plan.creatorUserId !== ctx.user.userId) throw planNotFound();
      if (plan.deletedAt) return { deleted: true as const };
      const facts = await partyBookingFacts([plan], tx);
      if (planHasProtectedSupply(plan, facts)) {
        throw new TRPCError({ code: 'CONFLICT', message: 'This Plan has a booking or pending hold and cannot be deleted.' });
      }
      await tx.plan.update({ where: { id: plan.id }, data: { deletedAt: new Date() } });
      return { deleted: true as const };
    }, 'Another change to this Plan is in flight. Try again.')),

  /** Only the creator confirms, and only their own decision is recorded. */
  confirm: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'plan-confirm' }))
    .input(z.object({ planId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const plan = await loadPlanForCreator(input.planId, ctx.user.userId);
      assertPlanMutable(plan, now);
      if (plan.lifecycle === 'confirmed') return { id: plan.id, lifecycle: plan.lifecycle };
      // Conditioned on the row still being proposed, so a cancel that lands
      // between the read and the write cannot be overwritten here.
      const confirmed = await db.plan.updateMany({
        where: { id: plan.id, deletedAt: null, lifecycle: 'proposed' },
        data: { lifecycle: 'confirmed', confirmedAt: now, expiresAt: null },
      });
      if (confirmed.count === 0) {
        const current = await db.plan.findUnique({ where: { id: plan.id }, select: { lifecycle: true, deletedAt: true } });
        if (!current || current.deletedAt) throw planNotFound();
        if (current.lifecycle === 'confirmed') return { id: plan.id, lifecycle: 'confirmed' };
        throw new TRPCError({ code: 'CONFLICT', message: 'This Plan was cancelled.' });
      }
      dispatchPlanDecided({ planId: plan.id, actorUserId: ctx.user.userId, decision: 'confirmed' });
      return { id: plan.id, lifecycle: 'confirmed' };
    }),

  /** Cancelling is terminal, and always wins a race against confirming. */
  cancel: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 20, label: 'plan-cancel' }))
    .input(z.object({ planId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const plan = await loadPlanForCreator(input.planId, ctx.user.userId);
      if (plan.lifecycle === 'cancelled') return { id: plan.id, lifecycle: plan.lifecycle };
      const cancelled = await db.plan.updateMany({
        where: { id: plan.id, deletedAt: null, lifecycle: { not: 'cancelled' } },
        data: { lifecycle: 'cancelled', cancelledAt: new Date() },
      });
      if (cancelled.count === 0) await loadPlanForCreator(plan.id, ctx.user.userId);
      else dispatchPlanDecided({ planId: plan.id, actorUserId: ctx.user.userId, decision: 'cancelled' });
      return { id: plan.id, lifecycle: 'cancelled' };
    }),

  /**
   * REA location: a join link that was forwarded too far can be killed. The
   * creator gets a fresh link and the old one stops seating anyone; people
   * already on the Plan keep their seats. (Links also stop working when the
   * Plan expires, is cancelled or is over; see joinByToken.)
   */
  rotateJoinLink: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 10, label: 'plan-rotate-join-link' }))
    .input(z.object({ planId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const plan = await loadPlanForCreator(input.planId, ctx.user.userId);
      const joinToken = newJoinToken();
      const updated = await db.plan.updateMany({
        where: { id: plan.id, creatorUserId: ctx.user.userId, deletedAt: null },
        data: { joinToken },
      });
      if (updated.count !== 1) await loadPlanForCreator(plan.id, ctx.user.userId);
      return { id: plan.id, joinToken };
    }),

  /**
   * Invite takes a userId and deliberately performs no relationship check.
   * Spot Code exists to introduce strangers, so a prior-relationship gate here
   * would reject the very handoff it is meant to enable.
   */
  invite: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-invite' }))
    .input(z.object({ planId: z.string().min(1), userId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const plan = await loadPlanForCreator(input.planId, ctx.user.userId);
      assertPlanMutable(plan, now);
      if (input.userId === ctx.user.userId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'You are already on this Plan.' });
      }
      const invitee = await db.user.findUnique({ where: { id: input.userId }, select: { id: true } });
      // Someone either of them blocked reads exactly like nobody.
      if (!invitee || await isBlockedBetween(ctx.user.userId, invitee.id)) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'That person could not be found.' });
      }

      // Reading a limit and then writing against it has to say Serializable
      // out loud: two concurrent invites to different users would both pass a
      // stale cap check and push the Plan past MAX_PLAN_PARTICIPANTS.
      let seated = false;
      const result = await serializableTransaction(async (tx) => {
        seated = false;
        const fresh = await loadPlanForCreator(plan.id, ctx.user.userId, tx);
        assertPlanMutable(fresh, now);

        // Re-read on the transaction client so a P2002 is a true race, not a
        // predictable outcome. An expected unique violation inside a Postgres
        // transaction aborts it and every following statement fails.
        const existing = await tx.planParticipant.findUnique({
          where: { planId_userId: { planId: fresh.id, userId: input.userId } },
          select: { status: true },
        });
        if (existing && existing.status !== 'removed') return { status: existing.status };

        if (fresh.participants.filter((p) => p.status !== 'removed').length >= MAX_PLAN_PARTICIPANTS) {
          throw new TRPCError({ code: 'CONFLICT', message: 'This Plan is full.' });
        }

        if (existing) {
          // Reviving only removed rows keeps this from overwriting an answer
          // someone has already given.
          await tx.planParticipant.update({
            where: { planId_userId: { planId: fresh.id, userId: input.userId } },
            data: { status: 'invited', respondedAt: null },
          });
          seated = true;
          return { status: 'invited' as const };
        }

        try {
          const created = await tx.planParticipant.create({
            data: { planId: fresh.id, userId: input.userId, role: 'guest', status: 'invited' },
          });
          seated = true;
          return { status: created.status };
        } catch (error) {
          // A concurrent invite of the same person raced us. Let Serializable
          // do its job and surface the conflict at the transaction boundary.
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            throw new TRPCError({ code: 'CONFLICT', message: 'Another change to this Plan is in flight. Try again.' });
          }
          throw error;
        }
      }, 'Another change to this Plan is in flight. Try again.');
      if (seated) dispatchPlanInvited({ planId: plan.id, inviterUserId: ctx.user.userId, inviteeUserId: input.userId });
      return result;
    }),

  /** A participant answers only for themselves. */
  respond: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-respond' }))
    .input(z.object({ planId: z.string().min(1), response: z.enum(PARTICIPANT_RESPONSES) }))
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const plan = await loadPlanForParticipant(input.planId, ctx.user.userId);
      assertPlanMutable(plan, now);
      // Re-read the Plan inside the transaction so a cancel that lands after
      // the initial load cannot be followed by a response on a dead Plan.
      return serializableTransaction(async (tx) => {
        const fresh = await loadPlanForParticipant(plan.id, ctx.user.userId, tx);
        assertPlanMutable(fresh, now);
        const answered = await tx.planParticipant.updateMany({
          where: { planId: fresh.id, userId: ctx.user.userId, status: { not: 'removed' } },
          data: { status: input.response, respondedAt: now },
        });
        if (answered.count === 0) throw planNotFound();
        await tx.plan.update({
          where: { id: fresh.id },
          data: {
            headcount: derivePlanHeadcount({
              partySize: fresh.partySize,
              hostUserId: fresh.creatorUserId,
              participants: fresh.participants.map((seat) => (
                seat.userId === ctx.user.userId ? { ...seat, status: input.response } : seat
              )),
            }),
          },
        });
        return { status: input.response };
      }, 'Another change to this Plan is in flight. Try again.');
    }),

  remove: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-remove' }))
    .input(z.object({ planId: z.string().min(1), userId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const plan = await loadPlanForCreator(input.planId, ctx.user.userId);
      assertPlanMutable(plan, now);
      if (input.userId === ctx.user.userId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cancel the Plan instead of removing yourself.' });
      }
      return serializableTransaction(async (tx) => {
        const fresh = await loadPlanForCreator(plan.id, ctx.user.userId, tx);
        assertPlanMutable(fresh, now);
        const removed = await tx.planParticipant.updateMany({
          where: { planId: fresh.id, userId: input.userId, status: { not: 'removed' } },
          data: { status: 'removed', respondedAt: now },
        });
        if (removed.count === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'That person is not on this Plan.' });
        await tx.plan.update({
          where: { id: fresh.id },
          data: {
            headcount: derivePlanHeadcount({
              partySize: fresh.partySize,
              hostUserId: fresh.creatorUserId,
              participants: fresh.participants.map((seat) => (
                seat.userId === input.userId ? { ...seat, status: 'removed' } : seat
              )),
            }),
          },
        });
        return { status: 'removed' as const };
      }, 'Another change to this Plan is in flight. Try again.');
    }),

  setNeeds: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-needs' }))
    .input(z.object({ planId: z.string().min(1), needs: z.array(z.string().trim().min(1).max(40)).max(12) }))
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const plan = await loadPlanForCreator(input.planId, ctx.user.userId);
      assertPlanMutable(plan, now);
      const needs = [...new Set(input.needs)];
      const updated = await db.plan.updateMany({ where: { id: plan.id, deletedAt: null }, data: { needs } });
      if (updated.count === 0) throw planNotFound();
      return { needs, openNeeds: openNeeds({ ...plan, needs }, plan.items) };
    }),

  /** Time, size, budget and place, set after creation. Omitted keeps a field; null clears it. */
  update: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-update' }))
    .input(z.object({
      planId: z.string().min(1),
      startsAt: z.coerce.date().nullable().optional(),
      endsAt: z.coerce.date().nullable().optional(),
      partySize: z.number().int().min(1).max(200).nullable().optional(),
      budgetCents: planAmount.nullable().optional(),
      sharedEstimateCents: planAmount.nullable().optional(),
      eachEstimateCents: planAmount.nullable().optional(),
      areaLabel: z.string().trim().min(1).max(80).nullable().optional(),
      latitude: z.number().min(-90).max(90).nullable().optional(),
      longitude: z.number().min(-180).max(180).nullable().optional(),
    }).strict())
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      assertLocation(input.latitude, input.longitude);
      if (input.startsAt !== undefined) assertStartNotPast(input.startsAt, now);
      let change = null as PlanChange | null;
      const result = await serializableTransaction(async (tx) => {
        const plan = await loadPlanForCreator(input.planId, ctx.user.userId, tx);
        assertPlanMutable(plan, now);
        const startsAt = input.startsAt === undefined ? plan.startsAt : input.startsAt;
        const endsAt = input.endsAt === undefined ? plan.endsAt : input.endsAt;
        if (input.startsAt !== undefined || input.endsAt !== undefined) assertPlanRange(startsAt, endsAt);
        const data: Prisma.PlanUpdateInput = {};
        if (input.startsAt !== undefined) {
          data.startsAt = input.startsAt;
          // A proposed Plan waits until its start, or a week from now once it has none.
          if (plan.lifecycle === 'proposed') data.expiresAt = input.startsAt ?? new Date(now.getTime() + PROPOSED_PLAN_TTL_MS);
        }
        if (input.endsAt !== undefined) data.endsAt = input.endsAt;
        if (input.partySize !== undefined) {
          data.partySize = input.partySize;
          data.headcount = derivePlanHeadcount({
            partySize: input.partySize,
            hostUserId: plan.creatorUserId,
            participants: plan.participants,
          });
        }
        if (input.budgetCents !== undefined) data.budgetCents = input.budgetCents;
        if (input.sharedEstimateCents !== undefined) data.sharedEstimateCents = input.sharedEstimateCents;
        if (input.eachEstimateCents !== undefined) data.eachEstimateCents = input.eachEstimateCents;
        if (input.areaLabel !== undefined) data.areaLabel = input.areaLabel;
        if (input.latitude !== undefined) { data.latitude = input.latitude; data.longitude = input.longitude; }
        await tx.plan.update({ where: { id: plan.id }, data });
        change = planChangeOf(plan, input);
        return { id: plan.id };
      }, 'Another change to this Plan is in flight. Try again.');
      if (change) dispatchPlanChanged({ planId: result.id, actorUserId: ctx.user.userId, change });
      return result;
    }),

  /**
   * Attaching supply. The caller never states the capability: it is derived
   * from the supply, so a Plan cannot advertise a booking Bytspot does not
   * control. Phase 2 accepts a generic `supplyRef` alongside the legacy
   * top-level `partyId`; a caller may set at most one supply. An item with
   * no supply behind it is a reference, and stays `details`.
   */
  attach: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-attach' }))
    .input(
      z.object({
        planId: z.string().min(1),
        needKind: z.string().trim().min(1).max(40),
        title: filteredText(z.string().trim().min(1).max(120)).optional(),
        // Legacy top-level partyId is kept for one release so unshipped iOS
        // builds do not break; a follow-up removes it. Prefer supplyRef.
        partyId: z.string().min(1).optional(),
        supplyRef: z
          .object({
            partyId: z.string().min(1).optional(),
            coffeeReservationId: z.string().min(1).optional(),
          })
          .optional(),
        // The Google place a reference points at. Not supply: it grants no
        // capability, it only lets a listed booking link follow the item.
        placeId: z.string().regex(/^[A-Za-z0-9_-]{1,255}$/).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Resolved before the write transaction, so a slow Google call never holds it open.
      const place = input.placeId && !input.partyId && !input.supplyRef ? await placeLocationResolver(input.placeId) : null;
      const placeResolvedAt = place ? new Date() : null;
      let addedTitle: string | null = null;
      const attached = await serializableTransactionWithRetry(async (tx) => {
      addedTitle = null;
      const plan = await loadPlanForCreator(input.planId, ctx.user.userId, tx);
      assertPlanMutable(plan, new Date());
      if (input.partyId && input.supplyRef?.partyId && input.partyId !== input.supplyRef.partyId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Conflicting room references.' });
      }
      const partyId = input.supplyRef?.partyId ?? input.partyId ?? null;
      const coffeeReservationId = input.supplyRef?.coffeeReservationId ?? null;
      if (input.placeId && (partyId || coffeeReservationId)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'A place can only be named on an item with no supply.' });
      }
      // Revalidate ownership, live reservation and supply on every attempt.
      const supply = await resolveSupply(ctx.user.userId, { partyId, coffeeReservationId, title: input.title }, tx);
      if (supply.attachedItem && supply.attachedItem.planId !== plan.id) {
        throw new TRPCError({ code: 'CONFLICT', message: 'That reservation is already on another Plan.' });
      }
      const selectionKey = supply.reservationCoffeeSpotId
        ? `coffeeSpot:${supply.reservationCoffeeSpotId}` : partyId ? `party:${partyId}` : null;
      const matches = plan.items.filter((item) =>
        (input.placeId && isListedSelection(item) && isPlaceReference(item) && item.placeId === input.placeId)
        || (coffeeReservationId !== null && item.coffeeReservationId === coffeeReservationId)
        || (partyId !== null && item.partyId === partyId)
        || (selectionKey !== null && item.selectionKey === selectionKey)
        || (supply.reservationCoffeeSpotId != null && (item.coffeeSpotId === supply.reservationCoffeeSpotId
          || item.coffeeReservation?.coffeeSpotId === supply.reservationCoffeeSpotId)));
      if (matches.length > 1) throw new TRPCError({ code: 'CONFLICT', message: 'This offering has multiple existing items.' });
      const previous = matches[0];
      if (previous) {
        // Exact retries return history unchanged, including cancelled rows.
        if ((input.placeId && previous.placeId === input.placeId)
          || (coffeeReservationId && previous.coffeeReservationId === coffeeReservationId)
          || (partyId && previous.partyId === partyId)) {
          return { id: previous.id, capability: previous.capability, status: previous.status };
        }
        if (previous.status === 'cancelled' || previous.status === 'booked' || previous.coffeeReservationId
          || !previous.coffeeSpotId || previous.coffeeSpotId !== supply.reservationCoffeeSpotId || !supply.snapshot) {
          throw new TRPCError({ code: 'CONFLICT', message: 'This selection can no longer be upgraded.' });
        }
        // Keep the canonical BYT handle and item identity. This is the existing
        // coffee projection acquiring fulfillment, not a second booking engine.
        let bookableId = previous.bookableId;
        if (bookableId) {
          const { id: _id, ...snapshotData } = bookableCreateData(supply.snapshot);
          await tx.bookable.update({ where: { id: bookableId }, data: { ...snapshotData, snapshotAt: new Date() } });
        } else {
          bookableId = supply.snapshot.id;
          await tx.bookable.create({ data: bookableCreateData(supply.snapshot) });
        }
        const item = await tx.planItem.update({ where: { id: previous.id }, data: {
          coffeeSpotId: null, coffeeReservationId, bookableId, selectionKey,
          title: supply.title, capability: supply.capability,
        } });
        return { id: item.id, capability: item.capability, status: item.status };
      }
      if (supply.snapshot) await tx.bookable.create({ data: bookableCreateData(supply.snapshot) });
      const attachSequence = sequenceForAppend(plan.items);
      await applyPositionRepairs(tx, attachSequence.repairs);
      // A place item is the only one that names a Google place. The venue, when
      // Bytspot has listed that place, is what Nash counts. A miss stays null.
      const placeVenueId = input.placeId
        ? (await tx.venue.findUnique({ where: { googlePlaceId: input.placeId }, select: { id: true } }))?.id ?? null
        : null;
      const stop = stampForPlanItem({
        partyStartsAt: supply.partyStartsAt,
        partyArrivalVenueId: supply.partyArrivalVenueId,
        placeVenueId,
      });
      const item = await tx.planItem.create({ data: {
        planId: plan.id, needKind: input.needKind, title: supply.title,
        capability: supply.capability, partyId, coffeeReservationId,
        selectionKey, bookableId: supply.snapshot?.id ?? null,
        placeId: input.placeId ?? null,
        placeName: place?.name ?? null, placeAddress: place?.address ?? null,
        placeLat: place?.lat ?? null, placeLng: place?.lng ?? null, placeResolvedAt,
        venueId: stop.venueId, arrivesAt: stop.arrivesAt,
        position: attachSequence.position,
      } });
      addedTitle = supply.title;
      return { id: item.id, capability: item.capability, status: item.status };
    }, 'Another supply change is in flight, or this reservation is already attached. Retry the same request.');
      if (addedTitle) dispatchPlanItemAdded({ planId: input.planId, actorUserId: ctx.user.userId, itemTitles: [addedTitle] });
      return attached;
    }),

  /**
   * The booking spine — "every booking is a Plan of one". A lone bookable is
   * still a Plan: this creates a single-need Plan, seated by the caller, with
   * the supply already attached, in one transaction — so the rest of the system
   * (roll-up, recap, Prime Path) only ever reasons about Plans.
   *
   * It settles nothing and mints no Pass: the item stays `available` and the
   * capability is derived, never asserted. Actual settlement remains the
   * existing per-supply path (B3b flips the item to `booked` and freezes the
   * snapshot). Supply is required — a solo Plan with nothing behind it would be
   * an empty Plan, not a booking.
   */
  createSolo: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 12, label: 'plan-create-solo' }))
    .input(
      z.object({
        idempotencyKey: z.string().uuid(),
        needKind: z.string().trim().min(1).max(40),
        supplyRef: z.object({
          partyId: z.string().min(1).optional(),
          coffeeReservationId: z.string().min(1).optional(),
        }),
        title: filteredText(z.string().trim().min(1).max(80)).optional(),
        intent: filteredText(z.string().trim().min(1).max(280)).optional(),
        areaLabel: z.string().trim().max(80).optional(),
        partySize: z.number().int().min(1).max(200).optional(),
        startsAt: z.coerce.date().optional(),
        endsAt: z.coerce.date().optional(),
        ...planAmounts,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertPlanRange(input.startsAt, input.endsAt);
      const key = { creatorUserId_idempotencyKey: { creatorUserId: ctx.user.userId, idempotencyKey: input.idempotencyKey } };
      const existing = await db.plan.findUnique({ where: key });
      if (existing) return existingPlanResult(existing);
      assertStartNotPast(input.startsAt, new Date());

      const partyId = input.supplyRef.partyId ?? null;
      const coffeeReservationId = input.supplyRef.coffeeReservationId ?? null;
      const supply = await resolveSupply(ctx.user.userId, { partyId, coffeeReservationId, title: input.title });
      if (!supply.partyId && !supply.coffeeReservationId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'A solo Plan needs one supply.' });
      }

      // The supply names the Plan when the caller does not, so a solo Plan
      // cannot claim to be something other than the thing it wraps.
      const title = input.title ?? supply.title;
      const intent = input.intent ?? supply.title;
      const expiresAt = input.startsAt ?? new Date(Date.now() + PROPOSED_PLAN_TTL_MS);

      try {
        const created = await db.$transaction(async (tx) => {
          const plan = await tx.plan.create({
            data: {
              creatorUserId: ctx.user.userId,
              idempotencyKey: input.idempotencyKey,
              title,
              intent,
              startsAt: input.startsAt ?? null,
              endsAt: input.endsAt ?? null,
              areaLabel: input.areaLabel ?? null,
              latitude: null,
              longitude: null,
              partySize: input.partySize ?? null,
              budgetCents: input.budgetCents,
              sharedEstimateCents: input.sharedEstimateCents,
              eachEstimateCents: input.eachEstimateCents,
              headcount: derivePlanHeadcount({
                partySize: input.partySize ?? null,
                hostUserId: ctx.user.userId,
                participants: [{ userId: ctx.user.userId, status: 'accepted' }],
              }),
              joinToken: newJoinToken(),
              needs: [input.needKind],
              expiresAt,
              // The creator is on their own Plan, and is already going.
              participants: { create: { userId: ctx.user.userId, role: 'creator', status: 'accepted', respondedAt: new Date() } },
            },
          });
          if (supply.snapshot) await tx.bookable.create({ data: bookableCreateData(supply.snapshot) });
          const stop = stampForPlanItem({
            partyStartsAt: supply.partyStartsAt,
            partyArrivalVenueId: supply.partyArrivalVenueId,
          });
          await tx.planItem.create({
            data: {
              planId: plan.id,
              needKind: input.needKind,
              title: supply.title,
              capability: supply.capability,
              partyId: supply.partyId,
              coffeeReservationId: supply.coffeeReservationId,
              bookableId: supply.snapshot?.id ?? null,
              venueId: stop.venueId,
              arrivesAt: stop.arrivesAt,
              // The first item of a brand new Plan. Stated explicitly: leaving
              // it null would mean this code writes the very rows the nullable
              // column exists to identify as written by older code.
              position: 0,
            },
          });
          return { id: plan.id };
        });
        return created;
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          // Either our own idempotency replay raced us — return that Plan — or the
          // supply is already on another Plan, the same wall attach puts up.
          const concurrent = await db.plan.findUnique({ where: key });
          if (concurrent) return existingPlanResult(concurrent);
          throw new TRPCError({ code: 'CONFLICT', message: 'That reservation is already on another Plan.' });
        }
        throw error;
      }
    }),

  /**
   * "I booked it": the guest's record that they booked a listed place with
   * OpenTable or Resy. Bytspot cannot see that booking, so this never touches
   * `status` or `booked`, never counts toward a booked Plan and issues no
   * Pass. `booked: false` clears the record.
   */
  reportTableBooking: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-report-table-booking' }))
    .input(z.object({
      planId: z.string().min(1),
      itemId: z.string().min(1),
      booked: z.boolean(),
      bookedFor: z.coerce.date().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const plan = forCreator(await db.plan.findUnique({ where: { id: input.planId }, include: stopDetailsInclude }), ctx.user.userId);
      assertPlanMutable(plan, now);
      const item = plan.items.find((candidate) => candidate.id === input.itemId);
      if (!item || item.status === 'cancelled') throw new TRPCError({ code: 'NOT_FOUND', message: 'That item is not on this Plan.' });
      const handoff = Boolean(item.handoffProvider);
      if (!handoff) {
        await ensureTableBookingLinks();
        const placeId = stopPlaceId(item);
        const venue = stopVenue(item);
        const listed = stopTableLink(item);
        const { website } = stopContact(venue, placeId && !listed ? await placeContactResolver(placeId) : null);
        if (!listed && !(website && providerForUrl(website))) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only a place with a booking link can be marked booked here.' });
        }
      }
      // A place reference has no supply time, so the arrival is whatever the
      // guest just said — including nothing, which clears a time they withdrew.
      // A ride's time is its pickup, not an arrival at a stop, so it states none.
      const data = input.booked
        ? { guestBookedAt: now, guestBookedFor: input.bookedFor ?? null, arrivesAt: handoff ? null : input.bookedFor ?? null }
        : { guestBookedAt: null, guestBookedFor: null, arrivesAt: null };
      await db.planItem.update({ where: { id: item.id }, data });
      return { guestBooking: data.guestBookedAt ? { reportedAt: data.guestBookedAt, bookedFor: data.guestBookedFor } : null };
    }),

  /**
   * A ride or car the guest books with the provider, as a Plan line. It is a
   * reference, never supply: it stays unbooked until the guest reports it.
   * Adding the same line again returns the one already there.
   */
  addHandoff: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-add-handoff' }))
    .input(z.discriminatedUnion('kind', [
      rideLineInput.extend({ planId: z.string().min(1) }).strict(),
      carLineInput.extend({ planId: z.string().min(1) }).strict(),
    ]))
    .mutation(async ({ ctx, input }) => {
      let addedTitle: string | null = null;
      const result = await serializableTransactionWithRetry(async (tx) => {
        addedTitle = null;
        const plan = await loadPlanForCreator(input.planId, ctx.user.userId, tx);
        assertPlanMutable(plan, new Date());
        const { planId: _planId, ...line } = input;
        const existing = plan.items.find((item) => item.status !== 'cancelled' && sameHandoffLine(item, line));
        if (existing) return { id: existing.id, title: existing.title, url: handoffView(existing, plan)?.url ?? null };
        const sequence = sequenceForAppend(plan.items);
        await applyPositionRepairs(tx, sequence.repairs);
        const item = await tx.planItem.create({ data: { planId: plan.id, ...handoffItemData(line, plan.areaLabel), position: sequence.position } });
        addedTitle = item.title;
        return { id: item.id, title: item.title, url: handoffView(item, plan)?.url ?? null };
      }, 'Another change to this Plan is in flight. Try again.');
      if (addedTitle) dispatchPlanItemAdded({ planId: input.planId, actorUserId: ctx.user.userId, itemTitles: [addedTitle] });
      return result;
    }),

  /** Detach cancels the item; Plan history is never rewritten. */
  detach: protectedProcedure
    .use(rateLimitMiddleware({ windowMs: 60_000, max: 30, label: 'plan-detach' }))
    .input(z.object({ planId: z.string().min(1), itemId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const plan = await loadPlanForCreator(input.planId, ctx.user.userId);
      assertPlanMutable(plan, now);
      const item = plan.items.find((candidate) => candidate.id === input.itemId);
      if (!item) throw new TRPCError({ code: 'NOT_FOUND', message: 'That item is not on this Plan.' });
      return serializableTransaction(async (tx) => {
        const fresh = await loadPlanForCreator(plan.id, ctx.user.userId, tx);
        assertPlanMutable(fresh, now);
        // Re-derived on the transaction client: a supply that settled between
        // the read and the write makes the item booked, and a booking is never
        // silently stranded by a detach.
        const freshItem = fresh.items.find((candidate) => candidate.id === item.id);
        if (freshItem) {
          const facts = await partyBookingFacts([fresh], tx);
          if (itemIsBooked(freshItem, bookedPartyIdsForPlan(fresh, facts.granted))) {
            throw new TRPCError({ code: 'CONFLICT', message: 'Cancel the booking before removing it from the Plan.' });
          }
        }
        // Conditional on the stored status too, so an explicit booking written
        // by a concurrent settlement is also never stranded.
        const cancelled = await tx.planItem.updateMany({
          where: { id: item.id, status: { not: 'booked' } },
          data: { status: 'cancelled' },
        });
        if (cancelled.count === 0) {
          throw new TRPCError({ code: 'CONFLICT', message: 'Cancel the booking before removing it from the Plan.' });
        }
        return { status: 'cancelled' as const };
      }, 'Another change to this Plan is in flight. Try again.');
    }),
});
