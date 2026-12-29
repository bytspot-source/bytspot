import type Stripe from 'stripe';
import type { HostPayoutAccount } from '@prisma/client';
import { config } from '../config';
import { db } from '../lib/db';
import { createRecipientAccount, last4Of, recipientOnboardingUrl, statusFrom, stripeHandle, type PayoutStatus } from '../vendor/payout';

/**
 * Host payouts, through the same hosted Stripe Express onboarding businesses
 * use. No bank detail reaches this API: the host enters it on Stripe's pages,
 * and changes it in the Stripe Express dashboard.
 */

export interface HostPayoutView {
  status: PayoutStatus | 'none';
  last4: string | null;
  detail: string | null;
  /** Party sales are paid out by transfer only while this is on. */
  payoutsLive: boolean;
}

export const HOST_PAYOUT_RETURN_PATH = '/payouts/host/return';
export const HOST_PAYOUT_REFRESH_PATH = '/payouts/host/refresh';
/** A business that started from the app's host card. */
export const BUSINESS_PAYOUT_RETURN_PATH = '/payouts/business/return';
export const BUSINESS_PAYOUT_REFRESH_PATH = '/payouts/business/refresh';

export function hostPayoutView(account: Pick<HostPayoutAccount, 'status' | 'last4' | 'detail'> | null): HostPayoutView {
  return {
    status: account?.status ?? 'none',
    last4: account?.last4 ?? null,
    detail: account?.detail ?? null,
    payoutsLive: config.partyPayoutsEnabled,
  };
}

/**
 * Stripe's refusal when an account id belongs to another platform or to an
 * account Stripe has dropped. Accounts made before Accounts v2 come back like
 * this, and no link can be minted for them.
 */
export function accountNotOnPlatform(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return message.includes('not connected to your platform') || message.includes('does not exist');
}

/**
 * The host's Express account, created on first use.
 *
 * A stored account Stripe no longer recognises is removed first, so the host
 * gets a fresh one instead of a button that fails forever. Nothing was ever
 * paid to such an account: it never finished setup.
 */
export async function ensureHostAccount(userId: string, stripe: Stripe): Promise<string> {
  const existing = await db.hostPayoutAccount.findUnique({ where: { userId }, select: { stripeAccountId: true } });
  if (existing) {
    try {
      await stripe.v2.core.accounts.retrieve(existing.stripeAccountId, { include: ['configuration.recipient'] });
      return existing.stripeAccountId;
    } catch (error) {
      if (!accountNotOnPlatform(error)) throw error;
      await db.hostPayoutAccount.deleteMany({ where: { userId, stripeAccountId: existing.stripeAccountId } });
    }
  }
  const user = await db.user.findFirst({ where: { id: userId, deletedAt: null }, select: { email: true } });
  if (!user) throw new Error('Host account not found.');

  // Bytspot stays the merchant of record for every ticket; the host is paid
  // out of the platform's charge, never charged through their own account.
  const account = {
    id: await createRecipientAccount(stripe, { email: user.email, metadata: { userId, kind: 'party-host' }, idempotencyKey: `host-payout-account-v2:${userId}` }),
  };

  const row = await db.hostPayoutAccount.upsert({
    where: { userId },
    create: { userId, stripeAccountId: account.id, status: 'pending' },
    // A row recreated after a stale account was removed keeps the new account.
    update: { stripeAccountId: account.id, status: 'pending', last4: null, detail: null },
    select: { stripeAccountId: true },
  });
  return row.stripeAccountId;
}

/** Stripe's current view, written back. Unreachable Stripe keeps the stored view. */
export async function refreshHostPayout(userId: string, stripe: Stripe | null = stripeHandle.client()): Promise<HostPayoutView> {
  const stored = await db.hostPayoutAccount.findUnique({ where: { userId } });
  if (!stored || !stripe) return hostPayoutView(stored);
  try {
    const account = await stripe.accounts.retrieve(stored.stripeAccountId);
    const { status, detail } = statusFrom(account);
    const updated = await db.hostPayoutAccount.update({
      where: { userId },
      data: { status, last4: last4Of(account) ?? null, detail: detail ?? null },
    });
    return hostPayoutView(updated);
  } catch {
    return hostPayoutView(stored);
  }
}

/** A single-use onboarding link. Minted per request and never stored. */
export async function hostOnboardingLink(userId: string): Promise<{ url: string } | null> {
  const stripe = stripeHandle.client();
  if (!stripe) return null;
  const account = await ensureHostAccount(userId, stripe);
  const url = await recipientOnboardingUrl(stripe, account, {
    refresh: `${config.publicApiUrl}${HOST_PAYOUT_REFRESH_PATH}`,
    return: `${config.publicApiUrl}${HOST_PAYOUT_RETURN_PATH}`,
  });
  return { url };
}

/** The Stripe Express dashboard, where the host changes their bank. */
export async function hostDashboardLink(userId: string): Promise<{ url: string } | null> {
  const stripe = stripeHandle.client();
  const stored = await db.hostPayoutAccount.findUnique({ where: { userId }, select: { stripeAccountId: true } });
  if (!stripe || !stored) return null;
  const link = await stripe.accounts.createLoginLink(stored.stripeAccountId);
  return { url: link.url };
}

type TicketTierShape = { priceCents?: unknown };

export function partySellsPaidTickets(ticketTiers: unknown): boolean {
  return Array.isArray(ticketTiers)
    && ticketTiers.some((tier) => typeof (tier as TicketTierShape)?.priceCents === 'number' && ((tier as TicketTierShape).priceCents as number) > 0);
}

/**
 * Whether this host may publish a party that sells paid tickets. Free parties
 * never need payouts.
 *
 * REA review 2026-11-10, X1: a finished Stripe Connect onboarding (payouts
 * enabled, nothing overdue) is required whatever PARTY_PAYOUTS_ENABLED says.
 * Bytspot is the merchant of record on these charges, so a seller with no
 * identity check behind them is the case Stripe restricts. Payouts staying
 * off only means transfers wait; it no longer means KYC is skipped.
 */
export async function hostCanSellPaidTickets(userId: string): Promise<boolean> {
  const stored = await db.hostPayoutAccount.findUnique({ where: { userId }, select: { status: true } });
  if (stored?.status === 'active') return true;
  if (!stored) return false;
  return (await refreshHostPayout(userId)).status === 'active';
}
