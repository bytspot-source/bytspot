import test from 'node:test';
import assert from 'node:assert/strict';

import { storedEmailHash } from '../lib/contactHash';
import { resolveProviderIdentity, suppliedDisplayName, type ProviderIdentityDatabase } from './providerIdentityAuth';
import { attachProviderIdentity, maskEmail, type ProviderLinkDatabase } from './providerLink';
import { APPLE_APP_ATTEST_ROOT_PEM, attestChallengeIsValid, issueAttestChallenge, verifyAppAttestation } from './appAttest';
import { isDisposableEmail } from './disposableEmail';

const identity = { provider: 'google' as const, subject: 'google-subject', email: 'person@example.test', name: 'Person' };
const linkedUser = { id: 'linked-user', email: 'person@example.test', name: 'Person' };

type FakeDatabase = ProviderIdentityDatabase & { emailLookups: () => number; identityHashRows: () => unknown[]; createdUsers: () => any[]; updatedUsers: () => any[] };

function database({ existing = null, emailOwner = null, extraEmailOwner = null, transactionError = null, concurrent = null }: {
  existing?: unknown;
  emailOwner?: unknown;
  extraEmailOwner?: unknown;
  transactionError?: Error | null;
  concurrent?: unknown;
} = {}): FakeDatabase {
  let subjectLookups = 0;
  let emailLookups = 0;
  const identityHashRows: unknown[] = [];
  const createdUsers: any[] = [];
  const updatedUsers: any[] = [];
  const db = {
    providerIdentity: {
      findUnique: async () => {
        subjectLookups += 1;
        return subjectLookups === 1 ? existing : concurrent;
      },
      create: async () => ({ id: 'provider-identity' }),
    },
    user: {
      findUnique: async () => { emailLookups += 1; return emailOwner; },
      create: async ({ data }: { data: unknown }) => { createdUsers.push(data); return linkedUser; },
      update: async ({ where, data }: { where: { id: string }; data: { name: string } }) => { updatedUsers.push({ where, data }); return { ...linkedUser, ...data }; },
    },
    userEmail: {
      findUnique: async () => extraEmailOwner,
      findMany: async () => [],
    },
    userIdentityHash: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async ({ data }: { data: unknown[] }) => { identityHashRows.push(...data); return { count: data.length }; },
    },
    // Prisma takes either a callback or an array of operations; the identity
    // hash refresh uses the array form.
    $transaction: async (arg: unknown) => {
      if (transactionError) throw transactionError;
      return Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => unknown)(db);
    },
  };
  return Object.assign(db as unknown as ProviderIdentityDatabase, {
    emailLookups: () => emailLookups,
    identityHashRows: () => identityHashRows,
    createdUsers: () => createdUsers,
    updatedUsers: () => updatedUsers,
  }) as FakeDatabase;
}

test('An immutable provider subject is reused without ever looking up the email', async () => {
  const db = database({ existing: { user: linkedUser } });
  assert.deepEqual(await resolveProviderIdentity(identity, db), { user: linkedUser, isNewUser: false });
  // The title is the assertion: a subject hit must not reach the email lookup,
  // which is the path that could link an account it should not.
  assert.equal(db.emailLookups(), 0);
});

test('A matching email does not auto-link an existing password account', async () => {
  // This is the account-takeover boundary: whoever controls an email at a
  // provider must not thereby control the password account that used it. The
  // owner is returned so the caller can ask them to prove it; nothing is created.
  const db = database({ emailOwner: { id: 'password-user', email: 'person@example.test' } });
  assert.deepEqual(await resolveProviderIdentity(identity, db), { linkTo: { id: 'password-user', email: 'person@example.test' } });
  assert.deepEqual(db.createdUsers(), []);
});

test('An extra email on an existing account is proven like its account email', async () => {
  // The code goes to the matched address, so an extra email links only after
  // its owner enters it, never on the provider's word alone.
  const db = database({ extraEmailOwner: { userId: 'extra-user' } });
  assert.deepEqual(await resolveProviderIdentity({ ...identity, email: 'Person@Example.test' }, db), { linkTo: { id: 'extra-user', email: 'person@example.test' } });
  assert.deepEqual(db.createdUsers(), []);
});

