import crypto from 'node:crypto';
import express from 'express';
import mongoose from 'mongoose';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import app from '#src/index.js';
import authUtils from '#src/auth/authUtils.js';
import userModel from '#src/model/user/user-facade.js';
import userSchemaModel from '#src/model/user/user-schema.js';
import subscribers from '#src/model/subscriber/subscriber-facade.js';
import musicMembershipModel from '#src/model/supporter/membership-schema.js';
import { MembershipService, type SupporterConfig } from '#src/model/supporter/membership-service.js';
import { SupporterController } from '#src/model/supporter/supporter-controller.js';
import { createSupporterRouter } from '#src/model/supporter/supporter-router.js';
import { createAdminSupporterRouter } from '#src/model/supporter/admin-supporter-router.js';
import {
  StripeApiError,
  createStripeClient,
  extractStripeId,
  type CreateCheckoutSessionParams,
  type InvoicePaymentQuery,
  type StripeCharge,
  type StripeCustomer,
  type StripeEvent,
  type StripeInvoice,
  type StripeInvoicePayment,
  type StripeMembershipClient,
  type StripePaymentIntent,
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

  invoicePayments: StripeInvoicePayment[] = [];

  paymentIntents = new Map<string, StripePaymentIntent>();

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

  listInvoicePaymentsByInvoice(invoiceId: string): Promise<StripeInvoicePayment[]> {
    return Promise.resolve(this.invoicePayments.filter((p) => extractStripeId(p.invoice) === invoiceId));
  }

  listInvoicePaymentsByPayment(query: InvoicePaymentQuery): Promise<StripeInvoicePayment[]> {
    return Promise.resolve(this.invoicePayments.filter((p) => {
      const piId = extractStripeId(p.payment?.payment_intent);
      const chId = extractStripeId(p.payment?.charge);
      return Boolean((query.paymentIntentId && piId === query.paymentIntentId)
        || (query.chargeId && chId === query.chargeId));
    }));
  }

  retrieveCustomer(customerId: string): Promise<StripeCustomer> {
    const customer = this.customers.find((c) => c.id === customerId);
    if (!customer) return Promise.reject(new StripeApiError(404, 'Customer not found'));
    return Promise.resolve(customer);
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

  retrievePaymentIntent(paymentIntentId: string): Promise<StripePaymentIntent> {
    const pi = this.paymentIntents.get(paymentIntentId);
    if (!pi) return Promise.reject(new StripeApiError(404, 'PaymentIntent not found'));
    return Promise.resolve(pi);
  }

  retrieveCharge(chargeId: string): Promise<StripeCharge> {
    const charge = this.charges.get(chargeId);
    if (!charge) return Promise.reject(new StripeApiError(404, 'Charge not found'));
    return Promise.resolve(charge);
  }
}

function makeSubscription(overrides: Partial<StripeSubscription> = {}): StripeSubscription {
  const start = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);
  const end = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);
  return {
    id: 'sub_fixture_1',
    customer: 'cus_fixture_1',
    status: 'active',
    cancel_at_period_end: false,
    current_period_start: start,
    current_period_end: end,
    canceled_at: null,
    ended_at: null,
    default_payment_method: 'pm_card_initial',
    items: { data: [{ price: { id: PRICE_ID }, current_period_start: start, current_period_end: end }] },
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
    returnOrigins: [ALLOWED_ORIGIN],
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
  let supporterToken = '';
  let delayedToken = '';
  let formerToken = '';
  let unrelatedToken = '';

  const testEmails = [
    'supporter-admin@example.test',
    'supporter-user@example.test',
    'supporter@example.test',
    'delayed@example.test',
    'former@example.test',
    'unrelated@example.test',
  ];

  beforeAll(async () => {
    await vi.waitFor(() => {
      if (mongoose.connection.readyState !== 1) throw new Error('MongoDB not connected yet');
    }, { timeout: 10000 });
    await musicMembershipModel.createIndexes();
    await userModel.Schema.deleteMany({ email: { $in: testEmails } });
    const createToken = async (email: string, name: string, userType: string) => {
      const u = await userModel.create({ email, name, userType, verifiedEmail: true });
      return authUtils.createJWT({ _id: String(u._id) });
    };
    adminToken = await createToken('supporter-admin@example.test', 'Supporter Admin', 'JaM-admin');
    userToken = await createToken('supporter-user@example.test', 'Regular User', 'User');
    supporterToken = await createToken('supporter@example.test', 'Monthly Supporter', 'User');
    delayedToken = await createToken('delayed@example.test', 'Delayed Member', 'User');
    formerToken = await createToken('former@example.test', 'Former Member', 'User');
    unrelatedToken = await createToken('unrelated@example.test', 'Unrelated Buyer', 'User');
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

  it('handles full membership lifecycle: double submission idempotency, invoice confirmation, renewal, and replay', async () => {
    const h = makeTestHarness(new Date('2026-01-10T12:00:00.000Z'));
    const subscribersBefore = await subscribers.Schema.countDocuments({});

    h.stripe.subscriptions.set('sub_fixture_1', makeSubscription({ id: 'sub_fixture_1', status: 'active' }));

    // 1. Double submission without email uses required stable idempotencyKey -> identical Stripe Idempotency-Key
    const missingKey = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(missingKey.status).toBe(400);

    const firstCheckout = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        idempotencyKey: 'attempt_anon_1',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(firstCheckout.status).toBe(201);
    expect(firstCheckout.body).not.toHaveProperty('reusedCustomer');

    const dupCheckout = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        idempotencyKey: 'attempt_anon_1',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(dupCheckout.status).toBe(201);
    expect(h.stripe.checkoutCalls[0].idempotencyKey).toBe('membership-checkout:attempt_anon_1');
    expect(h.stripe.checkoutCalls[1].idempotencyKey).toBe('membership-checkout:attempt_anon_1');
    expect(h.stripe.checkoutCalls[0].customerId).toBeUndefined();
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

    // Different event ID carrying the SAME invoice -> duplicate-invoice no-op
    const rSameInvoice = await h.postWebhook({
      id: 'evt_inv_succeeded_m1_dup',
      type: 'invoice.payment_succeeded',
      created: Math.floor(new Date('2026-01-01T00:00:06.000Z').getTime() / 1000),
      data: { object: m1Invoice as unknown as Record<string, unknown> },
    });
    expect(rSameInvoice.status).toBe(200);
    expect(rSameInvoice.body.outcome).toBe('duplicate-invoice');

    // Unverified request supplying the active member's email MUST NOT bind a customer or learn membership status!
    const unverifiedProbe = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        email: 'supporter@example.test',
        idempotencyKey: 'probe_unverified_1',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(unverifiedProbe.status).toBe(201);
    expect(unverifiedProbe.body).not.toHaveProperty('reusedCustomer');
    const probeCall = h.stripe.checkoutCalls[h.stripe.checkoutCalls.length - 1];
    expect(probeCall.customerId).toBeUndefined();
    expect(probeCall.customerEmail).toBe('supporter@example.test');

    // Verified owner while active returns 409 already_active without calling Stripe createCheckoutSession
    const callsBeforeConflict = h.stripe.checkoutCalls.length;
    const conflictRes = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${supporterToken}`)
      .send({
        idempotencyKey: 'attempt_verified_active',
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

    expect(await subscribers.Schema.countDocuments({})).toBe(subscribersBefore);
  });

  it('blocks overlapping signup while a failed renewal is past_due, then restores active status on recovery', async () => {
    const h = makeTestHarness(new Date('2026-01-15T12:00:00.000Z'));
    h.stripe.subscriptions.set('sub_fixture_1', makeSubscription({ id: 'sub_fixture_1', status: 'active' }));
    await h.postWebhook({
      id: 'evt_m1_paid',
      type: 'invoice.paid',
      created: Math.floor(new Date('2026-01-01T00:00:05.000Z').getTime() / 1000),
      data: { object: makeInvoice() as unknown as Record<string, unknown> },
    });

    // Renewal fails on Feb 1 after Jan period expires -> past_due, no new paid period granted
    h.setNow(new Date('2026-02-01T01:00:00.000Z'));
    h.stripe.subscriptions.set('sub_fixture_1', makeSubscription({ id: 'sub_fixture_1', status: 'past_due' }));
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

    // Verified member attempting a new checkout while past_due is directed to portal (409), preventing overlap!
    const pastDueCheckout = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${supporterToken}`)
      .send({
        idempotencyKey: 'attempt_during_past_due',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(pastDueCheckout.status).toBe(409);
    expect(pastDueCheckout.body).toMatchObject({ code: 'already_active', manageUrl: PORTAL_URL });
    expect(h.stripe.checkoutCalls).toHaveLength(0);

    // Payment method updated via portal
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

    // Recovery invoice succeeds on Feb 2 and Stripe subscription returns to active
    const recTs = Math.floor(new Date('2026-02-02T10:05:00.000Z').getTime() / 1000);
    const m2Start = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);
    const m2End = Math.floor(new Date('2026-03-01T00:00:00.000Z').getTime() / 1000);
    h.stripe.subscriptions.set('sub_fixture_1', makeSubscription({
      id: 'sub_fixture_1',
      status: 'active',
      items: { data: [{ price: { id: PRICE_ID }, current_period_start: m2Start, current_period_end: m2End }] },
    }));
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

    const res = await request(h.testApp)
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

  it('preserves Basil refund linkage in both delivery orders and propagates transient lookup failures for retry', async () => {
    const h = makeTestHarness(new Date('2026-01-15T12:00:00.000Z'));
    const start = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);
    const end = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);

    // Order A: invoice.paid FIRST (modern Basil invoice WITHOUT charge/payment_intent fields), then charge.refunded WITHOUT charge.invoice
    h.stripe.subscriptions.set('sub_basil_a', makeSubscription({ id: 'sub_basil_a', customer: 'cus_basil_a' }));
    const basilInvA: StripeInvoice = {
      id: 'in_basil_a',
      customer: 'cus_basil_a',
      customer_email: 'basil-a@example.test',
      parent: { subscription_details: { subscription: 'sub_basil_a' } },
      status: 'paid',
      amount_paid: 500,
      currency: 'usd',
      period_start: start,
      period_end: end,
      status_transitions: { paid_at: start + 5 },
      lines: { data: [{ pricing: { price_details: { price: PRICE_ID } }, period: { start, end } }] },
    };
    h.stripe.invoicePayments.push({
      id: 'inpay_basil_a',
      invoice: 'in_basil_a',
      status: 'paid',
      payment: { type: 'payment_intent', payment_intent: 'pi_basil_a' },
    });

    const paidA = await h.postWebhook({
      id: 'evt_basil_a_paid',
      type: 'invoice.paid',
      created: start + 5,
      data: { object: basilInvA as unknown as Record<string, unknown> },
    });
    expect(paidA.status).toBe(200);
    expect(paidA.body.outcome).toBe('applied');

    // Refund arrives with NO charge.invoice — linked solely via payment_intent persisted from InvoicePayment!
    const refundA = await h.postWebhook({
      id: 'evt_basil_a_refund',
      type: 'charge.refunded',
      created: start + 60,
      data: {
        object: {
          id: 'ch_basil_a',
          payment_intent: 'pi_basil_a',
          amount: 500,
          amount_refunded: 500,
          refunded: true,
        },
      },
    });
    expect(refundA.status).toBe(200);
    expect(refundA.body.outcome).toBe('applied');

    const resA = await request(h.testApp)
      .get('/admin/supporter/memberships?email=basil-a@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(resA.body.memberships[0]).toMatchObject({
      subscriptionId: 'sub_basil_a',
      isCurrentMember: false,
      refundedInvoiceCount: 1,
      confirmedInvoiceCount: 0,
    });

    // Order B: charge.refunded FIRST (modern Basil charge WITHOUT charge.invoice), before invoice.paid ever arrives
    h.stripe.subscriptions.set('sub_basil_b', makeSubscription({
      id: 'sub_basil_b',
      customer: 'cus_basil_b',
      current_period_start: null,
      current_period_end: null,
      items: { data: [{ price: { id: PRICE_ID }, current_period_start: start, current_period_end: end }] },
    }));
    const basilInvB: StripeInvoice = {
      id: 'in_basil_b',
      customer: 'cus_basil_b',
      customer_email: 'basil-b@example.test',
      parent: { subscription_details: { subscription: 'sub_basil_b' } },
      status: 'paid',
      amount_paid: 500,
      currency: 'usd',
      period_start: start,
      period_end: end,
      status_transitions: { paid_at: start + 5 },
      lines: { data: [{ pricing: { price_details: { price: PRICE_ID } }, period: { start, end } }] },
    };
    h.stripe.invoicesBySub.set('sub_basil_b', [basilInvB]);
    h.stripe.invoicePayments.push({
      id: 'inpay_basil_b',
      invoice: 'in_basil_b',
      status: 'paid',
      payment: { type: 'payment_intent', payment_intent: 'pi_basil_b' },
    });
    h.stripe.paymentIntents.set('pi_basil_b', { id: 'pi_basil_b', latest_charge: 'ch_basil_b' });
    h.stripe.charges.set('ch_basil_b', {
      id: 'ch_basil_b',
      payment_intent: 'pi_basil_b',
      amount: 500,
      amount_refunded: 500,
      refunded: true,
    });

    // Transient Stripe lookup failure MUST propagate as 500 for Stripe retry (never silently ignored as 200)!
    vi.spyOn(h.stripe, 'listInvoicePaymentsByPayment').mockRejectedValueOnce(new StripeApiError(503, 'Temporary outage'));
    const tempFail = await h.postWebhook({
      id: 'evt_basil_b_refund_first',
      type: 'charge.refunded',
      created: start + 120,
      data: {
        object: {
          id: 'ch_basil_b',
          payment_intent: 'pi_basil_b',
          amount: 500,
          amount_refunded: 500,
          refunded: true,
        },
      },
    });
    expect(tempFail.status).toBe(500);

    // Retry succeeds and resolves the invoice via InvoicePayment, marking it refunded and reading item-level period start!
    const retryOk = await h.postWebhook({
      id: 'evt_basil_b_refund_first',
      type: 'charge.refunded',
      created: start + 120,
      data: {
        object: {
          id: 'ch_basil_b',
          payment_intent: 'pi_basil_b',
          amount: 500,
          amount_refunded: 500,
          refunded: true,
        },
      },
    });
    expect(retryOk.status).toBe(200);
    expect(retryOk.body.outcome).toBe('reconciled');

    const resB = await request(h.testApp)
      .get('/admin/supporter/memberships?email=basil-b@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(resB.body.memberships[0]).toMatchObject({
      subscriptionId: 'sub_basil_b',
      isCurrentMember: false,
      currentPeriodStart: '2026-01-01T00:00:00.000Z',
      refundedInvoiceCount: 1,
      confirmedInvoiceCount: 0,
    });
  });

  it('survives concurrent renewal and prior-month refund via optimistic versioned retry without losing either', async () => {
    const h = makeTestHarness(new Date('2026-02-05T12:00:00.000Z'));
    const m1Start = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);
    const m1End = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);
    const m2Start = m1End;
    const m2End = Math.floor(new Date('2026-03-01T00:00:00.000Z').getTime() / 1000);

    h.stripe.subscriptions.set('sub_race_1', makeSubscription({
      id: 'sub_race_1',
      customer: 'cus_race_1',
      items: { data: [{ price: { id: PRICE_ID }, current_period_start: m2Start, current_period_end: m2End }] },
    }));

    // Seed Month 1 paid invoice
    await h.postWebhook({
      id: 'evt_race_m1',
      type: 'invoice.paid',
      created: m1Start + 5,
      data: {
        object: makeInvoice({
          id: 'in_race_m1',
          subscription: 'sub_race_1',
          customer: 'cus_race_1',
          customer_email: 'race@example.test',
          charge: 'ch_race_m1',
          payment_intent: 'pi_race_m1',
          period_start: m1Start,
          period_end: m1End,
          lines: { data: [{ price: { id: PRICE_ID }, period: { start: m1Start, end: m1End } }] },
        }) as unknown as Record<string, unknown>,
      },
    });

    // Interleave Month 2 renewal directly between Month 1 refund's read and versioned write!
    const origFindOneAndUpdate = musicMembershipModel.findOneAndUpdate.bind(musicMembershipModel) as unknown as (
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) => { exec: () => Promise<unknown> };
    let injected = false;
    const m2Event: StripeEvent = {
      id: 'evt_race_m2',
      type: 'invoice.paid',
      created: m2Start + 5,
      data: {
        object: makeInvoice({
          id: 'in_race_m2',
          subscription: 'sub_race_1',
          customer: 'cus_race_1',
          customer_email: 'race@example.test',
          charge: 'ch_race_m2',
          payment_intent: 'pi_race_m2',
          period_start: m2Start,
          period_end: m2End,
          lines: { data: [{ price: { id: PRICE_ID }, period: { start: m2Start, end: m2End } }] },
        }) as unknown as Record<string, unknown>,
      },
    };

    const spy = vi.spyOn(musicMembershipModel, 'findOneAndUpdate').mockImplementation(((
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) => {
      const updateObj = update as { $set?: { processedEventIds?: string[] } } | undefined;
      if (!injected && updateObj?.$set?.processedEventIds?.includes('evt_race_refund_m1')) {
        injected = true;
        // Simulate concurrent Month 2 renewal committing before Month 1 refund writes its stale version!
        return {
          exec: async () => {
            spy.mockRestore();
            await h.service.processStripeWebhookEvent(m2Event);
            return origFindOneAndUpdate(filter, update, options).exec();
          },
        };
      }
      return origFindOneAndUpdate(filter, update, options);
    }) as unknown as typeof musicMembershipModel.findOneAndUpdate);

    const refundRes = await h.postWebhook({
      id: 'evt_race_refund_m1',
      type: 'charge.refunded',
      created: m2Start + 10,
      data: {
        object: {
          id: 'ch_race_m1',
          amount: 500,
          amount_refunded: 500,
          refunded: true,
        },
      },
    });
    expect(refundRes.status).toBe(200);
    expect(refundRes.body.outcome).toBe('applied');

    // Both Month 1 refund AND Month 2 renewal survived, and replaying both events is a clean duplicate no-op!
    const stored = await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_race_1' }).lean().exec();
    expect(stored?.confirmedInvoices).toHaveLength(2);
    expect(stored?.confirmedInvoices.find((i) => i.invoiceId === 'in_race_m1')?.fullyRefunded).toBe(true);
    expect(stored?.confirmedInvoices.find((i) => i.invoiceId === 'in_race_m2')?.fullyRefunded).toBe(false);
    expect(stored?.processedEventIds).toEqual(expect.arrayContaining(['evt_race_m1', 'evt_race_m2', 'evt_race_refund_m1']));

    expect((await h.postWebhook(m2Event)).body.outcome).toBe('duplicate-event');
  });

  it('separates invoice history from subscription status: ignores unrelated subscriptions and never clears newer failures on older invoices', async () => {
    const h = makeTestHarness(new Date('2026-02-05T12:00:00.000Z'));
    const m1Start = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);
    const m1End = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);
    const failTs = Math.floor(new Date('2026-02-01T00:05:00.000Z').getTime() / 1000);

    // 1. Unrelated subscription carrying a different price is ignored even if an invoice line mentions PRICE_ID
    h.stripe.subscriptions.set('sub_unrelated', makeSubscription({
      id: 'sub_unrelated',
      customer: 'cus_unrelated',
      items: { data: [{ price: { id: OTHER_PRICE_ID } }] },
    }));
    const unrelatedRes = await h.postWebhook({
      id: 'evt_unrelated_sub_inv',
      type: 'invoice.paid',
      created: m1Start + 5,
      data: {
        object: makeInvoice({
          id: 'in_unrelated_1',
          subscription: 'sub_unrelated',
          customer: 'cus_unrelated',
          customer_email: 'other@example.test',
        }) as unknown as Record<string, unknown>,
      },
    });
    expect(unrelatedRes.status).toBe(200);
    expect(unrelatedRes.body.outcome).toBe('ignored');
    expect(await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_unrelated' }).lean().exec()).toBeNull();

    // 2. Prior invoice paid/replayed while later renewal failed & Stripe subscription is still past_due -> MUST stay past_due with failure preserved!
    h.stripe.subscriptions.set('sub_overdue', makeSubscription({
      id: 'sub_overdue',
      customer: 'cus_overdue',
      status: 'past_due',
    }));
    await h.postWebhook({
      id: 'evt_overdue_fail',
      type: 'invoice.payment_failed',
      created: failTs,
      data: {
        object: makeInvoice({
          id: 'in_overdue_m2',
          subscription: 'sub_overdue',
          customer: 'cus_overdue',
          customer_email: 'overdue@example.test',
          status: 'open',
          amount_paid: 0,
          period_start: m1End,
          period_end: Math.floor(new Date('2026-03-01T00:00:00.000Z').getTime() / 1000),
          lines: { data: [{ price: { id: PRICE_ID }, period: { start: m1End, end: Math.floor(new Date('2026-03-01T00:00:00.000Z').getTime() / 1000) } }] },
        }) as unknown as Record<string, unknown>,
      },
    });

    const priorPaidRes = await h.postWebhook({
      id: 'evt_overdue_prior_m1',
      type: 'invoice.paid',
      created: failTs + 60, // even if delivered later with a newer event timestamp!
      data: {
        object: makeInvoice({
          id: 'in_overdue_m1',
          subscription: 'sub_overdue',
          customer: 'cus_overdue',
          customer_email: 'overdue@example.test',
          period_start: m1Start,
          period_end: m1End,
          lines: { data: [{ price: { id: PRICE_ID }, period: { start: m1Start, end: m1End } }] },
        }) as unknown as Record<string, unknown>,
      },
    });
    expect(priorPaidRes.status).toBe(200);

    const overdueRes = await request(h.testApp)
      .get('/admin/supporter/memberships?email=overdue@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(overdueRes.body.memberships[0]).toMatchObject({
      subscriptionId: 'sub_overdue',
      status: 'past_due',
      isCurrentMember: false,
      confirmedInvoiceCount: 1,
    });
    expect(overdueRes.body.memberships[0].paymentFailedAt).not.toBeNull();
  });

  it('handles delayed and tied customer.updated events and payment method removal without regressing newer state', async () => {
    const h = makeTestHarness(new Date('2026-01-15T12:00:00.000Z'));
    const start = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);
    h.stripe.subscriptions.set('sub_cust_1', makeSubscription({ id: 'sub_cust_1', customer: 'cus_cust_1' }));
    h.stripe.customers.push({
      id: 'cus_cust_1',
      email: 'new-email@example.test',
      invoice_settings: { default_payment_method: null },
    });

    await h.postWebhook({
      id: 'evt_cust_paid',
      type: 'invoice.paid',
      created: start + 5,
      data: {
        object: makeInvoice({
          id: 'in_cust_1',
          subscription: 'sub_cust_1',
          customer: 'cus_cust_1',
          customer_email: 'old-email@example.test',
        }) as unknown as Record<string, unknown>,
      },
    });

    // Newer customer.updated arrives FIRST (changes email AND removes default payment method -> null)
    const newerRes = await h.postWebhook({
      id: 'evt_cust_newer',
      type: 'customer.updated',
      created: start + 200,
      data: {
        object: {
          id: 'cus_cust_1',
          email: 'new-email@example.test',
          invoice_settings: { default_payment_method: null },
        },
      },
    });
    expect(newerRes.status).toBe(200);
    expect(newerRes.body.outcome).toBe('applied');

    // Older customer.updated arrives SECOND (carrying stale email + old payment method) -> reconciles against live Stripe customer!
    const olderRes = await h.postWebhook({
      id: 'evt_cust_older',
      type: 'customer.updated',
      created: start + 100,
      data: {
        object: {
          id: 'cus_cust_1',
          email: 'old-email@example.test',
          invoice_settings: { default_payment_method: 'pm_old_stale' },
        },
      },
    });
    expect(olderRes.status).toBe(200);
    expect(olderRes.body.outcome).toBe('reconciled');

    // Same-second tie also reconciles against live Stripe customer!
    const tieRes = await h.postWebhook({
      id: 'evt_cust_tie',
      type: 'customer.updated',
      created: start + 200,
      data: {
        object: {
          id: 'cus_cust_1',
          email: 'tie-stale@example.test',
          invoice_settings: { default_payment_method: 'pm_tie_stale' },
        },
      },
    });
    expect(tieRes.status).toBe(200);
    expect(tieRes.body.outcome).toBe('reconciled');

    const stored = await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_cust_1' }).lean().exec();
    expect(stored?.email).toBe('new-email@example.test');
    expect(stored?.defaultPaymentMethodId).toBeNull();
  });

  it('prevents double-subscribing via paginated Stripe subscriptions/invoices and avoids reusing unrelated customers', async () => {
    const h = makeTestHarness(new Date('2026-01-15T12:00:00.000Z'));

    // Verified member whose Stripe customer has ONLY an unrelated purchase -> must NOT reuse that customer ID
    h.stripe.customers.push({ id: 'cus_unrelated_buyer', email: 'unrelated@example.test', created: 50 });
    h.stripe.subscriptions.set('sub_unrelated_other', makeSubscription({
      id: 'sub_unrelated_other',
      customer: 'cus_unrelated_buyer',
      items: { data: [{ price: { id: OTHER_PRICE_ID } }] },
    }));
    const unrelatedCheckout = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${unrelatedToken}`)
      .send({
        idempotencyKey: 'attempt_unrelated_buyer',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(unrelatedCheckout.status).toBe(201);
    expect(h.stripe.checkoutCalls[0].customerId).toBeUndefined();
    expect(h.stripe.checkoutCalls[0].customerEmail).toBe('unrelated@example.test');

    // Delayed active subscription (e.g. from page 2 of Stripe pagination) blocks verified signup with 409!
    h.stripe.customers.push({ id: 'cus_delayed_1', email: 'delayed@example.test', created: 100 });
    h.stripe.subscriptions.set('sub_delayed_p1', makeSubscription({
      id: 'sub_delayed_p1',
      customer: 'cus_delayed_1',
      items: { data: [{ price: { id: OTHER_PRICE_ID } }] },
    }));
    h.stripe.subscriptions.set('sub_delayed_p2', makeSubscription({
      id: 'sub_delayed_p2',
      customer: 'cus_delayed_1',
      status: 'active',
    }));
    h.stripe.invoicesBySub.set('sub_delayed_p2', [
      makeInvoice({
        id: 'in_delayed_p1_zero',
        subscription: 'sub_delayed_p2',
        customer: 'cus_delayed_1',
        customer_email: 'delayed@example.test',
        amount_paid: 0,
      }),
      makeInvoice({
        id: 'in_delayed_p2_paid',
        subscription: 'sub_delayed_p2',
        customer: 'cus_delayed_1',
        customer_email: 'delayed@example.test',
        charge: 'ch_delayed_p2',
        payment_intent: 'pi_delayed_p2',
      }),
    ]);
    h.stripe.charges.set('ch_delayed_p2', { id: 'ch_delayed_p2', amount: 500, amount_refunded: 0, refunded: false });

    const callsBefore = h.stripe.checkoutCalls.length;
    const blockedRes = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${delayedToken}`)
      .send({
        idempotencyKey: 'attempt_delayed_p2',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(blockedRes.status).toBe(409);
    expect(blockedRes.body.code).toBe('already_active');
    expect(h.stripe.checkoutCalls.length).toBe(callsBefore);

    // Reconciled record includes the page-2 invoice!
    const delayedCheck = await request(h.testApp)
      .get('/admin/supporter/memberships?email=delayed@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delayedCheck.body.memberships[0]).toMatchObject({
      subscriptionId: 'sub_delayed_p2',
      isCurrentMember: true,
      confirmedInvoiceCount: 1,
    });

    // Verified former supporter with canceled membership subscription reuses that prior membership customer ID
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
      .set('Authorization', `Bearer ${formerToken}`)
      .send({
        idempotencyKey: 'attempt_former_resub',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(resubRes.status).toBe(201);
    expect(h.stripe.checkoutCalls[h.stripe.checkoutCalls.length - 1].customerId).toBe('cus_former_1');

    // Duplicate Stripe customers for the same email -> both preserved and flagged on reconciliation
    h.stripe.customers.push(
      { id: 'cus_dup_a', email: 'dup@example.test', created: 300 },
      { id: 'cus_dup_b', email: 'dup@example.test', created: 400 },
    );
    h.stripe.subscriptions.set('sub_dup_a', makeSubscription({ id: 'sub_dup_a', customer: 'cus_dup_a', status: 'active' }));
    h.stripe.subscriptions.set('sub_dup_b', makeSubscription({ id: 'sub_dup_b', customer: 'cus_dup_b', status: 'active' }));
    h.stripe.invoicesBySub.set('sub_dup_a', [
      makeInvoice({ id: 'in_dup_a', subscription: 'sub_dup_a', customer: 'cus_dup_a', customer_email: 'dup@example.test', charge: 'ch_dup_a' }),
    ]);
    h.stripe.invoicesBySub.set('sub_dup_b', [
      makeInvoice({ id: 'in_dup_b', subscription: 'sub_dup_b', customer: 'cus_dup_b', customer_email: 'dup@example.test', charge: 'ch_dup_b' }),
    ]);
    h.stripe.charges.set('ch_dup_a', { id: 'ch_dup_a', amount: 500, amount_refunded: 0, refunded: false });
    h.stripe.charges.set('ch_dup_b', { id: 'ch_dup_b', amount: 500, amount_refunded: 0, refunded: false });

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
  });

  it('rejects unrelated Pages return origins, enforces checkout auth errors, ignores non-membership events, and checks admin auth', async () => {
    const h = makeTestHarness(new Date('2026-01-15T12:00:00.000Z'));
    const ts = Math.floor(h.getNow().getTime() / 1000);

    // Unrelated Cloudflare Pages origin and other tenant origins are rejected with 400!
    const pagesOrigin = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        idempotencyKey: 'attempt_pages_bad',
        successUrl: 'https://unrelated-tenant.pages.dev/support?ok=1',
        cancelUrl: `${ALLOWED_ORIGIN}/cancel`,
      });
    expect(pagesOrigin.status).toBe(400);

    const otherTenantOrigin = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        idempotencyKey: 'attempt_other_tenant',
        successUrl: 'https://timshermanmusic.com/thanks',
        cancelUrl: `${ALLOWED_ORIGIN}/cancel`,
      });
    expect(otherTenantOrigin.status).toBe(400);

    // Auth checks on checkout: bad token -> 401, mismatched email -> 403, auth lookup error -> 500
    const badTokenRes = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', 'Bearer not-a-jwt')
      .send({
        idempotencyKey: 'attempt_bad_jwt',
        successUrl: `${ALLOWED_ORIGIN}/ok`,
        cancelUrl: `${ALLOWED_ORIGIN}/cancel`,
      });
    expect(badTokenRes.status).toBe(401);

    const mismatchedEmailRes = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${supporterToken}`)
      .send({
        email: 'someone-else@example.test',
        idempotencyKey: 'attempt_mismatch_email',
        successUrl: `${ALLOWED_ORIGIN}/ok`,
        cancelUrl: `${ALLOWED_ORIGIN}/cancel`,
      });
    expect(mismatchedEmailRes.status).toBe(403);

    vi.spyOn(userSchemaModel, 'findById').mockImplementationOnce(() => { throw new Error('db lookup failed'); });
    const authErrRes = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${supporterToken}`)
      .send({
        idempotencyKey: 'attempt_db_err',
        successUrl: `${ALLOWED_ORIGIN}/ok`,
        cancelUrl: `${ALLOWED_ORIGIN}/cancel`,
      });
    expect(authErrRes.status).toBe(500);

    // One-time tip / other price / unrelated refund ignored
    expect((await h.postWebhook({
      id: 'evt_tip_1',
      type: 'checkout.session.completed',
      created: ts,
      data: { object: { id: 'cs_tip_1', mode: 'payment', customer: 'cus_tip_1' } },
    })).body).toEqual({ received: true, handled: false, outcome: 'ignored' });

    expect((await h.postWebhook({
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
    })).body.outcome).toBe('ignored');

    expect((await h.postWebhook({
      id: 'evt_other_ref',
      type: 'charge.refunded',
      created: ts,
      data: { object: { id: 'ch_tip_1', amount: 1000, amount_refunded: 1000, refunded: true } },
    })).body.outcome).toBe('ignored');

    // Admin auth & validation
    expect((await request(h.testApp).get('/admin/supporter/memberships')).status).toBe(401);
    expect([401, 403]).toContain((await request(h.testApp)
      .get('/admin/supporter/memberships')
      .set('Authorization', `Bearer ${userToken}`)).status);
    expect((await request(h.testApp)
      .post('/admin/supporter/memberships/not-valid/reconcile')
      .set('Authorization', `Bearer ${adminToken}`)).status).toBe(400);
    expect((await request(h.testApp)
      .post('/admin/supporter/memberships/sub_does_not_exist/reconcile')
      .set('Authorization', `Bearer ${adminToken}`)).status).toBe(404);
    expect((await request(h.testApp)
      .post('/admin/supporter/memberships/reconcile-email')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: 'invalid' })).status).toBe(400);
    expect((await request(h.testApp).get('/supporter/webhook')).status).toBe(405);
    expect((await request(h.testApp).get('/supporter/membership/checkout')).status).toBe(405);
    expect((await request(h.testApp).get('/supporter/membership/portal')).status).toBe(405);

    // Offline stale invoice + Stripe outage (502) handling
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
    expect(offlineList.body.memberships[0]).toMatchObject({ status: 'past_due', confirmedInvoiceCount: 1 });
    expect(offlineList.body.memberships[0].paymentFailedAt).not.toBeNull();

    // Unconfigured portal & checkout -> 503; Stripe outage -> 502
    h.setStripeEnabled(true);
    vi.spyOn(h.stripe, 'createCheckoutSession').mockRejectedValueOnce(new StripeApiError(502, 'Stripe outage'));
    expect((await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        idempotencyKey: 'attempt_outage',
        successUrl: `${ALLOWED_ORIGIN}/ok`,
        cancelUrl: `${ALLOWED_ORIGIN}/cancel`,
      })).status).toBe(502);

    h.setConfig({ portalUrl: '', membershipPriceId: '' });
    expect((await request(h.testApp).post('/supporter/membership/portal').send({})).status).toBe(503);
    expect((await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        idempotencyKey: 'attempt_unconf',
        successUrl: `${ALLOWED_ORIGIN}/ok`,
        cancelUrl: `${ALLOWED_ORIGIN}/cancel`,
      })).status).toBe(503);

    // Webhook malformed JSON, missing event fields, and unconfigured secret
    const badJson = '{not-json';
    expect((await request(h.testApp)
      .post('/supporter/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', signStripe(badJson, ts))
      .send(badJson)).status).toBe(400);

    const missingFields = JSON.stringify({ id: 'evt_only_id' });
    expect((await request(h.testApp)
      .post('/supporter/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', signStripe(missingFields, ts))
      .send(missingFields)).status).toBe(400);

    h.setConfig({ stripeWebhookSecret: '' });
    expect((await h.postWebhook({ id: 'evt_unconf', type: 'invoice.paid', created: ts, data: { object: {} } })).status).toBe(503);
  });

  it('handles cancel-at-period-end, immediate cancel, partial vs full refund, prepaid future period, and single-sub admin reconcile', async () => {
    const h = makeTestHarness(new Date('2026-01-15T12:00:00.000Z'));
    const janStart = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);
    const febStart = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);
    const marStart = Math.floor(new Date('2026-03-01T00:00:00.000Z').getTime() / 1000);

    // 1. Refunded January + prepaid February grants NO current access in January, then becomes current in February
    h.stripe.subscriptions.set('sub_prepaid', makeSubscription({
      id: 'sub_prepaid',
      customer: 'cus_prepaid',
      items: { data: [{ price: { id: PRICE_ID }, current_period_start: febStart, current_period_end: marStart }] },
    }));
    await h.postWebhook({
      id: 'evt_prepaid_jan',
      type: 'invoice.paid',
      created: janStart + 5,
      data: {
        object: makeInvoice({
          id: 'in_prepaid_jan',
          subscription: 'sub_prepaid',
          customer: 'cus_prepaid',
          customer_email: 'prepaid@example.test',
          charge: 'ch_prepaid_jan',
          period_start: janStart,
          period_end: febStart,
          lines: { data: [{ price: { id: PRICE_ID }, period: { start: janStart, end: febStart } }] },
        }) as unknown as Record<string, unknown>,
      },
    });
    await h.postWebhook({
      id: 'evt_prepaid_feb',
      type: 'invoice.paid',
      created: janStart + 60,
      data: {
        object: makeInvoice({
          id: 'in_prepaid_feb',
          subscription: 'sub_prepaid',
          customer: 'cus_prepaid',
          customer_email: 'prepaid@example.test',
          charge: 'ch_prepaid_feb',
          period_start: febStart,
          period_end: marStart,
          lines: { data: [{ price: { id: PRICE_ID }, period: { start: febStart, end: marStart } }] },
        }) as unknown as Record<string, unknown>,
      },
    });
    // Partial refund on Jan leaves Jan current; full refund on Jan leaves NO current access in Jan even though Feb is paid!
    await h.postWebhook({
      id: 'evt_prepaid_jan_partial',
      type: 'charge.refunded',
      created: janStart + 100,
      data: { object: { id: 'ch_prepaid_jan', amount: 500, amount_refunded: 200, refunded: false } },
    });
    let res = await request(h.testApp)
      .get('/admin/supporter/memberships?email=prepaid@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.body.memberships[0].isCurrentMember).toBe(true);

    await h.postWebhook({
      id: 'evt_prepaid_jan_full',
      type: 'charge.refunded',
      created: janStart + 120,
      data: { object: { id: 'ch_prepaid_jan', amount: 500, amount_refunded: 500, refunded: true } },
    });
    res = await request(h.testApp)
      .get('/admin/supporter/memberships?email=prepaid@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.body.memberships[0].isCurrentMember).toBe(false);

    // Once February arrives, the prepaid February invoice covers `now`!
    h.setNow(new Date('2026-02-05T12:00:00.000Z'));
    res = await request(h.testApp)
      .get('/admin/supporter/memberships?email=prepaid@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.body.memberships[0].isCurrentMember).toBe(true);

    // 2. Cancel-at-period-end stays current through February, then expires in March; immediate cancel ends right away
    await h.postWebhook({
      id: 'evt_prepaid_cape',
      type: 'customer.subscription.updated',
      created: febStart + 10,
      data: {
        object: makeSubscription({
          id: 'sub_prepaid',
          customer: 'cus_prepaid',
          status: 'active',
          cancel_at_period_end: true,
          items: { data: [{ price: { id: PRICE_ID }, current_period_start: febStart, current_period_end: marStart }] },
        }) as unknown as Record<string, unknown>,
      },
    });
    res = await request(h.testApp)
      .get('/admin/supporter/memberships?email=prepaid@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.body.memberships[0]).toMatchObject({ cancelAtPeriodEnd: true, isCurrentMember: true });

    await h.postWebhook({
      id: 'evt_prepaid_deleted',
      type: 'customer.subscription.deleted',
      created: febStart + 20,
      data: {
        object: makeSubscription({
          id: 'sub_prepaid',
          customer: 'cus_prepaid',
          status: 'canceled',
          canceled_at: febStart + 20,
          ended_at: febStart + 20,
        }) as unknown as Record<string, unknown>,
      },
    });
    res = await request(h.testApp)
      .get('/admin/supporter/memberships?email=prepaid@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.body.memberships[0]).toMatchObject({ status: 'canceled', isCurrentMember: false });

    // 3. Admin single-subscription reconcile pulls from Stripe
    h.stripe.subscriptions.set('sub_reconcile_1', makeSubscription({
      id: 'sub_reconcile_1',
      customer: 'cus_reconcile_1',
      status: 'active',
      items: { data: [{ price: { id: PRICE_ID }, current_period_start: febStart, current_period_end: marStart }] },
    }));
    h.stripe.invoicesBySub.set('sub_reconcile_1', [
      makeInvoice({
        id: 'in_reconcile_1',
        subscription: 'sub_reconcile_1',
        customer: 'cus_reconcile_1',
        customer_email: 'reconcile@example.test',
        charge: 'ch_reconcile_1',
        period_start: febStart,
        period_end: marStart,
        lines: { data: [{ price: { id: PRICE_ID }, period: { start: febStart, end: marStart } }] },
      }),
    ]);
    h.stripe.charges.set('ch_reconcile_1', { id: 'ch_reconcile_1', amount: 500, amount_refunded: 0, refunded: false });
    const recRes = await request(h.testApp)
      .post('/admin/supporter/memberships/sub_reconcile_1/reconcile')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(recRes.status).toBe(200);
    expect(recRes.body.membership).toMatchObject({
      subscriptionId: 'sub_reconcile_1',
      status: 'active',
      isCurrentMember: true,
      confirmedInvoiceCount: 1,
    });
  });

  it('paginates Stripe customers, subscriptions, and invoices end-to-end during signup conflict detection and reconciliation', async () => {
    const start = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);
    const end = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);
    const fetchMock = vi.fn((urlInput: string | URL) => {
      const url = new URL(String(urlInput));
      const p = url.pathname;
      const after = url.searchParams.get('starting_after');
      if (p === '/v1/customers') {
        return Promise.resolve(Response.json({
          data: [{ id: 'cus_paged_1', email: 'delayed@example.test', created: 100 }],
          has_more: false,
        }, { status: 200 }));
      }
      if (p === '/v1/subscriptions') {
        if (!after) {
          return Promise.resolve(Response.json({
            data: [makeSubscription({ id: 'sub_page_1_other', customer: 'cus_paged_1', items: { data: [{ price: { id: OTHER_PRICE_ID } }] } })],
            has_more: true,
          }, { status: 200 }));
        }
        return Promise.resolve(Response.json({
          data: [makeSubscription({ id: 'sub_page_2_match', customer: 'cus_paged_1', status: 'active' })],
          has_more: false,
        }, { status: 200 }));
      }
      if (p === '/v1/invoices') {
        if (!after) {
          return Promise.resolve(Response.json({
            data: [makeInvoice({ id: 'in_page_1_zero', subscription: 'sub_page_2_match', customer: 'cus_paged_1', amount_paid: 0 })],
            has_more: true,
          }, { status: 200 }));
        }
        return Promise.resolve(Response.json({
          data: [makeInvoice({
            id: 'in_page_2_paid',
            subscription: 'sub_page_2_match',
            customer: 'cus_paged_1',
            customer_email: 'delayed@example.test',
            charge: 'ch_page_2',
            period_start: start,
            period_end: end,
          })],
          has_more: false,
        }, { status: 200 }));
      }
      if (p === '/v1/invoice_payments') {
        return Promise.resolve(Response.json({ data: [], has_more: false }, { status: 200 }));
      }
      if (p === '/v1/charges/ch_page_2') {
        return Promise.resolve(Response.json({ id: 'ch_page_2', amount: 500, amount_refunded: 0, refunded: false }, { status: 200 }));
      }
      return Promise.resolve(Response.json({ error: { message: `unexpected ${p}` } }, { status: 404 }));
    });

    const realStripe = createStripeClient('sk_test_paged', fetchMock as unknown as typeof fetch);
    const service = new MembershipService({
      model: musicMembershipModel,
      getConfig: () => ({
        stripeSecretKey: 'sk_test_paged',
        stripeWebhookSecret: WEBHOOK_SECRET,
        membershipPriceId: PRICE_ID,
        portalUrl: PORTAL_URL,
        returnOrigins: [ALLOWED_ORIGIN],
      }),
      getStripeClient: () => realStripe,
      now: () => new Date('2026-01-15T12:00:00.000Z'),
    });

    const checkout = await service.startMembershipCheckout({
      verifiedEmail: 'delayed@example.test',
      idempotencyKey: 'attempt_paged_conflict',
      successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
      cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
    }, [ALLOWED_ORIGIN]);
    expect(checkout).toMatchObject({
      outcome: 'already_active',
      manageUrl: PORTAL_URL,
    });

    const stored = await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_page_2_match' }).lean().exec();
    expect(stored?.confirmedInvoices.map((inv) => inv.invoiceId)).toEqual(['in_page_2_paid']);
  });
});
