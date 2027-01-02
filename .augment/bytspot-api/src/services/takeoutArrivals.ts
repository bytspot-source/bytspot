import { db } from '../lib/db';
import { sendTakeoutArrivalEmail } from '../lib/email';
import { serializableTransactionWithRetry } from '../lib/transactions';
import { askNoticeRecipients, askNoticeSeatUserIds } from '../vendor/askNotice';
import { deliverPushNotification } from './notificationDelivery';

/** A second tap inside this is the same trip, so the restaurant hears once. */
export const SAME_TRIP_MS = 20 * 60_000;

export interface TakeoutPlace { venueId?: string; placeId?: string }

/** Indirection so tests can watch what is sent, same pattern as stripeHandle. */
export const takeoutSenders = { push: deliverPushNotification, email: sendTakeoutArrivalEmail };

/** The live business that runs this place, or null when nobody there has joined Bytspot. */
async function restaurantFor(place: TakeoutPlace) {
  const venue = await db.venue.findFirst({
    where: {
      discoverable: true,
      ...(place.venueId ? { id: place.venueId } : { googlePlaceId: place.placeId!.replace(/^places\//, '') }),
    },
    select: {
      id: true, name: true,
      menuLocation: {
        select: {
          state: true, timezone: true,
          seller: {
            select: {
              state: true, contactEmail: true,
              seats: { select: { role: true, state: true, userId: true, user: { select: { email: true } } } },
            },
          },
        },
      },
    },
  });
  const location = venue?.menuLocation;
  if (!venue || !location || location.state !== 'ACTIVE' || location.seller.state !== 'ACTIVE') return null;
  return {
    venueId: venue.id, name: venue.name, timezone: location.timezone,
    emails: askNoticeRecipients(location.seller.contactEmail,
      location.seller.seats.map((seat) => ({ role: seat.role, state: seat.state, email: seat.user.email }))),
    userIds: askNoticeSeatUserIds(location.seller.seats),
  };
}

/** Whether Bytspot can message this restaurant, asked before a guest is told it will. */
export async function takesArrivals(place: TakeoutPlace): Promise<{ reachable: boolean; name: string | null }> {
  const restaurant = await restaurantFor(place);
  const reachable = Boolean(restaurant && (restaurant.emails.length || restaurant.userIds.length));
  return { reachable, name: reachable ? restaurant!.name : null };
}

export function arrivalText(orderName: string, driveMinutes: number, now: Date, timezone: string | null): string {
  const clock = timezone
    ? `, around ${new Date(now.getTime() + driveMinutes * 60_000).toLocaleTimeString('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' })}`
    : '';
  return `${orderName} is on the way to pick up a takeout order. About ${driveMinutes} min away${clock}.`;
}

/**
 * Tells the restaurant a guest is on the way. `notified` is true only when a
 * push or an email was accepted, or this trip was already announced. Bytspot
 * cannot see the order, so the message never says there is one on file.
 */
export async function announceArrival(
  input: TakeoutPlace & { userId: string; orderName: string; driveMinutes: number },
  now: Date = new Date(),
): Promise<{ notified: boolean }> {
  const restaurant = await restaurantFor(input);
  if (!restaurant) return { notified: false };

  // Serializable, so two taps at once cannot both find no earlier message.
  const trip = await serializableTransactionWithRetry(async (tx) => {
    const earlier = await tx.takeoutArrival.findFirst({
      where: { userId: input.userId, venueId: restaurant.venueId, createdAt: { gt: new Date(now.getTime() - SAME_TRIP_MS) } },
      select: { id: true },
    });
    if (earlier) return null;
    return tx.takeoutArrival.create({
      data: { userId: input.userId, venueId: restaurant.venueId, driveMinutes: input.driveMinutes, createdAt: now },
      select: { id: true },
    });
  }, 'Your arrival message is already being sent.');
  if (!trip) return { notified: true };

  const text = arrivalText(input.orderName, input.driveMinutes, now, restaurant.timezone);
  const [push, emailed] = await Promise.all([
    takeoutSenders.push({
      userIds: restaurant.userIds, category: 'reservations', type: 'takeout-arrival',
      title: `Pickup on the way to ${restaurant.name}`, body: text, url: 'https://bytspot.app/discover',
    }),
    takeoutSenders.email(restaurant.emails, { restaurant: restaurant.name, orderName: input.orderName, text }),
  ]);
  const notified = push.sent > 0 || emailed;
  // Nobody heard, so the guest may try again.
  if (!notified) await db.takeoutArrival.deleteMany({ where: { id: trip.id } });
  return { notified };
}
