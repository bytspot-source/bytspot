import { Router, type Response } from 'express';
import { captureError } from '../lib/observability';
import { appStoreCta, escapeHtml, renderSharePage, renderShareShell, shareClient, type ShareClient } from '../lib/sharePage';
import { welcomePageForTap } from '../vendor/bands';
import { openWelcomePage, welcomePageUrl, type OpenedWelcomePage } from '../vendor/welcomePages';

const welcomeLandingRouter = Router();

/**
 * The page behind a host's printed welcome code. Every word on it is the
 * host's plain text, escaped, and its only links are maps, the host's phone
 * and the App Store.
 */

type Point = { lat: number; lng: number };

function mapUrl(client: ShareClient, name: string, at: Point, exact: boolean): string {
  const query = encodeURIComponent(name);
  if (client === 'ios') {
    return exact
      ? `https://maps.apple.com/?ll=${at.lat},${at.lng}&q=${query}`
      : `https://maps.apple.com/?q=${query}&sll=${at.lat},${at.lng}`;
  }
  return exact
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${at.lat},${at.lng}`)}`
    : `https://www.google.com/maps/search/${query}/@${at.lat},${at.lng},14z`;
}

const section = (heading: string, html: string) => (html ? `<section><h2>${heading}</h2>${html}</section>` : '');
const words = (value: string) => (value ? `<p class="words">${escapeHtml(value)}</p>` : '');

function placeRow(name: string, detail: string, href: string): string {
  return `<li><a href="${escapeHtml(href)}"><strong>${escapeHtml(name)}</strong>${detail ? `<span>${escapeHtml(detail)}</span>` : ''}</a></li>`;
}

function renderPage(page: OpenedWelcomePage, client: ShareClient): string {
  const favorites = page.favorites.map((item) => placeRow(item.name, item.note, mapUrl(client, item.name, page, false))).join('');
  const nearby = page.nearby
    .map((place) => placeRow(place.name, `${place.miles < 0.1 ? 'Under 0.1' : place.miles.toFixed(1)} mi away`, mapUrl(client, place.name, place, true)))
    .join('');
  return renderSharePage({
    robotsNoIndex: true,
    documentTitle: `Welcome to ${page.title}`,
    description: 'Check-in, house rules and places nearby.',
    kicker: 'Welcome to',
    heading: page.title,
    bodyHtml: `<style>
section{margin-top:22px;border-top:1px solid var(--line);padding-top:16px}
h2{font-size:1.0625rem;font-weight:700;margin-bottom:6px}
.words{white-space:pre-line;overflow-wrap:anywhere;color:var(--bone-soft)}
section ul{list-style:none}
section li a{display:flex;flex-direction:column;justify-content:center;min-height:48px;padding:8px 0;color:var(--bone);text-decoration:none;overflow-wrap:anywhere}
section li strong{color:var(--cyan)}
section li span{font-size:.875rem;color:var(--bone-muted)}
section .cta{margin-top:0}
</style>
${words(page.welcome)}
${section('Check-in', words(page.checkIn))}
${section('House rules', words(page.houseRules))}
${section('Your host recommends', favorites && `<ul>${favorites}</ul>`)}
${section('Nearby on Bytspot', nearby && `<ul>${nearby}</ul>`)}
${section('Check-out', words(page.checkOut))}
${section('Need help?', page.phoneHref ? `<a class="cta cta-primary" href="tel:${escapeHtml(page.phoneHref)}">Call your host</a>` : '')}`,
    ctas: client === 'ios' ? [appStoreCta()] : [],
    footnote: 'Written by your host.',
  });
}

function sendShell(res: Response, status: number, heading: string, body: string) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).send(renderShareShell(heading, body));
}

welcomeLandingRouter.get('/welcome/:code', async (req, res) => {
  let page: OpenedWelcomePage | undefined;
  try {
    page = await openWelcomePage(req.params.code);
  } catch (err) {
    captureError(err, { route: 'welcome-landing' });
    return sendShell(res, 500, "This page can't load right now", 'Please try again in a moment.');
  }
  if (!page) return sendShell(res, 404, "This welcome page isn't available", 'Ask your host for the details of your stay.');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // A page the host edits or turns off must not linger in a shared cache.
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'User-Agent');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    ["default-src 'none'", "style-src 'unsafe-inline'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"].join(';'),
  );
  return res.status(200).send(renderPage(page, shareClient(req.get('user-agent'))));
});

/** The app and the App Clip ask what a tapped item opens. */
welcomeLandingRouter.post('/welcome/tag', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const link: unknown = req.body?.link;
  try {
    const page = typeof link === 'string' && link.length <= 600 ? await welcomePageForTap(link) : undefined;
    if (!page) return res.status(404).json({ error: 'No welcome page' });
    return res.status(200).json({ title: page.title, url: welcomePageUrl(page.code) });
  } catch (err) {
    captureError(err, { route: 'welcome-tag' });
    return res.status(500).json({ error: 'Internal error' });
  }
});

/** A phone without the app: bytspot.app sends a tapped item's link here. */
welcomeLandingRouter.get('/welcome/tag/:serial', async (req, res) => {
  try {
    const query = req.originalUrl.split('?')[1];
    const page = await welcomePageForTap(`https://bytspot.app/${encodeURIComponent(req.params.serial)}${query ? `?${query}` : ''}`);
    if (page) {
      res.setHeader('Cache-Control', 'no-store');
      return res.redirect(302, welcomePageUrl(page.code));
    }
  } catch (err) {
    captureError(err, { route: 'welcome-tag' });
    return sendShell(res, 500, "This page can't load right now", 'Please try again in a moment.');
  }
  return sendShell(res, 404, 'Bytspot band', 'This band is checked at the door. Show it to staff when you arrive. At a place to stay, tap it again.');
});

export default welcomeLandingRouter;
