import crypto from 'node:crypto';
import express from 'express';
import mongoose from 'mongoose';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import app from '#src/index.js';
import authUtils from '#src/auth/authUtils.js';
import userModel from '#src/model/user/user-facade.js';
import subscribers from '#src/model/subscriber/subscriber-facade.js';
import musicMembershipModel from '#src/model/supporter/membership-schema.js';
import { MembershipService, type SupporterConfig } from '#src/model/supporter/membership-service.js';
import { SupporterController } from '#src/model/supporter/supporter-controller.js';
import { createSupporterRouter } from '#src/model/supporter/supporter-router.js';
import { createAdminSupporterRouter } from '#src/model/supporter/admin-supporter-router.js';
import {
  StripeApiError,
  type CreateCheckoutSessionParams,
  type StripeCharge,
  type StripeCustomer,
  type StripeEvent,
  type StripeInvoice,
  type StripeMembershipClient,
  type StripeSubscription,
} from '#src/model/supporter/stripe-client.js';
import request from '../../helpers/api.js';

const WEBHOOK_SECRET = 'whsec_fixture_membership_router_secret';
const PRICE_ID = 'price_fixture_monthly_5usd';
const OTHER_PRICE_ID = 'price_fixture_other_product';
const PORTAL_URL = 'https://billing.stripe.com/p/login/fixture_portal';
const ALLOWED_ORIGIN = 'http://localhost:7878';

