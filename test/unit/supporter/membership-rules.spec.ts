import { describe, it, expect } from 'vitest';
import {
  effectivePaidThrough,
  hasCurrentPaidMembership,
  isSafePortalUrl,
  isSafeRedirectUrl,
  matchesMembershipPrice,
  normalizeEmail,
  normalizeMembershipStatus,
  summarizeMembership,
} from '#src/model/supporter/membership-rules.js';
import type { ConfirmedInvoiceRecord, MusicMembershipRecord } from '#src/model/supporter/membership-schema.js';

function makeInvoice(overrides: Partial<ConfirmedInvoiceRecord> = {}): ConfirmedInvoiceRecord {
  return {
    invoiceId: 'in_fixture_1',
    amountPaid: 500,
    currency: 'usd',
    periodStart: new Date('2026-01-01T00:00:00.000Z'),
    periodEnd: new Date('2026-02-01T00:00:00.000Z'),
    paidAt: new Date('2026-01-01T00:00:05.000Z'),
    chargeId: 'ch_fixture_1',
    paymentIntentId: 'pi_fixture_1',
    refundedAmount: 0,
    refundedAt: null,
    fullyRefunded: false,
    ...overrides,
  };
}

function makeMembership(overrides: Partial<MusicMembershipRecord> = {}): MusicMembershipRecord {
  return {
    stripeSubscriptionId: 'sub_fixture_1',
    stripeCustomerId: 'cus_fixture_1',
    email: 'fan@example.test',
    priceId: 'price_fixture_monthly',
    status: 'active',
    cancelAtPeriodEnd: false,
    currentPeriodStart: new Date('2026-01-01T00:00:00.000Z'),
    currentPeriodEnd: new Date('2026-02-01T00:00:00.000Z'),
    canceledAt: null,
    endedAt: null,
    paymentFailedAt: null,
    lastFailureInvoiceId: null,
    defaultPaymentMethodId: 'pm_fixture_1',
    paymentMethodUpdatedAt: null,
    lastEventCreated: 1767225600,
    lastEventId: 'evt_fixture_1',
    lastReconciledAt: null,
    checkoutSessionIds: ['cs_fixture_1'],
    processedEventIds: ['evt_fixture_1'],
    confirmedInvoices: [makeInvoice()],
    ...overrides,
  };
}

