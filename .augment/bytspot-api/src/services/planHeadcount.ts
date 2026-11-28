/**
 * How many people a Plan contributes to a venue.
 *
 * A named party size is the group's own number, and it already includes the
 * host. Otherwise the count is who has accepted, plus the host when that seat
 * is missing or still going. Invitees who have not accepted, and a host who
 * declined, are not added.
 *
 * Null means the number is not known. Callers store that null. They do not
 * invent 1 here: the arrival reading is what counts an unknown Plan as one
 * person and flags it. Nothing in this module backfills old rows.
 */

const NAMED_SIZE_MAX = 200;

function namedSize(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > NAMED_SIZE_MAX) return null;
  return value;
}

export function derivePlanHeadcount(input: {
  partySize?: number | null;
  hostUserId?: string | null;
  /** Null when the seats were not loaded. An empty list is a loaded list. */
  participants?: readonly { userId: string; status: string }[] | null;
}): number | null {
  const named = namedSize(input.partySize);
  if (named !== null) return named;
  if (!input.participants && !input.hostUserId) return null;
  const seats = input.participants ?? [];
  const going = new Set(seats.filter((seat) => seat.status === 'accepted').map((seat) => seat.userId));
  const host = input.hostUserId;
  if (host) {
    const hostSeat = seats.find((seat) => seat.userId === host);
    if (!hostSeat || hostSeat.status === 'accepted') going.add(host);
  }
  return going.size > 0 ? going.size : null;
}

/** A stored headcount. Anything that is not a positive whole number is unknown. */
export function contributionForStoredHeadcount(headcount: number | null | undefined): { people: number; assumed: boolean } {
  if (typeof headcount === 'number' && Number.isInteger(headcount) && headcount >= 1) {
    return { people: headcount, assumed: false };
  }
  return { people: 1, assumed: true };
}