test('An account holds one identity per provider, and never one another account holds', async () => {
  const links = (holder: unknown, sameProvider: unknown) => ({
    providerIdentity: {
      findUnique: async () => holder,
      findFirst: async () => sameProvider,
      create: async () => assert.fail('nothing may be linked'),
    },
  }) as unknown as ProviderLinkDatabase;

  await assert.rejects(() => attachProviderIdentity('usr_a', identity, links({ userId: 'usr_b' }, null)), { code: 'CONFLICT', message: 'This Google ID is already used by another Bytspot account.' });
  await assert.rejects(() => attachProviderIdentity('usr_a', identity, links(null, { id: 'other-google' })), { code: 'CONFLICT' });
  assert.equal(await attachProviderIdentity('usr_a', identity, links({ userId: 'usr_a' }, null)), 'already');
});

test('A masked email is recognisable to its owner without revealing the address', () => {
  assert.equal(maskEmail('ama@bytspot.com'), 'a••@bytspot.com');
  assert.equal(maskEmail('a@bytspot.com'), 'a•@bytspot.com');
  assert.equal(maskEmail('averylongname@bytspot.com'), 'a••••••@bytspot.com');
});

test('A new Apple identity without a token-derived email is refused', async () => {
  await assert.rejects(
    () => resolveProviderIdentity({ provider: 'apple', subject: 'apple-subject' }, database()),
    { code: 'BAD_REQUEST' },
  );
});

test('A new provider account records who invited it', async () => {
  const db = database();
  (db.user as any).findUnique = async (args: any) => (args.where.inviteCode === 'AMA7K2' ? { id: 'inviter' } : null);
  await resolveProviderIdentity(identity, db, { ref: 'ama7k2' });
  assert.equal(db.createdUsers()[0].ref, 'inviter');

  // Not a code: a campaign source is kept as given.
  const campaign = database();
  await resolveProviderIdentity(identity, campaign, { ref: 'native_ios' });
  assert.equal(campaign.createdUsers()[0].ref, 'native_ios');
});

test('A provider mapping is created from verified token claims only', async () => {
  const db = database();
  assert.deepEqual(await resolveProviderIdentity(identity, db), { user: linkedUser, isNewUser: true });
  // The provider verified the email, so the account starts verified and its
  // email may join contact discovery straight away.
  assert.ok(db.createdUsers()[0].emailVerifiedAt instanceof Date);

  // The hash refresh is fire-and-forget, so let it land. It runs against the
  // caller's database rather than the module client: untested, it reached real
  // Prisma from every suite and failed silently.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(db.identityHashRows(), [{ userId: 'linked-user', hashedIdentity: storedEmailHash(identity.email), kind: 'email' }]);
});

test('A concurrent first sign-in recovers only through the same provider subject', async () => {
  const db = database({ transactionError: new Error('unique constraint'), concurrent: { user: linkedUser } });
  assert.deepEqual(await resolveProviderIdentity(identity, db), { user: linkedUser, isNewUser: false });
});

test('An Apple account gets the name the app passed, since the ID token never carries it', async () => {
  const apple = { provider: 'apple' as const, subject: 'apple-subject', email: 'ama@example.test' };
  const created = database();
  await resolveProviderIdentity(apple, created, { suppliedName: '  Ama Owusu ' });
  assert.equal(created.createdUsers()[0].name, 'Ama Owusu');

  // An account created without a name is filled on the next sign-in that carries one.
  const unnamed = database({ existing: { user: { ...linkedUser, name: null } } });
  const result = await resolveProviderIdentity(apple, unnamed, { suppliedName: 'Ama Owusu' });
  assert.deepEqual(unnamed.updatedUsers(), [{ where: { id: 'linked-user' }, data: { name: 'Ama Owusu' } }]);
  assert.equal('user' in result && result.user.name, 'Ama Owusu');

  // A name the member already has is never replaced, and no name means no write.
  const named = database({ existing: { user: linkedUser } });
  await resolveProviderIdentity(apple, named, { suppliedName: 'Someone Else' });
  await resolveProviderIdentity(apple, unnamed, {});
  assert.deepEqual(named.updatedUsers(), []);
  assert.equal(unnamed.updatedUsers().length, 1);
});

