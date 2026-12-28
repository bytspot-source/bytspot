import assert from 'node:assert/strict';
import test from 'node:test';

import { appRouter } from './router';
import { createCallerFactory, RATE_LIMIT_LABEL, resetLocalRateLimitForTests } from './trpc';
import type { Context } from './context';

/**
 * Router-wide audits. Every other test in this suite proves a property of one
 * endpoint and leaves the reader to infer it holds for the rest; these two
 * enumerate the surface instead, so a new mutation has to opt out by name
 * rather than by being forgotten.
 */

const anonymous: Context = { user: null, clientRateLimitKey: 'router-surface-audit' };

type ProcedureInternals = { _def: { type: string; middlewares: unknown[] } };
const procedures = appRouter._def.procedures as unknown as Record<string, ProcedureInternals>;

test('Party commerce, performers and authoring are mounted without replacing legacy session reads', () => {
  for (const path of [
    'events.sessions.list', 'events.sessionAuthoring.access', 'events.sessionAuthoring.list',
    'events.sessionAuthoring.upsert', 'events.sessionAuthoring.withdraw', 'events.commerce.mine', 'events.commerce.cancelPurchase',
    'events.requests.eligibility', 'events.requests.send', 'events.requests.mine', 'events.requests.inbox',
    'events.requests.decide', 'events.requests.screen',
  ]) assert.ok(procedures[path], `Missing procedure: ${path}`);
  assert.ok(Object.keys(procedures).some((path) => path.startsWith('events.lineup.')));
});

const mutations = Object.entries(procedures)
  .filter(([, procedure]) => procedure._def.type === 'mutation')
  .map(([path]) => path);

/** Mutations that are unauthenticated by design. Anything else must reject. */
const PUBLIC_MUTATIONS = new Set([
  'auth.signup', 'auth.login', 'auth.appleSignIn', 'auth.googleSignIn',
  // The App Attest challenge is fetched before an account exists.
  'auth.attestChallenge',
  // "Forgot password": the member cannot sign in, which is why they are here.
  'auth.requestPasswordReset', 'auth.resetPassword',
  // The refresh token is the credential; the access token may already have lapsed.
  'auth.refresh', 'auth.signOut',
  // A listed business asking for an invite has no account yet; the signed pitch link is the check.
  'pitch.requestJoin',
  // The emailed code is the credential: the member is mid sign-in.
  'auth.confirmLink',
  'betaSignup.signup',
  'admin.validateInvite',
  // A count of taps on a listed place's booking link; anonymous taps count too.
  'places.bookingTap',
  // Opening a scanned QR / NFC patch; a guest scans before signing in. Counted on the patch.
  'inventory.openPatch',
  // A count of taps on a Home block; a guest browses Home before signing in. Block only, nothing about the person.
  'home.tap',
  // The same for Discover: the pill only, nothing about the person or the place.
  'discover.tap',
  // The number behind Call to order; a visitor may have no account. Counted, with nothing about the person.
  'food.callToOrder',
  // Counts of promos seen, opened and tapped; guests browse before signing in. Nothing about the person.
  'promos.note',
  // Counts of visits and taps on a printed code; a traveler has no account. Nothing about the person.
  'plates.note',
  // A TV has no account. It asks for a pairing code, then its own secret is the credential.
  'tv.start', 'tv.sync',
  // Guarded by the cron secret rather than a session; see routes/cron.ts.
  'cron.crowdAlerts', 'cron.crowdSim',
]);

/**
 * Mutations with no rate limiter today. This list is a ratchet, not an
 * endorsement: it exists so the next unlimited mutation fails here instead of
 * shipping. Removing an entry is the fix; adding one needs a reason.
 */
const UNLIMITED_MUTATIONS = new Set([
  'providers.submitHostApplication', 'providers.resetHostProfile', 'providers.acceptValetAgreement',
  'cron.crowdAlerts', 'cron.crowdSim',
  'user.savedSpots.save', 'user.savedSpots.remove', 'user.savedSpots.createCollection', 'user.savedSpots.addToCollection',
  'user.preferences.update', 'user.preferences.trackBehavior', 'user.profile.update',
  'user.vehicles.add', 'user.vehicles.update', 'user.vehicles.remove',
  'user.notifications.updatePrefs', 'user.account.requestDeletion', 'user.account.cancelDeletion',
  'events.hostDestinations.save', 'events.media.reset', 'events.arrival.bindDestination',
  'mobility.reservations.cancel', 'mobility.trips.status',
  'providers.saveHostProgress',
]);

test('Every mutation is authenticated unless it is named as public', async () => {
  const caller = createCallerFactory(appRouter)(anonymous) as Record<string, unknown>;
  const reachable: string[] = [];

  for (const path of mutations) {
    const procedure = path.split('.').reduce<any>((node, key) => node?.[key], caller) as (input: unknown) => Promise<unknown>;
    try {
      // Auth runs ahead of input parsing, so an empty input still reaches it.
      await procedure({});
      reachable.push(path);
    } catch (error) {
      if ((error as { code?: string }).code !== 'UNAUTHORIZED') reachable.push(path);
    }
  }

  assert.deepEqual(reachable.sort(), [...PUBLIC_MUTATIONS].sort());
});

test('Every mutation carries a rate limiter unless it is named as unlimited', () => {
  const unlimited = mutations.filter((path) => (
    !procedures[path]._def.middlewares.some((middleware) => RATE_LIMIT_LABEL in (middleware as object))
  ));

  assert.deepEqual(unlimited.sort(), [...UNLIMITED_MUTATIONS].sort());
});

test('A limiter is wired to a store and refuses past its max', async () => {
  // The audits above prove a limiter is attached. This proves one fires:
  // without it, an absent Redis would let the middleware no-op silently.
  resetLocalRateLimitForTests();
  const caller = createCallerFactory(appRouter)({ ...anonymous, clientRateLimitKey: 'limiter-fires' });
  const attempt = () => caller.admin.validateInvite({ code: 'BYT-ZZZZZZ' });

  let refusedAt = 0;
  for (let call = 1; call <= 12 && refusedAt === 0; call += 1) {
    try {
      await attempt();
    } catch (error) {
      if ((error as { code?: string }).code === 'TOO_MANY_REQUESTS') refusedAt = call;
    }
  }
  assert.equal(refusedAt, 11);
  resetLocalRateLimitForTests();
});
