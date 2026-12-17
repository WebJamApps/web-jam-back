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
import {
  MembershipService,
  readSupporterConfig,
  type SupporterConfig,
} from '#src/model/supporter/membership-service.js';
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
import { hasCurrentPaidMembership } from '#src/model/supporter/membership-rules.js';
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

  private checkoutSessionsByKey = new Map<string, { id: string; url: string }>();

  private checkoutCounter = 0;

  createCheckoutSession(params: CreateCheckoutSessionParams): Promise<{ id: string; url: string }> {
    this.checkoutCalls.push(params);
    if (params.idempotencyKey && this.checkoutSessionsByKey.has(params.idempotencyKey)) {
      return Promise.resolve(this.checkoutSessionsByKey.get(params.idempotencyKey)!);
    }
    this.checkoutCounter += 1;
    const id = `cs_fixture_${this.checkoutCounter}`;
    const result = { id, url: `https://checkout.stripe.com/c/pay/${id}` };
    if (params.idempotencyKey) {
      this.checkoutSessionsByKey.set(params.idempotencyKey, result);
    }
    return Promise.resolve(result);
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
      return Boolean(query.paymentIntentId && piId === query.paymentIntentId);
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

function repriced(sub: StripeSubscription): StripeSubscription {
  const item = sub.items?.data?.[0];
  return { ...sub, items: { data: [{ ...item, price: { id: OTHER_PRICE_ID } }] } };
}

// The two ways a refresh loses the membership match: Stripe answers 404, or the
// subscription has moved to another price.
const LOSE_MATCH: [string, (stripe: FakeStripeClient, subId: string) => void][] = [
  ['deleted', (stripe, subId) => { stripe.subscriptions.delete(subId); }],
  ['repriced', (stripe, subId) => { stripe.subscriptions.set(subId, repriced(stripe.subscriptions.get(subId)!)); }],
];

// Stands in for a concurrent write that lands while a reconciliation is paused.
function advanceDocVersion(subId: string) {
  return musicMembershipModel.updateOne({ stripeSubscriptionId: subId }, { $inc: { docVersion: 1 } }).exec();
}

type PausableStripeMethod =
  | 'retrieveSubscription'
  | 'listSubscriptionsByCustomer'
  | 'listCustomersByEmail'
  | 'listInvoicesBySubscription';

// Holds the next call to `method` after it has read the fake's state, which the test then
// changes, so the caller carries on with what has become a stale read.
function pauseAfterRead(stripe: FakeStripeClient, method: PausableStripeMethod) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let markReached!: () => void;
  const reached = new Promise<void>((resolve) => { markReached = resolve; });
  const original = (stripe[method] as (arg: string) => Promise<unknown>).bind(stripe);
  vi.spyOn(stripe, method).mockImplementationOnce((async (arg: string) => {
    const staleResult = await original(arg);
    markReached();
    await released;
    return staleResult;
  }) as never);
  return { reached, release };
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

    // 1. Anonymous checkout requires a server-issued attemptToken; simultaneous first submissions reuse ONE session,
    // while two independent visitors get DIFFERENT sessions, and verified cookie-preserving retries keep ONE key!
    const missingToken = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        idempotencyKey: 'attempt_anon_no_token',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(missingToken.status).toBe(400);

    const attemptRes1 = await request(h.testApp).post('/supporter/membership/attempt').send({});
    expect(attemptRes1.status).toBe(201);
    const visitorOneToken = String(attemptRes1.body.attemptToken);

    const [firstCheckout, dupCheckout] = await Promise.all([
      request(h.testApp)
        .post('/supporter/membership/checkout')
        .send({
          attemptToken: visitorOneToken,
          idempotencyKey: 'attempt_anon_1',
          successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
          cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
        }),
      request(h.testApp)
        .post('/supporter/membership/checkout')
        .send({
          attemptToken: visitorOneToken,
          idempotencyKey: 'attempt_anon_1',
          successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
          cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
        }),
    ]);
    expect(firstCheckout.status).toBe(201);
    expect(dupCheckout.status).toBe(201);
    expect(firstCheckout.body).not.toHaveProperty('reusedCustomer');
    expect(dupCheckout.body.sessionId).toBe(firstCheckout.body.sessionId);
    expect(h.stripe.checkoutCalls[0].idempotencyKey).toBe(h.stripe.checkoutCalls[1].idempotencyKey);
    expect(h.stripe.checkoutCalls[0].customerId).toBeUndefined();
    expect(h.stripe.checkoutCalls[0].priceId).toBe(PRICE_ID);

    // An independent anonymous visitor with their own attemptToken sending the exact same client key & URLs gets a DISTINCT session!
    const attemptRes2 = await request(h.testApp).post('/supporter/membership/attempt').send({});
    expect(attemptRes2.status).toBe(201);
    const visitorTwoCheckout = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        attemptToken: String(attemptRes2.body.attemptToken),
        idempotencyKey: 'attempt_anon_1',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(visitorTwoCheckout.status).toBe(201);
    expect(visitorTwoCheckout.body.sessionId).not.toBe(firstCheckout.body.sessionId);
    expect(h.stripe.checkoutCalls[2].idempotencyKey).not.toBe(h.stripe.checkoutCalls[0].idempotencyKey);

    // Verified caller starting with a client idempotencyKey keeps the EXACT SAME Stripe key when echoing the returned Set-Cookie!
    const authFirst = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${formerToken}`)
      .send({
        idempotencyKey: 'auth_cookie_retry_key',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(authFirst.status).toBe(201);
    const setCookieHeader = authFirst.headers['set-cookie'];
    const cookiePair = String(Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader).split(';')[0];
    const authRetry = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${formerToken}`)
      .set('Cookie', cookiePair)
      .send({
        idempotencyKey: 'auth_cookie_retry_key',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(authRetry.status).toBe(201);
    expect(authRetry.body.sessionId).toBe(authFirst.body.sessionId);
    expect(h.stripe.checkoutCalls[h.stripe.checkoutCalls.length - 1].idempotencyKey)
      .toBe(h.stripe.checkoutCalls[h.stripe.checkoutCalls.length - 2].idempotencyKey);

    // 2. Checkout return alone grants NO paid period
    // Stripe creates the customer when checkout completes; a 409 needs its live email.
    h.stripe.customers.push({ id: 'cus_fixture_1', email: 'supporter@example.test' });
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
    const probeAttempt = await request(h.testApp).post('/supporter/membership/attempt').send({});
    const unverifiedProbe = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        email: 'supporter@example.test',
        attemptToken: String(probeAttempt.body.attemptToken),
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
    h.stripe.customers.push({ id: 'cus_fixture_1', email: 'supporter@example.test' });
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
    expect(tempFail.status).toBe(503);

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

    // Signed invoice.paid with NO Stripe API client returns retryable 503 and grants nothing,
    // then succeeds cleanly on replay after recovery!
    h.setStripeEnabled(false);
    const oldPaidTs = Math.floor(new Date('2026-01-01T00:00:05.000Z').getTime() / 1000);
    const offlineEvent: StripeEvent = {
      id: 'evt_offline_unverified_paid',
      type: 'invoice.paid',
      created: oldPaidTs,
      data: {
        object: makeInvoice({
          id: 'in_offline_unverified',
          subscription: 'sub_offline_1',
          customer: 'cus_offline_1',
          customer_email: 'offline@example.test',
        }) as unknown as Record<string, unknown>,
      },
    };
    const offlinePaidRes = await h.postWebhook(offlineEvent);
    expect(offlinePaidRes.status).toBe(503);
    expect(await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_offline_1' }).lean().exec()).toBeNull();

    // Recover Stripe API client and replay the exact same signed event -> activates cleanly!
    h.setStripeEnabled(true);
    h.stripe.subscriptions.set('sub_offline_1', makeSubscription({
      id: 'sub_offline_1',
      customer: 'cus_offline_1',
      status: 'active',
    }));
    const replayPaidRes = await h.postWebhook(offlineEvent);
    expect(replayPaidRes.status).toBe(200);
    expect(replayPaidRes.body.outcome).toBe('applied');
    const recoveredList = await request(h.testApp)
      .get('/admin/supporter/memberships?email=offline@example.test')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(recoveredList.body.memberships[0]).toMatchObject({ status: 'active', confirmedInvoiceCount: 1 });

    // Unconfigured portal & checkout -> 503; Stripe outage -> 502
    h.setStripeEnabled(true);
    const outageAttempt = await request(h.testApp).post('/supporter/membership/attempt').send({});
    vi.spyOn(h.stripe, 'createCheckoutSession').mockRejectedValueOnce(new StripeApiError(502, 'Stripe outage'));
    expect((await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        attemptToken: String(outageAttempt.body.attemptToken),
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
      // Reconciliation refreshes the listed subscription and its customer before trusting them.
      if (p === '/v1/subscriptions/sub_page_2_match') {
        return Promise.resolve(Response.json(
          makeSubscription({ id: 'sub_page_2_match', customer: 'cus_paged_1', status: 'active' }),
          { status: 200 },
        ));
      }
      if (p === '/v1/customers/cus_paged_1') {
        return Promise.resolve(Response.json({ id: 'cus_paged_1', email: 'delayed@example.test', created: 100 }, { status: 200 }));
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
      callerUserId: '507f1f77bcf86cd799439011',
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

  it('rejects unsupported Stripe invoice_payments charge filters, handles refund-first and unrelated charges cleanly', async () => {
    const start = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);
    const end = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);

    // Strict Stripe HTTP mock: rejects ANY /v1/invoice_payments request with unsupported payment[type] (like charge)!
    const strictFetch = vi.fn((urlInput: string | URL) => {
      const url = new URL(String(urlInput));
      const p = url.pathname;
      if (p === '/v1/invoice_payments') {
        const payType = url.searchParams.get('payment[type]');
        if (payType && payType !== 'payment_intent' && payType !== 'payment_record') {
          return Promise.resolve(Response.json({ error: { message: `Invalid payment[type]: ${payType}` } }, { status: 400 }));
        }
        if (payType === 'payment_intent' && url.searchParams.get('payment[payment_intent]') === 'pi_strict_ref') {
          return Promise.resolve(Response.json({
            data: [{ id: 'inpay_strict_1', invoice: 'in_strict_ref', payment: { type: 'payment_intent', payment_intent: 'pi_strict_ref' } }],
            has_more: false,
          }));
        }
        if (url.searchParams.get('invoice') === 'in_strict_ref') {
          return Promise.resolve(Response.json({
            data: [{ id: 'inpay_strict_1', invoice: 'in_strict_ref', payment: { type: 'payment_intent', payment_intent: 'pi_strict_ref' } }],
            has_more: false,
          }));
        }
        return Promise.resolve(Response.json({ data: [], has_more: false }));
      }
      if (p === '/v1/invoices/in_strict_ref') {
        return Promise.resolve(Response.json({
          id: 'in_strict_ref',
          customer: 'cus_strict_1',
          customer_email: 'strict@example.test',
          parent: { subscription_details: { subscription: 'sub_strict_1' } },
          status: 'paid',
          amount_paid: 500,
          currency: 'usd',
          period_start: start,
          period_end: end,
          lines: { data: [{ pricing: { price_details: { price: PRICE_ID } }, period: { start, end } }] },
        }));
      }
      if (p === '/v1/subscriptions/sub_strict_1') {
        return Promise.resolve(Response.json(makeSubscription({ id: 'sub_strict_1', customer: 'cus_strict_1' })));
      }
      if (p === '/v1/customers/cus_strict_1') {
        return Promise.resolve(Response.json({ id: 'cus_strict_1', email: 'strict@example.test' }));
      }
      if (p === '/v1/invoices' && url.searchParams.get('subscription') === 'sub_strict_1') {
        return Promise.resolve(Response.json({
          data: [{
            id: 'in_strict_ref',
            customer: 'cus_strict_1',
            customer_email: 'strict@example.test',
            parent: { subscription_details: { subscription: 'sub_strict_1' } },
            status: 'paid',
            amount_paid: 500,
            currency: 'usd',
            period_start: start,
            period_end: end,
            lines: { data: [{ pricing: { price_details: { price: PRICE_ID } }, period: { start, end } }] },
          }],
          has_more: false,
        }));
      }
      if (p === '/v1/payment_intents/pi_strict_ref') {
        return Promise.resolve(Response.json({ id: 'pi_strict_ref', latest_charge: 'ch_strict_ref' }));
      }
      if (p === '/v1/charges/ch_strict_ref') {
        return Promise.resolve(Response.json({
          id: 'ch_strict_ref', payment_intent: 'pi_strict_ref', amount: 500, amount_refunded: 500, refunded: true,
        }));
      }
      return Promise.resolve(Response.json({ error: { message: `unexpected ${p}` } }, { status: 404 }));
    });

    const realStripe = createStripeClient('sk_test_strict', strictFetch as unknown as typeof fetch);
    const service = new MembershipService({
      model: musicMembershipModel,
      getConfig: () => ({
        stripeSecretKey: 'sk_test_strict',
        stripeWebhookSecret: WEBHOOK_SECRET,
        membershipPriceId: PRICE_ID,
        portalUrl: PORTAL_URL,
        returnOrigins: [ALLOWED_ORIGIN],
      }),
      getStripeClient: () => realStripe,
      now: () => new Date('2026-01-15T12:00:00.000Z'),
    });

    // 1. Refund arrives BEFORE invoice.paid (no charge.invoice) -> resolves cleanly via payment_intent without sending payment[type]=charge!
    const refFirst = await service.processStripeWebhookEvent({
      id: 'evt_strict_ref_first',
      type: 'charge.refunded',
      created: start + 100,
      data: {
        object: {
          id: 'ch_strict_ref',
          payment_intent: 'pi_strict_ref',
          amount: 500,
          amount_refunded: 500,
          refunded: true,
        },
      },
    });
    expect(refFirst).toEqual({ handled: true, outcome: 'reconciled', subscriptionId: 'sub_strict_1' });

    // 2. Unrelated charge with NO payment_intent and NO invoice -> cleanly ignored without any invalid Stripe call!
    const unrelatedNoPi = await service.processStripeWebhookEvent({
      id: 'evt_strict_unrelated_ch',
      type: 'charge.refunded',
      created: start + 200,
      data: { object: { id: 'ch_unrelated_no_pi', amount: 1000, amount_refunded: 1000, refunded: true } },
    });
    expect(unrelatedNoPi).toEqual({ handled: false, outcome: 'ignored' });
  });

  it('requires positive verifiedEmail === true, fails closed on missing/malformed return origins, and refreshes stale local conflicts', async () => {
    const h = makeTestHarness(new Date('2026-01-15T12:00:00.000Z'));
    const listCustomersSpy = vi.spyOn(h.stripe, 'listCustomersByEmail');

    // 1. Missing, null, and false verifiedEmail MUST all return 401 and perform ZERO Stripe customer lookups!
    const unverifiedUsers = [
      await userModel.create({ email: 'missing-ver@example.test', name: 'Missing Ver', userType: 'User' }),
      await userModel.create({ email: 'null-ver@example.test', name: 'Null Ver', userType: 'User', verifiedEmail: null }),
      await userModel.create({ email: 'false-ver@example.test', name: 'False Ver', userType: 'User', verifiedEmail: false }),
    ];
    try {
      for (const u of unverifiedUsers) {
        const tok = authUtils.createJWT({ _id: String(u._id) });
        const res = await request(h.testApp)
          .post('/supporter/membership/checkout')
          .set('Authorization', `Bearer ${tok}`)
          .send({
            idempotencyKey: 'attempt_unver_check',
            successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
            cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
          });
        expect(res.status).toBe(401);
      }
      expect(listCustomersSpy).not.toHaveBeenCalled();
    } finally {
      await userModel.Schema.deleteMany({
        email: { $in: ['missing-ver@example.test', 'null-ver@example.test', 'false-ver@example.test'] },
      });
    }

    // 2. Production config reader + default SupporterController NEVER fall back to mixed AllowUrl CORS list!
    const origAllowUrl = process.env.AllowUrl;
    const origReturnOrigins = process.env.STRIPE_SUPPORTER_RETURN_ORIGINS;
    const origKey = process.env.STRIPE_SECRET_KEY;
    const origPrice = process.env.STRIPE_SUPPORTER_PRICE_ID;
    const origWebhook = process.env.STRIPE_WEBHOOK_SECRET;
    try {
      process.env.AllowUrl = JSON.stringify({
        urls: ['https://jammusic.example', 'https://timshermanmusic.com', 'https://collegelutheran.org', 'https://preview.pages.dev'],
      });
      process.env.STRIPE_SECRET_KEY = 'sk_test_prod_cfg';
      process.env.STRIPE_SUPPORTER_PRICE_ID = PRICE_ID;
      process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;

      delete process.env.STRIPE_SUPPORTER_RETURN_ORIGINS;
      expect(readSupporterConfig().returnOrigins).toEqual([]);

      const prodApp = express();
      prodApp.use(express.json());
      prodApp.use('/supporter', createSupporterRouter(new SupporterController()));
      const unsetRes = await request(prodApp)
        .post('/supporter/membership/checkout')
        .send({
          idempotencyKey: 'prod_unset_origins',
          successUrl: 'https://timshermanmusic.com/ok',
          cancelUrl: 'https://timshermanmusic.com/cancel',
        });
      expect(unsetRes.status).toBe(503);

      process.env.STRIPE_SUPPORTER_RETURN_ORIGINS = '[malformed-json';
      expect(readSupporterConfig().returnOrigins).toEqual([]);
      const badJsonRes = await request(prodApp)
        .post('/supporter/membership/checkout')
        .send({
          idempotencyKey: 'prod_malformed_origins',
          successUrl: 'https://jammusic.example/ok',
          cancelUrl: 'https://jammusic.example/cancel',
        });
      expect(badJsonRes.status).toBe(503);

      process.env.STRIPE_SUPPORTER_RETURN_ORIGINS = 'https://jammusic.example,https://preview.pages.dev';
      expect(readSupporterConfig().returnOrigins).toEqual(['https://jammusic.example']);
    } finally {
      if (origAllowUrl === undefined) delete process.env.AllowUrl; else process.env.AllowUrl = origAllowUrl;
      if (origReturnOrigins === undefined) delete process.env.STRIPE_SUPPORTER_RETURN_ORIGINS; else process.env.STRIPE_SUPPORTER_RETURN_ORIGINS = origReturnOrigins;
      if (origKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = origKey;
      if (origPrice === undefined) delete process.env.STRIPE_SUPPORTER_PRICE_ID; else process.env.STRIPE_SUPPORTER_PRICE_ID = origPrice;
      if (origWebhook === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = origWebhook;
    }

    // 3. Stale local conflicts refresh live against Stripe before refusing checkout!
    // Case A: local `incomplete` vs live Stripe `incomplete_expired` -> refreshes and allows checkout (201)
    await musicMembershipModel.create({
      stripeSubscriptionId: 'sub_stale_inc',
      stripeCustomerId: 'cus_stale_1',
      email: 'supporter@example.test',
      priceId: PRICE_ID,
      status: 'incomplete',
    });
    h.stripe.customers.push({ id: 'cus_stale_1', email: 'supporter@example.test', created: 100 });
    h.stripe.subscriptions.set('sub_stale_inc', makeSubscription({
      id: 'sub_stale_inc',
      customer: 'cus_stale_1',
      status: 'incomplete_expired',
    }));
    const rejoinAfterExpired = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${supporterToken}`)
      .send({
        idempotencyKey: 'rejoin_after_incomplete_expired',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(rejoinAfterExpired.status).toBe(201);
    expect((await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_stale_inc' }).lean().exec())?.status).toBe('incomplete_expired');

    // Case B: local `active` vs live Stripe `canceled` (no covering invoice) -> refreshes and allows checkout (201)
    await musicMembershipModel.create({
      stripeSubscriptionId: 'sub_stale_act',
      stripeCustomerId: 'cus_stale_1',
      email: 'supporter@example.test',
      priceId: PRICE_ID,
      status: 'active',
    });
    h.stripe.subscriptions.set('sub_stale_act', makeSubscription({
      id: 'sub_stale_act',
      customer: 'cus_stale_1',
      status: 'canceled',
      ended_at: Math.floor(new Date('2026-01-10T00:00:00.000Z').getTime() / 1000),
    }));
    const rejoinAfterCanceled = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${supporterToken}`)
      .send({
        idempotencyKey: 'rejoin_after_canceled',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(rejoinAfterCanceled.status).toBe(201);
    expect((await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_stale_act' }).lean().exec())?.status).toBe('canceled');

    // Case C: local `past_due` vs live Stripe `past_due` -> STILL blocked with 409!
    await musicMembershipModel.create({
      stripeSubscriptionId: 'sub_live_past_due',
      stripeCustomerId: 'cus_stale_1',
      email: 'supporter@example.test',
      priceId: PRICE_ID,
      status: 'past_due',
    });
    h.stripe.subscriptions.set('sub_live_past_due', makeSubscription({
      id: 'sub_live_past_due',
      customer: 'cus_stale_1',
      status: 'past_due',
    }));
    const blockedPastDue = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${supporterToken}`)
      .send({
        idempotencyKey: 'blocked_live_past_due',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(blockedPastDue.status).toBe(409);

    // 4. Forged attemptToken returns 400; another caller's attemptToken returns 403
    expect((await request(h.testApp)
      .post('/supporter/membership/checkout')
      .send({
        attemptToken: 'v1.a.00000000000000000000000000000000.9999999999.0000000000000000000000000000000000000000000000000000000000000000',
        successUrl: `${ALLOWED_ORIGIN}/ok`,
        cancelUrl: `${ALLOWED_ORIGIN}/cancel`,
      })).status).toBe(400);

    const anonAttempt = await request(h.testApp).post('/supporter/membership/attempt').send({});
    expect((await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${formerToken}`)
      .send({
        attemptToken: anonAttempt.body.attemptToken,
        successUrl: `${ALLOWED_ORIGIN}/ok`,
        cancelUrl: `${ALLOWED_ORIGIN}/cancel`,
      })).status).toBe(403);
  });

  it('protects concurrent status against paused invoice lookups, reconciles same-second ties, and preserves newer customer email on reconcile', async () => {
    const h = makeTestHarness(new Date('2026-02-05T12:00:00.000Z'));
    const m1Start = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);
    const m1End = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);
    const failTs = m1End + 60;

    h.stripe.customers.push({ id: 'cus_conc_1', email: 'old-email@example.test' });
    h.stripe.subscriptions.set('sub_conc_1', makeSubscription({
      id: 'sub_conc_1',
      customer: 'cus_conc_1',
      status: 'active',
    }));

    // 1. Pause listInvoicePaymentsByInvoice during invoice.paid, commit a newer invoice.payment_failed, then resume!
    let releasePause!: () => void;
    const pausedPromise = new Promise<void>((resolve) => { releasePause = resolve; });
    let enteredPause!: () => void;
    const reachedPause = new Promise<void>((resolve) => { enteredPause = resolve; });

    vi.spyOn(h.stripe, 'listInvoicePaymentsByInvoice').mockImplementationOnce(async () => {
      enteredPause();
      await pausedPromise;
      return [];
    });

    const paidPromise = h.service.processStripeWebhookEvent({
      id: 'evt_conc_paid',
      type: 'invoice.paid',
      created: m1Start + 10,
      data: {
        object: makeInvoice({
          id: 'in_conc_m1',
          subscription: 'sub_conc_1',
          customer: 'cus_conc_1',
          customer_email: 'old-email@example.test',
          period_start: m1Start,
          period_end: m1End,
          lines: { data: [{ price: { id: PRICE_ID }, period: { start: m1Start, end: m1End } }] },
        }) as unknown as Record<string, unknown>,
      },
    });

    await reachedPause;
    // Commit newer payment failure while invoice.paid is paused, and update live Stripe sub to past_due
    h.stripe.subscriptions.set('sub_conc_1', makeSubscription({
      id: 'sub_conc_1',
      customer: 'cus_conc_1',
      status: 'past_due',
    }));
    await h.service.processStripeWebhookEvent({
      id: 'evt_conc_fail',
      type: 'invoice.payment_failed',
      created: failTs,
      data: {
        object: makeInvoice({
          id: 'in_conc_m2_fail',
          subscription: 'sub_conc_1',
          customer: 'cus_conc_1',
          customer_email: 'old-email@example.test',
          status: 'open',
          amount_paid: 0,
        }) as unknown as Record<string, unknown>,
      },
    });

    releasePause();
    await paidPromise;

    const afterPause = await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_conc_1' }).lean().exec();
    expect(afterPause?.status).toBe('past_due');
    expect(afterPause?.paymentFailedAt).not.toBeNull();
    expect(afterPause?.lastFailureInvoiceId).toBe('in_conc_m2_fail');
    expect(afterPause?.confirmedInvoices.map((i) => i.invoiceId)).toEqual(['in_conc_m1']);

    // 2. Same-second subscription update tie reconciles against live Stripe (stays past_due)
    const tieSubRes = await h.postWebhook({
      id: 'evt_conc_sub_tie',
      type: 'customer.subscription.updated',
      created: failTs,
      data: {
        object: makeSubscription({
          id: 'sub_conc_1',
          customer: 'cus_conc_1',
          status: 'active',
        }) as unknown as Record<string, unknown>,
      },
    });
    expect(tieSubRes.status).toBe(200);
    expect(tieSubRes.body.outcome).toBe('reconciled');
    expect((await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_conc_1' }).lean().exec())?.status).toBe('past_due');

    // 3. Email change via customer.updated followed by admin reconciliation against older invoice preserves new email!
    h.stripe.customers[0].email = 'new-email@example.test';
    await h.postWebhook({
      id: 'evt_conc_email_change',
      type: 'customer.updated',
      created: failTs + 100,
      data: { object: { id: 'cus_conc_1', email: 'new-email@example.test' } },
    });
    h.stripe.invoicesBySub.set('sub_conc_1', [
      makeInvoice({
        id: 'in_conc_m1',
        subscription: 'sub_conc_1',
        customer: 'cus_conc_1',
        customer_email: 'old-email@example.test', // frozen historical email on finalized invoice
        charge: 'ch_conc_m1',
        period_start: m1Start,
        period_end: m1End,
        lines: { data: [{ price: { id: PRICE_ID }, period: { start: m1Start, end: m1End } }] },
      }),
    ]);
    h.stripe.charges.set('ch_conc_m1', { id: 'ch_conc_m1', amount: 500, amount_refunded: 0, refunded: false });

    const recRes = await request(h.testApp)
      .post('/admin/supporter/memberships/sub_conc_1/reconcile')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(recRes.status).toBe(200);
    expect(recRes.body.membership.email).toBe('new-email@example.test');
    expect((await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_conc_1' }).lean().exec())?.email).toBe('new-email@example.test');
  });

  it('requires explicit USD currency on webhooks and reconciliation, and checks live price and email before blocking signup', async () => {
    const h = makeTestHarness(new Date('2026-01-15T12:00:00.000Z'));
    const start = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);
    const end = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);

    // 1. EUR and missing-currency invoices are rejected on BOTH webhook AND reconciliation!
    h.stripe.customers.push({ id: 'cus_fx_1', email: 'fx@example.test' });
    h.stripe.subscriptions.set('sub_fx_1', makeSubscription({ id: 'sub_fx_1', customer: 'cus_fx_1', status: 'active' }));
    const eurInvoice = makeInvoice({
      id: 'in_fx_eur',
      subscription: 'sub_fx_1',
      customer: 'cus_fx_1',
      customer_email: 'fx@example.test',
      currency: 'eur',
      period_start: start,
      period_end: end,
    });
    const noCurInvoice = makeInvoice({
      id: 'in_fx_none',
      subscription: 'sub_fx_1',
      customer: 'cus_fx_1',
      customer_email: 'fx@example.test',
      currency: undefined,
      period_start: start,
      period_end: end,
    });
    expect((await h.postWebhook({
      id: 'evt_fx_eur',
      type: 'invoice.paid',
      created: start + 10,
      data: { object: eurInvoice as unknown as Record<string, unknown> },
    })).body.outcome).toBe('ignored');
    expect((await h.postWebhook({
      id: 'evt_fx_none',
      type: 'invoice.paid',
      created: start + 11,
      data: { object: noCurInvoice as unknown as Record<string, unknown> },
    })).body.outcome).toBe('ignored');

    h.stripe.invoicesBySub.set('sub_fx_1', [eurInvoice, noCurInvoice]);
    const fxRec = await request(h.testApp)
      .post('/admin/supporter/memberships/sub_fx_1/reconcile')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(fxRec.status).toBe(200);
    expect(fxRec.body.membership).toMatchObject({
      confirmedInvoiceCount: 0,
      isCurrentMember: false,
    });

    // 2. Stale local email match whose live Stripe subscription has a DIFFERENT price, moved to a DIFFERENT email,
    //    or whose live customer holds NO email must NOT block signup!
    await musicMembershipModel.create({
      stripeSubscriptionId: 'sub_diff_price',
      stripeCustomerId: 'cus_diff_price',
      email: 'supporter@example.test',
      priceId: PRICE_ID,
      status: 'active',
    });
    h.stripe.customers.push({ id: 'cus_diff_price', email: 'supporter@example.test', created: 50 });
    h.stripe.subscriptions.set('sub_diff_price', makeSubscription({
      id: 'sub_diff_price',
      customer: 'cus_diff_price',
      status: 'active',
      items: { data: [{ price: { id: OTHER_PRICE_ID }, current_period_start: start, current_period_end: end }] },
    }));

    await musicMembershipModel.create({
      stripeSubscriptionId: 'sub_moved_email',
      stripeCustomerId: 'cus_moved_email',
      email: 'supporter@example.test',
      priceId: PRICE_ID,
      status: 'active',
    });
    h.stripe.customers.push({ id: 'cus_moved_email', email: 'moved-away@example.test', created: 60 });
    h.stripe.subscriptions.set('sub_moved_email', makeSubscription({
      id: 'sub_moved_email',
      customer: 'cus_moved_email',
      status: 'active',
    }));

    await musicMembershipModel.create({
      stripeSubscriptionId: 'sub_no_email',
      stripeCustomerId: 'cus_no_email',
      email: 'supporter@example.test',
      priceId: PRICE_ID,
      status: 'active',
    });
    h.stripe.customers.push({ id: 'cus_no_email', email: null, created: 70 });
    h.stripe.subscriptions.set('sub_no_email', makeSubscription({
      id: 'sub_no_email',
      customer: 'cus_no_email',
      status: 'active',
    }));

    const allowedSignup = await request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${supporterToken}`)
      .send({
        idempotencyKey: 'allow_after_price_and_email_drift',
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    expect(allowedSignup.status).toBe(201);
    expect((await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_moved_email' }).lean().exec())?.email)
      .toBe('moved-away@example.test');
  });

  it('covers first subscription lookup pause, in-flight customer edits during reconciliation, and same-second failures with and without API client', async () => {
    const h = makeTestHarness(new Date('2026-02-05T12:00:00.000Z'));
    const m1Start = Math.floor(new Date('2026-01-01T00:00:00.000Z').getTime() / 1000);
    const m1End = Math.floor(new Date('2026-02-01T00:00:00.000Z').getTime() / 1000);
    const failTs = m1End + 60;

    // 1. Pause during the FIRST retrieveSubscription call inside handleInvoicePaid while a newer failure commits!
    h.stripe.customers.push({ id: 'cus_first_pause', email: 'first-pause@example.test' });
    h.stripe.subscriptions.set('sub_first_pause', makeSubscription({
      id: 'sub_first_pause',
      customer: 'cus_first_pause',
      status: 'active',
    }));

    let releaseFirstSub!: () => void;
    const pauseFirstSub = new Promise<void>((resolve) => { releaseFirstSub = resolve; });
    let enteredFirstSub!: () => void;
    const reachedFirstSub = new Promise<void>((resolve) => { enteredFirstSub = resolve; });

    const origRetrieveSub = h.stripe.retrieveSubscription.bind(h.stripe);
    vi.spyOn(h.stripe, 'retrieveSubscription').mockImplementationOnce(async (id: string) => {
      const staleActive = await origRetrieveSub(id);
      enteredFirstSub();
      await pauseFirstSub;
      return staleActive;
    });

    const paidFirstPromise = h.service.processStripeWebhookEvent({
      id: 'evt_first_pause_paid',
      type: 'invoice.paid',
      created: m1Start + 10,
      data: {
        object: makeInvoice({
          id: 'in_first_pause_m1',
          subscription: 'sub_first_pause',
          customer: 'cus_first_pause',
          customer_email: 'first-pause@example.test',
          period_start: m1Start,
          period_end: m1End,
          lines: { data: [{ price: { id: PRICE_ID }, period: { start: m1Start, end: m1End } }] },
        }) as unknown as Record<string, unknown>,
      },
    });

    await reachedFirstSub;
    h.stripe.subscriptions.set('sub_first_pause', makeSubscription({
      id: 'sub_first_pause',
      customer: 'cus_first_pause',
      status: 'past_due',
    }));
    await h.service.processStripeWebhookEvent({
      id: 'evt_first_pause_fail',
      type: 'invoice.payment_failed',
      created: failTs,
      data: {
        object: makeInvoice({
          id: 'in_first_pause_m2_fail',
          subscription: 'sub_first_pause',
          customer: 'cus_first_pause',
          customer_email: 'first-pause@example.test',
          status: 'open',
          amount_paid: 0,
        }) as unknown as Record<string, unknown>,
      },
    });

    releaseFirstSub();
    await paidFirstPromise;

    const afterFirstPause = await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_first_pause' }).lean().exec();
    expect(afterFirstPause?.status).toBe('past_due');
    expect(afterFirstPause?.paymentFailedAt).not.toBeNull();
    expect(afterFirstPause?.lastFailureInvoiceId).toBe('in_first_pause_m2_fail');

    // 2. Customer edit while reconciliation is in flight (paused during listInvoicesBySubscription) is preserved!
    h.stripe.customers.push({
      id: 'cus_inflight_1',
      email: 'before-edit@example.test',
      invoice_settings: { default_payment_method: 'pm_before' },
    });
    h.stripe.subscriptions.set('sub_inflight_1', makeSubscription({
      id: 'sub_inflight_1',
      customer: 'cus_inflight_1',
      status: 'active',
      default_payment_method: null,
    }));
    h.stripe.invoicesBySub.set('sub_inflight_1', [
      makeInvoice({
        id: 'in_inflight_m1',
        subscription: 'sub_inflight_1',
        customer: 'cus_inflight_1',
        customer_email: 'before-edit@example.test',
        charge: 'ch_inflight_m1',
        period_start: m1Start,
        period_end: m1End,
        lines: { data: [{ price: { id: PRICE_ID }, period: { start: m1Start, end: m1End } }] },
      }),
    ]);
    h.stripe.charges.set('ch_inflight_m1', { id: 'ch_inflight_m1', amount: 500, amount_refunded: 0, refunded: false });
    await musicMembershipModel.create({
      stripeSubscriptionId: 'sub_inflight_1',
      stripeCustomerId: 'cus_inflight_1',
      email: 'before-edit@example.test',
      priceId: PRICE_ID,
      status: 'active',
      defaultPaymentMethodId: 'pm_before',
    });

    let releaseInvList!: () => void;
    const pauseInvList = new Promise<void>((resolve) => { releaseInvList = resolve; });
    let enteredInvList!: () => void;
    const reachedInvList = new Promise<void>((resolve) => { enteredInvList = resolve; });

    const origListInv = h.stripe.listInvoicesBySubscription.bind(h.stripe);
    vi.spyOn(h.stripe, 'listInvoicesBySubscription').mockImplementationOnce(async (id: string) => {
      enteredInvList();
      await pauseInvList;
      return origListInv(id);
    });

    const reconcilePromise = h.service.reconcileSubscription('sub_inflight_1');
    await reachedInvList;

    // Customer updates email and removes default payment method while reconciliation is in flight!
    const custIdx = h.stripe.customers.findIndex((c) => c.id === 'cus_inflight_1');
    h.stripe.customers[custIdx] = {
      id: 'cus_inflight_1',
      email: 'after-edit@example.test',
      invoice_settings: { default_payment_method: null },
    };
    await h.service.processStripeWebhookEvent({
      id: 'evt_inflight_cust_edit',
      type: 'customer.updated',
      created: failTs + 50,
      data: {
        object: {
          id: 'cus_inflight_1',
          email: 'after-edit@example.test',
          invoice_settings: { default_payment_method: null },
        },
      },
    });

    releaseInvList();
    await reconcilePromise;

    const afterInflight = await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_inflight_1' }).lean().exec();
    expect(afterInflight?.email).toBe('after-edit@example.test');
    expect(afterInflight?.defaultPaymentMethodId).toBeNull();

    // 3. Same-second failures in BOTH delivery orders, WITH and WITHOUT the Stripe API client!
    const tieTs = failTs + 200;
    // Order A: invoice.paid first, then SAME-SECOND invoice.payment_failed
    h.stripe.customers.push({ id: 'cus_tie_a', email: 'tie-a@example.test' });
    h.stripe.subscriptions.set('sub_tie_a', makeSubscription({ id: 'sub_tie_a', customer: 'cus_tie_a', status: 'active' }));
    await h.postWebhook({
      id: 'evt_tie_a_paid',
      type: 'invoice.paid',
      created: tieTs,
      data: {
        object: makeInvoice({
          id: 'in_tie_a_m1',
          subscription: 'sub_tie_a',
          customer: 'cus_tie_a',
          customer_email: 'tie-a@example.test',
          period_start: m1Start,
          period_end: m1End,
          lines: { data: [{ price: { id: PRICE_ID }, period: { start: m1Start, end: m1End } }] },
        }) as unknown as Record<string, unknown>,
      },
    });

    // Without Stripe client: tied failure MUST return retryable 503 and NOT consume evt_tie_a_fail!
    h.setStripeEnabled(false);
    const tieFailEvent: StripeEvent = {
      id: 'evt_tie_a_fail',
      type: 'invoice.payment_failed',
      created: tieTs,
      data: {
        object: makeInvoice({
          id: 'in_tie_a_m2_fail',
          subscription: 'sub_tie_a',
          customer: 'cus_tie_a',
          customer_email: 'tie-a@example.test',
          status: 'open',
          amount_paid: 0,
        }) as unknown as Record<string, unknown>,
      },
    };
    const tieOfflineRes = await h.postWebhook(tieFailEvent);
    expect(tieOfflineRes.status).toBe(503);

    // Recover Stripe client with live past_due subscription and replay evt_tie_a_fail -> retains BOTH failure fields!
    h.setStripeEnabled(true);
    h.stripe.subscriptions.set('sub_tie_a', makeSubscription({ id: 'sub_tie_a', customer: 'cus_tie_a', status: 'past_due' }));
    const tieRecoveredRes = await h.postWebhook(tieFailEvent);
    expect(tieRecoveredRes.status).toBe(200);
    expect(tieRecoveredRes.body.outcome).toBe('reconciled');
    const afterTieA = await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_tie_a' }).lean().exec();
    expect(afterTieA?.status).toBe('past_due');
    expect(afterTieA?.paymentFailedAt).not.toBeNull();
    expect(afterTieA?.lastFailureInvoiceId).toBe('in_tie_a_m2_fail');

    // Order B: invoice.payment_failed first, then SAME-SECOND customer.subscription.updated (offline 503 -> replay preserves failure!)
    h.stripe.customers.push({ id: 'cus_tie_b', email: 'tie-b@example.test' });
    h.stripe.subscriptions.set('sub_tie_b', makeSubscription({ id: 'sub_tie_b', customer: 'cus_tie_b', status: 'past_due' }));
    await h.postWebhook({
      id: 'evt_tie_b_fail',
      type: 'invoice.payment_failed',
      created: tieTs,
      data: {
        object: makeInvoice({
          id: 'in_tie_b_fail',
          subscription: 'sub_tie_b',
          customer: 'cus_tie_b',
          customer_email: 'tie-b@example.test',
          status: 'open',
          amount_paid: 0,
        }) as unknown as Record<string, unknown>,
      },
    });
    h.setStripeEnabled(false);
    const tieSubEvent: StripeEvent = {
      id: 'evt_tie_b_sub',
      type: 'customer.subscription.updated',
      created: tieTs,
      data: {
        object: makeSubscription({ id: 'sub_tie_b', customer: 'cus_tie_b', status: 'active' }) as unknown as Record<string, unknown>,
      },
    };
    expect((await h.postWebhook(tieSubEvent)).status).toBe(503);
    h.setStripeEnabled(true);
    const tieBRec = await h.postWebhook(tieSubEvent);
    expect(tieBRec.status).toBe(200);
    expect(tieBRec.body.outcome).toBe('reconciled');
    const afterTieB = await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_tie_b' }).lean().exec();
    expect(afterTieB?.status).toBe('past_due');
    expect(afterTieB?.paymentFailedAt).not.toBeNull();
    expect(afterTieB?.lastFailureInvoiceId).toBe('in_tie_b_fail');
  });

  it('refreshes subscription state the signup check fetched before a newer payment failure committed', async () => {
    const h = makeTestHarness(new Date('2026-02-05T12:00:00.000Z'));
    const failTs = Math.floor(new Date('2026-02-01T00:01:00.000Z').getTime() / 1000);
    const deliverFailure = (subscriptionId: string, customerId: string, suffix: string) => h.postWebhook({
      id: `evt_signup_race_fail_${suffix}`,
      type: 'invoice.payment_failed',
      created: failTs,
      data: {
        object: makeInvoice({
          id: `in_signup_race_fail_${suffix}`,
          subscription: subscriptionId,
          customer: customerId,
          status: 'open',
          amount_paid: 0,
        }) as unknown as Record<string, unknown>,
      },
    });
    const startSignup = (token: string, idempotencyKey: string) => Promise.resolve(request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${token}`)
      .send({
        idempotencyKey,
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      }));
    const expectFailureKept = async (subscriptionId: string, suffix: string) => {
      const doc = await musicMembershipModel.findOne({ stripeSubscriptionId: subscriptionId }).lean().exec();
      expect(doc?.status).toBe('past_due');
      expect(doc?.paymentFailedAt).not.toBeNull();
      expect(doc?.lastFailureInvoiceId).toBe(`in_signup_race_fail_${suffix}`);
    };

    // 1. A local record under the verified email sends the check through its first loop, which
    // reads the subscription before reconciliation records its version baseline.
    h.stripe.customers.push({ id: 'cus_signup_race_local', email: 'former@example.test' });
    h.stripe.subscriptions.set('sub_signup_race_local', makeSubscription({
      id: 'sub_signup_race_local',
      customer: 'cus_signup_race_local',
      status: 'active',
    }));
    await musicMembershipModel.create({
      stripeSubscriptionId: 'sub_signup_race_local',
      stripeCustomerId: 'cus_signup_race_local',
      email: 'former@example.test',
      priceId: PRICE_ID,
      status: 'active',
    });
    const localPause = pauseAfterRead(h.stripe, 'retrieveSubscription');
    const localSignup = startSignup(formerToken, 'signup_race_local');
    await localPause.reached;
    h.stripe.subscriptions.set('sub_signup_race_local', makeSubscription({
      id: 'sub_signup_race_local',
      customer: 'cus_signup_race_local',
      status: 'past_due',
    }));
    expect((await deliverFailure('sub_signup_race_local', 'cus_signup_race_local', 'local')).status).toBe(200);
    localPause.release();
    expect((await localSignup).status).toBe(409);
    await expectFailureKept('sub_signup_race_local', 'local');

    // 2. A record kept under an older address is reached only through the Stripe customer list,
    // whose subscriptions are listed before reconciliation records its baseline.
    h.stripe.customers.push({ id: 'cus_signup_race_list', email: 'unrelated@example.test' });
    h.stripe.subscriptions.set('sub_signup_race_list', makeSubscription({
      id: 'sub_signup_race_list',
      customer: 'cus_signup_race_list',
      status: 'active',
    }));
    await musicMembershipModel.create({
      stripeSubscriptionId: 'sub_signup_race_list',
      stripeCustomerId: 'cus_signup_race_list',
      email: 'older-address@example.test',
      priceId: PRICE_ID,
      status: 'active',
    });
    const listPause = pauseAfterRead(h.stripe, 'listSubscriptionsByCustomer');
    const listSignup = startSignup(unrelatedToken, 'signup_race_list');
    await listPause.reached;
    h.stripe.subscriptions.set('sub_signup_race_list', makeSubscription({
      id: 'sub_signup_race_list',
      customer: 'cus_signup_race_list',
      status: 'past_due',
    }));
    expect((await deliverFailure('sub_signup_race_list', 'cus_signup_race_list', 'list')).status).toBe(200);
    listPause.release();
    expect((await listSignup).status).toBe(409);
    await expectFailureKept('sub_signup_race_list', 'list');
  });

  it('reuses a prior membership customer only while Stripe still holds the verified email on it', async () => {
    const h = makeTestHarness();
    // Promise.resolve sends the request now, so a test can wait for it to reach a pause.
    const signup = (idempotencyKey: string) => Promise.resolve(request(h.testApp)
      .post('/supporter/membership/checkout')
      .set('Authorization', `Bearer ${formerToken}`)
      .send({
        idempotencyKey,
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      }));
    const addPriorCustomer = (customerId: string) => {
      h.stripe.customers.push({ id: customerId, email: 'former@example.test' });
      h.stripe.subscriptions.set(`sub_${customerId}`, makeSubscription({
        id: `sub_${customerId}`,
        customer: customerId,
        status: 'canceled',
        canceled_at: Math.floor(new Date('2026-01-05T00:00:00.000Z').getTime() / 1000),
        ended_at: Math.floor(new Date('2026-01-05T00:00:00.000Z').getTime() / 1000),
      }));
    };
    const replaceCustomer = (customer: StripeCustomer) => {
      h.stripe.customers[h.stripe.customers.findIndex((c) => c.id === customer.id)] = customer;
    };
    const lastCheckout = () => h.stripe.checkoutCalls[h.stripe.checkoutCalls.length - 1];

    // 1. The customer moves to another address after the listing: reconciliation saves the new
    // address, and checkout must not prefill that customer for the old one.
    addPriorCustomer('cus_reuse_moved');
    const movedPause = pauseAfterRead(h.stripe, 'listCustomersByEmail');
    const movedSignup = signup('reuse_moved');
    await movedPause.reached;
    replaceCustomer({ id: 'cus_reuse_moved', email: 'moved-away@example.test' });
    movedPause.release();
    expect((await movedSignup).status).toBe(201);
    expect(lastCheckout()).toMatchObject({ customerId: undefined, customerEmail: 'former@example.test' });
    const movedDoc = await musicMembershipModel.findOne({ stripeSubscriptionId: 'sub_cus_reuse_moved' }).lean().exec();
    expect(movedDoc?.email).toBe('moved-away@example.test');

    // 2. A customer deleted after the listing is never reused, even though the record keeps the
    // verified address as its fallback.
    addPriorCustomer('cus_reuse_deleted');
    const deletedPause = pauseAfterRead(h.stripe, 'listCustomersByEmail');
    const deletedSignup = signup('reuse_deleted');
    await deletedPause.reached;
    replaceCustomer({ id: 'cus_reuse_deleted', deleted: true });
    deletedPause.release();
    expect((await deletedSignup).status).toBe(201);
    expect(lastCheckout()).toMatchObject({ customerId: undefined, customerEmail: 'former@example.test' });

    // 3. A customer that still holds the verified address is reused.
    addPriorCustomer('cus_reuse_kept');
    expect((await signup('reuse_kept')).status).toBe(201);
    expect(lastCheckout()).toMatchObject({ customerId: 'cus_reuse_kept', customerEmail: undefined });
  });

  it('grants no paid period when a refresh finds the subscription deleted or moved off the membership price', async () => {
    for (const [label, loseMatch] of LOSE_MATCH) {
      const h = makeTestHarness();
      const paidSub = `sub_lost_paid_${label}`;
      const reconciledSub = `sub_lost_reconcile_${label}`;
      for (const subId of [paidSub, reconciledSub]) {
        const customerId = `cus_${subId}`;
        h.stripe.customers.push({ id: customerId, email: 'lost-match@example.test' });
        h.stripe.subscriptions.set(subId, makeSubscription({ id: subId, customer: customerId, status: 'active' }));
        h.stripe.invoicesBySub.set(subId, [makeInvoice({
          id: `in_${subId}`,
          subscription: subId,
          customer: customerId,
          charge: `ch_${subId}`,
          payment_intent: null,
        })]);
        h.stripe.charges.set(`ch_${subId}`, { id: `ch_${subId}`, amount: 500, amount_refunded: 0, refunded: false });
        // eslint-disable-next-line no-await-in-loop
        await musicMembershipModel.create({
          stripeSubscriptionId: subId,
          stripeCustomerId: customerId,
          email: 'lost-match@example.test',
          priceId: PRICE_ID,
          status: 'active',
        });
      }
      const expectNoPaidPeriod = async (subId: string) => {
        const doc = await musicMembershipModel.findOne({ stripeSubscriptionId: subId }).lean().exec();
        expect(doc?.confirmedInvoices ?? []).toHaveLength(0);
        expect(hasCurrentPaidMembership(doc!, h.getNow())).toBe(false);
        return doc;
      };

      // 1. invoice.paid: the version moves during the first lookup, so the refresh decides.
      const paidPause = pauseAfterRead(h.stripe, 'retrieveSubscription');
      const paidPromise = h.service.processStripeWebhookEvent({
        id: `evt_lost_paid_${label}`,
        type: 'invoice.paid',
        created: Math.floor(new Date('2026-01-01T00:00:05.000Z').getTime() / 1000),
        data: { object: h.stripe.invoicesBySub.get(paidSub)![0] as unknown as Record<string, unknown> },
      });
      // eslint-disable-next-line no-await-in-loop
      await paidPause.reached;
      // eslint-disable-next-line no-await-in-loop
      await advanceDocVersion(paidSub);
      loseMatch(h.stripe, paidSub);
      paidPause.release();
      // eslint-disable-next-line no-await-in-loop
      expect(await paidPromise).toEqual({ handled: false, outcome: 'ignored' });
      // eslint-disable-next-line no-await-in-loop
      const paidDoc = await expectNoPaidPeriod(paidSub);
      expect(paidDoc?.processedEventIds).not.toContain(`evt_lost_paid_${label}`);

      // 2. Reconciliation: the version moves while invoices are listed, so the refresh decides.
      const reconcilePause = pauseAfterRead(h.stripe, 'listInvoicesBySubscription');
      const reconcilePromise = h.service.reconcileSubscription(reconciledSub);
      // eslint-disable-next-line no-await-in-loop
      await reconcilePause.reached;
      // eslint-disable-next-line no-await-in-loop
      await advanceDocVersion(reconciledSub);
      loseMatch(h.stripe, reconciledSub);
      reconcilePause.release();
      // eslint-disable-next-line no-await-in-loop
      expect(await reconcilePromise).toEqual({ matched: false, membership: null });
      // eslint-disable-next-line no-await-in-loop
      await expectNoPaidPeriod(reconciledSub);
      // eslint-disable-next-line no-await-in-loop
      await musicMembershipModel.deleteMany({});
    }
  });

  it('decides signup conflicts on the subscription that reconciliation refreshed, in both loops', async () => {
    const canceledAt = Math.floor(new Date('2026-01-05T00:00:00.000Z').getTime() / 1000);
    const changes: [string, (sub: StripeSubscription) => StripeSubscription, string | null][] = [
      ['canceled', (sub) => ({ ...sub, status: 'canceled', canceled_at: canceledAt, ended_at: canceledAt }), 'canceled'],
      ['repriced', repriced, null],
    ];
    const loops: [string, string, string, 'retrieveSubscription' | 'listSubscriptionsByCustomer'][] = [
      // The first loop reaches the record through its verified email.
      ['local', 'former@example.test', formerToken, 'retrieveSubscription'],
      // The customer loop reaches a record kept under an older address.
      ['list', 'older-address@example.test', unrelatedToken, 'listSubscriptionsByCustomer'],
    ];
    for (const [loop, docEmail, token, pausedMethod] of loops) {
      for (const [label, change, expectedReuse] of changes) {
        const h = makeTestHarness();
        const subId = `sub_refreshed_${loop}_${label}`;
        const customerId = `cus_refreshed_${loop}_${label}`;
        const customerEmail = loop === 'local' ? 'former@example.test' : 'unrelated@example.test';
        h.stripe.customers.push({ id: customerId, email: customerEmail });
        h.stripe.subscriptions.set(subId, makeSubscription({ id: subId, customer: customerId, status: 'active' }));
        // eslint-disable-next-line no-await-in-loop
        await musicMembershipModel.create({
          stripeSubscriptionId: subId,
          stripeCustomerId: customerId,
          email: docEmail,
          priceId: PRICE_ID,
          status: 'active',
        });

        const pause = pauseAfterRead(h.stripe, pausedMethod);
        const signup = request(h.testApp)
          .post('/supporter/membership/checkout')
          .set('Authorization', `Bearer ${token}`)
          .send({
            idempotencyKey: `refreshed_${loop}_${label}`,
            successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
            cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
          });
        const signupDone = Promise.resolve(signup);
        // eslint-disable-next-line no-await-in-loop
        await pause.reached;
        h.stripe.subscriptions.set(subId, change(h.stripe.subscriptions.get(subId)!));
        pause.release();

        // eslint-disable-next-line no-await-in-loop
        const res = await signupDone;
        expect(res.status, `${loop} loop, ${label} on refresh`).toBe(201);
        // Only a customer whose subscription is still on the membership price counts as a prior member.
        expect(h.stripe.checkoutCalls[0].customerId ?? null).toBe(expectedReuse ? customerId : null);
        if (expectedReuse) {
          // eslint-disable-next-line no-await-in-loop
          const doc = await musicMembershipModel.findOne({ stripeSubscriptionId: subId }).lean().exec();
          expect(doc?.status).toBe(expectedReuse);
        }
        // eslint-disable-next-line no-await-in-loop
        await musicMembershipModel.deleteMany({});
      }
    }
  });

  it('keeps one Stripe key for a verified attempt whether its token travels in the body or the cookie', async () => {
    const h = makeTestHarness();
    const checkout = (body: Record<string, unknown>, cookieToken?: string) => {
      const req = request(h.testApp)
        .post('/supporter/membership/checkout')
        .set('Authorization', `Bearer ${formerToken}`);
      if (cookieToken) req.set('Cookie', `webjam_supporter_attempt=${cookieToken}`);
      return req.send({
        ...body,
        successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
        cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
      });
    };
    const lastKey = () => h.stripe.checkoutCalls[h.stripe.checkoutCalls.length - 1].idempotencyKey;

    const attemptRes = await request(h.testApp)
      .post('/supporter/membership/attempt')
      .set('Authorization', `Bearer ${formerToken}`)
      .send({});
    expect(attemptRes.status).toBe(201);
    const preissued = String(attemptRes.body.attemptToken);

    // 1. A preissued token with a client key: first in the body, then in the cookie.
    expect((await checkout({ attemptToken: preissued, idempotencyKey: 'verified_transport_key' })).status).toBe(201);
    const bodyKey = lastKey();
    expect((await checkout({ idempotencyKey: 'verified_transport_key' }, preissued)).status).toBe(201);
    expect(lastKey()).toBe(bodyKey);

    // 2. A client key alone, then the same key with the returned token echoed in the body.
    const keyOnly = await checkout({ idempotencyKey: 'verified_echo_key' });
    expect(keyOnly.status).toBe(201);
    const keyOnlyKey = lastKey();
    expect(keyOnlyKey).not.toBe(bodyKey);
    expect((await checkout({ attemptToken: String(keyOnly.body.attemptToken), idempotencyKey: 'verified_echo_key' })).status).toBe(201);
    expect(lastKey()).toBe(keyOnlyKey);

    // 3. A preissued token with no client key keeps its own key in either transport.
    expect((await checkout({ attemptToken: preissued })).status).toBe(201);
    const tokenOnlyKey = lastKey();
    expect(tokenOnlyKey).not.toBe(bodyKey);
    expect((await checkout({}, preissued)).status).toBe(201);
    expect(lastKey()).toBe(tokenOnlyKey);
  });

  it('keeps the newest payment failure when an older one, or one for an earlier invoice, arrives late', async () => {
    const h = makeTestHarness(new Date('2026-02-05T12:00:00.000Z'));
    const baseTs = Math.floor(new Date('2026-02-01T00:01:00.000Z').getTime() / 1000);
    const deliverFailure = (subId: string, invoiceId: string, created: number) => h.service.processStripeWebhookEvent({
      id: `evt_${invoiceId}_${created}`,
      type: 'invoice.payment_failed',
      created,
      data: {
        object: makeInvoice({
          id: invoiceId,
          subscription: subId,
          customer: `cus_${subId}`,
          status: 'open',
          amount_paid: 0,
        }) as unknown as Record<string, unknown>,
      },
    });
    const failureFields = async (subId: string) => {
      const doc = await musicMembershipModel.findOne({ stripeSubscriptionId: subId }).lean().exec();
      return { failedAt: doc?.paymentFailedAt ? new Date(doc.paymentFailedAt).getTime() : null, invoiceId: doc?.lastFailureInvoiceId ?? null };
    };
    const addPastDue = (subId: string, latestInvoice: string) => {
      h.stripe.customers.push({ id: `cus_${subId}`, email: 'late-failure@example.test' });
      h.stripe.subscriptions.set(subId, makeSubscription({
        id: subId,
        customer: `cus_${subId}`,
        status: 'past_due',
        latest_invoice: latestInvoice,
      }));
    };

    // 1. The failure at +100 arrives first; the failure at +0 for an older invoice arrives late.
    addPastDue('sub_late_older', 'in_late_newer');
    expect((await deliverFailure('sub_late_older', 'in_late_newer', baseTs + 100)).outcome).toBe('applied');
    expect((await deliverFailure('sub_late_older', 'in_late_older', baseTs)).outcome).toBe('reconciled');
    expect(await failureFields('sub_late_older')).toEqual({ failedAt: (baseTs + 100) * 1000, invoiceId: 'in_late_newer' });

    // 2. A later subscription update leaves the failure fields empty; a late failure for an invoice
    // that is not Stripe's latest is not recorded, and one for the latest invoice is.
    addPastDue('sub_late_unrecorded', 'in_late_current');
    const subUpdate = await h.service.processStripeWebhookEvent({
      id: 'evt_late_unrecorded_sub',
      type: 'customer.subscription.updated',
      created: baseTs + 300,
      data: { object: h.stripe.subscriptions.get('sub_late_unrecorded') as unknown as Record<string, unknown> },
    });
    expect(subUpdate.outcome).toBe('applied');
    expect((await deliverFailure('sub_late_unrecorded', 'in_late_previous', baseTs + 200)).outcome).toBe('reconciled');
    expect(await failureFields('sub_late_unrecorded')).toEqual({ failedAt: null, invoiceId: null });
    expect((await deliverFailure('sub_late_unrecorded', 'in_late_current', baseTs + 250)).outcome).toBe('reconciled');
    expect(await failureFields('sub_late_unrecorded')).toEqual({ failedAt: (baseTs + 250) * 1000, invoiceId: 'in_late_current' });
  });

  it('keeps refunds read from charges on stored invoices when a refresh loses the subscription match', async () => {
    for (const [label, loseMatch] of LOSE_MATCH) {
      const h = makeTestHarness();
      const subId = `sub_refund_lost_${label}`;
      const customerId = `cus_${subId}`;
      const listedInvoice = (invoiceId: string) => makeInvoice({
        id: invoiceId,
        subscription: subId,
        customer: customerId,
        charge: `ch_${invoiceId}`,
        payment_intent: null,
      });
      const storedId = `in_${subId}_stored`;
      const newId = `in_${subId}_new`;
      h.stripe.customers.push({ id: customerId, email: 'refund-lost@example.test' });
      h.stripe.subscriptions.set(subId, makeSubscription({ id: subId, customer: customerId, status: 'active' }));
      h.stripe.invoicesBySub.set(subId, [listedInvoice(storedId)]);
      h.stripe.charges.set(`ch_${storedId}`, { id: `ch_${storedId}`, amount: 500, amount_refunded: 0, refunded: false });

      // A first reconciliation stores the invoice that covers today.
      // eslint-disable-next-line no-await-in-loop
      expect((await h.service.reconcileSubscription(subId)).matched).toBe(true);
      // eslint-disable-next-line no-await-in-loop
      const before = await musicMembershipModel.findOne({ stripeSubscriptionId: subId }).lean().exec();
      expect(hasCurrentPaidMembership(before!, h.getNow())).toBe(true);

      // Its charge is then fully refunded and Stripe lists a second paid invoice, while the
      // next reconciliation's refresh finds the subscription deleted or moved off the price.
      h.stripe.charges.set(`ch_${storedId}`, { id: `ch_${storedId}`, amount: 500, amount_refunded: 500, refunded: true });
      h.stripe.invoicesBySub.set(subId, [listedInvoice(storedId), listedInvoice(newId)]);
      h.stripe.charges.set(`ch_${newId}`, { id: `ch_${newId}`, amount: 500, amount_refunded: 0, refunded: false });
      const pause = pauseAfterRead(h.stripe, 'listInvoicesBySubscription');
      const reconcilePromise = h.service.reconcileSubscription(subId);
      // eslint-disable-next-line no-await-in-loop
      await pause.reached;
      // eslint-disable-next-line no-await-in-loop
      await advanceDocVersion(subId);
      loseMatch(h.stripe, subId);
      pause.release();
      // eslint-disable-next-line no-await-in-loop
      expect(await reconcilePromise).toEqual({ matched: false, membership: null });

      // eslint-disable-next-line no-await-in-loop
      const after = await musicMembershipModel.findOne({ stripeSubscriptionId: subId }).lean().exec();
      expect(after?.confirmedInvoices.map((inv) => inv.invoiceId), `${label}: only the stored invoice`).toEqual([storedId]);
      expect(after?.confirmedInvoices[0]).toMatchObject({ refundedAmount: 500, fullyRefunded: true });
      expect(hasCurrentPaidMembership(after!, h.getNow()), `${label}: not eligible`).toBe(false);
    }
  });

  it('refreshes again before deciding a signup when the customer listing disagrees with the first loop', async () => {
    // Each case starts with the first loop's refresh finding the subscription moved off the
    // membership price; `beforeCustomerLoop` then sets what the customer loop sees.
    const cases: [string, (h: ReturnType<typeof makeTestHarness>, subId: string, onPrice: StripeSubscription) => void, number][] = [
      // A stale listing still shows the membership price, but a fresh read does not: signup proceeds.
      ['stale listing', (h, _subId, onPrice) => {
        vi.spyOn(h.stripe, 'listSubscriptionsByCustomer').mockImplementationOnce(() => Promise.resolve([onPrice]));
      }, 201],
      // The subscription is back on the membership price and active: the fresh read confirms it.
      ['back on the price', (h, subId, onPrice) => {
        const listCustomers = h.stripe.listCustomersByEmail.bind(h.stripe);
        vi.spyOn(h.stripe, 'listCustomersByEmail').mockImplementationOnce((email: string) => {
          h.stripe.subscriptions.set(subId, onPrice);
          return listCustomers(email);
        });
      }, 409],
      // Back on the price, but the customer holds no email once listed: with no live email
      // match, signup proceeds without reusing the customer.
      ['back on the price with the email cleared', (h, subId, onPrice) => {
        const listCustomers = h.stripe.listCustomersByEmail.bind(h.stripe);
        vi.spyOn(h.stripe, 'listCustomersByEmail').mockImplementationOnce(async (email: string) => {
          h.stripe.subscriptions.set(subId, onPrice);
          const listed = await listCustomers(email);
          h.stripe.customers = h.stripe.customers.map(c => (c.id === `cus_${subId}` ? { ...c, email: null } : c));
          return listed;
        });
      }, 201],
    ];
    for (const [label, beforeCustomerLoop, expectedStatus] of cases) {
      const h = makeTestHarness();
      const subId = `sub_disagree_${label.replace(/ /g, '_')}`;
      const customerId = `cus_${subId}`;
      const onPrice = makeSubscription({ id: subId, customer: customerId, status: 'active' });
      h.stripe.customers.push({ id: customerId, email: 'former@example.test' });
      h.stripe.subscriptions.set(subId, onPrice);
      // eslint-disable-next-line no-await-in-loop
      await musicMembershipModel.create({
        stripeSubscriptionId: subId,
        stripeCustomerId: customerId,
        email: 'former@example.test',
        priceId: PRICE_ID,
        status: 'active',
      });

      const firstRead = pauseAfterRead(h.stripe, 'retrieveSubscription');
      beforeCustomerLoop(h, subId, onPrice);
      const signup = Promise.resolve(request(h.testApp)
        .post('/supporter/membership/checkout')
        .set('Authorization', `Bearer ${formerToken}`)
        .send({
          idempotencyKey: `disagree_${label.replace(/ /g, '_')}`,
          successUrl: `${ALLOWED_ORIGIN}/support?ok=1`,
          cancelUrl: `${ALLOWED_ORIGIN}/support?cancel=1`,
        }));
      // eslint-disable-next-line no-await-in-loop
      await firstRead.reached;
      h.stripe.subscriptions.set(subId, repriced(onPrice));
      firstRead.release();

      // eslint-disable-next-line no-await-in-loop
      const res = await signup;
      expect(res.status, `${label}: signup status`).toBe(expectedStatus);
      if (expectedStatus === 409) {
        expect(h.stripe.checkoutCalls, `${label}: no session`).toHaveLength(0);
      } else {
        // A customer whose subscription is off the membership price is not a prior member.
        expect(h.stripe.checkoutCalls[0], `${label}: no reuse`).toMatchObject({ customerId: undefined, customerEmail: 'former@example.test' });
      }
      // eslint-disable-next-line no-await-in-loop
      await musicMembershipModel.deleteMany({});
    }
  });
});