test('A supplied name is display text only: trimmed, bounded and free of control characters', () => {
  assert.equal(suppliedDisplayName('  Kojo\u202e Mensah\n '), 'Kojo Mensah');
  assert.equal(suppliedDisplayName('   '), undefined);
  assert.equal(suppliedDisplayName(undefined), undefined);
  assert.equal(suppliedDisplayName('x'.repeat(140))?.length, 100);
});


// ── App Attest ──
// A stand-in chain built like Apple's (root → intermediate → credential
// certificate carrying the nonce), because a real attestation only comes
// from an iPhone. Valid for a century from when it was generated.
const ATTEST_TEST_ROOT = `-----BEGIN CERTIFICATE-----
MIIB8jCCAXigAwIBAgIUIeuOEmBKmJOwDpG6dDwfIJlYtOUwCgYIKoZIzj0EAwMw
JzElMCMGA1UEAwwcVGVzdCBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTAgFw0yNjEy
MDYwMTMyNDdaGA8yMTI2MTExMjAxMzI0N1owJzElMCMGA1UEAwwcVGVzdCBBcHAg
QXR0ZXN0YXRpb24gUm9vdCBDQTB2MBAGByqGSM49AgEGBSuBBAAiA2IABCUAGoxr
oqURhUAppz/brg6AbRn4ry50p1M4msTe1iTpmJzSnXy4Vjxrf4isZ37kwi4vm+Ip
LKbtEFh8ggIMc3WydgsOdvl95aMb+LY8E4ruB4NpP34Av6ALtlT8slDehKNjMGEw
HQYDVR0OBBYEFK0uwolOr4hnMsKNT9fpSdMBPLpYMB8GA1UdIwQYMBaAFK0uwolO
r4hnMsKNT9fpSdMBPLpYMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEG
MAoGCCqGSM49BAMDA2gAMGUCMCbggiQd7rjPJHubkH/BX6A/YdlXY9koWnkd2jlm
rS1ZhJmdlxSbSmCjXYEjWsRzrQIxAI+S8ugXOHGYTEFRgR9UfiaSvBJaNz08iDyA
hdtlGhDHELRWEeJZuLnRsiHEbr8nxQ==
-----END CERTIFICATE-----`;
const ATTEST_FIXTURE = {
  "production": {
    "leaf": "MIICCjCCAZCgAwIBAgIUW7W5rAYuiYz+pAqXIytib7Yj2m8wCgYIKoZIzj0EAwIwJDEiMCAGA1UEAwwZVGVzdCBBcHAgQXR0ZXN0YXRpb24gQ0EgMTAgFw0yNjEyMDYwMTMyNDdaGA8yMTI2MTExMjAxMzI0N1owSzFJMEcGA1UEAwxAYTgwNzA4NjdjZTkxNzFiNzIyOGM5ZGE5YzBjODY1ZThjZWVhNjk5M2JjNzMxZmJlMTlkY2Q5NGMzNmU1MzM0MzBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABEWVoNWRXauaoUtLFTi2gBUjnbr1BVSOIVaY6mR1KJaPhFmKJQS0exsY9GLGTckt6UduQrMft+ZX4UQcLiyEmZajdzB1MDMGCSqGSIb3Y2QIAgQmMCShIgQgjBT3bOf8Ir+gCmWasn7qmruI0nXOm65l6tSckgpBHCUwHQYDVR0OBBYEFCn5La0hxL2vhzRYjHu4xCZNwQ6OMB8GA1UdIwQYMBaAFKhuEMfhDvYsiJuHJmHvk3HGyIEiMAoGCCqGSM49BAMCA2gAMGUCMBpYkqNWmHc31eqKLICMGb8CiUDKnXUAVraJDWjFeud2drYC1splj3EKH3SIanoxcAIxALBWUy58RPheXs5LqYVat9EBb9AMsKiMSxwbD5jtYrQCRNovw91/96WJsCLNyzWqZw==",
    "authData": "KS/CLP+TLMes9vX7+cx94tgvyKerB0wNGYaAyGl460BAAAAAAGFwcGF0dGVzdAAAAAAAAAAAIKgHCGfOkXG3IoydqcDIZejO6mmTvHMfvhnc2Uw25TNDoQEC",
    "keyId": "qAcIZ86RcbcijJ2pwMhl6M7qaZO8cx++GdzZTDblM0M="
  },
  "sandbox": {
    "leaf": "MIICCjCCAZCgAwIBAgIUW7W5rAYuiYz+pAqXIytib7Yj2nAwCgYIKoZIzj0EAwIwJDEiMCAGA1UEAwwZVGVzdCBBcHAgQXR0ZXN0YXRpb24gQ0EgMTAgFw0yNjEyMDYwMTMyNDdaGA8yMTI2MTExMjAxMzI0N1owSzFJMEcGA1UEAwxAMGFlN2I3MzQwODY4NmVlODMxYmRhMTQwNWRkNWE0NTUyMGY0YWFhOGYyZWQzYmNhN2U1OGI4ZGVkYzAwNTEzOTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABArM9Op6nOTWJmJ2rLjCpDijF9USVTiY1Y7mcmD/3oC0BQjUd3piq8snn4omg9UC4BFMWLD3qplDQNeZGhV1sJijdzB1MDMGCSqGSIb3Y2QIAgQmMCShIgQg/boRgneNM+An/TcXxk1ijUm/bWmKkPf4CSCula15HKwwHQYDVR0OBBYEFIb0hcmCKHzY0Tg68TFS1/JiGVjUMB8GA1UdIwQYMBaAFKhuEMfhDvYsiJuHJmHvk3HGyIEiMAoGCCqGSM49BAMCA2gAMGUCMQDlHg0KXBH2bBWiNbfQ5da015vMWsvQmMUt7UeZFSlG/xnCvpKvwiA1zesfGImWclICMEQFFULnvveUUSSvGC1BA2CDBAXbJR5OcUQpDJSFZULHmQ2K814Tdni1NcEYwzgbNA==",
    "authData": "KS/CLP+TLMes9vX7+cx94tgvyKerB0wNGYaAyGl460BAAAAAAGFwcGF0dGVzdGRldmVsb3AAIArntzQIaG7oMb2hQF3VpFUg9Kqo8u07yn5YuN7cAFE5oQEC",
    "keyId": "Cue3NAhobugxvaFAXdWkVSD0qqjy7TvKfli43twAUTk="
  },
  "intermediate": "MIIB8TCCAXigAwIBAgIURbP3yjXSTUxmCzfyRBa24qcYKPgwCgYIKoZIzj0EAwMwJzElMCMGA1UEAwwcVGVzdCBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTAgFw0yNjEyMDYwMTMyNDdaGA8yMTI2MTExMjAxMzI0N1owJDEiMCAGA1UEAwwZVGVzdCBBcHAgQXR0ZXN0YXRpb24gQ0EgMTB2MBAGByqGSM49AgEGBSuBBAAiA2IABLYslvyYAHpYqFggugNfgJqUou4XpxKGzXejZopPcSU+YPnle9o+5FMUxRp18kof96aGO7pRoKtD25T2FtG5AAUFEY7RJm3YaIt8XVGBW9rCghuhG9mlb+7+OUBFJeHM1aNmMGQwEgYDVR0TAQH/BAgwBgEB/wIBADAOBgNVHQ8BAf8EBAMCAQYwHQYDVR0OBBYEFKhuEMfhDvYsiJuHJmHvk3HGyIEiMB8GA1UdIwQYMBaAFK0uwolOr4hnMsKNT9fpSdMBPLpYMAoGCCqGSM49BAMDA2cAMGQCMDlfystQ+MYh5ktV9O7racEwaQ9gDegJb0WmUKcRPBwlj0CgFa4C6UMGy1awT180kwIwCaNTZGD/EcNd8yWwMIfk1QSwtyHcs98sfm+dx5oFr7REsq6rPhN/RLKpWVdDdNDJ"
};
const ATTEST_APP_ID = 'TEAMID1234.com.example.app';
const ATTEST_CHALLENGE = 'fixture-challenge';

