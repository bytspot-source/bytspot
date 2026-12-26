import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PKPass } from 'passkit-generator';
import { config } from '../config';
import { partyAgeRule } from './ageGate';

/**
 * Apple Wallet passes, signed with the Pass Type ID certificate. A party pass
 * carries the same attendee credential the app shows as its door QR, so the
 * door scanner admits either one, once.
 */

export const PASS_TYPE_IDENTIFIER = 'pass.com.bytspot.app';
export const APPLE_TEAM_IDENTIFIER = 'MK4J6M36S8';
export const WALLET_PRIVACY_URL = 'https://bytspot.app/privacy';
export const WALLET_RELEVANT_LEAD_MS = 3 * 60 * 60 * 1000;
/** Same App Store id the share pages already advertise. */
export const WALLET_APP_STORE_ID = 6761876421;

// TODO: refund wording is omitted until the unresolved legal copy conflict is settled.
// TODO: no support URL is defined in this codebase, so none is printed on the pass.

const ASSET_DIR = join(__dirname, '../../assets/wallet');
const IMAGES = ['icon.png', 'icon@2x.png', 'icon@3x.png', 'logo.png', 'logo@2x.png', 'logo@3x.png'];

interface Signer { signerCert: string; signerKey: string; wwdr: string }

/** The subset of node-forge used to open the Keychain export. */
interface Forge {
  util: { decode64(input: string): string };
  asn1: { fromDer(input: string): unknown };
  pkcs12: {
    pkcs12FromAsn1(asn1: unknown, password: string): {
      getBags(filter: { bagType: string }): Record<string, Array<{ cert?: unknown; key?: unknown }> | undefined>;
    };
  };
  pki: {
    oids: Record<string, string>;
    certificateToPem(cert: unknown): string;
    privateKeyToPem(key: unknown): string;
  };
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const forge = require('node-forge') as Forge;

let signer: Signer | null = null;

export function walletPassConfigured(): boolean {
  return Boolean(config.applePassCertP12Base64 && config.applePassCertPassword);
}

/**
 * The certificate and key from the .p12. Keychain exports with legacy
 * encryption, which node-forge reads and current OpenSSL defaults do not.
 */
function loadSigner(): Signer {
  if (signer) return signer;
  const der = forge.util.decode64(config.applePassCertP12Base64.replace(/\s+/g, ''));
  const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(der), config.applePassCertPassword);
  const certBag = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag]?.[0];
  const keyBag = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]?.[0]
    ?? p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag]?.[0];
  if (!certBag?.cert || !keyBag?.key) throw new Error('The Wallet certificate has no certificate or key.');
  signer = {
    signerCert: forge.pki.certificateToPem(certBag.cert),
    signerKey: forge.pki.privateKeyToPem(keyBag.key),
    wwdr: readFileSync(join(ASSET_DIR, 'AppleWWDRCAG4.pem'), 'utf8'),
  };
  return signer;
}

