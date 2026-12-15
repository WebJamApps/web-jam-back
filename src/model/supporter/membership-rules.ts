import { isValidEmail } from '#src/lib/email.js';
import {
  MEMBERSHIP_STATUSES,
  type ConfirmedInvoiceRecord,
  type MembershipStatus,
  type MusicMembershipRecord,
} from './membership-schema.js';

export const MEMBERSHIP_CURRENCY = 'usd';

const ELIGIBLE_STATUSES = new Set<MembershipStatus>(['active', 'trialing', 'past_due']);
const OVERLAPPING_SUBSCRIPTION_STATUSES = new Set<MembershipStatus>([
  'active',
  'trialing',
  'past_due',
  'unpaid',
  'paused',
  'incomplete',
]);
const STATUS_SET = new Set<string>(MEMBERSHIP_STATUSES);

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed && isValidEmail(trimmed) ? trimmed : null;
}

export function normalizeMembershipStatus(value: unknown, fallback: MembershipStatus = 'incomplete'): MembershipStatus {
  if (typeof value === 'string' && STATUS_SET.has(value)) {
    return value as MembershipStatus;
  }
  return fallback;
}

export function isOverlappingSubscriptionStatus(status: MembershipStatus): boolean {
  return OVERLAPPING_SUBSCRIPTION_STATUSES.has(status);
}

export function matchesMembershipPrice(priceIds: readonly string[], expectedPriceId: string): boolean {
  const expected = expectedPriceId.trim();
  if (!expected) return false;
  return priceIds.some((id) => id === expected);
}

function parseHttpOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  return parsed.origin;
}

// Checkout return URLs must match an explicit artist-site origin (never wildcard
// `*.pages.dev` or unrelated tenant origins from the general CORS helper).
export function isSafeRedirectUrl(raw: unknown, allowedOrigins: readonly string[]): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const explicitOrigins = new Set(
    allowedOrigins.map(parseHttpOrigin).filter((origin): origin is string => Boolean(origin)),
  );
  if (!explicitOrigins.has(parsed.origin)) return null;
  return parsed.toString();
}

export function isSafePortalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  return parsed.toString();
}

export function effectivePaidThrough(invoices: readonly ConfirmedInvoiceRecord[]): Date | null {
  let latest: Date | null = null;
  for (const invoice of invoices) {
    if (invoice.fullyRefunded || invoice.amountPaid <= 0) continue;
    const end = invoice.periodEnd instanceof Date ? invoice.periodEnd : new Date(invoice.periodEnd);
    if (Number.isNaN(end.getTime())) continue;
    if (!latest || end.getTime() > latest.getTime()) {
      latest = end;
    }
  }
  return latest;
}

export function findCoveringPaidInvoice(
  invoices: readonly ConfirmedInvoiceRecord[],
  now: Date = new Date(),
): ConfirmedInvoiceRecord | null {
  const nowMs = now.getTime();
  let best: ConfirmedInvoiceRecord | null = null;
  let bestEndMs = -1;
  for (const invoice of invoices) {
    if (invoice.fullyRefunded || invoice.amountPaid <= 0) continue;
    const start = invoice.periodStart instanceof Date ? invoice.periodStart : new Date(invoice.periodStart);
    const end = invoice.periodEnd instanceof Date ? invoice.periodEnd : new Date(invoice.periodEnd);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) continue;
    if (end.getTime() <= start.getTime()) continue;
    if (start.getTime() <= nowMs && nowMs < end.getTime() && end.getTime() > bestEndMs) {
      best = invoice;
      bestEndMs = end.getTime();
    }
  }
  return best;
}

export function hasCurrentPaidMembership(
  membership: Pick<MusicMembershipRecord, 'status' | 'endedAt' | 'confirmedInvoices'>,
  now: Date = new Date(),
): boolean {
  if (!ELIGIBLE_STATUSES.has(membership.status)) return false;
  if (membership.endedAt) {
    const ended = membership.endedAt instanceof Date ? membership.endedAt : new Date(membership.endedAt);
    if (!Number.isNaN(ended.getTime()) && ended.getTime() <= now.getTime()) return false;
  }
  return findCoveringPaidInvoice(membership.confirmedInvoices ?? [], now) !== null;
}

export interface MembershipSummary {
  subscriptionId: string;
  customerId: string;
  email: string | null;
  priceId: string;
  status: MembershipStatus;
  isCurrentMember: boolean;
  cancelAtPeriodEnd: boolean;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  canceledAt: string | null;
  endedAt: string | null;
  paymentFailedAt: string | null;
  paymentMethodUpdatedAt: string | null;
  lastReconciledAt: string | null;
  confirmedInvoiceCount: number;
  refundedInvoiceCount: number;
  duplicateCustomerDetected: boolean;
  relatedCustomerIds: string[];
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function summarizeMembership(
  doc: MusicMembershipRecord,
  relatedCustomerIds: readonly string[],
  now: Date = new Date(),
): MembershipSummary {
  const invoices = doc.confirmedInvoices ?? [];
  const paidThrough = effectivePaidThrough(invoices);
  const distinctCustomers = Array.from(new Set(relatedCustomerIds.filter(Boolean))).sort();
  return {
    subscriptionId: doc.stripeSubscriptionId,
    customerId: doc.stripeCustomerId,
    email: doc.email ?? null,
    priceId: doc.priceId,
    status: doc.status,
    isCurrentMember: hasCurrentPaidMembership(doc, now),
    cancelAtPeriodEnd: Boolean(doc.cancelAtPeriodEnd),
    currentPeriodStart: toIso(doc.currentPeriodStart),
    currentPeriodEnd: toIso(paidThrough),
    canceledAt: toIso(doc.canceledAt),
    endedAt: toIso(doc.endedAt),
    paymentFailedAt: toIso(doc.paymentFailedAt),
    paymentMethodUpdatedAt: toIso(doc.paymentMethodUpdatedAt),
    lastReconciledAt: toIso(doc.lastReconciledAt),
    confirmedInvoiceCount: invoices.filter((inv) => !inv.fullyRefunded).length,
    refundedInvoiceCount: invoices.filter((inv) => inv.fullyRefunded).length,
    duplicateCustomerDetected: distinctCustomers.length > 1,
    relatedCustomerIds: distinctCustomers,
  };
}