function cbor(value: unknown): Buffer {
  const head = (major: number, length: number) => length < 24 ? Buffer.from([(major << 5) | length])
    : length < 256 ? Buffer.from([(major << 5) | 24, length])
      : Buffer.from([(major << 5) | 25, length >> 8, length & 0xff]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') { const bytes = Buffer.from(value); return Buffer.concat([head(3, bytes.length), bytes]); }
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  const entries = Object.entries(value as Record<string, unknown>);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([key, item]) => [cbor(key), cbor(item)])]);
}

function attestationFor(env: 'production' | 'sandbox', authData?: Buffer): string {
  const fixture = ATTEST_FIXTURE[env];
  return cbor({
    fmt: 'apple-appattest',
    attStmt: { x5c: [Buffer.from(fixture.leaf, 'base64'), Buffer.from(ATTEST_FIXTURE.intermediate, 'base64')], receipt: Buffer.from('receipt') },
    authData: authData ?? Buffer.from(fixture.authData, 'base64'),
  }).toString('base64');
}

function verifyFixture(overrides: Partial<Parameters<typeof verifyAppAttestation>[0]> = {}) {
  return verifyAppAttestation({
    attestation: attestationFor('production'), keyId: ATTEST_FIXTURE.production.keyId, challenge: ATTEST_CHALLENGE,
    appIds: [ATTEST_APP_ID], allowSandbox: false, rootPem: ATTEST_TEST_ROOT, ...overrides,
  });
}