export function walletPassDate(value: Date): string {
  return value.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function partyWalletUrl(partyId: string): string {
  return `${config.partyShareBaseUrl}/party/${encodeURIComponent(partyId)}`;
}

export function walletAgeNotice(templateConfig: unknown): string | null {
  const rule = partyAgeRule(templateConfig);
  if (rule === '21-plus') return '21+ / ID required';
  if (rule === '18-plus') return '18+ / ID required';
  return null;
}

/** Front TICKET value from data the guest row and party already store. */
export function walletTicketLabel(accessMode: string, ticketTierName: string | null | undefined): string | null {
  if (ticketTierName) return ticketTierName;
  if (accessMode === 'free-rsvp') return 'Free RSVP';
  if (accessMode === 'private-approval') return 'Approved guest';
  return null;
}

/**
 * Venue name on the pass front. Public parties already print it. After-approval
 * parties reveal the place to approved guests through arrival guidance, so the
 * pass may name the venue and still withhold the address and coordinates.
 * Withheld locations never appear.
 */
export function walletFrontVenueName(
  party: { locationDisclosure: string; venueName: string },
  accessGranted: boolean,
): string | null {
  if (!accessGranted || !party.venueName) return null;
  if (party.locationDisclosure === 'public' || party.locationDisclosure === 'after-approval') return party.venueName;
  return null;
}

export function walletPublicCoordinates(party: {
  locationDisclosure: string;
  lat: number | null;
  lng: number | null;
  arrivalVenue: { lat: number; lng: number } | null;
}): { latitude: number; longitude: number } | null {
  if (party.locationDisclosure !== 'public') return null;
  if (party.lat != null && party.lng != null) return { latitude: party.lat, longitude: party.lng };
  if (party.arrivalVenue) return { latitude: party.arrivalVenue.lat, longitude: party.arrivalVenue.lng };
  return null;
}

export function walletAppleMapsUrl(destination: { latitude: number; longitude: number } | { address: string }, name?: string | null): string {
  const directions = new URL('https://maps.apple.com/');
  if ('address' in destination) directions.searchParams.set('daddr', destination.address);
  else directions.searchParams.set('daddr', `${destination.latitude},${destination.longitude}`);
  if (name) directions.searchParams.set('q', name);
  directions.searchParams.set('dirflg', 'd');
  return directions.toString();
}

export interface PartyWalletPassInput {
  /** Stable per guest and party, so re-adding replaces the pass instead of duplicating it. */
  serialNumber: string;
  partyId: string;
  title: string;
  startsAt: Date;
  expiresAt: Date;
  /** Named only where this guest may see the venue. */
  locationLabel: string | null;
  credential: string;
  ticketLabel: string | null;
  ticketTierName: string | null;
  ageNotice: string | null;
  /** Street address, only for a public location this guest may see. */
  address: string | null;
  mapsUrl: string | null;
  latitude: number | null;
  longitude: number | null;
  voided: boolean;
}

export async function partyWalletPass(input: PartyWalletPassInput): Promise<Buffer> {
  const images = Object.fromEntries(IMAGES.map((name) => [name, readFileSync(join(ASSET_DIR, name))]));
  const partyUrl = partyWalletUrl(input.partyId);
  const publicPlace = input.latitude != null && input.longitude != null;
  const semantics: Record<string, unknown> = {
    eventName: input.title,
    eventType: 'PKEventTypeGeneric',
    eventStartDate: walletPassDate(input.startsAt),
    eventEndDate: walletPassDate(input.expiresAt),
  };
  if (input.locationLabel) semantics.venueName = input.locationLabel;
  if (publicPlace) semantics.venueLocation = { latitude: input.latitude, longitude: input.longitude };

  const pass = new PKPass(images, loadSigner(), {
    formatVersion: 1,
    passTypeIdentifier: PASS_TYPE_IDENTIFIER,
    teamIdentifier: APPLE_TEAM_IDENTIFIER,
    serialNumber: input.serialNumber,
    organizationName: 'Bytspot',
    description: `Bytspot pass for ${input.title}`,
    logoText: 'Bytspot',
    backgroundColor: 'rgb(5, 8, 22)',
    foregroundColor: 'rgb(245, 247, 251)',
    labelColor: 'rgb(125, 211, 252)',
    userInfo: { partyId: input.partyId },
    associatedStoreIdentifiers: [WALLET_APP_STORE_ID],
    appLaunchURL: partyUrl,
    voided: input.voided,
    semantics,
  });
  pass.type = 'eventTicket';
  pass.headerFields.push({
    key: 'date', label: 'DATE', value: walletPassDate(input.startsAt),
    dateStyle: 'PKDateStyleMedium', timeStyle: 'PKDateStyleNone',
  });
  pass.primaryFields.push({ key: 'party', label: 'PARTY', value: input.title });
  pass.secondaryFields.push({
    key: 'starts', label: 'STARTS', value: walletPassDate(input.startsAt),
    dateStyle: 'PKDateStyleMedium', timeStyle: 'PKDateStyleShort',
  });
  if (input.ticketLabel) pass.secondaryFields.push({ key: 'ticket', label: 'TICKET', value: input.ticketLabel });
  if (input.ageNotice) pass.secondaryFields.push({ key: 'entry', label: 'ENTRY', value: input.ageNotice });
  if (input.locationLabel) pass.auxiliaryFields.push({ key: 'where', label: 'WHERE', value: input.locationLabel });

  if (input.address || input.mapsUrl) {
    if (input.address) {
      pass.backFields.push({
        key: 'address', label: 'Address', value: input.address,
        ...(input.mapsUrl ? { attributedValue: `<a href="${input.mapsUrl}">${input.address}</a>` } : {}),
      });
    }
    if (input.mapsUrl) {
      pass.backFields.push({
        key: 'maps', label: 'Apple Maps', value: input.mapsUrl,
        attributedValue: `<a href="${input.mapsUrl}">Apple Maps</a>`,
      });
    }
  } else {
    pass.backFields.push({ key: 'directions', label: 'Directions', value: 'Open Bytspot for directions.' });
  }
  pass.backFields.push({ key: 'host', label: 'Host', value: 'Questions for the host? Open the party in Bytspot.' });
  if (input.ageNotice) pass.backFields.push({ key: 'age', label: 'Entry', value: input.ageNotice });
  if (input.ticketTierName) pass.backFields.push({ key: 'tier', label: 'Ticket', value: input.ticketTierName });
  pass.backFields.push({
    key: 'open', label: 'Open in Bytspot', value: partyUrl,
    attributedValue: `<a href="${partyUrl}">${partyUrl}</a>`,
  });
  pass.backFields.push({
    key: 'privacy', label: 'Privacy', value: WALLET_PRIVACY_URL,
    attributedValue: `<a href="${WALLET_PRIVACY_URL}">${WALLET_PRIVACY_URL}</a>`,
  });
  pass.backFields.push({ key: 'door', label: 'At the door', value: 'Show this code to the host. It gets you in once.' });
  // No altText: the code is a bearer credential and is never printed.
  pass.setBarcodes({ message: input.credential, format: 'PKBarcodeFormatQR', messageEncoding: 'iso-8859-1' });
  pass.setRelevantDate(input.startsAt);
  pass.setRelevantDates([{
    startDate: new Date(input.startsAt.getTime() - WALLET_RELEVANT_LEAD_MS),
    endDate: input.expiresAt,
  }]);
  if (publicPlace) pass.setLocations({ latitude: input.latitude!, longitude: input.longitude! });
  pass.setExpirationDate(input.expiresAt);
  return pass.getAsBuffer();
}
