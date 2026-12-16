import { handoffUrl } from '../trpc/mobilityRouter';

/**
 * Rides and cars a guest books with the provider, on a Plan. Bytspot builds
 * the link and never sees the booking: the guest's own report is the only
 * record that one was made.
 */

export const RIDE_PROVIDERS = ['uber', 'lyft'] as const;
export const CAR_PROVIDERS = ['turo', 'zipcar', 'enterprise', 'hertz', 'avis'] as const;
export type RideProvider = typeof RIDE_PROVIDERS[number];
export type CarProvider = typeof CAR_PROVIDERS[number];
export type HandoffProvider = RideProvider | CarProvider;

export const HANDOFF_LABELS: Record<HandoffProvider, string> = {
  uber: 'Uber', lyft: 'Lyft', turo: 'Turo', zipcar: 'Zipcar', enterprise: 'Enterprise', hertz: 'Hertz', avis: 'Avis',
};

/** The need a ride or car fills. Plans call it Ride. */
export const HANDOFF_NEED = 'mobility';

// Only Turo takes a place in its search link. The others open their own search.
const CAR_SITES: Record<Exclude<CarProvider, 'turo'>, string> = {
  zipcar: 'https://www.zipcar.com/',
  enterprise: 'https://www.enterprise.com/',
  hertz: 'https://www.hertz.com/',
  avis: 'https://www.avis.com/',
};

export function isRideProvider(value: string | null | undefined): value is RideProvider {
  return (RIDE_PROVIDERS as readonly string[]).includes(value ?? '');
}

export function isHandoffProvider(value: string | null | undefined): value is HandoffProvider {
  return isRideProvider(value) || (CAR_PROVIDERS as readonly string[]).includes(value ?? '');
}

export function rideTitle(provider: RideProvider, dropoff: string): string {
  return `Ride to ${dropoff} · ${HANDOFF_LABELS[provider]}`;
}

export function carTitle(provider: CarProvider, area: string | null): string {
  return `${area ? `Car near ${area}` : 'Car pickup'} · ${HANDOFF_LABELS[provider]}`;
}

export function carUrl(provider: CarProvider, area: { label: string | null; lat: number | null; lng: number | null }): string {
  if (provider !== 'turo') return CAR_SITES[provider];
  const url = new URL('https://turo.com/us/en/search');
  url.searchParams.set('country', 'US');
  if (area.lat !== null && area.lng !== null) {
    url.searchParams.set('location', area.label?.trim() || `${area.lat},${area.lng}`);
    url.searchParams.set('latitude', String(area.lat));
    url.searchParams.set('longitude', String(area.lng));
  }
  return url.toString();
}

export interface HandoffItem {
  handoffProvider: string | null;
  handoffLabel: string | null;
  handoffLat: number | null;
  handoffLng: number | null;
}

export interface HandoffView { kind: 'ride' | 'car'; provider: HandoffProvider; label: string; url: string }

/** The provider link for a ride or car item, or null for anything else. */
export function handoffView(item: HandoffItem, plan: { areaLabel: string | null; latitude: number | null; longitude: number | null }): HandoffView | null {
  const provider = item.handoffProvider;
  if (!isHandoffProvider(provider)) return null;
  if (isRideProvider(provider)) {
    if (!item.handoffLabel || item.handoffLat === null || item.handoffLng === null) return null;
    return {
      kind: 'ride', provider, label: HANDOFF_LABELS[provider],
      url: handoffUrl(provider, { name: item.handoffLabel, address: item.handoffLabel, lat: item.handoffLat, lng: item.handoffLng }),
    };
  }
  return {
    kind: 'car', provider, label: HANDOFF_LABELS[provider],
    url: carUrl(provider, { label: plan.areaLabel, lat: plan.latitude, lng: plan.longitude }),
  };
}