test('an App Attest attestation from the genuine app verifies against its root', () => {
  assert.deepEqual(verifyFixture(), { ok: true, environment: 'production' });
});

test('an attestation answering another challenge, app or key is refused', () => {
  assert.deepEqual(verifyFixture({ challenge: 'some-other-challenge' }), { ok: false, reason: 'nonce' });
  assert.deepEqual(verifyFixture({ appIds: ['TEAMID1234.com.someone.else'] }), { ok: false, reason: 'app' });
  assert.deepEqual(verifyFixture({ keyId: ATTEST_FIXTURE.sandbox.keyId }), { ok: false, reason: 'key' });
  const tampered = Buffer.from(ATTEST_FIXTURE.production.authData, 'base64');
  tampered[40] ^= 0xff;
  assert.deepEqual(verifyFixture({ attestation: attestationFor('production', tampered) }), { ok: false, reason: 'nonce' });
});

test('an attestation that does not chain to Apple, or is not an attestation, is refused', () => {
  assert.deepEqual(verifyFixture({ rootPem: APPLE_APP_ATTEST_ROOT_PEM }), { ok: false, reason: 'chain' });
  assert.deepEqual(verifyFixture({ attestation: Buffer.from('not cbor at all').toString('base64') }), { ok: false, reason: 'format' });
  assert.deepEqual(verifyFixture({ attestation: cbor({ fmt: 'packed' }).toString('base64') }), { ok: false, reason: 'format' });
});

test('an Xcode sandbox attestation is accepted only where sandbox keys are allowed', () => {
  const sandbox = { attestation: attestationFor('sandbox'), keyId: ATTEST_FIXTURE.sandbox.keyId };
  assert.deepEqual(verifyFixture(sandbox), { ok: false, reason: 'environment' });
  assert.deepEqual(verifyFixture({ ...sandbox, allowSandbox: true }), { ok: true, environment: 'sandbox' });
});

test('an attest challenge is signed, single-purpose and expires after five minutes', () => {
  const issuedAt = 1_800_000_000_000;
  const challenge = issueAttestChallenge('secret-a', issuedAt);
  assert.equal(attestChallengeIsValid(challenge, 'secret-a', issuedAt + 60_000), true);
  assert.equal(attestChallengeIsValid(challenge, 'secret-b', issuedAt + 60_000), false, 'another secret');
  assert.equal(attestChallengeIsValid(challenge, 'secret-a', issuedAt + 5 * 60_000 + 1), false, 'expired');
  assert.equal(attestChallengeIsValid(challenge.replace(/^\d+/, String(issuedAt + 1)), 'secret-a', issuedAt + 60_000), false, 'edited');
});

test('throwaway inboxes and their subdomains are recognised, real providers are not', () => {
  assert.equal(isDisposableEmail('bot@mailinator.com'), true);
  assert.equal(isDisposableEmail('bot@Inbox.Guerrillamail.com'), true);
  assert.equal(isDisposableEmail('ama@gmail.com'), false);
  assert.equal(isDisposableEmail('owner@mymailinator.com'), false);
});
