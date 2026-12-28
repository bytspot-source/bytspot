import OpenAI from 'openai';
import { config } from '../config';
import { cached } from '../lib/redis';
import { eventsRouter } from '../trpc/eventsRouter';
import { EVENT_RADIUS_MILES, EVENT_READER_PROMPT, EVENT_WHENS, HOLIDAY_KEYS, type EventCandidate, type EventWindow } from './conciergeEvents';
import { withoutRepeats } from './eventListings';
import { promosBetween } from './venuePromos';

type Point = { lat: number; lng: number };
export const EVENT_READER_TIMEOUT_MS = 1500;

/** A geohash. Five characters is a cell about 3 miles wide, so a listing never gets the guest's exact position. */
export function geohash({ lat, lng }: Point, length = 5): string {
  const alphabet = '0123456789bcdefghjkmnpqrstuvwxyz';
  const range = { lat: [-90, 90], lng: [-180, 180] };
  let hash = '', bits = 0, value = 0, even = true;
  while (hash.length < length) {
    const [axis, at] = even ? [range.lng, lng] as const : [range.lat, lat] as const;
    const middle = (axis[0] + axis[1]) / 2;
    value = value * 2 + (at >= middle ? 1 : 0);
    axis[at >= middle ? 0 : 1] = middle;
    even = !even;
    if (++bits === 5) { hash += alphabet[value]; bits = 0; value = 0; }
  }
  return hash;
}

interface TicketmasterEvent {
  id?: string; name?: string; url?: string; test?: boolean;
  dates?: { start?: { dateTime?: string; localDate?: string; dateTBD?: boolean; dateTBA?: boolean; timeTBA?: boolean; noSpecificTime?: boolean }; timezone?: string; status?: { code?: string } };
  priceRanges?: { min?: number; currency?: string }[];
  images?: { url?: string; ratio?: string; width?: number }[];
  classifications?: { segment?: { name?: string }; genre?: { name?: string }; subGenre?: { name?: string }; family?: boolean }[];
  _embedded?: { venues?: { name?: string; timezone?: string; address?: { line1?: string }; city?: { name?: string }; state?: { stateCode?: string }; location?: { latitude?: string; longitude?: string } }[] };
}

const httpsUrl = (raw: string | undefined): string | null => {
  try {
    const url = new URL((raw ?? '').replace(/^http:/, 'https:'));
    return url.protocol === 'https:' && url.hostname.includes('.') && !url.username ? url.href : null;
  } catch { return null; }
};

/** A Ticketmaster row, or null when it is cancelled, undated or has no ticket page. */
export function ticketmasterCandidate(event: TicketmasterEvent): EventCandidate | null {
  const start = event.dates?.start;
  const url = httpsUrl(event.url);
  if (!event.id || !event.name?.trim() || !url || event.test || start?.dateTBD || start?.dateTBA
    || /^(?:cancell?ed|postponed)$/i.test(event.dates?.status?.code ?? '')) return null;
  const timeKnown = Boolean(start?.dateTime) && !start?.timeTBA && !start?.noSpecificTime;
  // Noon UTC keeps an untimed date on its own day across the US.
  const startsAt = new Date(start?.dateTime ?? `${start?.localDate}T17:00:00Z`);
  if (Number.isNaN(startsAt.getTime())) return null;
  const venue = event._embedded?.venues?.[0];
  const lat = Number(venue?.location?.latitude || NaN), lng = Number(venue?.location?.longitude || NaN);
  const located = Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
  const price = event.priceRanges?.find((range) => range.currency === 'USD' && typeof range.min === 'number')?.min;
  const kinds = event.classifications ?? [];
  const image = event.images?.find((i) => i.ratio === '16_9' && (i.width ?? 0) >= 500) ?? event.images?.[0];
  return {
    id: `tm:${event.id}`, source: 'ticketmaster', title: event.name.trim().slice(0, 200), venueName: venue?.name?.trim().slice(0, 200) || null,
    address: [venue?.address?.line1, venue?.city?.name, venue?.state?.stateCode].map((part) => part?.trim()).filter(Boolean).join(', ').slice(0, 300) || null,
    lat: located ? lat : null, lng: located ? lng : null, startsAt, timeKnown, timeZone: event.dates?.timezone ?? venue?.timezone ?? null,
    price: price === undefined ? null : price === 0 ? 'Free' : `From $${Number.isInteger(price) ? price : price.toFixed(2)}`,
    imageUrl: httpsUrl(image?.url), url,
    tags: kinds.flatMap((kind) => [kind.segment?.name, kind.genre?.name, kind.subGenre?.name]).filter((name) => name && name !== 'Undefined').join(' '),
    family: kinds.some((kind) => kind.family === true),
  };
}

