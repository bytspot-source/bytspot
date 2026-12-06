import type { PlanFlight } from '@prisma/client';
import { db } from '../lib/db';
import { captureError } from '../lib/observability';
import { refreshFlight } from './flightAware';
import {
  arrivalAt, clockAt, departureAt, departureDelayMins, landingConflict, leaveBy, nextCheckAt, spokenIdent, type Point,
} from './planFlights';
import { planUrl, sendOnce } from './scheduledPushes';

/**
 * Runs with the five-minute reminders job. First it refreshes the flights
 * that are due a FlightAware check, telling the owner (and the Plan, when the
 * owner shares the flight) about a real delay, a gate, a cancellation or a
 * landing that now misses the Plan. Then it sends the timed reminders:
 * check in a day ahead, leave in 30 minutes, and leave now.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** A change of delay smaller than this is noise, not news. */
export const DELAY_NEWS_MINS = 15;
/** FlightAware checks one run may spend. */
const REFRESH_BUDGET = 40;
const PRESENT = { status: { notIn: ['declined', 'removed'] } };

type FlightWithPlan = PlanFlight & {
  plan: { id: string; title: string; startsAt: Date | null; endsAt: Date | null; latitude: number | null; longitude: number | null; deletedAt: Date | null; participants: { userId: string }[] };
};

function point(lat: number | null, lng: number | null): Point | null {
  return lat !== null && lng !== null ? { lat, lng } : null;
}

function audience(flight: FlightWithPlan): string[] {
  return flight.sharedWithPlan ? [...new Set([flight.userId, ...flight.plan.participants.map((p) => p.userId)])] : [flight.userId];
}

/** What changed that a traveller would want to hear. Pure, so the rules are testable. */
export function flightNews(before: PlanFlight, after: PlanFlight, plan: { startsAt: Date | null; latitude: number | null; longitude: number | null }) {
  const news: { kind: 'cancelled' | 'delay' | 'gate' | 'late-for-plan'; title: string; body: string; key: string }[] = [];
  const name = spokenIdent(after.ident);
  if (after.cancelled && !before.cancelled) {
    news.push({ kind: 'cancelled', key: 'cancelled', title: `${name} is cancelled`, body: `Your ${after.originIata} to ${after.destinationIata} flight was cancelled. Check your airline for a new one.` });
    return news;
  }
  const delay = departureDelayMins(after);
  const told = after.notifiedDelayMins ?? 0;
  if (!after.actualOut && Math.abs(delay - told) >= DELAY_NEWS_MINS) {
    const out = clockAt(departureAt(after), after.originTimeZone);
    news.push(delay > 0
      ? { kind: 'delay', key: `delay:${delay}`, title: `${name} delayed ${delay} min`, body: `Now leaves ${after.originIata} at ${out}.` }
      : { kind: 'delay', key: `delay:${delay}`, title: `${name} back on time`, body: `Leaves ${after.originIata} at ${out}.` });
  }
  if (after.gateOrigin && after.gateOrigin !== after.notifiedGate && !after.actualOut) {
    news.push({ kind: 'gate', key: `gate:${after.gateOrigin}`, title: `Gate ${after.gateOrigin} for ${name}`, body: `${after.terminalOrigin ? `Terminal ${after.terminalOrigin}, ` : ''}leaves ${clockAt(departureAt(after), after.originTimeZone)}.` });
  }
  const planPoint = point(plan.latitude, plan.longitude);
  const destination = point(after.destinationLat, after.destinationLng);
  const was = landingConflict(before, plan, planPoint, destination);
  const now = landingConflict(after, plan, planPoint, destination);
  if (now && (!was || Math.abs(now.reachAt.getTime() - was.reachAt.getTime()) >= DELAY_NEWS_MINS * MINUTE_MS) && plan.startsAt) {
    const zone = after.destinationTimeZone;
    news.push({
      kind: 'late-for-plan',
      key: `late:${Math.round(now.reachAt.getTime() / (15 * MINUTE_MS))}`,
      title: `${name} now lands ${clockAt(arrivalAt(after), zone)}`,
      body: `That's about ${clockAt(now.reachAt, zone)} at the Plan, after it starts at ${clockAt(plan.startsAt, zone)}. You may want to move the table.`,
    });
  }
  return news;
}