describe('supporter membership rules', () => {
  it('normalizes valid emails and rejects invalid values', () => {
    expect(normalizeEmail('  Fan@Example.Test ')).toBe('fan@example.test');
    expect(normalizeEmail('not-an-email')).toBeNull();
    expect(normalizeEmail('')).toBeNull();
    expect(normalizeEmail(null)).toBeNull();
  });

  it('normalizes known Stripe statuses and falls back for unknown ones', () => {
    expect(normalizeMembershipStatus('active')).toBe('active');
    expect(normalizeMembershipStatus('past_due')).toBe('past_due');
    expect(normalizeMembershipStatus('unknown_status', 'incomplete')).toBe('incomplete');
    expect(normalizeMembershipStatus(42)).toBe('incomplete');
  });

  it('matches only the configured membership price ID', () => {
    expect(matchesMembershipPrice(['price_other', 'price_monthly'], 'price_monthly')).toBe(true);
    expect(matchesMembershipPrice(['price_other'], 'price_monthly')).toBe(false);
    expect(matchesMembershipPrice(['price_monthly'], '   ')).toBe(false);
  });

  it('allows redirect URLs only on allowed origins and rejects credentials or other protocols', () => {
    const allowed = ['http://localhost:7878', 'https://joshuamariasherman.example'];
    expect(isSafeRedirectUrl('http://localhost:7878/support?done=1', allowed)).toBe('http://localhost:7878/support?done=1');
    expect(isSafeRedirectUrl('https://timshermanmusic.com/thanks', allowed)).toBe('https://timshermanmusic.com/thanks');
    expect(isSafeRedirectUrl('https://evil.example/steal', allowed)).toBeNull();
    expect(isSafeRedirectUrl('javascript:alert(1)', allowed)).toBeNull();
    expect(isSafeRedirectUrl('http://user:pass@localhost:7878/support', allowed)).toBeNull();
    expect(isSafeRedirectUrl('not a url', allowed)).toBeNull();
    expect(isSafeRedirectUrl('', allowed)).toBeNull();
  });

  it('requires https without embedded credentials for the Stripe portal URL', () => {
    expect(isSafePortalUrl('https://billing.stripe.com/p/login/fixture')).toBe('https://billing.stripe.com/p/login/fixture');
    expect(isSafePortalUrl('http://billing.stripe.com/p/login/fixture')).toBeNull();
    expect(isSafePortalUrl('https://user:pass@billing.stripe.com/p/login/fixture')).toBeNull();
    expect(isSafePortalUrl('')).toBeNull();
    expect(isSafePortalUrl('bad-url')).toBeNull();
  });

  it('computes effectivePaidThrough from non-fully-refunded positive invoices only', () => {
    const jan = makeInvoice({
      invoiceId: 'in_1',
      periodEnd: new Date('2026-02-01T00:00:00.000Z'),
    });
    const febRefunded = makeInvoice({
      invoiceId: 'in_2',
      periodEnd: new Date('2026-03-01T00:00:00.000Z'),
      fullyRefunded: true,
      refundedAmount: 500,
    });
    const marZero = makeInvoice({
      invoiceId: 'in_3',
      amountPaid: 0,
      periodEnd: new Date('2026-04-01T00:00:00.000Z'),
    });
    expect(effectivePaidThrough([jan, febRefunded, marZero])?.toISOString()).toBe('2026-02-01T00:00:00.000Z');
    expect(effectivePaidThrough([febRefunded, marZero])).toBeNull();
  });

  it('evaluates hasCurrentPaidMembership across active, cancel-at-period-end, ended, past_due, and refunded states', () => {
    const midJan = new Date('2026-01-15T12:00:00.000Z');
    const febExact = new Date('2026-02-01T00:00:00.000Z');

    // Active with confirmed paid invoice covering now
    expect(hasCurrentPaidMembership(makeMembership(), midJan)).toBe(true);
    // Active with cancelAtPeriodEnd remains eligible until periodEnd, then expires
    expect(hasCurrentPaidMembership(makeMembership({ cancelAtPeriodEnd: true }), midJan)).toBe(true);
    expect(hasCurrentPaidMembership(makeMembership({ cancelAtPeriodEnd: true }), febExact)).toBe(false);
    // No confirmed invoice (checkout return alone) grants no membership
    expect(hasCurrentPaidMembership(makeMembership({ confirmedInvoices: [] }), midJan)).toBe(false);
    // Immediate cancellation revokes immediately even before periodEnd
    expect(hasCurrentPaidMembership(makeMembership({ status: 'canceled', endedAt: midJan }), midJan)).toBe(false);
    // Future endedAt does not revoke early, past endedAt does
    expect(hasCurrentPaidMembership(makeMembership({ endedAt: new Date('2026-01-10T00:00:00.000Z') }), midJan)).toBe(false);
    // Unpaid/incomplete/paused are never eligible
    expect(hasCurrentPaidMembership(makeMembership({ status: 'unpaid' }), midJan)).toBe(false);
    expect(hasCurrentPaidMembership(makeMembership({ status: 'incomplete' }), midJan)).toBe(false);
    expect(hasCurrentPaidMembership(makeMembership({ status: 'paused' }), midJan)).toBe(false);
    // Past due with expired period is not eligible
    expect(hasCurrentPaidMembership(makeMembership({ status: 'past_due' }), febExact)).toBe(false);
    // Full refund revokes immediately
    expect(hasCurrentPaidMembership(
      makeMembership({ confirmedInvoices: [makeInvoice({ fullyRefunded: true, refundedAmount: 500 })] }),
      midJan,
    )).toBe(false);
  });

  it('summarizes membership state and duplicate customer detection cleanly', () => {
    const summary = summarizeMembership(
      makeMembership({
        confirmedInvoices: [
          makeInvoice({ invoiceId: 'in_1' }),
          makeInvoice({ invoiceId: 'in_2', fullyRefunded: true, refundedAmount: 500 }),
        ],
      }),
      ['cus_fixture_2', 'cus_fixture_1', 'cus_fixture_1'],
      new Date('2026-01-15T00:00:00.000Z'),
    );
    expect(summary.isCurrentMember).toBe(true);
    expect(summary.confirmedInvoiceCount).toBe(1);
    expect(summary.refundedInvoiceCount).toBe(1);
    expect(summary.duplicateCustomerDetected).toBe(true);
    expect(summary.relatedCustomerIds).toEqual(['cus_fixture_1', 'cus_fixture_2']);
    expect(summary.currentPeriodEnd).toBe('2026-02-01T00:00:00.000Z');
  });
});