/** Ticketed events near a point. Each search is a fixed word or none; the guest's own words are not sent. */
export async function ticketmasterEvents(near: Point, window: EventWindow, searches: string[], deps: {
  apiKey: string | undefined; fetch: typeof fetch; cache: typeof cached;
} = { apiKey: config.ticketmasterApiKey, fetch, cache: cached }): Promise<EventCandidate[]> {
  if (!deps.apiKey) throw new Error('Ticketmaster is not configured');
  const quarter = 15 * 60_000;
  const stamp = (at: Date) => new Date(Math.floor(at.getTime() / quarter) * quarter).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const place = geohash(near), from = stamp(window.startsAt), until = stamp(window.endsAt);
  const found = await Promise.allSettled([null, ...searches].map((keyword) => deps.cache(`events:concierge:v1:${place}:${from}:${until}:${keyword ?? ''}`, 900, async () => {
    const params = new URLSearchParams({
      apikey: deps.apiKey!, geoPoint: place, radius: String(EVENT_RADIUS_MILES), unit: 'miles', countryCode: 'US',
      startDateTime: from, endDateTime: until, sort: 'date,asc', size: '200', ...(keyword ? { keyword } : {}),
    });
    const response = await deps.fetch(`https://app.ticketmaster.com/discovery/v2/events.json?${params}`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`Ticketmaster ${response.status}`);
    const body = (await response.json()) as { _embedded?: { events?: TicketmasterEvent[] } };
    return (body._embedded?.events ?? []).map(ticketmasterCandidate).filter((event) => event !== null);
  })));
  const pages = found.flatMap((page) => (page.status === 'fulfilled' ? [page.value] : []));
  if (!pages.length) {
    const failed = found.find((page) => page.status === 'rejected');
    console.error('[concierge-events] Ticketmaster failed:', failed?.reason instanceof Error ? failed.reason.message : 'unknown');
    throw new Error('Ticketmaster unavailable');
  }
  // Dates come back from the cache as text.
  const events = [...new Map(pages.flat().map((event) => [event.id, { ...event, startsAt: new Date(event.startsAt) }])).values()];
  return withoutRepeats(events, (event) => ({ title: event.title, venue: event.venueName, start: event.startsAt.toISOString() }));
}

/** Parties this member may discover, by the same rules as events.nearby. A hidden place stays hidden. */
export async function nearbyPartyEvents(near: Point, userId: string): Promise<EventCandidate[]> {
  const { parties } = await eventsRouter.createCaller({ user: { userId, email: '' }, clientRateLimitKey: `concierge:${userId}` })
    .nearby({ lat: near.lat, lng: near.lng, radiusMiles: EVENT_RADIUS_MILES, limit: 50 });
  return parties.map((party) => ({
    id: party.id, source: 'bytspot_party' as const, title: party.title, venueName: party.venueName, address: null,
    lat: party.latitude, lng: party.longitude, startsAt: new Date(party.startsAt), timeKnown: true, timeZone: null,
    price: null, imageUrl: httpsUrl(party.coverURL ?? undefined), url: null,
    tags: ['Party', party.hostCategory, party.hostType, party.music ? 'Music' : null].filter(Boolean).join(' ').replace(/_/g, ' '), family: false,
  }));
}

/** Read as of the window's start, so "next weekend" gets a weekly night's next one and nothing that is over by then. */
export async function promoEvents(window: EventWindow): Promise<EventCandidate[]> {
  return (await promosBetween(window.endsAt, window.startsAt)).map((promo) => ({
    id: promo.id, source: 'bytspot_promo' as const, title: promo.title, venueName: promo.venue.name, address: promo.venue.address,
    lat: promo.venue.lat, lng: promo.venue.lng, startsAt: new Date(promo.startsAt), timeKnown: true, timeZone: promo.timeZone,
    price: null, imageUrl: promo.photoUrl, url: null,
    tags: { dj: 'Music DJ', live_music: 'Music live music', food: 'Food', game_night: 'Game night', theme_night: 'Theme night', event: 'Event' }[promo.kind] ?? '', family: false,
  }));
}

let reader: OpenAI | undefined;
/** Smarter answers only: sorts a message the built-in reader could not place. It picks from fixed choices. */
export async function readEventWithAI(message: string, { signal }: { signal: AbortSignal }): Promise<unknown> {
  if (!config.openaiApiKey) return null;
  reader ??= new OpenAI({ apiKey: config.openaiApiKey, maxRetries: 0, timeout: EVENT_READER_TIMEOUT_MS });
  const completion = await reader.chat.completions.create({
    model: 'gpt-4o-mini', temperature: 0, max_tokens: 80,
    response_format: { type: 'json_schema', json_schema: { name: 'concierge_event_reading', strict: true, schema: {
      type: 'object', additionalProperties: false,
      properties: {
        wantsEvents: { type: 'boolean' }, audience: { type: 'string', enum: ['any', 'kids', 'adults'] },
        when: { type: 'string', enum: [...EVENT_WHENS] }, holiday: { type: 'string', enum: ['none', ...HOLIDAY_KEYS] },
      },
      required: ['wantsEvents', 'audience', 'when', 'holiday'],
    } } },
    messages: [{ role: 'system', content: EVENT_READER_PROMPT }, { role: 'user', content: JSON.stringify({ message: message.slice(0, 500) }) }],
  }, { signal, timeout: EVENT_READER_TIMEOUT_MS, maxRetries: 0 });
  const text = completion.choices[0]?.message?.content;
  return text && text.length < 500 ? JSON.parse(text) : null;
}