function signStripe(rawPayload: string, timestamp: number): string {
  const digest = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${timestamp}.${rawPayload}`, 'utf8')
    .digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

class FakeStripeClient implements StripeMembershipClient {
  customers: StripeCustomer[] = [];

  subscriptions = new Map<string, StripeSubscription>();

  invoicesBySub = new Map<string, StripeInvoice[]>();

  charges = new Map<string, StripeCharge>();

  checkoutCalls: CreateCheckoutSessionParams[] = [];

  private checkoutCounter = 0;

  createCheckoutSession(params: CreateCheckoutSessionParams): Promise<{ id: string; url: string }> {
    this.checkoutCalls.push(params);
    this.checkoutCounter += 1;
    const id = `cs_fixture_${this.checkoutCounter}`;
    return Promise.resolve({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
  }

  listCustomersByEmail(email: string): Promise<StripeCustomer[]> {
    const normalized = email.trim().toLowerCase();
    return Promise.resolve(this.customers.filter((c) => (c.email ?? '').toLowerCase() === normalized));
  }

  listSubscriptionsByCustomer(customerId: string): Promise<StripeSubscription[]> {
    return Promise.resolve(
      Array.from(this.subscriptions.values()).filter((s) => (
        typeof s.customer === 'string' ? s.customer === customerId : s.customer.id === customerId
      )),
    );
  }

  listInvoicesBySubscription(subscriptionId: string): Promise<StripeInvoice[]> {
    return Promise.resolve(this.invoicesBySub.get(subscriptionId) ?? []);
  }

  retrieveSubscription(subscriptionId: string): Promise<StripeSubscription> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return Promise.reject(new StripeApiError(404, 'Subscription not found'));
    return Promise.resolve(sub);
  }

  retrieveInvoice(invoiceId: string): Promise<StripeInvoice> {
    for (const list of this.invoicesBySub.values()) {
      const match = list.find((inv) => inv.id === invoiceId);
      if (match) return Promise.resolve(match);
    }
    return Promise.reject(new StripeApiError(404, 'Invoice not found'));
  }

  retrieveCharge(chargeId: string): Promise<StripeCharge> {
    const charge = this.charges.get(chargeId);
    if (!charge) return Promise.reject(new StripeApiError(404, 'Charge not found'));
    return Promise.resolve(charge);
  }
}

function makeSubscription(overrides: Partial<StripeSubscription> = {}): StripeSubscription {
  return {
    id: 'sub_fixture_1',
    customer: 'cus_fixture_1',
    status: 'active',
    cancel_at_period_end: false,
    current_period_start: Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000),
    current_period_end: Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000),
    canceled_at: null,
    ended_at: null,
    default_payment_method: 'pm_card_initial',
    items: { data: [{ price: { id: PRICE_ID } }] },
    ...overrides,
  };
}

function makeInvoice(overrides: Partial<StripeInvoice> = {}): StripeInvoice {
  const start = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);
  const end = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);
  return {
    id: 'in_fixture_m1',
    customer: 'cus_fixture_1',
    customer_email: 'supporter@example.test',
    subscription: 'sub_fixture_1',
    status: 'paid',
    amount_paid: 500,
    currency: 'usd',
    period_start: start,
    period_end: end,
    charge: 'ch_fixture_m1',
    payment_intent: 'pi_fixture_m1',
    status_transitions: { paid_at: start + 5 },
    lines: {
      data: [{
        price: { id: PRICE_ID },
        period: { start, end },
      }],
    },
    ...overrides,
  };
}

function makeTestHarness(initialNow = new Date('2026-01-15T12:00:00.000Z')) {
  let currentNow = new Date(initialNow);
  const stripe = new FakeStripeClient();
  let config: SupporterConfig = {
    stripeSecretKey: 'sk_test_fixture',
    stripeWebhookSecret: WEBHOOK_SECRET,
    membershipPriceId: PRICE_ID,
    portalUrl: PORTAL_URL,
  };
  let stripeEnabled = true;

  const service = new MembershipService({
    model: musicMembershipModel,
    getConfig: () => config,
    getStripeClient: () => (stripeEnabled ? stripe : null),
    now: () => currentNow,
  });
  const controller = new SupporterController({
    service,
    getConfig: () => config,
    getAllowedOrigins: () => [ALLOWED_ORIGIN],
    now: () => currentNow,
  });

  const testApp = express();
  testApp.use(['/supporter', '/admin/supporter'], (_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  testApp.use('/supporter/webhook', express.raw({ type: 'application/json', limit: '1mb' }));
  testApp.use(express.json({ limit: '1mb' }));
  testApp.use('/supporter', createSupporterRouter(controller));
  testApp.use('/admin/supporter', createAdminSupporterRouter(controller));

  const postWebhook = (event: StripeEvent) => {
    const raw = JSON.stringify(event, null, 2);
    const ts = Math.floor(currentNow.getTime() / 1000);
    return request(testApp)
      .post('/supporter/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', signStripe(raw, ts))
      .send(raw);
  };

  return {
    testApp,
    stripe,
    service,
    postWebhook,
    setNow: (next: Date) => { currentNow = new Date(next); },
    getNow: () => currentNow,
    setConfig: (patch: Partial<SupporterConfig>) => { config = { ...config, ...patch }; },
    setStripeEnabled: (enabled: boolean) => { stripeEnabled = enabled; },
  };
}

describe('Supporter monthly membership (database-backed)', () => {
  let adminToken = '';
  let userToken = '';

  beforeAll(async () => {
    await vi.waitFor(() => {
      if (mongoose.connection.readyState !== 1) throw new Error('MongoDB not connected yet');
    }, { timeout: 10000 });
    await musicMembershipModel.createIndexes();
    await userModel.Schema.deleteMany({ email: { $in: ['supporter-admin@example.test', 'supporter-user@example.test'] } });
    const adminUser = await userModel.create({
      email: 'supporter-admin@example.test',
      name: 'Supporter Admin',
      userType: 'JaM-admin',
    });
    const plainUser = await userModel.create({
      email: 'supporter-user@example.test',
      name: 'Regular User',
      userType: 'User',
    });
    adminToken = authUtils.createJWT({ _id: String(adminUser._id) });
    userToken = authUtils.createJWT({ _id: String(plainUser._id) });
  });

  beforeEach(async () => {
    await musicMembershipModel.deleteMany({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves raw webhook bytes and sets private cache/referrer headers on the main Express app', async () => {
    const origSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const origPrice = process.env.STRIPE_SUPPORTER_PRICE_ID;
    const origPortal = process.env.STRIPE_SUPPORTER_PORTAL_URL;
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.STRIPE_SUPPORTER_PRICE_ID = PRICE_ID;
    process.env.STRIPE_SUPPORTER_PORTAL_URL = PORTAL_URL;

    try {
      // Pretty-printed JSON with extra whitespace proves signature verification ran on raw bytes, not re-serialized JSON.
      const nowUnix = Math.floor(Date.now() / 1000);
      const rawEvent = JSON.stringify({
        id: 'evt_main_app_1',
        type: 'checkout.session.completed',
        created: nowUnix,
        data: {
          object: {
            id: 'cs_main_1',
            mode: 'subscription',
            customer: 'cus_main_1',
            subscription: 'sub_main_1',
            customer_details: { email: 'mainapp@example.test' },
            metadata: { webjam_product: 'monthly_membership' },
          },
        },
      }, null, 2);

      const res = await request(app)
        .post('/supporter/webhook')
        .set('Content-Type', 'application/json')
        .set('Stripe-Signature', signStripe(rawEvent, nowUnix))
        .send(rawEvent);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ received: true, handled: true, outcome: 'applied' });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');

      const badSigRes = await request(app)
        .post('/supporter/webhook')
        .set('Content-Type', 'application/json')
        .set('Stripe-Signature', `t=${nowUnix},v1=${'a'.repeat(64)}`)
        .send(rawEvent);
      expect(badSigRes.status).toBe(400);

      const portalRes = await request(app).post('/supporter/membership/portal').send({});
      expect(portalRes.status).toBe(200);
      expect(portalRes.body).toEqual({ url: PORTAL_URL });
      expect(portalRes.headers['cache-control']).toBe('no-store');

      const adminRes = await request(app)
        .get('/admin/supporter/memberships')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminRes.status).toBe(200);
      expect(adminRes.headers['cache-control']).toBe('no-store');
      expect(adminRes.body.memberships).toHaveLength(1);
    } finally {
      if (origSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
      else process.env.STRIPE_WEBHOOK_SECRET = origSecret;
      if (origPrice === undefined) delete process.env.STRIPE_SUPPORTER_PRICE_ID;
      else process.env.STRIPE_SUPPORTER_PRICE_ID = origPrice;
      if (origPortal === undefined) delete process.env.STRIPE_SUPPORTER_PORTAL_URL;
      else process.env.STRIPE_SUPPORTER_PORTAL_URL = origPortal;
    }
  });

  it('handles full membership lifecycle: checkout return grants no period, invoice confirms, renewal advances once, replay is idempotent', async () => {
    const h = makeTestHarness(new Date('2026-01-10T12:00:00.000Z'));
    const subscribersBefore = await subscribers.Schema.countDocuments({});

    // 1. Start checkout with duplicate submission using same email -> same derived Idempotency-Key
    const firstCheckout = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        email: 'Supporter@Example.Test',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(firstCheckout.status).toBe(201);
    expect(firstCheckout.body.reusedCustomer).toBe(false);

    const dupCheckout = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        email: 'supporter@example.test',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(dupCheckout.status).toBe(201);
    expect(h.stripe.checkoutCalls[0].idempotencyKey).toBe(h.stripe.checkoutCalls[1].idempotencyKey);
    expect(h.stripe.checkoutCalls[0].priceId).toBe(PRICE_ID);

    // 2. Checkout return alone grants NO paid period
    const checkoutEvt: StripeEvent = {
      id: 'evt_checkout_1',
      type: 'checkout.session.completed',
      created: Math.floor(new Date('2026-01-01T00:00:01.000Z').getTime() / 1000),
      data: {
        object: {
          id: 'cs_fixture_1',
          mode: 'subscription',
          customer: 'cus_fixture_1',
          subscription: 'sub_fixture_1',
          customer_details: { email: 'supporter@example.test' },
          metadata: { webjam_product: 'monthly_membership' },
        },
      },
    };
    const rCheckout = await h.postWebhook(checkoutEvt);
    expect(rCheckout.status).toBe(200);
    expect(rCheckout.body.outcome).toBe('applied');

    let listRes = await request(h.testApp)
      .get('/admin/supporter/memberships?email=supporter@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.body.memberships[0]).toMatchObject({
      subscriptionId: 'sub_fixture_1',
      status: 'incomplete',
      isCurrentMember: false,
      currentPeriodEnd: null,
      confirmedInvoiceCount: 0,
    });

    // 3. First confirmed paid invoice activates Month 1
    const m1Invoice = makeInvoice();
    const paidEvt1: StripeEvent = {
      id: 'evt_inv_paid_m1',
      type: 'invoice.paid',
      created: Math.floor(new Date('2026-01-01T00:00:05.000Z').getTime() / 1000),
      data: { object: m1Invoice as unknown as Record<string, unknown> },
    };
    const rPaid1 = await h.postWebhook(paidEvt1);
    expect(rPaid1.status).toBe(200);
    expect(rPaid1.body.outcome).toBe('applied');

    // Exact webhook event replay -> duplicate-event no-op
    const rReplay = await h.postWebhook(paidEvt1);
    expect(rReplay.status).toBe(200);
    expect(rReplay.body.outcome).toBe('duplicate-event');

    // Different event ID carrying the SAME invoice (invoice.payment_succeeded) -> duplicate-invoice no-op
    const rSameInvoice = await h.postWebhook({
      id: 'evt_inv_succeeded_m1_dup',
      type: 'invoice.payment_succeeded',
      created: Math.floor(new Date('2026-01-01T00:00:06.000Z').getTime() / 1000),
      data: { object: m1Invoice as unknown as Record<string, unknown> },
    });
    expect(rSameInvoice.status).toBe(200);
    expect(rSameInvoice.body.outcome).toBe('duplicate-invoice');

    // Duplicate checkout while active returns 409 already_active without calling Stripe createCheckoutSession
    const callsBeforeConflict = h.stripe.checkoutCalls.length;
    const conflictRes = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        email: 'supporter@example.test',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body).toMatchObject({ code: 'already_active', manageUrl: PORTAL_URL });
    expect(h.stripe.checkoutCalls.length).toBe(callsBeforeConflict);

    // 4. Month 2 renewal advances currentPeriodEnd once
    h.setNow(new Date('2026-02-02T12:00:00.000Z'));
    const m2Start = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);
    const m2End = Math.floor(new Date('2026-03-01T00:00:00.000Z').getTime() / 1000);
    const m2Invoice = makeInvoice({
      id: 'in_fixture_m2',
      charge: 'ch_fixture_m2',
      payment_intent: 'pi_fixture_m2',
      period_start: m2Start,
      period_end: m2End,
      status_transitions: { paid_at: m2Start + 5 },
      lines: { data: [{ price: { id: PRICE_ID }, period: { start: m2Start, end: m2End } }] },
    });
    const rPaid2 = await h.postWebhook({
      id: 'evt_inv_paid_m2',
      type: 'invoice.paid',
      created: m2Start + 5,
      data: { object: m2Invoice as unknown as Record<string, unknown> },
    });
    expect(rPaid2.status).toBe(200);
    expect(rPaid2.body.outcome).toBe('applied');

    listRes = await request(h.testApp)
      .get('/admin/supporter/memberships?email=supporter@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.body.memberships[0]).toMatchObject({
      status: 'active',
      isCurrentMember: true,
      currentPeriodEnd: '2026-03-01T00:00:00.000Z',
      confirmedInvoiceCount: 2,
    });

    // Subscribers collection remains completely untouched
    expect(await subscribers.Schema.countDocuments({})).toBe(subscribersBefore);
  });

  it('handles payment failure without granting a new period, then restores active status on recovery', async () => {
    const h = makeTestHarness(new Date('2026-01-15T12:00:00.000Z'));
    await h.postWebhook({
      id: 'evt_m1_paid',
      type: 'invoice.paid',
      created: Math.floor(new Date('2026-01-01T00:00:05.000Z').getTime() / 1000),
      data: { object: makeInvoice() as unknown as Record<string, unknown> },
    });

    // Renewal payment fails on Feb 1 -> status past_due, no new paid period granted
    h.setNow(new Date('2026-02-01T01:00:00.000Z'));
    const failTs = Math.floor(new Date('2026-02-01T00:05:00.000Z').getTime() / 1000);
    const failInvoice = makeInvoice({
      id: 'in_fixture_m2_failed',
      status: 'open',
      amount_paid: 0,
      period_start: failTs,
      period_end: Math.floor(new Date('2026-03-01T00:00:00.000Z').getTime() / 1000),
      lines: {
        data: [{
          price: { id: PRICE_ID },
          period: { start: failTs, end: Math.floor(new Date('2026-03-01T00:00:00.000Z').getTime() / 1000) },
        }],
      },
    });
    const rFail = await h.postWebhook({
      id: 'evt_m2_failed',
      type: 'invoice.payment_failed',
      created: failTs,
      data: { object: failInvoice as unknown as Record<string, unknown> },
    });
    expect(rFail.status).toBe(200);

    let res = await request(h.testApp)
      .get('/admin/supporter/memberships?status=past_due')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.body.memberships[0]).toMatchObject({
      status: 'past_due',
      isCurrentMember: false,
      currentPeriodEnd: '2026-02-01T00:00:00.000Z',
      confirmedInvoiceCount: 1,
    });
    expect(res.body.memberships[0].paymentFailedAt).not.toBeNull();

    // Payment method change updates paymentMethodUpdatedAt without altering paid period
    const pmTs = Math.floor(new Date('2026-02-02T10:00:00.000Z').getTime() / 1000);
    h.setNow(new Date('2026-02-02T10:01:00.000Z'));
    const rPm = await h.postWebhook({
      id: 'evt_pm_updated',
      type: 'customer.updated',
      created: pmTs,
      data: {
        object: {
          id: 'cus_fixture_1',
          email: 'supporter@example.test',
          invoice_settings: { default_payment_method: 'pm_card_new' },
        },
      },
    });
    expect(rPm.status).toBe(200);

    // Recovery invoice succeeds on Feb 2 -> restores active status & clears paymentFailedAt
    const recTs = Math.floor(new Date('2026-02-02T10:05:00.000Z').getTime() / 1000);
    const m2Start = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);
    const m2End = Math.floor(new Date('2026-03-01T00:00:00.000Z').getTime() / 1000);
    const rRecover = await h.postWebhook({
      id: 'evt_m2_recovered',
      type: 'invoice.paid',
      created: recTs,
      data: {
        object: makeInvoice({
          id: 'in_fixture_m2_failed',
          status: 'paid',
          amount_paid: 500,
          charge: 'ch_fixture_m2_rec',
          payment_intent: 'pi_fixture_m2_rec',
          period_start: m2Start,
          period_end: m2End,
          lines: { data: [{ price: { id: PRICE_ID }, period: { start: m2Start, end: m2End } }] },
        }) as unknown as Record<string, unknown>,
      },
    });
    expect(rRecover.status).toBe(200);

    res = await request(h.testApp)
      .get('/admin/supporter/memberships?email=supporter@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.body.memberships[0]).toMatchObject({
      status: 'active',
      isCurrentMember: true,
      currentPeriodEnd: '2026-03-01T00:00:00.000Z',
      paymentFailedAt: null,
      confirmedInvoiceCount: 2,
    });
    expect(res.body.memberships[0].paymentMethodUpdatedAt).not.toBeNull();
  });

  it('keeps cancel-at-period-end active until period end, ends immediate cancellation and full refund immediately, and preserves partial refunds', async () => {
    const h = makeTestHarness(new Date('2026-01-15T12:00:00.000Z'));
    await h.postWebhook({
      id: 'evt_c_paid',
      type: 'invoice.paid',
      created: Math.floor(new Date('2026-01-01T00:00:05.000Z').getTime() / 1000),
      data: { object: makeInvoice() as unknown as Record<string, unknown> },
    });

    // Cancel at period end keeps membership active during Jan
    await h.postWebhook({
      id: 'evt_c_cancel_end',
      type: 'customer.subscription.updated',
      created: Math.floor(new Date('2026-01-15T12:00:00.000Z').getTime() / 1000),
      data: {
        object: makeSubscription({
          status: 'active',
          cancel_at_period_end: true,
          canceled_at: Math.floor(new Date('2026-01-15T12:00:00.000Z').getTime() / 1000),
        }) as unknown as Record<string, unknown>,
      },
    });

    let res = await request(h.testApp)
      .get('/admin/supporter/memberships?email=supporter@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.body.memberships[0]).toMatchObject({
      status: 'active',
      cancelAtPeriodEnd: true,
      isCurrentMember: true,
    });

    // Advance simulated clock to periodEnd -> automatically no longer a current member
    h.setNow(new Date('2026-02-01T00:00:00.000Z'));
    res = await request(h.testApp)
      .get('/admin/supporter/memberships?email=supporter@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.body.memberships[0].isCurrentMember).toBe(false);

    // Move clock back to Jan 20 and test partial vs full refund
    h.setNow(new Date('2026-01-20T12:00:00.000Z'));
    await h.postWebhook({
      id: 'evt_partial_refund',
      type: 'charge.refunded',
      created: Math.floor(new Date('2026-01-20T12:00:00.000Z').getTime() / 1000),
      data: {
        object: {
          id: 'ch_fixture_m1',
          amount: 500,
          amount_refunded: 200,
          refunded: false,
        },
      },
    });
    res = await request(h.testApp)
      .get('/admin/supporter/memberships?email=supporter@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.body.memberships[0]).toMatchObject({
      isCurrentMember: true,
      confirmedInvoiceCount: 1,
      refundedInvoiceCount: 0,
    });

    // Full refund revokes membership immediately
    await h.postWebhook({
      id: 'evt_full_refund',
      type: 'charge.refunded',
      created: Math.floor(new Date('2026-01-20T12:05:00.000Z').getTime() / 1000),
      data: {
        object: {
          id: 'ch_fixture_m1',
          amount: 500,
          amount_refunded: 500,
          refunded: true,
        },
      },
    });
    res = await request(h.testApp)
      .get('/admin/supporter/memberships?email=supporter@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.body.memberships[0]).toMatchObject({
      isCurrentMember: false,
      currentPeriodEnd: null,
      confirmedInvoiceCount: 0,
      refundedInvoiceCount: 1,
    });

    // Separate subscription: immediate cancellation revokes immediately even before period end
    await h.postWebhook({
      id: 'evt_imm_paid',
      type: 'invoice.paid',
      created: Math.floor(new Date('2026-01-01T00:00:05.000Z').getTime() / 1000),
      data: {
        object: makeInvoice({
          id: 'in_imm_1',
          subscription: 'sub_imm_1',
          customer: 'cus_imm_1',
          customer_email: 'immediate@example.test',
          charge: 'ch_imm_1',
          payment_intent: 'pi_imm_1',
        }) as unknown as Record<string, unknown>,
      },
    });
    await h.postWebhook({
      id: 'evt_imm_deleted',
      type: 'customer.subscription.deleted',
      created: Math.floor(new Date('2026-01-20T12:10:00.000Z').getTime() / 1000),
      data: {
        object: makeSubscription({
          id: 'sub_imm_1',
          customer: 'cus_imm_1',
          status: 'canceled',
          ended_at: Math.floor(new Date('2026-01-20T12:10:00.000Z').getTime() / 1000),
        }) as unknown as Record<string, unknown>,
      },
    });
    const immRes = await request(h.testApp)
      .get('/admin/supporter/memberships?email=immediate@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(immRes.body.memberships[0]).toMatchObject({
      status: 'canceled',
      isCurrentMember: false,
    });
  });

  it('reconciles out-of-order and delayed events against Stripe without regressing newer state', async () => {
    const h = makeTestHarness(new Date('2026-01-20T12:00:00.000Z'));
    const canceledTs = Math.floor(new Date('2026-01-20T11:00:00.000Z').getTime() / 1000);
    const activeTs = Math.floor(new Date('2026-01-10T11:00:00.000Z').getTime() / 1000);

    h.stripe.subscriptions.set('sub_ooo_1', makeSubscription({
      id: 'sub_ooo_1',
      customer: 'cus_ooo_1',
      status: 'canceled',
      ended_at: canceledTs,
      canceled_at: canceledTs,
    }));
    h.stripe.invoicesBySub.set('sub_ooo_1', [
      makeInvoice({
        id: 'in_ooo_1',
        subscription: 'sub_ooo_1',
        customer: 'cus_ooo_1',
        customer_email: 'ooo@example.test',
        charge: 'ch_ooo_1',
        payment_intent: 'pi_ooo_1',
      }),
    ]);

    // 1. Newer subscription.deleted arrives first
    await h.postWebhook({
      id: 'evt_ooo_del',
      type: 'customer.subscription.deleted',
      created: canceledTs,
      data: {
        object: makeSubscription({
          id: 'sub_ooo_1',
          customer: 'cus_ooo_1',
          status: 'canceled',
          ended_at: canceledTs,
        }) as unknown as Record<string, unknown>,
      },
    });

    // 2. Older subscription.updated (status: active) arrives later -> reconciles with Stripe and stays canceled!
    const staleRes = await h.postWebhook({
      id: 'evt_ooo_old_active',
      type: 'customer.subscription.updated',
      created: activeTs,
      data: {
        object: makeSubscription({
          id: 'sub_ooo_1',
          customer: 'cus_ooo_1',
          status: 'active',
        }) as unknown as Record<string, unknown>,
      },
    });
    expect(staleRes.status).toBe(200);
    expect(staleRes.body.outcome).toBe('reconciled');

    const checkRes = await request(h.testApp)
      .get('/admin/supporter/memberships?email=ooo@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(checkRes.body.memberships[0]).toMatchObject({
      subscriptionId: 'sub_ooo_1',
      status: 'canceled',
      isCurrentMember: false,
      confirmedInvoiceCount: 1,
    });

    // 3. Out-of-order charge.refunded arriving BEFORE invoice.paid reconciles subscription and marks refund
    h.stripe.subscriptions.set('sub_ooo_ref', makeSubscription({
      id: 'sub_ooo_ref',
      customer: 'cus_ooo_ref',
      status: 'active',
    }));
    h.stripe.invoicesBySub.set('sub_ooo_ref', [
      makeInvoice({
        id: 'in_ooo_ref',
        subscription: 'sub_ooo_ref',
        customer: 'cus_ooo_ref',
        customer_email: 'oooref@example.test',
        charge: 'ch_ooo_ref',
        payment_intent: 'pi_ooo_ref',
      }),
    ]);
    h.stripe.charges.set('ch_ooo_ref', {
      id: 'ch_ooo_ref',
      invoice: 'in_ooo_ref',
      amount: 500,
      amount_refunded: 500,
      refunded: true,
    });

    const earlyRefund = await h.postWebhook({
      id: 'evt_ooo_refund_first',
      type: 'charge.refunded',
      created: Math.floor(new Date('2026-01-20T12:00:00.000Z').getTime() / 1000),
      data: {
        object: {
          id: 'ch_ooo_ref',
          invoice: 'in_ooo_ref',
          amount: 500,
          amount_refunded: 500,
          refunded: true,
        },
      },
    });
    expect(earlyRefund.status).toBe(200);
    expect(earlyRefund.body.outcome).toBe('reconciled');

    const refRes = await request(h.testApp)
      .get('/admin/supporter/memberships?email=oooref@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(refRes.body.memberships[0]).toMatchObject({
      subscriptionId: 'sub_ooo_ref',
      isCurrentMember: false,
      refundedInvoiceCount: 1,
    });
  });

  it('prevents double-subscribing on delayed webhooks, reuses existing customer after cancel, and flags duplicate customers cleanly', async () => {
    const h = makeTestHarness(new Date('2026-01-15T12:00:00.000Z'));

    // Stripe has an active subscription whose webhook hasn't arrived locally yet -> checkout reconciles and returns 409!
    h.stripe.customers.push({ id: 'cus_delayed_1', email: 'delayed@example.test', created: 100 });
    h.stripe.subscriptions.set('sub_delayed_1', makeSubscription({
      id: 'sub_delayed_1',
      customer: 'cus_delayed_1',
      status: 'active',
    }));
    h.stripe.invoicesBySub.set('sub_delayed_1', [
      makeInvoice({
        id: 'in_delayed_1',
        subscription: 'sub_delayed_1',
        customer: 'cus_delayed_1',
        customer_email: 'delayed@example.test',
      }),
    ]);

    const blockedRes = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        email: 'delayed@example.test',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(blockedRes.status).toBe(409);
    expect(blockedRes.body.code).toBe('already_active');
    expect(h.stripe.checkoutCalls).toHaveLength(0);

    // Former supporter with canceled subscription re-subscribing -> reuses existing Stripe customer ID
    h.stripe.customers.push({ id: 'cus_former_1', email: 'former@example.test', created: 200 });
    h.stripe.subscriptions.set('sub_former_1', makeSubscription({
      id: 'sub_former_1',
      customer: 'cus_former_1',
      status: 'canceled',
      ended_at: Math.floor(new Date('2026-01-05T00:00:00.000Z').getTime() / 1000),
    }));
    h.stripe.invoicesBySub.set('sub_former_1', []);

    const resubRes = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        email: 'former@example.test',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(resubRes.status).toBe(201);
    expect(resubRes.body.reusedCustomer).toBe(true);
    expect(h.stripe.checkoutCalls[0].customerId).toBe('cus_former_1');

    // Duplicate Stripe customers for the same email -> both preserved without E11000 and flagged on reconciliation
    h.stripe.customers.push(
      { id: 'cus_dup_a', email: 'dup@example.test', created: 300 },
      { id: 'cus_dup_b', email: 'dup@example.test', created: 400 },
    );
    h.stripe.subscriptions.set('sub_dup_a', makeSubscription({
      id: 'sub_dup_a',
      customer: 'cus_dup_a',
      status: 'active',
    }));
    h.stripe.subscriptions.set('sub_dup_b', makeSubscription({
      id: 'sub_dup_b',
      customer: 'cus_dup_b',
      status: 'active',
    }));
    h.stripe.invoicesBySub.set('sub_dup_a', [
      makeInvoice({
        id: 'in_dup_a',
        subscription: 'sub_dup_a',
        customer: 'cus_dup_a',
        customer_email: 'dup@example.test',
        charge: 'ch_dup_a',
        payment_intent: 'pi_dup_a',
      }),
    ]);
    h.stripe.invoicesBySub.set('sub_dup_b', [
      makeInvoice({
        id: 'in_dup_b',
        subscription: 'sub_dup_b',
        customer: 'cus_dup_b',
        customer_email: 'dup@example.test',
        charge: 'ch_dup_b',
        payment_intent: 'pi_dup_b',
      }),
    ]);

    const reconcileRes = await request(h.testApp)
      .post('/admin/supporter/memberships/reconcile-email')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: 'dup@example.test' });
    expect(reconcileRes.status).toBe(200);
    expect(reconcileRes.body).toMatchObject({
      email: 'dup@example.test',
      duplicateCustomerDetected: true,
      customerIds: ['cus_dup_a', 'cus_dup_b'],
    });
    expect(reconcileRes.body.memberships).toHaveLength(2);
    expect(reconcileRes.body.memberships[0].duplicateCustomerDetected).toBe(true);
  });

  it('ignores non-membership Stripe events (tips, music purchases, other prices) and enforces admin auth & validation', async () => {
    const h = makeTestHarness(new Date('2026-01-15T12:00:00.000Z'));
    const ts = Math.floor(h.getNow().getTime() / 1000);

    // One-time tip / music purchase checkout
    const tipCheckout = await h.postWebhook({
      id: 'evt_tip_1',
      type: 'checkout.session.completed',
      created: ts,
      data: { object: { id: 'cs_tip_1', mode: 'payment', customer: 'cus_tip_1' } },
    });
    expect(tipCheckout.status).toBe(200);
    expect(tipCheckout.body).toEqual({ received: true, handled: false, outcome: 'ignored' });

    // Invoice for a different price ID
    const otherInv = await h.postWebhook({
      id: 'evt_other_inv',
      type: 'invoice.paid',
      created: ts,
      data: {
        object: makeInvoice({
          id: 'in_other_1',
          subscription: 'sub_other_1',
          lines: { data: [{ price: { id: OTHER_PRICE_ID }, period: { start: ts, end: ts + 3600 } }] },
        }) as unknown as Record<string, unknown>,
      },
    });
    expect(otherInv.status).toBe(200);
    expect(otherInv.body.outcome).toBe('ignored');

    // Refund for a non-membership charge
    const otherRefund = await h.postWebhook({
      id: 'evt_other_ref',
      type: 'charge.refunded',
      created: ts,
      data: { object: { id: 'ch_tip_1', amount: 1000, amount_refunded: 1000, refunded: true } },
    });
    expect(otherRefund.status).toBe(200);
    expect(otherRefund.body.outcome).toBe('ignored');

    expect(await musicMembershipModel.countDocuments({})).toBe(0);

    // Checkout validation and unconfigured checks
    const badOrigin = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({ successUrl: 'https://evil.example/ok', cancelUrl: `${ALLOWED_ORIGIN}/cancel` });
    expect(badOrigin.status).toBe(400);

    const badEmail = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({ email: 'bad-email', successUrl: `${ALLOWED_ORIGIN}/ok`, cancelUrl: `${ALLOWED_ORIGIN}/cancel` });
    expect(badEmail.status).toBe(400);

    // Admin auth checks: 401 unauthenticated, 403/401 non-admin, 400 invalid params, 404 non-matching sub
    expect((await request(h.testApp).get('/admin/supporter/memberships')).status).toBe(401);
    const nonAdmin = await request(h.testApp)
      .get('/admin/supporter/memberships')
      .set('Authorization', `Bearer ${userToken}`);
    expect([401, 403]).toContain(nonAdmin.status);

    const badSub = await request(h.testApp)
      .post('/admin/supporter/memberships/not-valid/reconcile')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(badSub.status).toBe(400);

    const missingSub = await request(h.testApp)
      .post('/admin/supporter/memberships/sub_does_not_exist/reconcile')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(missingSub.status).toBe(404);

    h.stripe.subscriptions.set('sub_wrong_price', makeSubscription({
      id: 'sub_wrong_price',
      items: { data: [{ price: { id: OTHER_PRICE_ID } }] },
    }));
    const wrongPriceSub = await request(h.testApp)
      .post('/admin/supporter/memberships/sub_wrong_price/reconcile')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(wrongPriceSub.status).toBe(404);

    const badReconcileEmail = await request(h.testApp)
      .post('/admin/supporter/memberships/reconcile-email')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: 'invalid' });
    expect(badReconcileEmail.status).toBe(400);

    // Method not allowed on public routes
    expect((await request(h.testApp).get('/supporter/webhook')).status).toBe(405);
    expect((await request(h.testApp).get('/supporter/membership/checkout')).status).toBe(405);
    expect((await request(h.testApp).get('/supporter/membership/portal')).status).toBe(405);

    // Unconfigured portal & checkout fail closed with 503
    h.setConfig({ portalUrl: '', membershipPriceId: '' });
    expect((await request(h.testApp).post('/supporter/membership/portal').send({})).status).toBe(503);
    expect((await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({ successUrl: `${ALLOWED_ORIGIN}/ok`, cancelUrl: `${ALLOWED_ORIGIN}/cancel` })).status).toBe(503);
  });

  it('covers admin single-subscription reconciliation, untagged checkout verification, stale offline invoices, and error responses', async () => {
    const h = makeTestHarness(new Date('2026-01-20T12:00:00.000Z'));
    const ts = Math.floor(h.getNow().getTime() / 1000);

    // 1. Admin single-subscription reconcile happy path (200)
    h.stripe.subscriptions.set('sub_rec_1', makeSubscription({
      id: 'sub_rec_1',
      customer: 'cus_rec_1',
      status: 'active',
    }));
    h.stripe.invoicesBySub.set('sub_rec_1', [
      makeInvoice({
        id: 'in_rec_1',
        subscription: 'sub_rec_1',
        customer: 'cus_rec_1',
        customer_email: 'reconcile@example.test',
      }),
    ]);
    const recOk = await request(h.testApp)
      .post('/admin/supporter/memberships/sub_rec_1/reconcile')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(recOk.status).toBe(200);
    expect(recOk.body.membership).toMatchObject({
      subscriptionId: 'sub_rec_1',
      isCurrentMember: true,
      confirmedInvoiceCount: 1,
    });

    // 2. Untagged checkout.session.completed verifies subscription price against Stripe
    h.stripe.subscriptions.set('sub_untagged_ok', makeSubscription({
      id: 'sub_untagged_ok',
      customer: 'cus_untagged_ok',
    }));
    const untaggedOk = await h.postWebhook({
      id: 'evt_untagged_ok',
      type: 'checkout.session.completed',
      created: ts,
      data: {
        object: {
          id: 'cs_untagged_ok',
          mode: 'subscription',
          customer: 'cus_untagged_ok',
          subscription: 'sub_untagged_ok',
          customer_email: 'untagged@example.test',
        },
      },
    });
    expect(untaggedOk.status).toBe(200);
    expect(untaggedOk.body.outcome).toBe('applied');

    h.stripe.subscriptions.set('sub_untagged_other', makeSubscription({
      id: 'sub_untagged_other',
      customer: 'cus_untagged_other',
      items: { data: [{ price: { id: OTHER_PRICE_ID } }] },
    }));
    const untaggedOther = await h.postWebhook({
      id: 'evt_untagged_other',
      type: 'checkout.session.completed',
      created: ts,
      data: {
        object: {
          id: 'cs_untagged_other',
          mode: 'subscription',
          customer: 'cus_untagged_other',
          subscription: 'sub_untagged_other',
        },
      },
    });
    expect(untaggedOther.status).toBe(200);
    expect(untaggedOther.body.outcome).toBe('ignored');

    // 3. Stale invoice.paid arriving after newer invoice.payment_failed while offline does not clobber past_due
    h.setStripeEnabled(false);
    const failTs = Math.floor(new Date('2026-01-20T11:00:00.000Z').getTime() / 1000);
    const oldPaidTs = Math.floor(new Date('2026-01-01T00:00:05.000Z').getTime() / 1000);
    await h.postWebhook({
      id: 'evt_offline_fail',
      type: 'invoice.payment_failed',
      created: failTs,
      data: {
        object: makeInvoice({
          id: 'in_offline_fail',
          subscription: 'sub_offline_1',
          customer: 'cus_offline_1',
          customer_email: 'offline@example.test',
          status: 'open',
          amount_paid: 0,
        }) as unknown as Record<string, unknown>,
      },
    });
    await h.postWebhook({
      id: 'evt_offline_old_paid',
      type: 'invoice.paid',
      created: oldPaidTs,
      data: {
        object: makeInvoice({
          id: 'in_offline_old',
          subscription: 'sub_offline_1',
          customer: 'cus_offline_1',
          customer_email: 'offline@example.test',
        }) as unknown as Record<string, unknown>,
      },
    });
    const offlineList = await request(h.testApp)
      .get('/admin/supporter/memberships?email=offline@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(offlineList.body.memberships[0]).toMatchObject({
      status: 'past_due',
      confirmedInvoiceCount: 1,
    });
    expect(offlineList.body.memberships[0].paymentFailedAt).not.toBeNull();

    // 4. Webhook invalid JSON & non-event payloads after valid signature -> 400; unconfigured secret -> 503
    const badJson = '{not-json';
    const badJsonRes = await request(h.testApp)
      .post('/supporter/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', signStripe(badJson, ts))
      .send(badJson);
    expect(badJsonRes.status).toBe(400);

    const badEvent = JSON.stringify({ hello: 'world' });
    const badEventRes = await request(h.testApp)
      .post('/supporter/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', signStripe(badEvent, ts))
      .send(badEvent);
    expect(badEventRes.status).toBe(400);

    h.setConfig({ stripeWebhookSecret: '' });
    const unconfWebhook = await h.postWebhook({
      id: 'evt_unconf',
      type: 'invoice.paid',
      created: ts,
      data: { object: {} },
    });
    expect(unconfWebhook.status).toBe(503);

    // 5. Explicit idempotencyKey and Stripe outage (502) handling
    h.setConfig({ stripeWebhookSecret: WEBHOOK_SECRET });
    h.setStripeEnabled(true);
    const explicitKeyRes = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        successUrl: `${ALLOWED_ORIGIN}/ok`,
        cancelUrl: `${ALLOWED_ORIGIN}/cancel`,
        idempotencyKey: 'client_retry_42',
      });
    expect(explicitKeyRes.status).toBe(201);
    expect(h.stripe.checkoutCalls[0].idempotencyKey).toBe('membership-checkout:client_retry_42');

    vi.spyOn(h.stripe, 'createCheckoutSession').mockRejectedValueOnce(new StripeApiError(502, 'Stripe outage'));
    const checkoutErr = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({ successUrl: `${ALLOWED_ORIGIN}/ok`, cancelUrl: `${ALLOWED_ORIGIN}/cancel` });
    expect(checkoutErr.status).toBe(502);

    vi.spyOn(h.stripe, 'retrieveSubscription').mockRejectedValueOnce(new StripeApiError(502, 'Stripe outage'));
    const recErr = await request(h.testApp)
      .post('/admin/supporter/memberships/sub_rec_1/reconcile')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(recErr.status).toBe(502);

    vi.spyOn(h.stripe, 'listCustomersByEmail').mockRejectedValueOnce(new StripeApiError(502, 'Stripe outage'));
    const emailErr = await request(h.testApp)
      .post('/admin/supporter/memberships/reconcile-email')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: 'reconcile@example.test' });
    expect(emailErr.status).toBe(502);
  });
});
