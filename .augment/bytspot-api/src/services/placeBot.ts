import { categoryForPlaceType, type ListedCategory } from '../trpc/adminPlacesRouter';

/** One row of a list handed to the bot. */
export interface PlaceBotEntry {
  name: string;
  address: string;
  /** A booking provider id, when the place has an off-site booking page. */
  provider?: string | null;
  url?: string | null;
}

/** What Google returned for one search, already trimmed to what the decision needs. */
export interface PlaceBotCandidate {
  placeId: string;
  name: string;
  address: string;
  primaryType: string | null;
  /** Already a listed Bytspot place. */
  listed: boolean;
}

export type PlaceBotOutcome =
  | { status: 'save'; placeId: string; category: ListedCategory; matchedName: string }
  | { status: 'skip'; reason: 'no-match' | 'ambiguous' | 'already-listed' };

const STOP_WORDS = new Set(['the', 'a', 'an', 'and', 'of', 'at', 'by', 'bar', 'grill', 'restaurant', 'cafe', 'kitchen']);

/** Words that identify a place, lower-cased, with filler dropped. */
function significantWords(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((word) => word.length > 1 && !STOP_WORDS.has(word));
}

/**
 * True when the candidate is the same place: every significant word of the
 * name appears in the candidate's name, and the street number matches when
 * both addresses have one. A name with no significant words never matches,
 * so a blank or generic name is skipped rather than guessed.
 */
export function placeBotSamePlace(entry: PlaceBotEntry, candidate: PlaceBotCandidate): boolean {
  const wanted = significantWords(entry.name);
  if (wanted.length === 0) return false;
  const found = new Set(significantWords(candidate.name));
  if (!wanted.every((word) => found.has(word))) return false;
  const wantedNumber = entry.address.match(/\d+/)?.[0];
  const foundNumber = candidate.address.match(/\d+/)?.[0];
  if (wantedNumber && foundNumber && wantedNumber !== foundNumber) return false;
  return true;
}

/**
 * What to do with one row given Google's matches. Saves only when exactly one
 * candidate is the same place and it is not already listed. Two matches, none,
 * or an already-listed place are skipped for a person to check.
 */
export function placeBotDecide(entry: PlaceBotEntry, candidates: PlaceBotCandidate[]): PlaceBotOutcome {
  const matches = candidates.filter((candidate) => placeBotSamePlace(entry, candidate));
  if (matches.length === 0) return { status: 'skip', reason: 'no-match' };
  if (matches.length > 1) return { status: 'skip', reason: 'ambiguous' };
  const match = matches[0];
  if (match.listed) return { status: 'skip', reason: 'already-listed' };
  return { status: 'save', placeId: match.placeId, category: categoryForPlaceType(match.primaryType), matchedName: match.name };
}
