import { z } from 'zod';

const cents = z.number().int().min(0).max(10_000_000);
export const budgetSchema = z.object({
  amountCents: cents, basis: z.enum(['total', 'each', 'ask']), partySize: z.number().int().min(1).max(20).optional(),
  requests: z.array(z.string().trim().min(1).max(2000)).max(9),
  days: z.number().int().min(1).max(365).optional(),
  transport: z.boolean(), stay: z.boolean(), flights: z.boolean(),
  scope: z.enum(['dining', 'nightlife', 'events', 'coffee']).optional(),
}).strict();
export type ChatBudget = z.infer<typeof budgetSchema>;
export const costSchema = z.object({
  source: z.enum(['listing', 'ticket', 'google', 'free']), label: z.string().min(1).max(240),
  unitCents: cents, extrasCents: cents,
}).strict();
export type StopCost = z.infer<typeof costSchema>;

export function groupCost(cost: StopCost, size = 1) {
  return (cost.unitCents + cost.extrasCents) * (cost.source === 'listing' ? 1 : size);
}

const numbers = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(' ');
const count = `(?:\\d+|${numbers.join('|')})`;
const groupLead = "(?:party of|group of|for|there are|we are|we're)";
const group = new RegExp(`\\b${groupLead}\\s+(${count})\\b(?!\\s*(?:am|pm|:|days?|nights?|hours?|minutes?|miles?|dollars?|bucks?|o'clock))|\\b(${count})\\s+(?:of us|people|guests|friends|adults)\\b`, 'i');
const duration = new RegExp(`\\b(${count})[- ]days?\\b`, 'i');
const bareCount = new RegExp(`^${count}$`, 'i');
const numberOf = (word: string) => /^\d+$/.test(word) ? Number(word) : numbers.indexOf(word.toLowerCase());
const money = /\$\s*([\d,]+(?:\.\d+)?)(?!\w)|\b(?:budget(?: is| of|:)?|spend up to)\s+(\d+(?:\.\d+)?)\b/i;
const each = /\b(?:each|per (?:person|head|guest)|a (?:head|person)|pp)\b|\/\s*person\b/i;
const total = /\b(?:total|altogether|combined|all in|for everyone|for (?:all|both) of us|for the group|group budget|everyone)\b/i;
const free = /\bfree (?:things|activities|events|attractions|places|admission|options|stuff|parks|museums)\b|^free only$/i;
const travel = /\b(?:trip|getaway|vacation|weekend getaway)\b/i;
const activity = /\b(?:dinner|lunch|brunch|breakfast|dining|restaurants?|food|coffee|drinks?|cocktails?|bars?|events?|concerts?|shows?|hotels?|museums?|parks?|activities|entertainment)\b/i;
const scoped = { dining: /\b(?:dinner|lunch|food|dining)\b/i, nightlife: /\b(?:drinks?|bars?)\b/i, coffee: /\bcoffee\b/i, events: /\b(?:events?|concerts?|tickets?)\b/i };

/** A new search, which drops the earlier budget. */
const fresh = /^(?:(?:just|only|please|now|ok(?:ay)?|can you|could you)[,\s]+)*(?:find|search for|show me|plan a new|new plan)\b/i;
const paid = /\b(?:dinner|lunch|brunch|breakfast|dining|restaurants?|food|coffee|drinks?|cocktails?|bars?|hotels?)\b/i;
const change = /\b(?:another|add|extra|subtract|(?:increase|reduce|decrease)(?: (?:my|the) budget)? by)\s+\$|\$\s*[\d,.]+\s+(?:more|less|extra)\b/i;

/** "$2k" and "2k dollars" as whole dollars. A bare "5k" may be a race, so it is left alone. */
function expandThousands(text: string): string {
  const whole = (value: string) => String(Math.round(Number(value) * 100_000) / 100);
  return text
    .replace(/(\$\s*|\busd\s+|\b(?:budget(?: is| of|:)?|spend up to)\s+)(\d+(?:\.\d+)?)\s?k\b/gi, (_, lead: string, value: string) => lead + whole(value))
    .replace(/\b(\d+(?:\.\d+)?)\s?k(?=\s*(?:dollars?|bucks?|usd)\b)/gi, (_, value: string) => whole(value));
}

const usdBetween = new RegExp(`(\\b${groupLead}\\s+)?(?<![$\\d.,]|\\d:)(\\d+(?:,\\d{3})*(?:\\.\\d+)?)(\\s*,)?\\s*usd\\s+(\\d+(?:,\\d{3})*(?:\\.\\d+)?)(?!\\d)`
  + "(\\s*(?:people|guests|friends|adults|of us|days?|nights?|weeks?|hours?|hrs?|minutes?|mins?|miles?|mi|km|blocks?|stops?|am|pm|o'clock)\\b|:\\d)?", 'gi');

/** Every spelling of dollars as "$200", so the rules below read one form.
 * "4, USD 200" and "200 USD 4 people" both put USD between two numbers; only one is money.
 * A unit, comma, clock time or group word (at most 20 people) decides; otherwise the larger number is the money. */
