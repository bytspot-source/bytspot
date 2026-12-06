import { TRPCError } from '@trpc/server';
import { config } from '../config';
import { getRedis } from '../lib/redis';
import { incrementLocalRateLimit, incrementRedisRateLimit } from '../trpc/trpc';
import { attestChallengeIsValid, ATTEST_CHALLENGE_TTL_MS, verifyAppAttestation } from './appAttest';
import { isDisposableEmail } from './disposableEmail';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SignupAttestationInput { keyId: string; attestation: string; challenge: string }
export type SignupAttestation = { outcome: 'verified' } | { outcome: 'absent' } | { outcome: 'invalid'; reason: string };

/** A challenge answers one attestation. Without Redis the five-minute expiry is the only limit. */
async function firstUseOf(challenge: string): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return true;
  try {
    return (await redis.set(`attest-challenge:${challenge}`, '1', 'PX', ATTEST_CHALLENGE_TTL_MS, 'NX')) === 'OK';
  } catch {
    return true;
  }
}

export async function checkSignupAttestation(input: SignupAttestationInput | undefined, now = new Date()): Promise<SignupAttestation> {
  if (!input) return { outcome: 'absent' };
  if (!attestChallengeIsValid(input.challenge, config.jwtSecret, now.getTime())) return { outcome: 'invalid', reason: 'challenge' };
  const result = verifyAppAttestation({ ...input, appIds: config.appAttestAppIds, allowSandbox: config.appAttestAllowSandbox, now });
  if (!result.ok) return { outcome: 'invalid', reason: result.reason };
  if (!(await firstUseOf(input.challenge))) return { outcome: 'invalid', reason: 'replay' };
  return { outcome: 'verified' };
}

/** Counts a sign-up against today's allowance for this network. False once it is spent. */
async function withinDailyAllowance(bucket: 'attested' | 'open', clientKey: string, limit: number): Promise<boolean> {
  const key = `auth:signup-day:${bucket}:${clientKey}`;
  let count: number | null = null;
  const redis = getRedis();
  if (redis) {
    try { count = await incrementRedisRateLimit(redis, `rate-limit:${key}`, DAY_MS); } catch { count = null; }
  }
  if (count === null) count = incrementLocalRateLimit(key, DAY_MS);
  return count !== null && count <= limit;
}

/**
 * Every refusal a sign-up can meet before an account exists: a throwaway
 * inbox, an iOS request without a valid attestation once that is required,
 * and the per-network daily allowance, which is wider for attested devices so
 * a venue's shared wifi does not lock out real guests.
 */
export async function enforceSignupDefences(input: {
  email: string;
  appAttest?: SignupAttestationInput;
  clientKey: string;
  platform?: string;
}): Promise<SignupAttestation> {
  if (isDisposableEmail(input.email)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Use a permanent email address to sign up.' });
  }
  const attestation = await checkSignupAttestation(input.appAttest);
  const verified = attestation.outcome === 'verified';
  if (config.signupRequireAppAttest && input.platform === 'ios' && !verified) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Update Bytspot from the App Store to create an account.' });
  }
  const allowed = verified
    ? await withinDailyAllowance('attested', input.clientKey, config.signupAttestedDailyPerNetwork)
    : await withinDailyAllowance('open', input.clientKey, config.signupUnattestedDailyPerNetwork);
  if (!allowed) {
    throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'Too many new accounts from this network today. Try again tomorrow.' });
  }
  console.info(`[signup] attest=${attestation.outcome}${attestation.outcome === 'invalid' ? ` reason=${attestation.reason}` : ''} platform=${input.platform ?? 'unknown'}`);
  return attestation;
}