async function refreshDue(now: Date): Promise<number> {
  const due = await db.planFlight.findMany({
    where: { nextCheckAt: { lte: now }, cancelled: false, actualIn: null },
    include: { plan: { select: { id: true, title: true, startsAt: true, endsAt: true, latitude: true, longitude: true, deletedAt: true, participants: { where: PRESENT, select: { userId: true } } } } },
    orderBy: { nextCheckAt: 'asc' },
    take: REFRESH_BUDGET,
  }) as FlightWithPlan[];
  let sent = 0;
  for (const before of due) {
    if (before.plan.deletedAt) { await db.planFlight.update({ where: { id: before.id }, data: { nextCheckAt: null } }); continue; }
    let live;
    try {
      live = await refreshFlight(before, now);
    } catch (err) {
      captureError(err, { job: 'flight-refresh', provider: 'flightaware' });
      await db.planFlight.update({ where: { id: before.id }, data: { nextCheckAt: new Date(now.getTime() + 15 * MINUTE_MS) } });
      continue;
    }
    if (!live) {
      await db.planFlight.update({ where: { id: before.id }, data: { checkedAt: now, nextCheckAt: nextCheckAt(before, now) } });
      continue;
    }
    const fields = {
      faFlightId: live.faFlightId ?? before.faFlightId, estimatedOut: live.estimatedOut, estimatedIn: live.estimatedIn,
      actualOut: live.actualOut, actualIn: live.actualIn, gateOrigin: live.gateOrigin, terminalOrigin: live.terminalOrigin,
      status: live.status, cancelled: live.cancelled, scheduledIn: live.scheduledIn,
    };
    const after: PlanFlight = { ...before, ...fields };
    const news = flightNews(before, after, before.plan);
    for (const item of news) {
      sent += await sendOnce({
        userIds: item.kind === 'gate' ? [before.userId] : audience(before),
        categories: ['reminders'],
        dedupeKey: `flight.${before.id}:${item.key}`,
        title: item.title,
        body: item.body,
        url: planUrl(before.planId),
        type: 'flight.update',
      });
    }
    await db.planFlight.update({
      where: { id: before.id },
      data: {
        ...fields,
        checkedAt: now,
        nextCheckAt: nextCheckAt(after, now),
        ...(news.some((n) => n.kind === 'delay') ? { notifiedDelayMins: departureDelayMins(after) } : {}),
        ...(news.some((n) => n.kind === 'gate') ? { notifiedGate: after.gateOrigin } : {}),
      },
    });
  }
  return sent;
}

/** The three timed reminders, each a window a little wider than the five-minute run. */
export function dueFlightReminder(flight: PlanFlight, plan: { latitude: number | null; longitude: number | null }, now: Date) {
  if (flight.cancelled || flight.actualOut) return null;
  const out = departureAt(flight);
  const leave = leaveBy(flight, point(plan.latitude, plan.longitude), point(flight.originLat, flight.originLng));
  const within = (at: Date, toleranceMins: number) => now.getTime() <= at.getTime() && now.getTime() > at.getTime() - toleranceMins * MINUTE_MS;
  const name = spokenIdent(flight.ident);
  const zone = flight.originTimeZone;
  if (within(leave, 10)) {
    return { key: 'leave-now', stage: '30m' as const, title: `Time to leave for ${flight.originIata}`, body: `${name} leaves at ${clockAt(out, zone)}. Tap for directions.` };
  }
  if (within(new Date(leave.getTime() - 30 * MINUTE_MS), 10)) {
    return { key: 'leave-30', stage: '30m' as const, title: `Leave in 30 min for ${flight.originIata}`, body: `Head out by ${clockAt(leave, zone)}. ${name} leaves at ${clockAt(out, zone)}.` };
  }
  if (within(new Date(out.getTime() - 24 * HOUR_MS), 30)) {
    return { key: 'check-in', stage: '24h' as const, title: `Check in for ${name}`, body: `Leaves ${flight.originIata} tomorrow at ${clockAt(out, zone)}. Check-in usually opens now.` };
  }
  return null;
}

async function sendTimedReminders(now: Date): Promise<number> {
  const flights = await db.planFlight.findMany({
    where: { cancelled: false, actualOut: null, scheduledOut: { gt: new Date(now.getTime() - 6 * HOUR_MS), lte: new Date(now.getTime() + 25 * HOUR_MS) }, plan: { deletedAt: null } },
    include: { plan: { select: { latitude: true, longitude: true } } },
    take: 500,
  });
  let sent = 0;
  for (const flight of flights) {
    const due = dueFlightReminder(flight, flight.plan, now);
    if (!due) continue;
    sent += await sendOnce({
      userIds: [flight.userId],
      categories: ['reminders'],
      dedupeKey: `flight.${flight.id}:${due.key}`,
      title: due.title,
      body: due.body,
      url: planUrl(flight.planId),
      type: 'reminder.flight',
      stage: due.stage,
    });
  }
  return sent;
}

export async function sendFlightReminders(now: Date = new Date()): Promise<number> {
  const updates = await refreshDue(now);
  return updates + await sendTimedReminders(now);
}