function markDollars(text: string): string {
  const size = (value: string) => Number(value.replaceAll(',', ''));
  return text.replace(/(\$\s*\d[\d,]*(?:\.\d+)?)\s*usd\b/gi, '$1').replace(usdBetween, (_, lead = '', first: string, comma: string | undefined, second: string, unit = '') =>
    !unit && (comma || lead && size(first) <= 20 || size(second) > size(first)) ? `${lead}${first}, $${second}` : `${lead}$${first} ${second}${unit}`)
    .replace(/\busd\s+(?=\d)/gi, '$')
    .replace(/(?:\$\s*)?\b(\d[\d,]*(?:\.\d+)?)\s*(?:dollars?|bucks?|usd)\b/gi, (_, value: string) => `$${value}`);
}

/** A stated amount always wins. "Free" is a $0 limit only when nothing paid is asked for and no budget is replaced by accident. */
function readAmount(text: string, current = 0): number | undefined {
  if (/\$\s*-|\$\s*\d+(?:\.\d+)?m\b/i.test(text)) return NaN;
  const match = money.exec(text);
  if (!match) {
    if (!free.test(text) || paid.test(text)) return undefined;
    return current > 0 && !fresh.test(text) && /\b(?:and|also|plus|with|add|include|including|some)\b.*\bfree\b/i.test(text) ? undefined : 0;
  }
  const value = (match[1] ?? match[2]).replace(/,$/, '');
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value) || /-\s*$/.test(text.slice(0, match.index))) return NaN;
  return Math.round(Number(value.replaceAll(',', '')) * 100);
}

export function budgetLimit(b: ChatBudget, size = b.partySize ?? 1) {
  return b.amountCents * (b.basis === 'each' ? size : 1);
}

export function spendable(b: ChatBudget) {
  const size = b.partySize ?? 1;
  const limit = budgetLimit(b);
  return limit - (b.transport ? Math.floor(limit / 10) : 0) - (b.stay ? Math.floor(limit * 3 / 10) : 0)
    - (b.flights ? Math.floor(limit * 3 / (10 * size)) * size : 0);
}

export function budgetQuestion(b: ChatBudget): { reply: string; chips: string[] } | undefined {
  if (!b.partySize) return { reply: 'How many people is this budget for?', chips: ['Just me', '2 people', '4 people'] };
  if (b.basis === 'ask') return { reply: `Is $${(b.amountCents / 100).toFixed(2)} for everyone or per person?`, chips: ['Total', 'Per person'] };
  if (!b.requests.length || !activity.test(b.requests.join(' ')) && /\b(?:evening|night|plan|surprise)\b/i.test(b.requests.join(' '))) {
    return { reply: 'What would you like to include?', chips: ['Dinner and drinks', 'Dinner and a show', 'Coffee'] };
  }
}

