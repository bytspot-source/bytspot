import { createHash, createHmac, randomBytes, timingSafeEqual, X509Certificate } from 'crypto';

/**
 * Apple App Attest: the iPhone app proves a sign-up comes from the genuine
 * Bytspot binary on a real Apple device. A script calling the API directly
 * cannot produce an attestation.
 *
 * Verification follows Apple's "Validating apps that connect to your server":
 * certificate chain to Apple's App Attestation root, nonce, key id, app id,
 * counter, environment and credential id. A key is attested once, at sign-up,
 * so no assertion or receipt state is kept.
 */

/** https://www.apple.com/certificateauthority/Apple_App_Attestation_Root_CA.pem
 *  SHA-256 1CB9823BA28BA6AD2D33A006941DE2AE4F513EF1D4E831B9F7E0FA7B6242C932 */
export const APPLE_APP_ATTEST_ROOT_PEM = `-----BEGIN CERTIFICATE-----
MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYw
JAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwK
QXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNa
Fw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlv
biBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9y
bmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdh
NbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9au
Yen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9TgS41o0IwQDAPBgNVHRMBAf8EBTADAQH/
MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYw
CgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn
53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4xDgEgllF7En3VcE3iexZZtKeYnpqtijV
oyFraWVIyd/dganmrduC1bmTBGwD
-----END CERTIFICATE-----`;

const NONCE_EXTENSION_OID = Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 0x08, 0x02]);
const AAGUID_PRODUCTION = Buffer.concat([Buffer.from('appattest'), Buffer.alloc(7)]);
const AAGUID_SANDBOX = Buffer.from('appattestdevelop');
export const ATTEST_CHALLENGE_TTL_MS = 5 * 60_000;

export type AppAttestResult =
  | { ok: true; environment: 'production' | 'sandbox' }
  | { ok: false; reason: string };

/** A short-lived challenge signed with the server secret, so issuing one needs no storage. */
export function issueAttestChallenge(secret: string, now = Date.now()): string {
  const body = `${now}.${randomBytes(16).toString('base64url')}`;
  return `${body}.${createHmac('sha256', secret).update(`attest:${body}`).digest('base64url')}`;
}

export function attestChallengeIsValid(challenge: string, secret: string, now = Date.now()): boolean {
  const parts = challenge.split('.');
  if (parts.length !== 3) return false;
  const [issued, nonce, signature] = parts;
  const expected = createHmac('sha256', secret).update(`attest:${issued}.${nonce}`).digest();
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  const issuedAt = Number(issued);
  return Number.isFinite(issuedAt) && issuedAt <= now + 30_000 && now - issuedAt <= ATTEST_CHALLENGE_TTL_MS;
}

/** The CBOR subset an attestation object uses: integers, byte and text strings, arrays and maps. */
export function decodeCbor(bytes: Buffer): unknown {
  let offset = 0;
  const length = (info: number): number => {
    if (info < 24) return info;
    const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : 0;
    if (!size || offset + size > bytes.length) throw new Error('unsupported CBOR length');
    const value = bytes.readUIntBE(offset, size);
    offset += size;
    return value;
  };
  const item = (depth: number): unknown => {
    if (depth > 8 || offset >= bytes.length) throw new Error('malformed CBOR');
    const head = bytes[offset++];
    const major = head >> 5;
    const count = length(head & 0x1f);
    switch (major) {
      case 0: return count;
      case 1: return -1 - count;
      case 2:
      case 3: {
        if (offset + count > bytes.length) throw new Error('truncated CBOR');
        const slice = bytes.subarray(offset, offset + count);
        offset += count;
        return major === 2 ? Buffer.from(slice) : slice.toString('utf8');
      }
      case 4: return Array.from({ length: count }, () => item(depth + 1));
      case 5: {
        const map = new Map<unknown, unknown>();
        for (let i = 0; i < count; i++) { const key = item(depth + 1); map.set(key, item(depth + 1)); }
        return map;
      }
      default: throw new Error('unsupported CBOR type');
    }
  };
  return item(0);
}

/** Reads one DER element at `offset`: its tag, the content start and the end. */
function der(bytes: Buffer, offset: number): { tag: number; start: number; end: number } {
  const tag = bytes[offset];
  let size = bytes[offset + 1];
  let start = offset + 2;
  if (size & 0x80) {
    const count = size & 0x7f;
    if (count < 1 || count > 3) throw new Error('unsupported DER length');
    size = bytes.readUIntBE(start, count);
    start += count;
  }
  if (start + size > bytes.length) throw new Error('truncated DER');
  return { tag, start, end: start + size };
}

