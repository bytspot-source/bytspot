/** Cleans up what a ticket site lists, for every list of events guests see. */

/** Rows that are not something to go to. */
export const NOT_AN_EVENT = /\b(?:season (?:pass|ticket)s?|parking|knightly pass|suite rental|gift cards?|add-?on|upgrade|membership|deposit|voucher|shuttle|vip package|tours?:)/i;

export type EventCategory = 'concert' | 'comedy' | 'art' | 'sports' | 'food' | 'event';

/** The kind of event its segment and genre words name. One they don't name is a plain event, never a concert. */
export function eventCategory(words: string): EventCategory {
  if (/\bcomedy\b/i.test(words)) return 'comedy';
  if (/\bsports?\b/i.test(words)) return 'sports';
  if (/\b(?:music|rock|pop|jazz|hip-hop|r&b)\b/i.test(words)) return 'concert';
  if (/\b(?:arts?|theat(?:re|er)|dance|ballet|opera|musical)\b/i.test(words)) return 'art';
  return /\bfood\b/i.test(words) ? 'food' : 'event';
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** A name without its punctuation: "Fox Theatre - Atlanta" and "Fox Theatre Atlanta" are one venue. */
export const plainName = (text: string): string => wordsOf(text).join(' ');

/**
 * Drops the second listing of one show: the same start at the same venue, with
 * one title inside the other ("John Oliver" and "John Oliver Live"). Different
 * acts in one building at one time are kept.
 */
export function withoutRepeats<T>(events: T[], read: (event: T) => { title: string; venue: string | null; start: string }): T[] {
  const kept = new Map<string, string[][]>();
  return events.filter((event) => {
    const { title, venue, start } = read(event);
    const at = plainName(venue ?? '');
    const said = wordsOf(title);
    if (!at || !said.length) return true;
    const key = `${start}|${at}`;
    const others = kept.get(key) ?? [];
    if (others.some((other) => said.every((word) => other.includes(word)) || other.every((word) => said.includes(word)))) return false;
    kept.set(key, [...others, said]);
    return true;
  });
}