/** Read user turns only. An echoed context replaces history, never the new turn. */
export function readBudget(turns: string[], previous?: ChatBudget): { budget?: ChatBudget; problem?: string } {
  let budget = previous ? { ...previous, requests: [...previous.requests] } : undefined;
  const requests: string[] = [];
  let size: number | undefined;
  for (const raw of previous ? turns.slice(-1) : turns) {
    const text = markDollars(expandThousands(raw.trim().replace(/[!?]+$/, '')));
    if (/^(?:clear|remove|forget)(?: my| the)? budget[.!]?$/i.test(text)) { budget = undefined; requests.length = 0; size = undefined; continue; }
    const amount = readAmount(text, budget?.amountCents);
    const match = group.exec(text);
    const people = match?.[1] ?? match?.[2] ?? (budget && bareCount.test(text) ? text : undefined);
    const guests = /\bboth of us\b/i.test(text) ? 2 : /\b(?:just me|myself|solo|only me)\b/i.test(text) ? 1 : people ? numberOf(people) : undefined;
    if (budget && fresh.test(text) && budget.requests.some(r => activity.test(r)) && !/cheaper|alternative/i.test(text)) {
      budget = undefined; requests.length = 0; size = undefined;
    }
    if (!budget && amount === undefined) {
      if (activity.test(text) || travel.test(text)) { requests.length = 0; size = undefined; }
      requests.push(text); size = guests ?? size; continue;
    }
    const delta = change.test(text);
    if (!budget) budget = { amountCents: 0, basis: 'ask', requests: requests.slice(-8), partySize: size, transport: false, stay: false, flights: false };
    if (guests !== undefined) budget.partySize = guests;
    if (amount !== undefined) {
      if (money.test(text.replace(money, '#'))) return { problem: 'Please give one budget at a time, total or per person.' };
      if (delta) {
        const sign = /\b(?:less|reduce|decrease|subtract)\b/i.test(text) ? -1 : 1;
        if (budget.basis === 'each' && !each.test(text) && budget.partySize) {
          budget.amountCents = budgetLimit(budget); budget.basis = 'total';
        }
        budget.amountCents += sign * amount * (each.test(text) && budget.basis === 'total' ? budget.partySize ?? 1 : 1);
      } else {
        budget.amountCents = amount;
        if (amount === 0) budget.basis = 'total';
        const specific = text.match(/(?:\$[\d,.]+\s+for |\b(?:only|just) for )([^,.]+)/i)?.[1];
        if (specific && !/\band\b/i.test(specific)) budget.scope = (Object.keys(scoped) as (keyof typeof scoped)[]).find(key => scoped[key].test(specific));
        else if (/\b(?:whole|entire|total)\b/i.test(text)) delete budget.scope;
      }
    }
    if (each.test(text) && !delta) budget.basis = 'each';
    else if (total.test(text) || budget.partySize === 1) budget.basis = 'total';
    const days = duration.exec(text)?.[1];
    if (days) budget.days = numberOf(days);
    else if (/weekend (?:getaway|trip|in|to)/i.test(text)) budget.days = 2;
    const trip = (travel.test(text) || /\bweekend (?:in|to)\b/i.test(text)) && budget.days !== 1;
    if (trip) { budget.transport = true; budget.stay = true; budget.flights = true; }
    for (const [key, pattern] of [['transport', /\b(?:transportation|transport|rides?|taxi|uber|lyft)\b/i], ['stay', /\b(?:hotel|accommodation|lodging)\b/i], ['flights', /\bflights?\b/i]] as const) {
      const mention = pattern.exec(text);
      if (mention) budget[key] = !/(?:excluding|exclude|without|no|already booked|already paid for)(?: my| our| the)?\s*$/i.test(text.slice(0, mention.index)) && !/already (?:paid|booked)/i.test(text);
    }
    let request = text.replace(money, ' ').replace(group, ' ').replace(duration, ' ')
      .replace(/\b(?:on a budget of|how about|what about|make that|we're|there are)\b/gi, ' ')
      .replace(/\b(?:both of us|all of us|both|per guest|per head|a person|a head)\b|\/\s*person\b/gi, ' ')
      .replace(/\b(?:people|guests|adults|of us|friends|solo|myself)\b/gi, ' ')
      .replace(/\b(?:i have|we have|i can spend|my budget|our budget|group budget|budget|just me|both of us|per person|per head|each|everyone|altogether|total|another|more|extra|increase by|decrease by|reduce by|less than|less|under|up to|dollars?|in total|a head|a person|pp)\b/gi, ' ')
      .replace(/\b(?:(?:including|include|excluding|exclude|without|no|already booked)(?: my| the)? )?(?:transportation|transport|flights?|rides?|taxi|uber|lyft)\b/gi, ' ')
      .replace(/\b(?:weekend|trip|getaway|vacation)\s+to\b/i, 'in').replace(/\bfree (?:things to do|activities|stuff|options|only)\b/i, 'attractions')
      .replace(/\bfree (?=events?|attractions?|parks?|museums?)/i, '')
      .replace(/^[\s,.!]+|[\s,.!]+$/g, '').replace(/\s+/g, ' ');
    if (people === text || /^(?:i |we )?(?:already )?(?:booked|paid for) (?:my |our |the )?(?:flights?|hotel|accommodation|lodging)[.!]?$/i.test(text)) request = '';
    if (trip && !activity.test(request)) request = `Plan dinner and events ${request}`;
    const scope = budget.scope;
    if (scope && budget.requests.some(r => scoped[scope].test(r)) && amount !== undefined && !/\band\b/i.test(text)) request = '';
    if (/^(?:please )?(?:make it |find )?(?:cheaper|less expensive|alternatives)[.!]?$/i.test(text)) request = 'Cheaper';
    if (!request.replace(/\b(?:on|of|a|an|my|is|for|the|group|with|please|make|it|to|set|add|subtract|we|are|i|can|spend|just|already|booked|and|only|in|change|increase|reduce|budget|by|\d+)\b/gi, '').trim()) request = '';
    if (request && /^(?:(?:in|near|around)\s+|(?:tomorrow |tonight )?(?:at )?\d{1,2}(?::\d\d)?\s*(?:am|pm)\b)/i.test(request) && budget.requests.length && !activity.test(request)) {
      budget.requests[0] = `${budget.requests[0]} ${request}`.slice(0, 2000);
      request = '';
    }
    if (request && request !== 'Cheaper' && activity.test(request) && budget.requests.length && !activity.test(budget.requests.join(' '))) {
      request = `Plan ${request} ${budget.requests.join(' ')}`.slice(0, 2000); budget.requests = [];
    }
    if (request) budget.requests.push(request.slice(0, 2000));
    if (budget.requests.length > 9) budget.requests.splice(1, 1);
  }
  if (budget && (!budgetSchema.safeParse(budget).success || budgetLimit(budget) > 10_000_000)) {
    return { problem: 'Use a group of 1–20, a total of $0–$100,000 with up to two decimal places, and up to 365 days.' };
  }
  return { budget };
}
