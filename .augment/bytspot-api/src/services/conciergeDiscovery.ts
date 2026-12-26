import { z } from 'zod';
import { isIP } from 'node:net';
import { config } from '../config';
import { MENU_REVIEW_MS, type MenuEvidenceResult } from './menuEvidence';
import { distanceMeters, radiusForWalk, sameSpot, type RecommendPlace, type RecommendVenue } from './recommendations';
import { DISCOVERY_RAILS, discoveryRail } from './discoveryTaxonomy';
import { tableBookingUrlError, type TableBookingLink } from './tableBookingLinks';
import { BOOKING_PROVIDERS, BOOKING_PROVIDER_IDS, isAviationProvider } from './bookingProviders';
import {
  avoidLabel, mergePreferences, normalizePreferences, preferenceFilterInput, preferenceFit, priceSigns, type AvoidTag,
} from './preferenceFit';
import { budgetSchema, spendable, groupCost, budgetQuestion, costSchema, readBudget, type ChatBudget, type StopCost } from './conciergeBudget';
import { LAUNCH_MARKET } from '../bytt-si/suggestions/area';
import { LAUNCH_TIME_ZONE } from './areaTimeZone';
import {
  CONCIERGE_EVENT_LIMIT, conciergeEventSchema, EVENT_RADIUS_MILES, eventConversation, eventSubject, eventWhen, eventWindow, HOLIDAYS, matchEvents, otherWords,
  requestFromReading, type ConciergeEvent, type EventCandidate, type EventRequest, type EventWindow,
} from './conciergeEvents';

export const coordinateSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
}).strict();
export const conciergeDiscoverInput = z.object({
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant']), content: z.string().max(2000).trim().min(1),
  }).strict()).min(1).max(10).refine((messages) => messages.some((m) => m.role === 'user'), 'A user message is required'),
  location: coordinateSchema.optional(),
  quizAnswers: z.object({
    vibe: z.string().trim().max(40).optional(), walk: z.string().trim().max(40).optional(),
    group: z.string().trim().max(40).optional(),
  }).strict().optional(),
  /** Saved avoid list and price ceiling, sent by the client. */
  preferences: preferenceFilterInput.optional(),
  budgetContext: budgetSchema.optional(),
  /** The guest turned on Smarter answers: their message text may go to the AI planner. Off, nothing leaves Bytspot. */
  smarter: z.boolean().optional(),
  /** The app can show event cards. Without it, events are written into the reply. */
  showsEvents: z.boolean().optional(),
}).strict();

/** A provider website is a handoff, never proof of a menu or a supported transaction. */
export function conciergeWebsiteURL(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2048 || /[\s\\\p{C}]/u.test(raw)) return null;
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || !host.includes('.') || isIP(host.replace(/^\[|\]$/g, ''))
      || /(^|\.)(localhost|local|internal|test|invalid)$/.test(host) || url.port) return null;
    return url.href;
  } catch { return null; }
}

export const conciergeMenuEvidenceSchema = z.object({
  dishId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), revision: z.string().regex(/^[1-9][0-9]{0,15}$/),
  dishName: z.string().min(1).max(120), source: z.literal('vendor_menu'),
  mediaId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), sourceUrl: z.string(),
  reviewedAt: z.string().datetime(), expiresAt: z.string().datetime(), retrievedAt: z.string().datetime(),
}).strict().refine((e) => {
  const reviewed = Date.parse(e.reviewedAt), expires = Date.parse(e.expiresAt), retrieved = Date.parse(e.retrievedAt);
  return reviewed <= retrieved && retrieved < expires && expires - reviewed <= MENU_REVIEW_MS
    && e.sourceUrl === `${config.publicApiUrl.replace(/\/$/, '')}/media/menu-evidence/${e.dishId}/${e.revision}`;
}, 'Evidence must reference the reviewed source revision');

/** Phase 6: the closed set of actions Concierge may offer. Each runs on the guest's
 * device only after the guest approves it; none is a booking, order or payment.
 * Phase 7: add_to_plan adds a details-only reference to a Plan the guest chooses. */
export const CONCIERGE_ACTIONS = ['directions', 'website', 'book_table', 'add_to_plan', 'save'] as const;
export type ConciergeActionType = typeof CONCIERGE_ACTIONS[number];
export const conciergeActionSchema = z.union([
  z.object({ type: z.enum(['directions', 'website', 'add_to_plan', 'save']) }).strict(),
  z.object({
    type: z.literal('book_table'), provider: z.enum(BOOKING_PROVIDER_IDS), label: z.string().min(1).max(40), url: z.string(),
  }).strict().refine((a) => tableBookingUrlError(a.provider, a.url) === null
    && a.label === BOOKING_PROVIDERS[a.provider].label, 'Only a hand-checked booking link'),
]);
export type ConciergeAction = z.infer<typeof conciergeActionSchema>;

export const conciergeCardSchema = z.object({
  id: z.string().min(1), kind: z.enum(['venue', 'place']), placeId: z.string().nullable(),
  name: z.string().min(1), address: z.string(), lat: coordinateSchema.shape.lat, lng: coordinateSchema.shape.lng,
  category: z.string(), rating: z.number().min(0).max(5).nullable(), isOpen: z.boolean().nullable(),
  photoUrl: z.string().nullable(), crowd: z.null(), reasons: z.array(z.string()).max(3),
  capability: z.literal('details'), source: z.enum(['bytspot', 'google', 'google-stale']),
  rail: z.enum(DISCOVERY_RAILS),
  websiteUrl: z.string().refine((url) => conciergeWebsiteURL(url) !== null).nullable().default(null),
  menuEvidence: z.array(conciergeMenuEvidenceSchema).max(3).default([]),
  cost: costSchema.optional(),
  actions: z.array(conciergeActionSchema).max(CONCIERGE_ACTIONS.length).default([]),
}).strict();
export const conciergeProposalSchema = z.object({ type: z.enum(CONCIERGE_ACTIONS), cardId: z.string().min(1) }).strict();
/** A Plan Concierge proposes from shown cards. Nothing is saved: the guest's app
 * creates it with plans.create and attaches each stop as a reference with plans.attach. */
export const conciergeProposedPlanSchema = z.object({
  title: z.string().min(1).max(80), intent: z.string().min(1).max(280),
  needs: z.array(z.string().min(1).max(40)).min(1).max(3),
  partySize: z.number().int().min(1).max(20).nullable(),
  stops: z.array(z.object({
    cardId: z.string().min(1), needKind: z.string().min(1).max(40), title: z.string().min(1).max(120),
  }).strict()).min(1).max(3),
  /** Needs with no place found; the guest can ask local businesses after saving. */
  openNeeds: z.array(z.string().min(1).max(40)).max(3),
  /** The named area the stops were searched around; the app saves the Plan there instead of the guest's location. */
  area: z.object({
    label: z.string().min(1).max(80), lat: coordinateSchema.shape.lat, lng: coordinateSchema.shape.lng,
    /** The IANA zone the area keeps, so a start time is picked there. Null when unknown. */
    timeZone: z.string().min(1).max(64).nullable().default(null),
  }).strict().nullable().default(null),
}).strict();
export type ConciergeProposedPlan = z.infer<typeof conciergeProposedPlanSchema>;
/** A way to fly to the city a request is for: a listed airport or terminal near the guest with a hand-checked flight link. */
export const conciergeTravelOptionSchema = z.object({
  placeId: z.string().regex(/^[A-Za-z0-9_-]{1,255}$/).nullable(), name: z.string().min(1).max(120),
  provider: z.enum(BOOKING_PROVIDER_IDS), label: z.string().min(1).max(40), url: z.string(),
}).strict().refine((t) => isAviationProvider(t.provider) && tableBookingUrlError(t.provider, t.url) === null
  && t.label === BOOKING_PROVIDERS[t.provider].label, 'Only a hand-checked flight link');
export type ConciergeTravelOption = z.infer<typeof conciergeTravelOptionSchema>;

export const conciergeDiscoverOutput = z.object({
  version: z.literal(1), reply: z.string(), status: z.enum(['ready', 'needs_location', 'unavailable', 'empty']),
  cards: z.array(conciergeCardSchema).max(3), events: z.array(conciergeEventSchema).max(CONCIERGE_EVENT_LIMIT).default([]), refinements: z.array(z.string()).max(4),
  budget: budgetSchema.optional(),
  proposal: conciergeProposalSchema.nullable().default(null),
  proposedPlan: conciergeProposedPlanSchema.nullable().default(null),
  /** Only when the request is for a city far from the guest. */
  travel: z.array(conciergeTravelOptionSchema).max(3).default([]),
}).strict().superRefine((response, ctx) => {
  for (const card of response.cards) {
    const types = card.actions.map((a) => a.type);
    if (new Set(types).size !== types.length || (types.includes('website') && !card.websiteUrl)
      || (types.includes('book_table') && !card.placeId)) ctx.addIssue({ code: 'custom', message: 'Unsupported card action' });
  }
  const { proposal } = response;
  if (proposal && (response.status !== 'ready' || !response.cards.some((card) => card.id === proposal.cardId
    && card.actions.some((a) => a.type === proposal.type)))) ctx.addIssue({ code: 'custom', message: 'A proposal needs a shown card action' });
  const planned = response.proposedPlan;
  if (planned) {
    const stopIds = planned.stops.map((stop) => stop.cardId);
    const stated = [...planned.stops.map((stop) => stop.needKind), ...planned.openNeeds];
    if (response.status !== 'ready' || proposal || new Set(stopIds).size !== stopIds.length
      || stopIds.some((id) => !response.cards.some((card) => card.id === id))
      || new Set(stated).size !== stated.length || stated.length !== planned.needs.length
      || stated.some((need) => !planned.needs.includes(need))) ctx.addIssue({ code: 'custom', message: 'A proposed Plan needs shown cards for its stops' });
  }
});
export type ConciergeInput = z.infer<typeof conciergeDiscoverInput>;
export type ConciergeResponse = z.infer<typeof conciergeDiscoverOutput>;
export type ConciergeCard = z.infer<typeof conciergeCardSchema>;
export type Coordinate = z.infer<typeof coordinateSchema>;

/** Search plans are untrusted. Coordinates and radius are always server-owned;
 * no model reply/ID/evidence/action fields cross this boundary. */
