import type { Prisma } from '@prisma/client';

/**
 * When guests can open a welcome page: the host turned it on, and Bytspot has
 * approved the business and not paused it. A place paused for new bookings
 * still shows it, because guests may be staying there.
 */
export const OPEN_WELCOME_PAGE = {
  published: true,
  seller: { approvedAt: { not: null }, pausedAt: null, state: { notIn: ['SUSPENDED', 'CLOSED'] } },
  location: { state: { not: 'CLOSED' } },
} satisfies Prisma.VendorWelcomePageWhereInput;
