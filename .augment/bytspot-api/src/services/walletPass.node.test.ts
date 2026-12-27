import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { config } from '../config';
import {
  partyWalletPass, walletAgeNotice, walletFrontVenueName, walletPublicCoordinates,
  walletTicketLabel, WALLET_PRIVACY_URL, WALLET_RELEVANT_LEAD_MS,
} from './walletPass';

function testWalletCertificate(password: string): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const forge = require('node-forge');
  const { privateKey } = require('node:crypto').generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = forge.pki.privateKeyFromPem(privateKey.export({ type: 'pkcs1', format: 'pem' }));
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  const subject = [{ name: 'commonName', value: 'Pass Type ID: pass.com.bytspot.app' }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.sign(key, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(key, cert, password, { algorithm: '3des' });
  return forge.util.encode64(forge.asn1.toDer(p12).getBytes());
}

function passJson(pkpass: Buffer): any {
  const text = pkpass.toString('latin1');
  const start = text.indexOf('{"formatVersion"');
  assert.ok(start >= 0, 'pass.json is in the archive');
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}' && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  assert.fail('pass.json is not complete');
}

function configureSigner() {
  (config as any).applePassCertPassword = 'test-pass-password';
  (config as any).applePassCertP12Base64 = testWalletCertificate('test-pass-password');
}

const startsAt = new Date('2026-12-20T01:00:00Z');
const expiresAt = new Date('2026-12-20T07:00:00Z');

async function build(over: Record<string, unknown> = {}) {
  configureSigner();
  return passJson(await partyWalletPass({
    serialNumber: 'guest-1',
    partyId: 'party-1',
    title: 'First Listen',
    startsAt,
    expiresAt,
    locationLabel: 'Sample Venue',
    credential: 'A'.repeat(43),
    ticketLabel: 'Free RSVP',
    ticketTierName: null,
    ageNotice: null,
    address: '1 Example Way',
    mapsUrl: 'https://maps.apple.com/?daddr=33.749%2C-84.388&q=Sample+Venue&dirflg=d',
    latitude: 33.749,
    longitude: -84.388,
    voided: false,
    ...over,
  } as any));
}

test('STARTS and the header date keep Wallet date styles so iPhone localizes them', async () => {
  const json = await build();
  const starts = json.eventTicket.secondaryFields.find((field: any) => field.key === 'starts');
  const date = json.eventTicket.headerFields.find((field: any) => field.key === 'date');
  assert.equal(starts.dateStyle, 'PKDateStyleMedium');
  assert.equal(starts.timeStyle, 'PKDateStyleShort');
  assert.equal(date.dateStyle, 'PKDateStyleMedium');
  assert.equal(date.timeStyle, 'PKDateStyleNone');
  assert.equal(starts.value, '2026-12-20T01:00:00Z');
  assert.equal(date.value, '2026-12-20T01:00:00Z');
});