/** The nonce Apple writes into the credential certificate: SEQUENCE { [1] { OCTET STRING } }. */
export function attestationNonce(certificate: Buffer): Buffer | null {
  const at = certificate.indexOf(NONCE_EXTENSION_OID);
  if (at < 0) return null;
  try {
    let next = at + NONCE_EXTENSION_OID.length;
    if (certificate[next] === 0x01) next = der(certificate, next).end;
    const wrapper = der(certificate, next);
    const sequence = der(certificate, wrapper.start);
    const tagged = der(certificate, sequence.start);
    const octets = der(certificate, tagged.start);
    if (wrapper.tag !== 0x04 || sequence.tag !== 0x30 || tagged.tag !== 0xa1 || octets.tag !== 0x04) return null;
    return certificate.subarray(octets.start, octets.end);
  } catch {
    return null;
  }
}

function within(certificate: X509Certificate, now: Date): boolean {
  return new Date(certificate.validFrom) <= now && now <= new Date(certificate.validTo);
}

function rawPublicKey(certificate: X509Certificate): Buffer | null {
  const jwk = certificate.publicKey.export({ format: 'jwk' });
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) return null;
  return Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
}

export function verifyAppAttestation(input: {
  attestation: string;
  keyId: string;
  challenge: string;
  appIds: readonly string[];
  allowSandbox: boolean;
  rootPem?: string;
  now?: Date;
}): AppAttestResult {
  const now = input.now ?? new Date();
  try {
    const object = decodeCbor(Buffer.from(input.attestation, 'base64'));
    if (!(object instanceof Map) || object.get('fmt') !== 'apple-appattest') return { ok: false, reason: 'format' };
    const statement = object.get('attStmt');
    const authData = object.get('authData');
    const chain = statement instanceof Map ? statement.get('x5c') : null;
    if (!Buffer.isBuffer(authData) || !Array.isArray(chain) || chain.length < 2 || !chain.every(Buffer.isBuffer)) return { ok: false, reason: 'format' };

    const credential = new X509Certificate(chain[0]);
    const intermediate = new X509Certificate(chain[1]);
    const root = new X509Certificate(input.rootPem ?? APPLE_APP_ATTEST_ROOT_PEM);
    if (!credential.checkIssued(intermediate) || !credential.verify(intermediate.publicKey)
      || !intermediate.checkIssued(root) || !intermediate.verify(root.publicKey)
      || ![credential, intermediate, root].every((certificate) => within(certificate, now))) {
      return { ok: false, reason: 'chain' };
    }

    const clientDataHash = createHash('sha256').update(input.challenge).digest();
    const nonce = createHash('sha256').update(Buffer.concat([authData, clientDataHash])).digest();
    const certified = attestationNonce(credential.raw);
    if (!certified || !certified.equals(nonce)) return { ok: false, reason: 'nonce' };

    const keyId = Buffer.from(input.keyId, 'base64');
    const publicKey = rawPublicKey(credential);
    if (!publicKey || !createHash('sha256').update(publicKey).digest().equals(keyId)) return { ok: false, reason: 'key' };

    if (authData.length < 55) return { ok: false, reason: 'format' };
    const rpIdHash = authData.subarray(0, 32);
    if (!input.appIds.some((appId) => createHash('sha256').update(appId).digest().equals(rpIdHash))) return { ok: false, reason: 'app' };
    if (authData.readUInt32BE(33) !== 0) return { ok: false, reason: 'counter' };
    const aaguid = authData.subarray(37, 53);
    const environment = aaguid.equals(AAGUID_PRODUCTION) ? 'production' : aaguid.equals(AAGUID_SANDBOX) ? 'sandbox' : null;
    if (!environment || (environment === 'sandbox' && !input.allowSandbox)) return { ok: false, reason: 'environment' };
    const credentialIdLength = authData.readUInt16BE(53);
    if (!authData.subarray(55, 55 + credentialIdLength).equals(keyId)) return { ok: false, reason: 'credential' };

    return { ok: true, environment };
  } catch {
    return { ok: false, reason: 'format' };
  }
}
