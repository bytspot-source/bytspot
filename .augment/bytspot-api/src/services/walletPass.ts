import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PKPass } from 'passkit-generator';
import { config } from '../config';

/**
 * Apple Wallet passes, signed with the Pass Type ID certificate. A party pass
 * carries the same attendee credential the app shows as its door QR, so the
 * door scanner admits either one, once.
 */

export const PASS_TYPE_IDENTIFIER = 'pass.com.bytspot.app';
export const APPLE_TEAM_IDENTIFIER = 'MK4J6M36S8';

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

export interface PartyWalletPassInput {
  /** Stable per guest and party, so re-adding replaces the pass instead of duplicating it. */
  serialNumber: string;
  partyId: string;
  title: string;
  startsAt: Date;
  expiresAt: Date;
  /** Named only where the host made the venue public. */
  locationLabel: string | null;
  credential: string;
}

export async function partyWalletPass(input: PartyWalletPassInput): Promise<Buffer> {
  const images = Object.fromEntries(IMAGES.map((name) => [name, readFileSync(join(ASSET_DIR, name))]));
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
  });
  pass.type = 'eventTicket';
  pass.primaryFields.push({ key: 'party', label: 'PARTY', value: input.title });
  pass.secondaryFields.push({
    key: 'starts', label: 'STARTS', value: input.startsAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    dateStyle: 'PKDateStyleMedium', timeStyle: 'PKDateStyleShort',
  });
  if (input.locationLabel) pass.auxiliaryFields.push({ key: 'where', label: 'WHERE', value: input.locationLabel });
  pass.backFields.push({ key: 'door', label: 'At the door', value: 'Show this code to the host. It gets you in once.' });
  // No altText: the code is a bearer credential and is never printed.
  pass.setBarcodes({ message: input.credential, format: 'PKBarcodeFormatQR', messageEncoding: 'iso-8859-1' });
  pass.setRelevantDate(input.startsAt);
  pass.setExpirationDate(input.expiresAt);
  return pass.getAsBuffer();
}
