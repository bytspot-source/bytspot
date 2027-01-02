import { db } from '../lib/db';
import { captureError } from '../lib/observability';
import { BOOKING_PROVIDERS, BOOKING_URL_MAX, bookingLinkFresh, providerForUrl } from './bookingProviders';

/**
 * A restaurant's own online ordering page, opened and checked by an admin.
 *
 * A link is a handoff, never an order: the guest orders and pays there, and
 * Bytspot is not told the outcome. Hidden from guests 90 days after its last
 * check, like a booking link.
 */
export type OrderingLink = {
  /** The ordering system, or null when the page is on the restaurant's own site. */
  label: string | null;
  url: string;
};

/** Hosts are exact; a suffix covers systems that give each restaurant its own subdomain. */
const ORDERING_SYSTEMS: { label: string; hosts: string[]; suffix?: string }[] = [
  { label: 'Toast', hosts: ['toasttab.com', 'www.toasttab.com', 'order.toasttab.com'], suffix: '.toast.site' },
  { label: 'Square', hosts: [], suffix: '.square.site' },
  { label: 'Clover', hosts: ['clover.com', 'www.clover.com'] },
  { label: 'ChowNow', hosts: ['order.chownow.com', 'ordering.chownow.com', 'direct.chownow.com'] },
];

/** Delivery marketplaces charge the restaurant a commission, so they are never its "own" page. */
const MARKETPLACES: Record<string, string> = {
  'doordash.com': 'DoorDash', 'ubereats.com': 'Uber Eats', 'grubhub.com': 'Grubhub', 'seamless.com': 'Seamless',
  'postmates.com': 'Postmates', 'eat.chownow.com': 'ChowNow marketplace',
};

function parsed(url: string): URL | null {
  try { return new URL(url.trim()); } catch { return null; }
}

/** Why a link is not fit for an Order button, or null when it is. */
export function orderingUrlError(url: string): string | null {
  const link = parsed(url);
  if (!link || link.protocol !== 'https:' || link.username || link.password) return 'Paste the full https:// link.';
  if (url.trim().length > BOOKING_URL_MAX) return `That link is too long (over ${BOOKING_URL_MAX} characters). Open the ordering page and copy that address.`;
  const market = Object.keys(MARKETPLACES).find((host) => link.hostname === host || link.hostname.endsWith(`.${host}`));
  if (market) return `That is a ${MARKETPLACES[market]} link. Paste the restaurant's own ordering page.`;
  const booking = providerForUrl(url.trim());
  if (booking) return `That is a ${BOOKING_PROVIDERS[booking].label} booking link. Add it with Edit booking.`;
  return null;
}

/** Drops ad tracking only. An ordering page can keep its location in the query or the hash. */
export function cleanOrderingUrl(url: string): string {
  const link = parsed(url);
  if (!link) return url.trim();
  const tracking = [...link.searchParams.keys()].filter((key) => /^(utm_[a-z]+|fbclid|gclid|gbraid|wbraid|msclkid)$/i.test(key));
  if (!tracking.length) return url.trim();
  for (const key of tracking) link.searchParams.delete(key);
  return link.toString();
}

export function orderingLabel(url: string): string | null {
  const host = parsed(url)?.hostname;
  if (!host) return null;
  return ORDERING_SYSTEMS.find((s) => s.hosts.includes(host) || (s.suffix !== undefined && host.endsWith(s.suffix)))?.label ?? null;
}

/** The link as guests see it. Pass `checkedAt` on every guest path; admin views omit it. */
export function orderingLinkFrom(url: string | null | undefined, checkedAt?: Date | null): OrderingLink | null {
  if (!url || orderingUrlError(url)) return null;
  if (checkedAt !== undefined && !bookingLinkFresh(checkedAt)) return null;
  return { label: orderingLabel(url), url: url.trim() };
}

/** The checked link for a Google place. A failed read leaves the button off rather than failing the place. */
export async function orderingLinkForPlace(placeId: string): Promise<OrderingLink | null> {
  try {
    const venue = await db.venue.findFirst({
      where: { googlePlaceId: placeId.replace(/^places\//, ''), discoverable: true, orderingUrl: { not: null } },
      select: { orderingUrl: true, orderingCheckedAt: true },
    });
    return venue ? orderingLinkFrom(venue.orderingUrl, venue.orderingCheckedAt) : null;
  } catch (err) {
    captureError(err, { operation: 'orderingLinkForPlace' });
    return null;
  }
}
