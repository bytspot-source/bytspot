import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import express from 'express';
import helmet from 'helmet';
import partyLandingRouter from './partyLanding';
import { db } from '../lib/db';
import { config } from '../config';

const party = db.party as any;

const published = {
  id: 'party-1',
  status: 'published',
  title: 'Champagne pop',
  tagline: 'One moment. Your people.',
  startsAt: new Date(Date.now() + 60 * 60 * 1000),
  endsAt: new Date(Date.now() + 5 * 60 * 60 * 1000),
  shareLinkExpiresAt: null,
  venueName: 'The Roof, Midtown',
  locationDisclosure: 'public',
  accessMode: 'paid-ticket',
  requiredMembershipTier: 'green',
  host: { name: 'Ava Reed' },
  media: [],
};

async function get(partyId: string, userAgent?: string): Promise<{ status: number; html: string; csp: string | null; cache: string | null; vary: string | null }> {
  const app = express();
  app.use(helmet());
  app.use(partyLandingRouter);
  const server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/party/${partyId}`, {
      headers: userAgent ? { 'user-agent': userAgent } : {},
    });
    return {
      status: res.status, html: await res.text(),
      csp: res.headers.get('content-security-policy'), cache: res.headers.get('cache-control'),
      vary: res.headers.get('vary'),
    };
  } finally {
    server.close();
  }
}

beforeEach(() => {
  party.findFirst = async () => published;
});

test('A shared link previews as the party, not as "Bytspot"', async () => {
  const { status, html } = await get('party-1');
  assert.equal(status, 200);
  // The crawler never runs JavaScript, so these must be in the response bytes.
  assert.match(html, /<meta property="og:title" content="Champagne pop">/);
  assert.match(html, /<meta property="og:description" content="Ava Reed[^"]*The Roof, Midtown">/);
  assert.match(html, /<title>Champagne pop · Bytspot<\/title>/);
  assert.match(html, /<meta name="robots" content="noindex">/);
});

test('The Smart App Banner opens the party, not the app root', async () => {
  const { html } = await get('party-1');
  const banner = /<meta name="apple-itunes-app" content="([^"]+)">/.exec(html)?.[1] ?? '';
  assert.match(banner, /app-argument=\S*\/party\/party-1/);
  assert.match(banner, /app-clip-bundle-id=com\.bytspot\.app\.Clip, app-clip-display=card/, 'Safari shows the App Clip card');
});

test('The primary CTA is Open in Bytspot, with an App Store fallback, and never a second-domain hand-off', async () => {
  const { html } = await get('party-1');
  const primary = /<a class="cta cta-primary" href="([^"]+)">([^<]+)<\/a>/.exec(html);
  const secondary = /<a class="cta cta-secondary" href="([^"]+)">([^<]+)<\/a>/.exec(html);
  assert.equal(primary?.[2], 'Open in Bytspot');
  assert.equal(primary?.[1], 'https://bytspot.app/party/party-1');
  assert.equal(secondary?.[2], 'Get Bytspot on the App Store');
  assert.match(secondary?.[1] ?? '', /apps\.apple\.com\/app\/id6761876421/);
  assert.doesNotMatch(html, /appclip\.apple\.com|App Clip/);
});

test('An in-app browser is told to open Safari, and the page stays script-free', async () => {
  const snap = await get('party-1', 'Mozilla/5.0 (iPhone) Snapchat/12.0.0.0');
  assert.match(snap.html, /Open in Safari/);
  // The CSP denies scripts outright, so the hint must be server-rendered.
  assert.doesNotMatch(snap.html, /<script/i);
  assert.match(snap.csp ?? '', /default-src 'none'/);

  const safari = await get('party-1', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) AppleWebKit/605.1.15 Version/18.0 Safari/604.1');
  assert.doesNotMatch(safari.html, /Open in Safari/);

  // Both variants are cacheable, so a shared cache must key on the UA.
  assert.match(snap.vary ?? '', /User-Agent/i);
});

test('A withheld venue never reaches the preview', async () => {
  // after-approval and withheld rooms must not leak the address to a crawler,
  // because a forwarded link would render it without anyone being approved.
  for (const disclosure of ['after-approval', 'withheld']) {
    party.findFirst = async () => ({ ...published, locationDisclosure: disclosure });
    const { html } = await get('party-1');
    assert.doesNotMatch(html, /The Roof, Midtown/);
  }
});

test('An expired link is indistinguishable from a party that never existed', async () => {
  const ended = { ...published, startsAt: new Date(Date.now() - 8 * 60 * 60 * 1000), endsAt: new Date(Date.now() - 60 * 60 * 1000) };
  party.findFirst = async () => ended;
  const expired = await get('party-1');

  party.findFirst = async () => null;
  const missing = await get('does-not-exist');

  assert.equal(expired.status, 404);
  assert.equal(missing.status, 404);
  assert.equal(expired.html, missing.html);
  // Headers are part of the tell: a differing cache directive would
  // distinguish an expired party from one that never existed.
  assert.equal(expired.cache, 'no-store');
  assert.equal(missing.cache, 'no-store');
  assert.doesNotMatch(expired.html, /Champagne pop/);
});

test('The cover survives the global image policy, and scripts do not', async () => {
  party.findFirst = async () => ({ ...published, media: [{ id: 'media-1', kind: 'cover' }] });
  const { html, csp } = await get('party-1');
  // The page is served on the share domain; cover art comes from the API
  // origin, so `img-src 'self'` alone would blank it in a browser.
  assert.match(html, /<img class="cover" src="[^"]*\/media\/parties\/media-1"/);
  assert.ok(csp?.includes(`img-src 'self' data: ${config.publicApiUrl}`), csp ?? 'no CSP');
  assert.ok(csp?.includes("default-src 'none'"), csp ?? 'no CSP');
  assert.ok(!/script-src[^;]*unsafe/.test(csp ?? ''), csp ?? 'no CSP');
});

test('social previews use the crop while the landing page shows the whole poster', async () => {
  party.findFirst = async () => ({ ...published, media: [{ id: 'square', kind: 'thumbnail' }, { id: 'poster', kind: 'cover' }] });
  const { html } = await get('party-1');
  assert.match(html, /og:image[^>]*\/media\/parties\/square/);
  assert.match(html, /<img class="cover" src="[^"]*\/media\/parties\/poster"/);
});

test('A party title cannot inject markup into the page', async () => {
  party.findFirst = async () => ({ ...published, title: '</title><script>alert(1)</script>' });
  const { html } = await get('party-1');
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;/);
});

test('A shared cache cannot answer 200 after the link has expired', async () => {
  // Cached one minute before expiry: a 300s TTL would keep serving the party
  // for four minutes after an unauthenticated caller must see a 404. Each
  // expiry source must cap the TTL, not just endsAt.
  const cases = [
    { label: 'endsAt', patch: { endsAt: new Date(Date.now() + 60 * 1000) } },
    { label: 'explicit shareLinkExpiresAt', patch: { endsAt: null, shareLinkExpiresAt: new Date(Date.now() + 45 * 1000) } },
    { label: 'startsAt + 6h fallback', patch: { startsAt: new Date(Date.now() - 6 * 60 * 60 * 1000 + 30 * 1000), endsAt: null } },
  ];
  for (const { label, patch } of cases) {
    party.findFirst = async () => ({ ...published, ...patch });
    const { status, cache } = await get('party-1');
    assert.equal(status, 200, label);
    const maxAge = Number(/max-age=(\d+)/.exec(cache ?? '')?.[1] ?? -1);
    assert.ok(maxAge > 0 && maxAge <= 60, `${label}: expected TTL capped by expiry, got ${cache}`);
  }

  // A link with an unbounded future still never exceeds the ceiling. A page
  // naming the venue takes the shorter one, because there is no purge path and
  // a tightened disclosure must stop being served in a minute, not five.
  const distant = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  party.findFirst = async () => ({ ...published, endsAt: distant, locationDisclosure: 'public' });
  assert.equal((await get('party-1')).cache, 'public, max-age=60');

  party.findFirst = async () => ({ ...published, endsAt: distant, locationDisclosure: 'withheld' });
  assert.equal((await get('party-1')).cache, 'public, max-age=300');
});

test('A database outage says Bytspot is down, not that the party is gone', async () => {
  party.findFirst = async () => { throw new Error('connection terminated'); };
  const { status, html, cache } = await get('party-1');
  assert.equal(status, 500);
  assert.doesNotMatch(html, /isn't available/);
  assert.equal(cache, 'no-store');
});

test('A withheld location does not promise a reveal that never comes', async () => {
  party.findFirst = async () => ({ ...published, locationDisclosure: 'withheld' });
  const withheld = await get('party-1');
  assert.doesNotMatch(withheld.html, /revealed to approved guests/);
  assert.match(withheld.html, /not public/);

  party.findFirst = async () => ({ ...published, locationDisclosure: 'after-approval' });
  assert.match((await get('party-1')).html, /revealed to approved guests/);
});

test('An oversized party id never reaches the database', async () => {
  let queried = false;
  party.findFirst = async () => { queried = true; return published; };
  const { status } = await get('x'.repeat(400));
  assert.equal(status, 404);
  assert.equal(queried, false);
});

test('Every access mode renders a human label', async () => {
  for (const [mode, label] of [['free-rsvp', 'Free RSVP'], ['paid-ticket', 'Paid Ticket'], ['private-approval', 'Private Approval']]) {
    party.findFirst = async () => ({ ...published, accessMode: mode });
    const { html } = await get('party-1');
    assert.match(html, new RegExp(`<span class="chip">${label}</span>`), `${mode} must not render raw`);
  }
});

test('A host who writes their own subtitle gets their words, not the default', async () => {
  party.findFirst = async () => ({ ...published, tagline: 'Bring nothing but yourself.' });
  const page = await get('party-1');
  assert.match(page.html, /Bring nothing but yourself\./);
  assert.doesNotMatch(page.html, /One moment\. Your people\./);
});

test('A host who clears the subtitle publishes no subtitle', async () => {
  // Falling back to the default here reinstated wording the host had just
  // deleted, which is why the subtitle read as unchangeable.
  party.findFirst = async () => ({ ...published, tagline: '' });
  const page = await get('party-1');
  assert.doesNotMatch(page.html, /One moment\. Your people\./);
  // The empty paragraph goes with it rather than leaving a gap under the title.
  assert.doesNotMatch(page.html, /<p class="tagline"><\/p>/);
});

test('An Android or desktop visitor is told Bytspot is on iPhone, and still sees the public party details', async () => {
  const android = await get('party-1', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/120.0.0.0 Mobile Safari/537.36');
  assert.equal(android.status, 200);
  assert.match(android.html, /Champagne pop/);
  assert.match(android.html, /The Roof, Midtown/);
  assert.match(android.html, /Bytspot is on iPhone for now/);
  assert.doesNotMatch(android.html, /coming soon|coming to Android/i);

  const desktop = await get('party-1', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0.0.0 Safari/537.36');
  assert.match(desktop.html, /Bytspot is on iPhone for now/);

  const iphone = await get('party-1', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1');
  assert.doesNotMatch(iphone.html, /Bytspot is on iPhone for now/);
});

test('A host name is escaped into the preview and the page', async () => {
  party.findFirst = async () => ({ ...published, host: { name: '<script>alert(1)</script>' } });
  const { html } = await get('party-1');
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /Hosted by &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /og:description" content="&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('The public page does not grow new fields: no capacity, coordinates, or age rule', async () => {
  party.findFirst = async () => ({
    ...published,
    capacity: 40,
    latitude: 33.7726,
    longitude: -84.3655,
    templateConfig: { ageRule: '21-plus' },
    ageNotice: '21+ / ID required',
  });
  const { html } = await get('party-1');
  assert.doesNotMatch(html, /\bcapacity\b|sold out|spots left/i);
  assert.doesNotMatch(html, /33\.7726|-84\.3655|latitude|longitude/);
  // Age notes exist on the authenticated pass, not on this unauthenticated page.
  assert.doesNotMatch(html, /21\+|ID required|ageNotice|age rule/i);
  assert.doesNotMatch(html, /App Clip|appclip\.apple\.com/);
});