test('a public party pass carries venue, address, maps, lock-screen location, and event tags', async () => {
  const json = await build({ ageNotice: '21+ / ID required', ticketLabel: 'First Drop', ticketTierName: 'First Drop' });
  assert.equal(json.eventTicket.auxiliaryFields[0].value, 'Sample Venue');
  assert.equal(json.eventTicket.secondaryFields.find((field: any) => field.key === 'ticket').value, 'First Drop');
  assert.equal(json.eventTicket.secondaryFields.find((field: any) => field.key === 'entry').value, '21+ / ID required');
  assert.equal(json.eventTicket.backFields.find((field: any) => field.key === 'address').value, '1 Example Way');
  assert.match(json.eventTicket.backFields.find((field: any) => field.key === 'maps').value, /^https:\/\/maps\.apple\.com\//);
  assert.equal(json.eventTicket.backFields.find((field: any) => field.key === 'tier').value, 'First Drop');
  assert.deepEqual(json.locations, [{ latitude: 33.749, longitude: -84.388 }]);
  assert.equal(json.semantics.eventName, 'First Listen');
  assert.equal(json.semantics.eventType, 'PKEventTypeGeneric');
  assert.equal(json.semantics.eventStartDate, '2026-12-20T01:00:00Z');
  assert.equal(json.semantics.eventEndDate, '2026-12-20T07:00:00Z');
  assert.equal(json.semantics.venueName, 'Sample Venue');
  assert.deepEqual(json.semantics.venueLocation, { latitude: 33.749, longitude: -84.388 });
  assert.deepEqual(json.associatedStoreIdentifiers, [6761876421]);
  assert.equal(json.appLaunchURL, 'https://bytspot.app/party/party-1');
  assert.equal(json.eventTicket.backFields.find((field: any) => field.key === 'open').value, 'https://bytspot.app/party/party-1');
  assert.equal(json.eventTicket.backFields.find((field: any) => field.key === 'privacy').value, WALLET_PRIVACY_URL);
  assert.equal(json.eventTicket.backFields.find((field: any) => field.key === 'host').value, 'Questions for the host? Open the party in Bytspot.');
  assert.equal(Date.parse(json.relevantDate), startsAt.getTime());
  assert.equal(Date.parse(json.relevantDates[0].startDate), startsAt.getTime() - WALLET_RELEVANT_LEAD_MS);
  assert.equal(Date.parse(json.relevantDates[0].endDate), expiresAt.getTime());
  assert.equal(json.voided, false);
  const text = JSON.stringify(json);
  assert.equal(text.includes('refund'), false);
  assert.equal(text.includes('support'), false);
  assert.equal(/\blive\b/i.test(text), false);
});

test('an after-approval pass may name the venue and never carries an address or coordinates', async () => {
  const json = await build({
    locationLabel: 'Sample Venue',
    address: null,
    mapsUrl: null,
    latitude: null,
    longitude: null,
  });
  assert.equal(json.eventTicket.auxiliaryFields[0].value, 'Sample Venue');
  assert.equal(json.semantics.venueName, 'Sample Venue');
  assert.equal(json.semantics.venueLocation, undefined);
  assert.equal(json.locations, undefined);
  assert.equal(json.eventTicket.backFields.find((field: any) => field.key === 'address'), undefined);
  assert.equal(json.eventTicket.backFields.find((field: any) => field.key === 'maps'), undefined);
  assert.equal(json.eventTicket.backFields.find((field: any) => field.key === 'directions').value, 'Open Bytspot for directions.');
  assert.equal(JSON.stringify(json).includes('1 Example Way'), false);
  assert.equal(JSON.stringify(json).includes('33.749'), false);
});

test('a withheld pass never names the venue or prints coordinates', async () => {
  const json = await build({
    locationLabel: null,
    address: null,
    mapsUrl: null,
    latitude: null,
    longitude: null,
  });
  assert.deepEqual(json.eventTicket.auxiliaryFields ?? [], []);
  assert.equal(json.semantics.venueName, undefined);
  assert.equal(json.semantics.venueLocation, undefined);
  assert.equal(json.locations, undefined);
  assert.equal(JSON.stringify(json).includes('Sample Venue'), false);
});

test('a checked-in pass is issued voided and still carries the single-use door code', async () => {
  const json = await build({ voided: true });
  assert.equal(json.voided, true);
  assert.equal(json.barcodes[0].message, 'A'.repeat(43));
  assert.equal(json.barcodes[0].altText, undefined);
});

test('ticket, age, and location helpers only use stored party facts', () => {
  assert.equal(walletTicketLabel('free-rsvp', null), 'Free RSVP');
  assert.equal(walletTicketLabel('private-approval', null), 'Approved guest');
  assert.equal(walletTicketLabel('paid-ticket', 'First Drop'), 'First Drop');
  assert.equal(walletTicketLabel('paid-ticket', null), null);
  assert.equal(walletAgeNotice({ hostAge: '21-plus' }), '21+ / ID required');
  assert.equal(walletAgeNotice({ hostAge: '18-plus' }), '18+ / ID required');
  assert.equal(walletAgeNotice({ hostAge: 'all-ages' }), null);
  assert.equal(walletFrontVenueName({ locationDisclosure: 'public', venueName: 'Sample Venue' }, true), 'Sample Venue');
  assert.equal(walletFrontVenueName({ locationDisclosure: 'after-approval', venueName: 'Sample Venue' }, true), 'Sample Venue');
  assert.equal(walletFrontVenueName({ locationDisclosure: 'withheld', venueName: 'Sample Venue' }, true), null);
  assert.deepEqual(
    walletPublicCoordinates({ locationDisclosure: 'public', lat: 33.7, lng: -84.3, arrivalVenue: null }),
    { latitude: 33.7, longitude: -84.3 },
  );
  assert.equal(walletPublicCoordinates({ locationDisclosure: 'after-approval', lat: 33.7, lng: -84.3, arrivalVenue: { lat: 1, lng: 2 } }), null);
  assert.equal(walletPublicCoordinates({ locationDisclosure: 'withheld', lat: 33.7, lng: -84.3, arrivalVenue: { lat: 1, lng: 2 } }), null);
});

test('Wallet logo and icon assets keep Apple sizes and a transparent background', () => {
  const dir = join(__dirname, '../../assets/wallet');
  const expected: Record<string, [number, number]> = {
    'icon.png': [29, 29], 'icon@2x.png': [58, 58], 'icon@3x.png': [87, 87],
    'logo.png': [50, 50], 'logo@2x.png': [100, 100], 'logo@3x.png': [150, 150],
  };
  for (const [name, size] of Object.entries(expected)) {
    const png = readFileSync(join(dir, name));
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.equal(png.readUInt32BE(16), size[0], name);
    assert.equal(png.readUInt32BE(20), size[1], name);
    assert.equal(png[25], 6, `${name} must be RGBA`);
  }
});