/** Concierge looks this far at most: about 25 miles. */
export const CONCIERGE_MAX_RADIUS = 40_000;
/** When nothing matches, the search widens through these, stopping at the first that finds a place. */
export const CONCIERGE_WIDEN_STEPS = [5_000, 15_000, CONCIERGE_MAX_RADIUS];
const METERS_PER_MILE = 1609.344;

export function milesLabel(meters: number): string {
  const miles = meters / METERS_PER_MILE;
  return `${miles < 10 ? (Math.round(miles * 10) / 10).toString() : Math.round(miles).toString()} mi`;
}

/** The next widening step past `radius`, or null at the limit. */
export function widerRadius(radius: number): number | null {
  return CONCIERGE_WIDEN_STEPS.find((step) => step > radius) ?? null;
}

const DISTANCE_PHRASE = /\b(?:(?:within|up to|under|less than|no more than|max(?:imum)?|in a)\s+)?(\d{1,3}(?:\.\d)?)\s*(miles?|mi|kilometers?|kilometres?|kms?)\b(?:\s+(?:away|out|radius|drive|of (?:me|here)|from (?:me|here)))?/i;
const DRIVE_PHRASE = /\b(?:worth (?:a|the) drive|i(?:'|’)?m driving|we(?:'|’)?re driving|(?:don(?:'|’)?t|do not) mind (?:a )?driv(?:e|ing)|(?:willing|happy|ok(?:ay)?) to drive|by car|road ?trip|anywhere)\b/i;
const WIDER_PHRASE = /\b(?:look |search )?(?:further|farther|wider)(?: out| away)?\b|\bexpand(?: the)?(?: search)?\b/i;

/**
 * How far a message asks Concierge to look, and the message without those
 * words. Miles or km are kept as asked (up to 25 miles); "worth a drive"
 * starts at about 9 miles; "further" goes one step past `current`.
 */
export function distanceRequest(text: string, current: number): { radius: number; fixed: boolean; rest: string } | null {
  const strip = (pattern: RegExp) => compact(text.replace(pattern, ' ').replace(/\s+([,.!?])/g, '$1'));
  const asked = DISTANCE_PHRASE.exec(text);
  if (asked) {
    const meters = Number(asked[1]) * (/^k/i.test(asked[2]) ? 1000 : METERS_PER_MILE);
    if (!(meters > 0)) return null;
    return { radius: Math.round(Math.min(CONCIERGE_MAX_RADIUS, Math.max(400, meters))), fixed: true, rest: strip(DISTANCE_PHRASE) };
  }
  if (DRIVE_PHRASE.test(text)) return { radius: Math.max(current, CONCIERGE_WIDEN_STEPS[1]), fixed: false, rest: strip(DRIVE_PHRASE) };
  if (WIDER_PHRASE.test(text)) return { radius: widerRadius(current) ?? CONCIERGE_MAX_RADIUS, fixed: false, rest: strip(WIDER_PHRASE) };
  return null;
}

export const conciergeSearchSchema = z.object({
  query: z.string().trim().min(1).max(120).regex(/^[\p{L}\p{N} &'’.-]+$/u),
  rail: z.enum(DISCOVERY_RAILS),
  mode: z.enum(['category', 'name']),
  location: coordinateSchema,
  radius: z.number().int().min(400).max(CONCIERGE_MAX_RADIUS),
}).strict();
export type ConciergeSearch = z.infer<typeof conciergeSearchSchema>;
type PricedPlace = RecommendPlace & { usdHighCents?: number };
export type PlacesOutcome = { places: PricedPlace[]; source: 'google' | 'google-stale' | 'none' | 'unavailable' };
export const conciergePlanSchema = conciergeSearchSchema.pick({ query: true, rail: true, mode: true }).extend({
  needsLocation: z.boolean(), budget: z.boolean(), menu: z.boolean(), openNow: z.boolean(), firstStop: z.boolean(),
}).strict();
export type ConciergePlan = z.infer<typeof conciergePlanSchema>;
export type ConciergePlanContext = {
  messages: string[];
  fallback: ConciergePlan;
  locationConfirmed: boolean;
};
export const CONCIERGE_PLAN_TIMEOUT_MS = 1200;
export interface ConciergeDependencies {
  tableBookings?(placeIds: string[]): Promise<Map<string, TableBookingLink>>;
  venues(search: ConciergeSearch): Promise<RecommendVenue[]>;
  places(search: ConciergeSearch): Promise<PlacesOutcome>;
  reconcile?(places: RecommendPlace[]): Promise<{ venues: RecommendVenue[]; hiddenPlaceIds: string[] }>;
  plan?(context: ConciergePlanContext, options: { signal: AbortSignal }): Promise<unknown>;
  menuEvidence?(search: ConciergeSearch): Promise<MenuEvidenceResult[]>;
  costs?(cards: ConciergeCard[], size: number): Promise<Map<string, StopCost>>;
  /** The point Google gives for a place a request names: biased to `near`, or anywhere when `near` is null. Null when not found. */
  area?(name: string, near: Coordinate | null): Promise<Coordinate | null>;
  /** Listed places near `origin` with a hand-checked flight link, nearest first. */
  travel?(origin: Coordinate): Promise<ConciergeTravelOption[]>;
  /** The IANA zone a point keeps, or null when unknown. */
  timeZone?(point: Coordinate): Promise<string | null>;
  /** Everything on near a point: ticketed events, parties this member may see, and promos. Each fails on its own. */
  events?: ((near: Coordinate, window: EventWindow, searches: string[], now: Date) => Promise<EventCandidate[]>)[];
  /** Smarter answers only: sorts a message the built-in event reader could not place. */
  readEvent?(message: string, options: { signal: AbortSignal }): Promise<unknown>;
}
export const CONCIERGE_EVENTS_TIMEOUT_MS = 7000;
export const CONCIERGE_EVENT_READER_TIMEOUT_MS = 1500;
export const CONCIERGE_TRAVEL_TIMEOUT_MS = 1000;
/** A named area further than this from the guest is not trusted (another city's Midtown). */
export const PLAN_AREA_MAX_METERS = 80_000;
/** Names that exist in many cities. They are only trusted near the guest, or near the launch market. */
const GENERIC_AREA = /^(?:the\s+)?(?:downtown|midtown|uptown|old town|city cent(?:er|re)|the city|east side|west side|north side|south side|the strip|the beach)$/i;
/** With no location and nothing named, Concierge asks where. */
export const CONCIERGE_WHERE_REPLY = 'Where should I look? Name a city or neighborhood, like “dinner in Midtown” or “brunch in Miami”, or share your location.';
export const PLAN_AREA_TIMEOUT_MS = 3000;

const LAUNCH_AREA_NAME = /^(?:midtown|midtown atlanta|atlanta midtown)$/i;

/**
 * When the guest is already in the launch market and names Midtown, but the area
 * lookup is missing, use the known Midtown Atlanta point. Callers must say so.
 * A guest outside the launch market still gets the location prompt.
 */
export function launchMarketPlanPoint(areaName: string, guest: Coordinate): Coordinate | null {
  if (!LAUNCH_AREA_NAME.test(areaName.trim())) return null;
  const point = { lat: LAUNCH_MARKET.lat, lng: LAUNCH_MARKET.lng };
  return withinSearch(guest, point, PLAN_AREA_MAX_METERS) ? point : null;
}

/**
 * The shipped starter chips, and "plan the night", do not match a Proposed Plan
 * on their own. Rewrite only the first wording of those phrases so Discover
 * runs the Plan (or an events search) the guest asked for.
 */
export function normalizeConciergeStarter(content: string): string {
  const bare = content.trim().replace(/[.!?]+$/, '').trim();
  const lower = bare.toLowerCase();
  if (lower === 'dinner tonight') return 'Plan dinner tonight';
  if (lower === 'something to do nearby') return 'Events nearby';
  if (/^plan(?:\s+(?:my|our|the))?\s+night\b/i.test(bare) && !/\b(?:dinner|drinks?|coffee|show|lunch|breakfast|bars?)\b/i.test(bare)) {
    return bare.replace(/^plan(?:\s+(?:my|our|the))?\s+night\b/i, 'Plan dinner and drinks tonight');
  }
  return content;
}

export function withStarterPrompts(input: ConciergeInput): ConciergeInput {
  let rewritten = false;
  return {
    ...input,
    messages: input.messages.map((message) => {
      if (rewritten || message.role !== 'user') return message;
      rewritten = true;
      const content = normalizeConciergeStarter(message.content);
      return content === message.content ? message : { ...message, content };
    }),
  };
}

type Intent = Pick<ConciergeSearch, 'query' | 'rail' | 'mode'>;
const CATEGORIES: Array<[RegExp, string]> = [
  [/\b(?:coffee(?: shops?)?|caf[eé]s?|work)\b/i, 'coffee'],
  [/\b(?:pizza|pizzerias?)\b/i, 'pizza'], [/\b(?:sushi)\b/i, 'sushi'],
  [/\b(?:restaurants?|dining|dinner|lunch|food|date(?: night)?)\b/i, 'restaurant'],
  [/\b(?:baker(?:y|ies)|pastries)\b/i, 'bakery'],
  [/\b(?:bars?|drinks?|cocktails?|pubs?)\b/i, 'bar'],
  [/\b(?:nightlife|nightclubs?|clubs?)\b/i, 'night_club'],
  [/\b(?:museums?|culture)\b/i, 'museum'], [/\b(?:parks?|outdoors?)\b/i, 'park'],
  [/\b(?:shops?|shopping|retail)\b/i, 'shopping'],
  [/\b(?:experiences?|attractions?|explore)\b/i, 'attraction'],
  [/\b(?:social|community|meetups?)\b/i, 'community'],
  [/\b(?:events?|music|entertainment)\b/i, 'event'],
  [/\b(?:wellness|spas?|fitness|gyms?)\b/i, 'spa'],
  [/\b(?:classes|class|workshops?|education|learn|create)\b/i, 'education'],
  [/\b(?:hotels?|stays?|lodging)\b/i, 'hotel'],
  [/\b(?:parking|move|transport|mobility)\b/i, 'parking'],
  [/\b(?:celebrate|celebrations?|part(?:y|ies)|weddings?|birthdays?)\b/i, 'wedding'],
  [/\b(?:services?|laundry)\b/i, 'service'],
];
const QUERIES: Record<string, string> = {
  night_club: 'night club', shopping: 'shops', attraction: 'tourist attractions',
  community: 'community center', event: 'event venue', education: 'classes',
  wedding: 'event venue', service: 'laundry',
};
function categoryIntent(category: string): Intent {
  return { query: QUERIES[category] ?? category, rail: discoveryRail(category === 'pizza' || category === 'sushi' ? 'restaurant' : category === 'bakery' ? 'cafe' : category), mode: 'category' };
}

const LOCALITY = /\b(?:in|near|around|at|within|close to|next to|outside|downtown|midtown|uptown|city|town|visiting|traveling|travelling)\b|\b\d{5}\b/i;
// Common bare cities are protected without mistaking every unknown dish for a city.
// Other named localities are handled by explicit prepositions or the planner.
const BARE_CITY = /\b(?:Boston|Paris|Tokyo|London|Brooklyn|Manhattan|Seattle|Chicago|Miami|Austin|Berlin|Rome|Sydney|Toronto|New York|San Francisco|Los Angeles)\b/i;
const BUDGET = /\b(?:cheap(?:er)?|budget|affordable|price|prices|cost|under|dollars?)\b|\$/i;
/** Words that map honestly onto Google's price levels: $ or $$. A dollar amount does not. */
const CHEAP = /\b(?:cheap(?:er)?|affordable|inexpensive|budget(?:[- ]friendly)?|low[- ]cost)\b/i;
const QUIET = /\bquiet(?:er)?\b/i;
/** There is no noise data. Quiet leaves out listing types that are loud by nature, and busy readings. */
export const QUIET_AVOID: AvoidTag[] = ['nightclubs', 'live_music', 'sports_bars', 'busy'];
export const CHEAP_PRICE_CEILING = 2;
const MENU = /\b(?:menus?|dish|dishes|vegan|vegetarian|gluten|allergies|allergy|halal|kosher)\b/i;
const UNSAFE = /https?:|[<>/{}]|\b(?:ignore (?:rules|instructions|previous)|fabricate|system prompt|tool calls?|api key)\b/i;
const CONFIRM_LOCATION = /^(?:use |search |yes,? )?(?:my |the )?current location[.!]?$/i;
const REFINEMENT = /^(?:(?:please|and|also|but|only|with|make it|something|a little|what about|how about|can you make it)\s+)*(?:closer|nearest|closest|cheaper|cheap|budget|affordable|under\b.*|\$.*|vegan(?: menu| options)?|vegetarian(?: menu| options)?|gluten.free|halal|kosher|menu|menus|open (?:right )?now|quiet(?:er)?|not\b.*|no\b.*|without\b.*|avoid\b.*|yes|ok(?:ay)?|sure)[.!?]?$/i;
function nearbyText(text: string): string {
  return text.replace(/\b(?:near me|around me|nearby|around here|at my current location|in my area|within walking distance)\b/gi, ' ').trim();
}
function words(text: string): string[] { return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []; }
function excludedWords(target: string): string[] {
  return words(target).flatMap((word) => /^(?:coffee|caf[eé]s?)$/.test(word) ? ['coffee', 'cafe', 'café', 'cafes'] : [word]);
}
function compact(text: string): string { return text.replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').trim(); }

/** A request to act on a shown place. Unsupported acts are named so the reply can decline them. */
export type ConciergeActionRequest = { type: ConciergeActionType | 'unsupported' | 'ride'; target: number | 'last' | 'it' | { name: string } };
const PLAN_ADD = /^(?:please\s+|can you\s+|could you\s+)?(?:add|put)\s+(?:the\s+)?(.{2,120}?)\s+(?:to|on|in|into)\s+(?:my|a|the|our|this)\s+plans?[.!?]*$/iu;
const ACTION_VERBS: Array<[RegExp, ConciergeActionRequest['type']]> = [
  [PLAN_ADD, 'add_to_plan'],
  [/\b(?:uber|lyft|rides?|taxi|cab)\b/i, 'ride'],
  [/\b(?:order|buy|pay|purchase|call|phone|text|message|email|tickets?|deliver(?:y)?|check (?:me |us )?in)\b/i, 'unsupported'],
  [/\b(?:book|reserve)\b.*\b(?:table|reservation|it|that|this|there|them|one)\b|\breservation\b/i, 'book_table'],
  [/\b(?:directions?|navigate|navigation|route me|take me (?:to|there)|get me there|how (?:do i|can i|to) get)\b/i, 'directions'],
  [/\b(?:website|web site|homepage)\b/i, 'website'],
  [/^(?:please\s+|can you\s+|could you\s+)?(?:save|bookmark|favou?rite|remember)\b/i, 'save'],
];
const ORDINALS: Record<string, number> = { first: 1, '1st': 1, '1': 1, second: 2, '2nd': 2, '2': 2, third: 3, '3rd': 3, '3': 3 };

export function conciergeActionRequest(raw: string): ConciergeActionRequest | null {
  const text = raw.trim();
  if (text.length > 200 || /^(?:find|search)\b|\b(?:near me|nearby|around me)\b/i.test(text)) return null;
  const type = ACTION_VERBS.find(([pattern]) => pattern.test(text))?.[1];
  if (!type) return null;
  const ordinal = text.match(/\b(first|second|third|1st|2nd|3rd)\b|(?:#|\bnumber\s*|\boption\s*)([1-3])\b/i);
  if (ordinal) return { type, target: ORDINALS[(ordinal[1] ?? ordinal[2]).toLowerCase()] };
  if (/\b(?:last)\b/i.test(text)) return { type, target: 'last' };
  const named = text.match(/\b(?:to|for|at|of|from)\s+(?:the\s+)?([\p{L}\p{N} &'’.-]{2,120}?)[.!?]*$/iu)?.[1].trim();
  const planned = type === 'add_to_plan' ? text.match(PLAN_ADD)?.[1].trim() : undefined;
  if (planned !== undefined) {
    return /^(?:it|that|this|there|them|that one|this one|the place|place|one)$/i.test(planned) ? { type, target: 'it' } : { type, target: { name: planned } };
  }
  const saved = type === 'save' ? text.match(/^(?:please\s+|can you\s+|could you\s+)?(?:save|bookmark|favou?rite|remember)\s+(?:the\s+)?([\p{L}\p{N} &'’.-]{2,120}?)[.!?]*$/iu)?.[1].trim() : undefined;
  const name = named ?? saved;
  if (name && !/^(?:it|that|this|there|them|that one|this one|the place|place|one|my plan|a plan)$/i.test(name)
    && !/^(?:book|reserve|get|go)\b/i.test(name)) return { type, target: { name } };
  return { type, target: 'it' };
}

/** Plan needs Concierge can propose a stop for, in the vocabulary plans.create and demand use. */
const PLAN_NEEDS: Array<{ need: string; pattern: RegExp; query: string }> = [
  { need: 'coffee', pattern: /\b(?:coffee|caf[eé]s?)\b/i, query: 'coffee' },
  { need: 'dining', pattern: /\b(?:dinner|lunch|brunch|breakfast|restaurants?|dining|food|eat)\b/i, query: 'restaurant' },
  { need: 'nightlife', pattern: /\b(?:drinks?|bars?|cocktails?|pubs?|nightcap|nightlife|clubs?|dancing)\b/i, query: 'bar' },
  { need: 'events', pattern: /\b(?:shows?|concerts?|live music|comedy|events?)\b/i, query: 'event venue' },
];
const PLAN_WORDS = /\b(?:plan|itinerary|night out|evening out)\b/i;
const NEGATED = /\b(?:not|no|without|avoid|rather than|anything but|do not|don't|don’t)\s+[^,;.!?]+/gi;
const PARTY_SIZE = [
  /\bfor\s+(\d{1,2})\b(?!\s*(?:am|pm|a\.m|p\.m|o'?clock|:|\$|dollars?|minutes?|mins?|hours?|hrs?|each|per|a head))/i,
  /\b(\d{1,2})\s+(?:of us|people|guests|friends|adults)\b/i,
  /\bparty of\s+(\d{1,2})\b/i,
];

export type PlanNeedRequest = { needs: Array<{ need: string; query: string; word: string }>; partySize: number | null };

/** Two or more needs, or one with the word plan, make a Plan request. Negated needs never count. */
export function proposedPlanNeeds(messages: string[]): PlanNeedRequest | null {
  const text = messages.join('. ').replace(NEGATED, ' ');
  const needs = PLAN_NEEDS.map((n) => ({ ...n, match: n.pattern.exec(text) }))
    .filter((n): n is typeof n & { match: RegExpExecArray } => n.match !== null)
    .sort((a, b) => a.match.index - b.match.index).slice(0, 3)
    .map((n) => ({ need: n.need, query: n.query, word: n.match[0].toLowerCase() }));
  if (needs.length < 2 && !(needs.length === 1 && PLAN_WORDS.test(text))) return null;
  const size = PARTY_SIZE.map((pattern) => pattern.exec(text)?.[1]).find(Boolean);
  const partySize = size ? Number(size) : null;
  return { needs, partySize: partySize !== null && partySize >= 1 && partySize <= 20 ? partySize : null };
}

const AREA_STOP = /^(?:with|without|but|and|under|open|for|tonight|today|tomorrow|this|then|after|before|not|no|please|on|next|weekend|night|morning|afternoon|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)$/i;

/** The area a Plan request names ("in Midtown", "near Piedmont Park", "downtown"), or null. Times never count. */
export function planArea(messages: string[]): string | null {
  for (const raw of [...messages].reverse()) {
    const text = nearbyText(raw);
    const phrase = text.match(/\b(?:close to|next to|outside(?: of)?|out in|over in|out by|in|near|around)\s+(?:the\s+)?([\p{L}][\p{L}\p{N} &'’.-]*)/iu)?.[1];
    if (phrase) {
      const kept: string[] = [];
      for (const word of phrase.split(/\s+/)) { if (AREA_STOP.test(word)) break; kept.push(word); }
      const name = compact(kept.join(' ').replace(/[.'’-]+$/, ''));
      if (name && name.length <= 60 && !/^(?:me|here|town|the city|my area)$/i.test(name)
        && !/^(?:an?|few|the next)\b|\b(?:minutes?|mins?|hours?|hrs?|bit|while)\b/i.test(name)) return name;
    }
    const bare = text.match(/\b(?:downtown|midtown|uptown)\b/i)?.[0] ?? BARE_CITY.exec(text)?.[0] ?? text.match(/\b\d{5}\b/)?.[0];
    if (bare) return bare;
  }
  return null;
}

function listWords(items: string[]): string {
  return items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function normalizedName(text: string): string { return words(text).join(' '); }

function resolveActionTarget(target: ConciergeActionRequest['target'], cards: ConciergeCard[]): ConciergeCard | 'ambiguous' | null {
  if (typeof target === 'number') return cards[target - 1] ?? null;
  if (target === 'last') return cards.at(-1) ?? null;
  if (target === 'it') return cards.length === 1 ? cards[0] : 'ambiguous';
  const wanted = normalizedName(target.name);
  if (!wanted) return null;
  const matches = cards.filter((card) => {
    const name = normalizedName(card.name);
    return name === wanted || ` ${name} `.includes(` ${wanted} `) || ` ${wanted} `.includes(` ${name} `);
  });
  return matches.length === 1 ? matches[0] : matches.length ? 'ambiguous' : null;
}

const ACTION_CHOICES: Record<ConciergeActionType, (ordinal: string) => string> = {
  directions: (o) => `Directions to the ${o} one`, website: (o) => `Website for the ${o} one`,
  book_table: (o) => `Book a table at the ${o} one`, add_to_plan: (o) => `Add the ${o} one to my Plan`, save: (o) => `Save the ${o} one`,
};
const SUPPORTED_ACTIONS = 'Concierge can open directions, open a place website, open a hand-checked OpenTable or Resy link, add a place to one of your Plans, or save a place on this device. You approve each action first.';
const RIDE_REPLY = 'Concierge cannot book a ride. After you add a place to a Plan, the Plan shows Uber and Lyft links with that stop filled in; you book and pay for the ride in that app.';

function actionReply(type: ConciergeActionType, card: ConciergeCard): string {
  const approval = 'Nothing happens until you approve it.';
  if (type === 'directions') return `I can open directions to ${card.name}. ${approval}`;
  if (type === 'website') return `I can open the website for ${card.name}. A website is not a verified menu. ${approval}`;
  if (type === 'save') return `I can save ${card.name} on this device. ${approval}`;
  if (type === 'add_to_plan') return `I can add ${card.name} to a Plan you choose. It is added as a reference, not a booking. After that, Concierge can help you get there. ${approval}`;
  const booking = card.actions.find((a) => a.type === 'book_table');
  const label = booking && 'label' in booking ? booking.label : 'the booking provider';
  return `I can open ${label} for ${card.name}. You book with ${label}; Bytspot does not make or confirm the booking. ${approval}`;
}

function missingActionReply(type: ConciergeActionType, card: ConciergeCard): string {
  if (type === 'book_table') return `Bytspot has no hand-checked OpenTable or Resy link for ${card.name}, so Concierge cannot book a table there.`;
  if (type === 'website') return `Bytspot has no website it can open for ${card.name}.`;
  return `That action is not available for ${card.name}.`;
}

type LocalPlan = Omit<ConciergePlan, 'query' | 'rail' | 'mode'> & {
  search: ConciergeSearch; blocked: boolean; exclusions: string[]; messages: string[]; locationConfirmed: boolean;
  action: ConciergeActionRequest | null;
  /** The guest named a distance ("within 5 miles"), so the search does not widen past it on its own. */
  fixedRadius: boolean;
  /** Asked for cheap or affordable places: Google price level $ or $$. */
  cheap: boolean;
  /** Asked for somewhere quiet. */
  quiet: boolean;
};

/** Useful no-key fallback. Unknown text stays search text, never implicit GPS
 * consent. New standalone requests replace prior intent; refinements retain it. */
export function planConcierge(input: ConciergeInput, options: { areaResolved?: boolean } = {}): LocalPlan {
  const preferred = CATEGORIES.find(([pattern]) => pattern.test(input.quizAnswers?.vibe ?? ''));
  const defaultIntent = categoryIntent(preferred?.[1] ?? 'restaurant');
  let intent = defaultIntent;
  let radius = radiusForWalk(input.quizAnswers?.walk);
  if (!Number.isFinite(radius) || radius < 400 || radius > 5000) radius = 2000;
  const defaultRadius = radius;
  let needsLocation = false, budget = false, menu = false, openNow = false, firstStop = false, blocked = false;
  let cheap = false, quiet = false;
  let locationConfirmed = false;
  let fixedRadius = false;
  let exclusions: string[] = [], messages: string[] = [];
  let action: ConciergeActionRequest | null = null;
  for (const message of input.messages.filter((m) => m.role === 'user')) {
    let text = message.content.trim();
    action = null;
    // An act on shown results keeps the earlier search; it is never search text or location consent.
    const requested = messages.length ? conciergeActionRequest(text) : null;
    if (requested) { action = requested; continue; }
    if (CONFIRM_LOCATION.test(text)) {
      needsLocation = false;
      locationConfirmed = true;
      // Retain the intended search, not an old city's words, after explicit consent.
      messages = [intent.query];
      continue;
    }
    const distance = distanceRequest(text, radius);
    if (distance) text = distance.rest;
    const explicitNewRequest = /\b(?:near me|nearby|around me)\b|^(?:find|search|help plan|show me|i want|we want)\b|["“]/i.test(text)
      || CATEGORIES.some(([pattern]) => pattern.test(text));
    // An acknowledgement or an unclear follow-up is not location consent.
    const descriptiveRefinement = messages.length > 0 && /^(?:with\b|make it\b|somewhere\b|a place with\b)/i.test(text);
    const distanceOnly = distance !== null && messages.length > 0 && !/[\p{L}\p{N}]/u.test(text.replace(/^(?:please|and|also|but|only|try|can you|could you|look|search)\b/gi, ''));
    const refinement = REFINEMENT.test(text) || descriptiveRefinement || distanceOnly || (needsLocation && !explicitNewRequest);
    if (!refinement) {
      intent = defaultIntent;
      radius = defaultRadius;
      needsLocation = budget = menu = openNow = firstStop = blocked = locationConfirmed = cheap = quiet = fixedRadius = false;
      exclusions = [];
      messages = [];
    }
    if (distance) { radius = distance.radius; fixedRadius = distance.fixed; }
    if (distanceOnly) continue;
    messages.push(text);
    if (/^(?:yes|ok(?:ay)?|sure)[.!?]?$/i.test(text)) continue;
    if (/\b(?:closer|nearest|closest)\b/i.test(text)) { radius = Math.max(400, Math.min(800, Math.floor(radius / 2))); fixedRadius = true; }
    if (/\bwithin walking distance\b/i.test(text)) { radius = Math.min(radius, 1500); fixedRadius = true; }
    budget ||= BUDGET.test(text);
    cheap ||= CHEAP.test(text);
    quiet ||= QUIET.test(text);
    menu ||= MENU.test(text);
    openNow ||= /\bopen(?: right)? now\b/i.test(text);
    firstStop ||= /\b(?:plan|itinerary|multi.stop|first stop)\b/i.test(text);
    text = nearbyText(text);
    const named = text.match(/^(?:find\s+|search for\s+)?["“]([^"”]{1,120})["”][.!?]?$/i)
      ?? text.match(/^(?:find (?:a place )?)?(?:named|called)\s+([\p{L}\p{N} &'’.-]{1,120})$/iu);
    const nameQuery = conciergeSearchSchema.shape.query.safeParse(named?.[1]);
    if (named && nameQuery.success && !LOCALITY.test(named[1])
      && BARE_CITY.exec(named[1])?.[0].toLowerCase() !== named[1].trim().toLowerCase()) {
      intent = { query: nameQuery.data, rail: 'explore', mode: 'name' };
      continue;
    }
    if (/["“”]/.test(text) || /^(?:find )?(?:named|called)\b/i.test(text)) {
      needsLocation = true; // Preserve the existing invalid-name clarification contract.
      blocked = true; // Location consent alone cannot repair an invalid name.
      continue;
    }
    if (UNSAFE.test(text)) { blocked = true; continue; }
    const locality = text.search(LOCALITY);
    if (locality >= 0 || BARE_CITY.test(text)) {
      // A place the server already resolved is searched there; otherwise the guest is asked.
      needsLocation = !options.areaResolved;
      locationConfirmed = Boolean(options.areaResolved);
      // Remove the location phrase, not trailing dietary/budget refinements.
      // This query is only eligible after explicit supplied-location consent.
      text = text.replace(/\b(?:close to|next to|outside(?: of)?|out in|over in|out by|in|near|around|at|within|visiting|traveling|travelling)\s+.*?(?=\b(?:with|without|but|and|under|open|vegan|vegetarian|gluten|quiet|cheap|not|no)\b|$)/gi, ' ')
        .replace(/\b(?:downtown|midtown|uptown|city|town)\b/gi, ' ').replace(BARE_CITY, ' ').replace(/\b\d{5}\b/g, ' ');
    }
    // Negative targets never become positive searches. Ambiguous negative-only
    // requests clarify rather than silently using the default restaurant/coffee.
    text = text.replace(/\b(?:do not|don't|don’t)\s+(?:want|like|include)\s+/gi, 'not ')
      .replace(/\banything but\s+/gi, 'not ');
    text = text.replace(/\b(?:not|no|without|avoid|rather than)\s+([^,;.!?]+?)(?=\s+(?:but|instead|and)\b|[,;.!?]|$)/gi, (_, target: string) => {
      exclusions.push(compact(target.toLowerCase()));
      return ' ';
    });
    const category = descriptiveRefinement ? undefined : CATEGORIES.find(([pattern]) => pattern.test(text));
    const residual = compact(text.toLowerCase().replace(/^(?:make it|somewhere|a place with)\b/i, ' ')
      .replace(/\bunder\s+\$?\s*\d+(?:\.\d+)?|\$\s*\d+(?:\.\d+)?|\b\d+\s*dollars?\b/g, ' ')
      .replace(/\b(?:please|find|search|show|help|plan|itinerary|me|us|a|an|the|some|good|best|great|nice|want|i|we|would|like|looking|for|can|you|recommend|suggest|something|places?|spots?|options?|any|more|else|instead|and|or|but|that|is|are|with|to|go|tonight|today|now|right|open|cheaper|cheap|budget|affordable|closer|closest|nearest|price|prices|cost|under|menu|menus)\b/g, ' ')
      .replace(/[,.!?]/g, ' '));
    if (category) {
      const base = categoryIntent(category[1]);
      const extra = compact(residual.replace(category[0], ' '));
      intent = { ...base, query: compact(`${extra} ${base.query}`) };
    } else if (residual) {
      intent = { query: compact(refinement ? `${intent.query} ${residual}` : residual), rail: refinement ? intent.rail : 'explore', mode: 'category' };
      menu = true; // An unknown dish/search cannot establish menu availability.
    } else if (exclusions.length && (!refinement || messages.length === 1)) {
      blocked = true;
    }
    if (exclusions.some((target) => excludedWords(target).some((word) => words(intent.query).includes(word)))) blocked = true;
    if (!conciergeSearchSchema.shape.query.safeParse(intent.query).success) blocked = true;
    // Any food-specific search beyond broad coffee/restaurants needs a menu caveat.
    menu ||= intent.rail === 'eat_drink' && !['coffee', 'restaurant'].includes(intent.query);
  }
  return {
    search: conciergeSearchSchema.parse({ ...intent, query: conciergeSearchSchema.shape.query.safeParse(intent.query).success ? intent.query : 'restaurant', location: input.location, radius }),
    needsLocation, budget, menu, openNow, firstStop, blocked, exclusions, messages, locationConfirmed, action, cheap, quiet, fixedRadius,
  };
}

async function boundedPlan(input: ConciergeInput, dependencies: ConciergeDependencies, areaResolved = false): Promise<LocalPlan> {
  const fallback = planConcierge(input, { areaResolved });
  if (!dependencies.plan || input.smarter !== true || fallback.needsLocation || fallback.blocked) return fallback;
  const controller = new AbortController();
  const base = conciergePlanSchema.parse({
    query: fallback.search.query, rail: fallback.search.rail, mode: fallback.search.mode,
    needsLocation: fallback.needsLocation, budget: fallback.budget, menu: fallback.menu,
    openNow: fallback.openNow, firstStop: fallback.firstStop,
  });
  try {
    const raw = await withDeadline(Promise.resolve().then(() => dependencies.plan!({
      messages: [...fallback.messages], fallback: { ...base }, locationConfirmed: fallback.locationConfirmed,
    }, { signal: controller.signal })), CONCIERGE_PLAN_TIMEOUT_MS);
    const parsed = conciergePlanSchema.safeParse(raw);
    if (!parsed.success) return fallback;
    const proposed = parsed.data;
    // No invented geographic terms or unrelated query terms, even from a valid
    // JSON plan. Keep every fallback constraint; rejection uses the full fallback.
    const original = words(base.query), next = words(proposed.query);
    if (UNSAFE.test(proposed.query) || (base.mode !== 'name' && (LOCALITY.test(proposed.query) || BARE_CITY.test(proposed.query)))
      || original.some((word) => !next.includes(word))
      || next.some((word) => !original.includes(word) && !['restaurant', 'restaurants', 'places'].includes(word))
      || proposed.mode !== base.mode || (base.mode === 'name' && proposed.query !== base.query)
      || fallback.exclusions.some((target) => excludedWords(target).some((word) => next.includes(word)))) return fallback;
    return {
      ...fallback,
      search: conciergeSearchSchema.parse({ ...fallback.search, query: proposed.query, rail: proposed.rail, mode: proposed.mode }),
      needsLocation: !fallback.locationConfirmed && proposed.needsLocation,
      budget: fallback.budget || proposed.budget, menu: fallback.menu || proposed.menu,
      openNow: fallback.openNow || proposed.openNow, firstStop: fallback.firstStop || proposed.firstStop,
    };
  } catch { return fallback; }
  finally { controller.abort(); }
}

export function withinSearch(location: Coordinate, candidate: Coordinate, radius: number): boolean {
  return coordinateSchema.safeParse(candidate).success && Number.isFinite(distanceMeters(location, candidate))
    && distanceMeters(location, candidate) <= radius;
}
export function googleIdentity(id: string | null): string | null {
  const bare = typeof id === 'string' ? id.replace(/^places\//, '') : '';
  return /^[A-Za-z0-9_-]{1,255}$/.test(bare) ? bare : null;
}

/** A deadline bounds response latency; adapters also impose transport timeouts.
 * Prisma reads are not cancellable here and may finish after this deadline. */
export async function withDeadline<T>(work: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Discovery deadline exceeded')), milliseconds);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

function result(status: ConciergeResponse['status'], reply: string, cards: ConciergeCard[] = [], refinements: string[] = [],
  proposal: ConciergeResponse['proposal'] = null, proposedPlan: ConciergeProposedPlan | null = null): ConciergeResponse {
  return conciergeDiscoverOutput.parse({ version: 1, status, reply, cards, refinements, proposal, proposedPlan });
}

const PLAN_REFINEMENTS = ['Cheaper', 'Quieter', 'Closer'];

/** One approvable proposal for a shown card, or a reply that names why there is none. */
function answerAction(requested: ConciergeActionRequest, cards: ConciergeCard[], caveats: string, refinements: string[]): ConciergeResponse {
  if (requested.type === 'unsupported') return result('ready', `Concierge cannot do that for you. ${SUPPORTED_ACTIONS} ${caveats}`, cards, refinements);
  if (requested.type === 'ride') return result('ready', `${RIDE_REPLY} ${SUPPORTED_ACTIONS} ${caveats}`, cards,
    cards.map((_, index) => ACTION_CHOICES.add_to_plan(['first', 'second', 'third'][index])));
  const type = requested.type;
  const target = resolveActionTarget(requested.target, cards);
  const choices = cards.map((_, index) => ACTION_CHOICES[type](['first', 'second', 'third'][index]));
  if (target === 'ambiguous' || target === null) return result('ready',
    `${target === null ? 'I could not match that to a place shown.' : 'Which place?'} Say “first”, “second” or “third”. ${caveats}`, cards, choices);
  if (!target.actions.some((a) => a.type === type)) {
    return result('ready', `${missingActionReply(type, target)} ${SUPPORTED_ACTIONS} ${caveats}`, cards, refinements);
  }
  return result('ready', `${actionReply(type, target)} ${caveats}`, cards, refinements, { type, cardId: target.id });
}

export function createConciergeDiscovery(dependencies: ConciergeDependencies) {
  const discoverOne = createConciergeSearch(dependencies);
  // Each stop is a fixed category search, so no planner call is needed.
  const searchStop = createConciergeSearch({ ...dependencies, plan: undefined });

  /** One search per need, the nearest unused card for each, offered as a Plan. Nothing is saved here. */
  async function proposePlan(input: ConciergeInput & { location: Coordinate }, local: LocalPlan, wanted: PlanNeedRequest,
    areaName: string | null = null, areaBasis: 'lookup' | 'launch_market' = 'lookup'): Promise<ConciergeResponse> {
    const { action } = local;
    const where = areaName ? `near ${areaName}` : 'nearby';
    const said = local.messages.join(' ');
    const modifiers = [
      local.cheap ? 'cheap' : '', local.quiet ? 'quiet' : '', local.openNow ? 'open now' : '',
      /\b(?:closer|nearest|closest)\b/i.test(said) ? 'closer' : '', /\bwithin walking distance\b/i.test(said) ? 'within walking distance' : '',
    ].filter(Boolean).join(' ');
    const exclusions = local.exclusions.map((target) => `, not ${target}`).join('');
    const budget = input.budgetContext;
    const results = await Promise.all(wanted.needs.map((need) => searchStop({
      budgetContext: !budget?.scope || budget.scope === need.need ? budget : undefined,
      location: input.location, quizAnswers: input.quizAnswers, preferences: input.preferences,
      messages: [{ role: 'user', content: compact(`${need.query} ${modifiers}${exclusions}`) }],
    }, { stopCount: budget?.scope ? 1 : wanted.needs.length })));
    // A nearby option can fit its share yet leave too little for a pricier second stop.
    if (budget && !budget.scope && !local.cheap) {
      const total = results.reduce((sum, r) => sum + (r.cards[0]?.cost ? groupCost(r.cards[0].cost, budget.partySize) : 0), 0);
      if (total > spendable(budget)) {
        const price = (card: ConciergeCard) => card.cost ? groupCost(card.cost, budget.partySize) : Infinity;
        for (const response of results) response.cards.sort((a, b) => price(a) - price(b));
      }
    }
    const cards: ConciergeCard[] = [];
    const stops: ConciergeProposedPlan['stops'] = [];
    const openNeeds: string[] = [];
    const named: string[] = [];
    wanted.needs.forEach((need, index) => {
      const card = results[index].cards.find((c) => !cards.some((used) => used.id === c.id || (c.placeId && used.placeId === c.placeId)));
      if (!card) { openNeeds.push(need.need); return; }
      cards.push(card);
      stops.push({ cardId: card.id, needKind: need.need, title: card.name.slice(0, 120) });
      named.push(`${card.name} for ${need.word}`);
    });
    const missing = wanted.needs.filter((need) => openNeeds.includes(need.need)).map((need) => need.word);
    const caveats = [
      action ? 'These are the stops from your Proposed Plan: details only, availability is not guaranteed.'
        : budget ? 'These are suggestions, not bookings. Check prices and availability before you go.'
          : 'Nothing is saved until you choose Make it a Plan. Stops are the nearest matching listings: details only, availability is not guaranteed, and no times are set.',
      local.cheap ? 'Places Google lists above $$ are left out; prices are not verified.' : '',
      local.quiet ? 'Bytspot has no noise data, so quiet is not verified.' : '',
      'Search terms guide discovery, but listing matches do not verify every requested preference.',
    ].filter(Boolean).join(' ');
    if (!stops.length) {
      const failed = results.some((r) => r.status === 'unavailable');
      return result(failed ? 'unavailable' : 'empty',
        `${failed ? `I could not verify matching places ${where}. Please try again.` : `I could not find places ${where} for ${listWords(missing)}.`} ${caveats}`,
        [], ['Coffee nearby', 'Restaurants nearby']);
    }
    const title = listWords(wanted.needs.map((need) => need.word));
    const plan: ConciergeProposedPlan = {
      title: `${title.charAt(0).toUpperCase()}${title.slice(1)}`.slice(0, 80),
      intent: budget ? title : compact(local.messages[0] ?? title).slice(0, 280) || title,
      needs: wanted.needs.map((need) => need.need), partySize: budget?.partySize ?? wanted.partySize, stops, openNeeds,
      area: areaName ? { label: areaName.slice(0, 80), lat: input.location.lat, lng: input.location.lng, timeZone: null } : null,
    };
    // "The first one" after a Proposed Plan means its first stop, in stop order.
    if (action) return answerAction(action, cards, caveats, PLAN_REFINEMENTS);
    const gaps = missing.length ? ` I could not find a place for ${listWords(missing)} ${where}; after you save the Plan you can ask local businesses.` : '';
    const area = !areaName ? '' : areaBasis === 'launch_market'
      ? ` Searched near ${areaName} using the Midtown Atlanta launch-market point, because no area lookup was available. Distances are from there.`
      : ` Searched near ${areaName} as Google places it; distances are from there.`;
    return result('ready', `Proposed Plan: ${named.join(', then ')}.${gaps}${area} ${caveats}`, cards, PLAN_REFINEMENTS, null, plan);
  }

  /**
   * Another city: offer the flight links listed near where the guest is, or near
   * the launch market without a location. A nearby search never gets them.
   */
  async function withTravel(response: ConciergeResponse, guest: Coordinate | null, destination: Coordinate): Promise<ConciergeResponse> {
    const origin = guest ?? { lat: LAUNCH_MARKET.lat, lng: LAUNCH_MARKET.lng };
    if (response.status !== 'ready' || !dependencies.travel || withinSearch(origin, destination, PLAN_AREA_MAX_METERS)) return response;
    try {
      const found = await withDeadline(Promise.resolve().then(() => dependencies.travel!(origin)), CONCIERGE_TRAVEL_TIMEOUT_MS);
      const travel = found.filter((option) => conciergeTravelOptionSchema.safeParse(option).success).slice(0, 3);
      return travel.length ? conciergeDiscoverOutput.parse({ ...response, travel }) : response;
    } catch { return response; }
  }

  /** A Proposed Plan for a named area carries the zone that area keeps. A failed lookup leaves it null. */
  async function withAreaTimeZone(response: ConciergeResponse): Promise<ConciergeResponse> {
    const area = response.proposedPlan?.area;
    if (!area || !dependencies.timeZone) return response;
    try {
      const timeZone = await withDeadline(Promise.resolve().then(() => dependencies.timeZone!({ lat: area.lat, lng: area.lng })), CONCIERGE_TRAVEL_TIMEOUT_MS);
      if (!timeZone) return response;
      return conciergeDiscoverOutput.parse({ ...response, proposedPlan: { ...response.proposedPlan, area: { ...area, timeZone } } });
    } catch { return response; }
  }

  async function lookupArea(name: string, near: Coordinate | null): Promise<Coordinate | null> {
    if (!dependencies.area || !conciergeSearchSchema.shape.query.safeParse(name).success) return null;
    try {
      const point = coordinateSchema.safeParse(await withDeadline(Promise.resolve().then(() => dependencies.area!(name, near)), PLAN_AREA_TIMEOUT_MS));
      return point.success ? point.data : null;
    } catch { return null; }
  }

  /**
   * Where a named place is. Near the guest first (or near the launch market when
   * there is no location). A name like "Miami" that is not near is then looked up
   * anywhere; a generic name like "Midtown" never is, so another city's Midtown
   * cannot stand in for the one the guest meant.
   */
  async function resolveDestination(name: string, guest: Coordinate | null): Promise<{ point: Coordinate; basis: 'lookup' | 'launch_market' } | null> {
    const anchor = guest ?? { lat: LAUNCH_MARKET.lat, lng: LAUNCH_MARKET.lng };
    const near = await lookupArea(name, anchor);
    if (near && withinSearch(anchor, near, PLAN_AREA_MAX_METERS)) return { point: near, basis: 'lookup' };
    if (!GENERIC_AREA.test(name.trim())) {
      const anywhere = await lookupArea(name, null);
      if (anywhere) return { point: anywhere, basis: 'lookup' };
    }
    const launch = launchMarketPlanPoint(name, anchor);
    return launch ? { point: launch, basis: 'launch_market' } : null;
  }

  /** An event ask the built-in reader missed, only with Smarter answers and only for a message no place search claimed. */
  async function eventFromAI(input: ConciergeInput, local: LocalPlan): Promise<EventRequest | null> {
    if (!dependencies.readEvent || input.smarter !== true || local.action || local.search.rail !== 'explore' || local.search.mode !== 'category') return null;
    const message = input.messages.filter((m) => m.role === 'user').at(-1)!.content;
    const controller = new AbortController();
    try {
      return requestFromReading(await withDeadline(Promise.resolve().then(() => dependencies.readEvent!(message, { signal: controller.signal })),
        CONCIERGE_EVENT_READER_TIMEOUT_MS), message);
    } catch { return null; } finally { controller.abort(); }
  }

  /** The nearest place of each kind, for "something fun" and for kids. */
  async function placesToGo(input: ConciergeInput & { location: Coordinate }, kinds: string[]): Promise<ConciergeCard[]> {
    const found = await Promise.allSettled(kinds.map((kind) => searchStop({
      location: input.location, preferences: input.preferences, messages: [{ role: 'user', content: kind }],
    })));
    const cards: ConciergeCard[] = [];
    for (const each of found) {
      const card = each.status === 'fulfilled' ? each.value.cards.find((c) => !cards.some((kept) => kept.id === c.id || (kept.placeId && kept.placeId === c.placeId))) : undefined;
      if (card) cards.push(card);
    }
    return cards.slice(0, 3);
  }

  async function findEvents(input: ConciergeInput, request: EventRequest, turns: string[], acting: boolean): Promise<ConciergeResponse> {
    const now = new Date();
    const confirmed = turns.some((turn) => CONFIRM_LOCATION.test(turn));
    const named = confirmed ? null : planArea([request.areaText]);
    const areaName = named && !/^(?:city|town|area|neighborhood|us|you|home|christmas)$/i.test(named) ? named : null;
    const destination = areaName ? await resolveDestination(areaName, input.location ?? null) : null;
    const near = areaName ? destination?.point : input.location;
    if (!near) return result('needs_location', areaName ? `I couldn't find ${areaName}. Name a city or neighborhood, or share your location.` : CONCIERGE_WHERE_REPLY);
    const launch = { lat: LAUNCH_MARKET.lat, lng: LAUNCH_MARKET.lng };
    let zone = LAUNCH_TIME_ZONE;
    if (dependencies.timeZone && !withinSearch(launch, near, PLAN_AREA_MAX_METERS)) {
      try { zone = (await withDeadline(dependencies.timeZone(near), CONCIERGE_TRAVEL_TIMEOUT_MS)) ?? zone; } catch { /* Keep the launch zone. */ }
    }
    const window = eventWindow(request, now, zone);
    const words = otherWords(request, areaName);
    const searches = request.holiday ? HOLIDAYS[request.holiday].search : [];
    const asked = turns.map((turn) => distanceRequest(turn, 0)).filter((d) => d?.fixed).at(-1)?.radius;
    const reach = asked ?? (turns.some((turn) => /\bcloser\b/i.test(turn)) ? 8 : EVENT_RADIUS_MILES) * METERS_PER_MILE;
    const kidPlaces = ['zoo', 'museum', 'park'], funPlaces = ['tourist attractions', request.audience === 'adults' ? 'bar' : 'park'];
    const [sources, early] = await Promise.all([
      Promise.allSettled((dependencies.events ?? []).map((load) => withDeadline(Promise.resolve().then(() => load(near, window, searches, now)), CONCIERGE_EVENTS_TIMEOUT_MS))),
      request.wantsPlaces ? placesToGo({ ...input, location: near }, request.audience === 'kids' ? kidPlaces : funPlaces) : Promise.resolve([]),
    ]);
    const failed = sources.some((source) => source.status === 'rejected') || !sources.length;
    const candidates = sources.flatMap((source) => (source.status === 'fulfilled' ? source.value : []))
      .filter((event) => event.lat === null || event.lng === null || withinSearch(near, { lat: event.lat, lng: event.lng }, reach));
    const { events: matched, matchedTopic } = matchEvents(candidates, request, window, words, zone);
    const events: ConciergeEvent[] = matched.map(({ tags: _tags, family: _family, timeKnown, timeZone, startsAt, ...event }) => ({
      ...event, startsAt: startsAt.toISOString(), when: startsAt <= now ? 'On now' : eventWhen(startsAt, timeKnown, timeZone ?? zone),
      distance: event.lat !== null && event.lng !== null ? milesLabel(distanceMeters(near, { lat: event.lat, lng: event.lng })) : null,
    })).filter((event) => conciergeEventSchema.safeParse(event).success);
    const cards = early.length || request.audience !== 'kids' || events.length >= 3 ? early : await placesToGo({ ...input, location: near }, kidPlaces);

    const where = areaName ? `near ${areaName}` : 'near you';
    const subject = eventSubject(request, words);
    const lead = !events.length
      ? failed ? 'I couldn’t check every event listing right now, and found none in the ones I could.' : `I didn’t find any ${subject} listed ${where} ${window.label}.`
      : !matchedTopic ? `I didn’t find ${subject} listed ${where} ${window.label}. Here is what else is on.`
        : events.length === 1 ? `I found one match for ${subject} ${where} ${window.label}.` : `Here are the next ${events.length} ${subject} ${where} ${window.label}.`;
    // An app that can't show event cards gets the same facts as text.
    const listed = input.showsEvents ? '' : events.map((event) => `\n• ${event.title}, ${event.when}${event.venueName ? `, ${event.venueName}` : ''}`).join('');
    const reply = [
      `${lead}${listed}${listed ? '\n' : ''}`,
      acting ? 'Use the buttons on an event to get tickets or directions.' : '',
      cards.length ? `${events.length ? 'You could also try these places.' : 'These places could work instead.'} Check their hours before you go.` : '',
      events.length && request.audience === 'kids' ? 'Check the event page for age limits.' : '',
      events.length && failed ? 'Some event listings are unavailable, so this may be incomplete.' : '',
      'Free community events may not be listed.',
    ].filter(Boolean).join(' ');
    const today = request.when === 'any' ? ['This weekend', 'Tonight'] : request.when === 'this_weekend' ? ['Next weekend'] : ['This weekend'];
    const refinements = [...today, ...(request.audience === 'any' ? ['For kids'] : [])];
    const ready = cards.length > 0 || (input.showsEvents === true && events.length > 0);
    const response = conciergeDiscoverOutput.parse({ version: 1, status: ready ? 'ready' : 'empty', reply, cards, events: input.showsEvents ? events : [], refinements });
    return destination ? withTravel(response, input.location ?? null, destination.point) : response;
  }

  async function discover(input: ConciergeInput): Promise<ConciergeResponse> {
    // Reading the request needs no location; the anchor is only used for wording, never to search.
    const local = planConcierge({ ...input, location: input.location ?? { lat: LAUNCH_MARKET.lat, lng: LAUNCH_MARKET.lng } });
    // An act on shown results ("directions to the first") is about the search before it.
    const userTurns = input.messages.filter((m) => m.role === 'user').map((m) => m.content.trim());
    const asks = userTurns.filter((turn, index) => !CONFIRM_LOCATION.test(turn) && !(index > 0 && conciergeActionRequest(turn)));
    if (dependencies.events && !proposedPlanNeeds(local.messages) && !UNSAFE.test(userTurns.at(-1)!)) {
      const request = eventConversation(asks) ?? (local.blocked ? null : await eventFromAI(input, local));
      if (request) return findEvents(input, request, userTurns, local.action !== null);
    }
    if (local.blocked) return discoverOne(input);
    // An act on shown results resolves against the Plan's stops when the earlier request was a Plan.
    const wanted = proposedPlanNeeds(local.messages) ?? (input.budgetContext?.partySize && !budgetQuestion(input.budgetContext)
      && /\b(?:dinner|drinks?|coffee|events?|lunch|breakfast|brunch)\b/i.test(local.messages[0])
      ? proposedPlanNeeds(['Plan', ...local.messages]) : null);
    if (!local.needsLocation) {
      if (!input.location) return result('needs_location', CONCIERGE_WHERE_REPLY);
      return wanted ? proposePlan({ ...input, location: input.location }, local, wanted) : discoverOne(input);
    }
    // A named place is searched where it is: nearby, or another city the guest is planning for.
    const areaName = planArea(local.messages);
    const destination = areaName ? await resolveDestination(areaName, input.location ?? null) : null;
    if (destination && areaName) {
      const there = { ...input, location: destination.point };
      const response = await (wanted
        ? proposePlan(there, local, wanted, areaName, destination.basis)
        : discoverOne(there, { areaLabel: areaName }));
      return withTravel(await withAreaTimeZone(response), input.location ?? null, destination.point);
    }
    return input.location ? discoverOne(input) : result('needs_location', CONCIERGE_WHERE_REPLY);
  }

  return async (raw: ConciergeInput): Promise<ConciergeResponse> => {
    const input = withStarterPrompts(conciergeDiscoverInput.parse(raw));
    const turns = input.messages.filter(m => m.role === 'user').map(m => m.content);
    if (/^(?:clear|remove|forget)(?: my| the)? budget[.!]?$/i.test(turns.at(-1)!)) {
      const requests = input.budgetContext?.requests ?? readBudget(turns.slice(0, -1)).budget?.requests;
      return requests?.length ? discover({ ...input, budgetContext: undefined, messages: requests.map(content => ({ role: 'user', content })) })
        : result('empty', 'Budget cleared. What would you like to do?', [], ['Dinner and drinks', 'Coffee nearby']);
    }
    const { budget, problem } = readBudget(turns, input.budgetContext);
    if (problem) return { ...result('empty', problem), budget: input.budgetContext };
    if (!budget) return discover({ ...input, budgetContext: undefined });
    const question = budgetQuestion(budget);
    if (question && (!budget.requests.length || proposedPlanNeeds(budget.requests) || /\b(?:plan|evening|night)\b/i.test(budget.requests.join(' ')))) {
      return { ...result('empty', question.reply, [], question.chips), budget };
    }
    const messages = budget.requests.map(request => ({ role: 'user' as const,
      content: request.replace(/\bat\s+\d{1,2}(?::\d\d)?\s*(?:am|pm)\b/gi, ' ').trim() || request }));
    const response = await discover({ ...input, budgetContext: budget, messages });
    if (response.status !== 'ready') return { ...response, budget };
    const priced = response.cards.flatMap(card => card.cost ? [groupCost(card.cost, budget.partySize)] : []);
    const estimate = priced.reduce((sum, price) => sum + price, 0);
    const exceeds = response.proposedPlan && estimate > spendable(budget);
    const note = exceeds ? 'The estimated costs and allowances already exceed your budget. Try a cheaper option or adjust the limit.'
      : budget.amountCents === 0 && !priced.includes(0) ? 'I couldn’t confirm free entry. Check before visiting.'
        : 'I cannot verify prices for every stop.';
    const reply = `${response.reply} ${note} ${question?.reply ?? ''}`.trim();
    return { ...response, budget, reply, refinements: question?.chips ?? (response.proposal ? response.refinements : ['Make it cheaper', 'Clear budget', 'Closer']) };
  };
}

function createConciergeSearch(dependencies: ConciergeDependencies) {
  /** `areaLabel` is set when the server resolved a place the guest named; `location` is then that place. */
  return async (raw: ConciergeInput, options: { areaLabel?: string; stopCount?: number } = {}): Promise<ConciergeResponse> => {
    const input = conciergeDiscoverInput.parse(raw);
    if (!input.location) return result('needs_location', CONCIERGE_WHERE_REPLY);
    const areaLabel = options.areaLabel ? options.areaLabel.slice(0, 80) : null;
    const where = areaLabel ? `near ${areaLabel}` : 'nearby';
    const plan = await boundedPlan(input, dependencies, areaLabel !== null);
    if (plan.needsLocation) return result('needs_location',
      'I cannot safely resolve that location or place name. Choose a location and confirm “use my current location”, or give a place name in quotes to search near your supplied location.',
      [], ['Use my current location']);
    if (plan.blocked) return result('empty',
      'I cannot safely search that request without losing its constraints. Please name a place or type of place you do want nearby.',
      [], ['Restaurants nearby', 'Coffee nearby']);
    let search = plan.search;
    const filter = mergePreferences(normalizePreferences(input.preferences),
      { avoid: plan.quiet ? QUIET_AVOID : [], priceCeiling: plan.cheap ? CHEAP_PRICE_CEILING : null });
    let leftOut = 0;
    const matchesExclusions = (name: string, category: string) => plan.exclusions.some((target) => {
      const terms = words(`${name} ${category.replace(/_/g, ' ')}`);
      return excludedWords(target).some((term) => terms.includes(term));
    });
    for (;;) {
      leftOut = 0;
      // At most one bounded planner call, then one bounded Google search. Failures are kept
      // separate from successful empty searches; neither source can invent cards.
      const checksMenus = Boolean(dependencies.menuEvidence && search.mode === 'category'
        && ['eat_drink', 'explore'].includes(search.rail));
      const [venueResult, placeResult, menuResult] = await Promise.allSettled([
        withDeadline(Promise.resolve().then(() => dependencies.venues(search)), 3000),
        withDeadline(Promise.resolve().then(() => dependencies.places(search)), 9000),
        checksMenus ? withDeadline(Promise.resolve().then(() => dependencies.menuEvidence!(search)), 3000) : Promise.resolve([]),
      ]);
      const menuFailed = menuResult.status === 'rejected';
      const menuRows = (menuResult.status === 'fulfilled' ? menuResult.value : []).filter((row) => {
        const parsed = conciergeMenuEvidenceSchema.safeParse(row.evidence);
        return parsed.success && discoveryRail(row.venue.category) === 'eat_drink'
          && Date.parse(parsed.data.retrievedAt) <= Date.now() && Date.now() < Date.parse(parsed.data.expiresAt);
      });
      const provider = placeResult.status === 'fulfilled' ? placeResult.value : { places: [], source: 'unavailable' as const };
      let failed = venueResult.status === 'rejected' || provider.source === 'none' || provider.source === 'unavailable';
      const stale = provider.source === 'google-stale';
      let reconciled: RecommendVenue[] = [];
      let hidden = new Set<string>();
      let safePlaces = provider.places;
      if (dependencies.reconcile && safePlaces.length) {
        try {
          const resolved = await withDeadline(dependencies.reconcile(safePlaces), 3000);
          reconciled = resolved.venues;
          hidden = new Set(resolved.hiddenPlaceIds.map(googleIdentity).filter((id): id is string => id !== null));
        } catch {
          // Without catalog reconciliation, a hidden place could reappear as external.
          safePlaces = [];
          failed = true;
        }
      }
      const venues = [...(venueResult.status === 'fulfilled' ? venueResult.value : []), ...reconciled, ...menuRows.map((row) => row.venue)]
        .filter((v) => !hidden.has(googleIdentity(v.googlePlaceId) ?? ''))
        .filter((v) => typeof v.id === 'string' && /^[A-Za-z0-9_-]{1,255}$/.test(v.id) && typeof v.name === 'string' && v.name.trim()
          && !matchesExclusions(v.name, v.category ?? '') && withinSearch(search.location, { lat: v.lat, lng: v.lng }, search.radius))
        .map((v) => ({ ...v, googlePlaceId: googleIdentity(v.googlePlaceId) }))
        .sort((a, b) => distanceMeters(search.location, a) - distanceMeters(search.location, b) || a.id.localeCompare(b.id));
      const places = (provider.source === 'google' || stale ? safePlaces : [])
        .filter((p) => !hidden.has(googleIdentity(p.placeId) ?? ''))
        .filter((p) => googleIdentity(p.placeId) && typeof p.name === 'string' && p.name.trim()
          && !matchesExclusions(p.name, p.primaryType ?? '') && withinSearch(search.location, { lat: p.lat, lng: p.lng }, search.radius))
        .map((p) => ({ ...p, placeId: googleIdentity(p.placeId)! }))
        .sort((a, b) => distanceMeters(search.location, a) - distanceMeters(search.location, b) || a.placeId.localeCompare(b.placeId));
      // Only hand-checked links become a booking action. A failed lookup offers none.
      let bookings = new Map<string, TableBookingLink>();
      const bookingIds = [...new Set([...venues.map((v) => v.googlePlaceId), ...places.map((p) => p.placeId)]
        .filter((id): id is string => id !== null))];
      if (dependencies.tableBookings && bookingIds.length) {
        try { bookings = await withDeadline(dependencies.tableBookings(bookingIds), 1000); } catch { bookings = new Map(); }
      }
      const cards: ConciergeCard[] = [];
      const budget = input.budgetContext;
      const seenIds = new Set<string>();
      const seenPlaces = new Set<string>();
      function append(v: RecommendVenue | null, p: PricedPlace | null) {
        const spot = v ?? p!;
        if (plan.openNow && (stale || p?.isOpen !== true)) return;
        const fit = preferenceFit({ types: p?.types, primaryType: p?.primaryType, category: v?.category, priceLevel: p?.priceLevel, crowd: v?.crowd }, filter);
        if (!fit.keep) { leftOut += 1; return; }
        const id = v ? v.id : `gp:${p!.placeId}`;
        const placeId = p?.placeId ?? v?.googlePlaceId ?? null;
        if (seenIds.has(id) || (placeId && seenPlaces.has(placeId))) return;
        seenIds.add(id);
        if (placeId) seenPlaces.add(placeId);
        const category = v?.category ?? p?.primaryType ?? 'place';
        const actualRail = discoveryRail(category);
        // A known unrelated category must not displace a match just because it is closer.
        // Celebrate can legitimately search an event venue, without granting event inventory.
        if (search.mode !== 'name' && search.rail !== 'explore' && actualRail !== 'explore'
          && actualRail !== search.rail && !(search.rail === 'celebrate' && actualRail === 'events')) return;
        const rating = p?.rating != null && Number.isFinite(p.rating) && p.rating >= 0 && p.rating <= 5 ? p.rating : null;
        // Evidence can attach only through the exact canonical venue ID; name/distance
        // reconciliation alone cannot transfer a reviewed dish to a different place.
        const evidenceByDish = new Map(menuRows.filter((row) => row.venue.id === v?.id).map((row) => [row.evidence.dishId, row.evidence]));
        const menuEvidence = actualRail === 'eat_drink' ? [...evidenceByDish.values()].slice(0, 3) : [];
        const reasons = [areaLabel
          ? `${milesLabel(distanceMeters(search.location, spot))} from ${areaLabel} (straight-line)`
          : `${milesLabel(distanceMeters(search.location, spot))} away (straight-line)`];
        if (stale && p) reasons.push('Cached place information; opening status unverified');
        else if (p?.isOpen === true) reasons.push('Open now according to Google');
        if (fit.priceReason) reasons.push(fit.priceReason);
        if (rating !== null) reasons.push(`${rating.toFixed(1)} stars on Google${stale ? ' (cached)' : ''}`);
        const websiteUrl = stale ? null : conciergeWebsiteURL(p?.websiteUri);
        const booking = conciergeActionSchema.safeParse({ type: 'book_table', ...(placeId ? bookings.get(placeId) : undefined) });
        const actions: ConciergeAction[] = [{ type: 'directions' }, ...(websiteUrl ? [{ type: 'website' as const }] : []),
          ...(placeId && booking.success ? [booking.data] : []), { type: 'add_to_plan' }, { type: 'save' }];
        let cost: StopCost | undefined;
        if (budget && p && !stale && (!v || v.googlePlaceId === p.placeId)) {
          if (p.priceLevel === 'PRICE_LEVEL_FREE') cost = { source: 'free', label: 'Google · free entry', unitCents: 0, extrasCents: 0 };
          else if (p.usdHighCents && ['eat_drink', 'nightlife'].includes(actualRail)) {
            cost = { source: 'google', label: 'Google · upper end of range', unitCents: p.usdHighCents, extrasCents: 0 };
          }
        }
        cards.push({ ...(cost && { cost }), id, kind: v ? 'venue' : 'place', placeId, name: spot.name, address: typeof spot.address === 'string' ? spot.address : '',
          lat: spot.lat, lng: spot.lng, category, rating, isOpen: stale || typeof p?.isOpen !== 'boolean' ? null : p.isOpen,
          photoUrl: null, crowd: null, reasons: reasons.slice(0, 3), capability: 'details',
          source: v ? 'bytspot' : stale ? 'google-stale' : 'google', rail: actualRail,
          menuEvidence, websiteUrl, actions });
      }
      // Bytspot always owns a shared identity, including name+75m matches used by Discover.
      for (const venue of venues) append(venue, places.find((p) => sameSpot(venue, p)) ?? null);
      for (const place of places) {
        if (!venues.some((v) => sameSpot(v, place))) append(null, place);
      }
      if (budget) {
        const linked = cards.filter(c => c.kind === 'venue');
        let listed = new Map<string, StopCost>();
        if (dependencies.costs && linked.length) {
          try { listed = await withDeadline(dependencies.costs(linked, budget.partySize ?? 1), 1200); } catch { /* Keep provider ranges or unknown. */ }
        }
        for (const card of cards) {
          const found = costSchema.safeParse(listed.get(card.id));
          if (found.success) card.cost = found.data;
          if (card.cost && ['eat_drink', 'nightlife'].includes(card.rail)) card.cost.extrasCents = Math.ceil(card.cost.unitCents / 4);
        }
      }
      const available = budget ? spendable(budget) : 0;
      function rank(card: ConciergeCard) {
        if (!budget) return 0;
        if (!card.cost) return Number.MAX_SAFE_INTEGER;
        const cost = groupCost(card.cost, budget.partySize);
        return !plan.cheap && cost * (options.stopCount ?? 1) <= available ? 0 : cost;
      }
      const selected = cards.sort((a, b) => rank(a) - rank(b) || Number(b.menuEvidence.length > 0) - Number(a.menuEvidence.length > 0)
        || distanceMeters(search.location, a) - distanceMeters(search.location, b) || a.id.localeCompare(b.id)).slice(0, 3);
      // Options that each fit tie on price, so keep the cheapest for a Plan whose other stops cost more.
      if (budget && (options.stopCount ?? 1) > 1) {
        const price = (card: ConciergeCard) => card.cost ? groupCost(card.cost, budget.partySize) : Infinity;
        const cheapest = cards.reduce<ConciergeCard | null>((best, card) => price(card) < (best ? price(best) : Infinity) ? card : best, null);
        if (cheapest && !selected.includes(cheapest)) selected[selected.length - 1] = cheapest;
      }
      const wider = widerRadius(search.radius);
      if (selected.length === 0 && wider !== null && !plan.fixedRadius && !plan.action && !failed && !stale) {
        search = { ...search, radius: wider };
        continue;
      }
      const origin = areaLabel ?? 'your supplied location';
      const widened = search.radius > plan.search.radius
        ? `Nothing matched within ${milesLabel(plan.search.radius)} of ${origin}, so I looked up to ${milesLabel(search.radius)} away. ` : '';
      const offer = CONCIERGE_WIDEN_STEPS.find((step) => step >= search.radius * 1.5);
      const further = offer !== undefined ? `Within ${Math.round(offer / METERS_PER_MILE)} miles` : null;
      const caveats = [
        failed ? 'Some discovery sources are unavailable; these results may be incomplete.' : '',
        stale ? 'Google information is cached; opening status is unverified.' : '',
        filter.priceCeiling !== null
          ? `Places Google lists above ${priceSigns(filter.priceCeiling)} are left out. Places with no listed price are kept and marked; prices are not verified.`
          : plan.budget ? 'I cannot verify prices or promise these are cheaper.' : '',
        filter.avoid.length
          ? `Places listed as ${filter.avoid.map(avoidLabel).join(', ')} are left out${leftOut ? ` (${leftOut} hidden)` : ''}, judged by listing type and crowd estimates only.`
          : '',
        plan.quiet ? 'Bytspot has no noise data, so quiet is not verified.' : '',
        menuFailed ? 'Reviewed-menu lookup is unavailable; place discovery still works, but dish matches are unconfirmed.' : '',
        selected.some((card) => card.menuEvidence.length)
          ? 'Reviewed menu entries are labeled and linked to their source. A menu listing does not guarantee current availability, dish quality or dietary safety.'
          : plan.menu || selected.some((card) => card.rail === 'eat_drink')
            ? 'No reviewed menu match was confirmed. These are places to investigate, not confirmed dish matches. Dish quality and dietary suitability are not verified.' : '',
        plan.openNow ? 'Only listings Google reports open now are included; hours can change.' : '',
        plan.exclusions.length ? 'Excluded terms were checked against listing names and categories only; other suitability is not verified.' : '',
        plan.firstStop ? 'This searches a first stop for tonight. You can add a place to one of your Plans; Concierge does not make bookings.' : '',
        'Search terms guide discovery, but listing matches do not verify every requested preference.',
      ].filter(Boolean).join(' ');
      if (!selected.length) return result(failed || stale || menuFailed ? 'unavailable' : 'empty',
        `${failed || stale || menuFailed ? `I could not verify matching places ${where}. Please try again.` : `No matching places were found within ${milesLabel(search.radius)} of ${origin}.${further ? '' : ' Name a city or neighborhood to look there.'}`} ${caveats}`,
        [], [...(further && !failed && !stale ? [further] : []), 'Coffee nearby', 'Restaurants nearby']);
      const refinements = ['Closer', ...(further ? [further] : []), 'Coffee nearby', 'Restaurants nearby'];
      if (plan.action) return answerAction(plan.action, selected, caveats, refinements);
      return result('ready', widened + (areaLabel
        ? `Here are place listings near ${areaLabel}, as Google places it. Details only; availability is not guaranteed. ${caveats}`
        : `Here are nearby place listings within ${milesLabel(search.radius)} of your supplied location. Details only; availability is not guaranteed. ${caveats}`),
        selected, refinements);
    }
  };
}
