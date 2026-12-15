import crypto from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import {
  StripeApiError,
  StripeWebhookSignatureError,
  createStripeClient,
  extractInvoiceLinePriceId,
  extractInvoicePaymentLinks,
  extractInvoiceSubscriptionId,
  extractStripeId,
  extractSubscriptionItemPeriod,
  extractSubscriptionPriceIds,
  verifyStripeWebhookSignature,
} from '#src/model/supporter/stripe-client.js';

function signPayload(payload: string, secret: string, timestamp: number): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${payload}`, 'utf8')
    .digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

describe('supporter stripe-client', () => {
  const secret = 'whsec_fixture_secret_for_tests';
  const now = new Date('2026-02-01T12:00:00.000Z');
  const nowUnix = Math.floor(now.getTime() / 1000);

  describe('verifyStripeWebhookSignature', () => {
    it('accepts valid HMAC-SHA256 signatures for Buffer and string payloads, including rotated v1 entries', () => {
      const payload = '{"id":"evt_1","type":"invoice.paid"}';
      const header = signPayload(payload, secret, nowUnix - 10);
      expect(verifyStripeWebhookSignature(Buffer.from(payload, 'utf8'), header, secret, { now })).toEqual({
        timestamp: nowUnix - 10,
      });

      const rotatedHeader = `t=${nowUnix - 10},v1=${'0'.repeat(64)},${header.split(',')[1]}`;
      expect(verifyStripeWebhookSignature(payload, rotatedHeader, secret, { now })).toEqual({
        timestamp: nowUnix - 10,
      });
    });

    it('rejects missing secret, missing/malformed header, expired timestamp, and tampered bytes', () => {
      const payload = '{"id":"evt_1"}';
      const validHeader = signPayload(payload, secret, nowUnix);

      expect(() => verifyStripeWebhookSignature(payload, validHeader, '', { now }))
        .toThrow(StripeWebhookSignatureError);
      expect(() => verifyStripeWebhookSignature(payload, undefined, secret, { now }))
        .toThrow(StripeWebhookSignatureError);
      expect(() => verifyStripeWebhookSignature(payload, 't=abc,v1=nothex', secret, { now }))
        .toThrow(StripeWebhookSignatureError);
      expect(() => verifyStripeWebhookSignature(payload, signPayload(payload, secret, nowUnix - 600), secret, { now }))
        .toThrow(StripeWebhookSignatureError);
      expect(() => verifyStripeWebhookSignature(payload, signPayload(payload, secret, nowUnix + 600), secret, { now }))
        .toThrow(StripeWebhookSignatureError);
      expect(() => verifyStripeWebhookSignature(`${payload} `, validHeader, secret, { now }))
        .toThrow(StripeWebhookSignatureError);
      expect(() => verifyStripeWebhookSignature(payload, signPayload(payload, 'whsec_wrong_secret', nowUnix), secret, { now }))
        .toThrow(StripeWebhookSignatureError);
    });
  });

  describe('extract helpers', () => {
    it('extracts Stripe IDs across string, object, Basil item periods, and modern invoice payment shapes', () => {
      expect(extractStripeId('cus_123')).toBe('cus_123');
      expect(extractStripeId({ id: 'cus_456' })).toBe('cus_456');
      expect(extractStripeId(null)).toBeNull();

      expect(extractSubscriptionPriceIds({
        id: 'sub_1',
        customer: 'cus_1',
        status: 'active',
        items: { data: [{ price: 'price_a' }, { price: { id: 'price_b' } }, { price: null }] },
      })).toEqual(['price_a', 'price_b']);

      expect(extractSubscriptionItemPeriod({
        id: 'sub_basil',
        customer: 'cus_1',
        status: 'active',
        items: {
          data: [
            { price: 'price_other', current_period_start: 100, current_period_end: 200 },
            { price: { id: 'price_target' }, current_period_start: 300, current_period_end: 400 },
          ],
        },
      }, 'price_target')).toEqual({ start: 300, end: 400 });

      expect(extractInvoiceSubscriptionId({ id: 'in_1', subscription: 'sub_old' })).toBe('sub_old');
      expect(extractInvoiceSubscriptionId({
        id: 'in_2',
        parent: { subscription_details: { subscription: { id: 'sub_new' } } },
      })).toBe('sub_new');

      expect(extractInvoiceLinePriceId({ price: { id: 'price_old' } })).toBe('price_old');
      expect(extractInvoiceLinePriceId({
        pricing: { price_details: { price: 'price_new' } },
      })).toBe('price_new');

      expect(extractInvoicePaymentLinks([
        {
          id: 'inpay_1',
          invoice: 'in_1',
          payment: { type: 'payment_intent', payment_intent: { id: 'pi_1', latest_charge: 'ch_1' } },
        },
        {
          id: 'inpay_2',
          invoice: 'in_1',
          payment: { type: 'charge', charge: 'ch_2' },
        },
      ])).toEqual({
        chargeIds: ['ch_1', 'ch_2'],
        paymentIntentIds: ['pi_1'],
        invoicePaymentIds: ['inpay_1', 'inpay_2'],
      });
    });
  });

  describe('createStripeClient', () => {
    it('fails closed when API key is empty', () => {
      expect(() => createStripeClient('   ')).toThrow(StripeApiError);
    });

    it('creates fixed-price subscription checkout sessions with Idempotency-Key and customer reuse', async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({ id: 'cs_fixture_1', url: 'https://checkout.stripe.com/c/pay/cs_fixture_1' }, { status: 200 }),
      );

      const client = createStripeClient('sk_test_fixture_key', fetchMock, 5000);
      const result = await client.createCheckoutSession({
        priceId: 'price_fixture_5usd',
        successUrl: 'http://localhost:7878/support?ok=1',
        cancelUrl: 'http://localhost:7878/support?cancel=1',
        customerId: 'cus_existing_1',
        idempotencyKey: 'membership-checkout:fixture-key',
      });

      expect(result).toEqual({
        id: 'cs_fixture_1',
        url: 'https://checkout.stripe.com/c/pay/cs_fixture_1',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://api.stripe.com/v1/checkout/sessions');
      expect(init?.method).toBe('POST');
      const headers = init?.headers as Record<string, string>;
      expect(headers['Idempotency-Key']).toBe('membership-checkout:fixture-key');
      const bodyParams = new URLSearchParams(String(init?.body));
      expect(bodyParams.get('mode')).toBe('subscription');
      expect(bodyParams.get('line_items[0][price]')).toBe('price_fixture_5usd');
      expect(bodyParams.get('line_items[0][quantity]')).toBe('1');
      expect(bodyParams.get('customer')).toBe('cus_existing_1');
      expect(bodyParams.get('customer_email')).toBeNull();
      expect(bodyParams.get('metadata[webjam_product]')).toBe('monthly_membership');
    });

    it('follows Stripe pagination across multiple pages for customers, subscriptions, invoices, and invoice payments', async () => {
      const fetchMock = vi.fn<typeof fetch>()
        // Customers page 1 & page 2
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'cus_p1', email: 'fan@example.test' }], has_more: true }))
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'cus_p2', email: 'fan@example.test' }], has_more: false }))
        // Subscriptions page 1 & page 2
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'sub_p1', customer: 'cus_p2', status: 'canceled' }], has_more: true }))
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'sub_p2', customer: 'cus_p2', status: 'active' }], has_more: false }))
        // Invoices page 1 & page 2
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'in_p1', status: 'paid' }], has_more: true }))
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'in_p2', status: 'paid' }], has_more: false }))
        // Invoice payments by invoice page 1 & page 2
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'inpay_1', invoice: 'in_p2' }], has_more: true }))
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'inpay_2', invoice: 'in_p2' }], has_more: false }))
        // Invoice payments by payment_intent + payment_record (only Stripe-supported types)
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'inpay_1', invoice: 'in_p2' }], has_more: false }))
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'inpay_1', invoice: 'in_p2' }, { id: 'inpay_3', invoice: 'in_p3' }], has_more: false }));

      const client = createStripeClient('sk_test_fixture_key', fetchMock, 5000);
      const customers = await client.listCustomersByEmail('fan@example.test');
      const subs = await client.listSubscriptionsByCustomer('cus_p2');
      const invoices = await client.listInvoicesBySubscription('sub_p2');
      const byInv = await client.listInvoicePaymentsByInvoice('in_p2');
      const byPay = await client.listInvoicePaymentsByPayment({ paymentIntentId: 'pi_1', paymentRecordId: 'pr_1' });
      const byEmpty = await client.listInvoicePaymentsByPayment({});

      expect(customers.map((c) => c.id)).toEqual(['cus_p1', 'cus_p2']);
      expect(subs.map((s) => s.id)).toEqual(['sub_p1', 'sub_p2']);
      expect(invoices.map((i) => i.id)).toEqual(['in_p1', 'in_p2']);
      expect(byInv.map((p) => p.id)).toEqual(['inpay_1', 'inpay_2']);
      expect(byPay.map((p) => p.id)).toEqual(['inpay_1', 'inpay_3']);
      expect(byEmpty).toEqual([]);
      expect(String(fetchMock.mock.calls[1][0])).toContain('starting_after=cus_p1');
      expect(String(fetchMock.mock.calls[3][0])).toContain('starting_after=sub_p1');
      expect(String(fetchMock.mock.calls[5][0])).toContain('starting_after=in_p1');
      // Verify ONLY supported payment[type] filters are ever sent to Stripe
      const paymentFilterUrls = fetchMock.mock.calls
        .map(([url]) => new URL(String(url)))
        .filter((u) => u.pathname === '/v1/invoice_payments' && u.searchParams.has('payment[type]'));
      expect(paymentFilterUrls.map((u) => u.searchParams.get('payment[type]'))).toEqual(['payment_intent', 'payment_record']);
    });

    it('retrieves customers, payment intents, subscriptions, invoices, charges and fails closed on API or cursor errors', async () => {
      const responses = [
        Response.json({ id: 'cus_1', email: 'fan@example.test' }, { status: 200 }),
        Response.json({ id: 'pi_1', latest_charge: 'ch_1' }, { status: 200 }),
        Response.json({ id: 'sub_1', customer: 'cus_1', status: 'active' }, { status: 200 }),
        Response.json({ id: 'in_1', status: 'paid' }, { status: 200 }),
        Response.json({ id: 'ch_1', refunded: false }, { status: 200 }),
      ];
      let idx = 0;
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => {
        const next = responses[idx];
        idx += 1;
        return Promise.resolve(next);
      });

      const client = createStripeClient('sk_test_fixture_key', fetchMock, 5000);
      expect((await client.retrieveCustomer('cus_1')).id).toBe('cus_1');
      expect((await client.retrievePaymentIntent('pi_1')).latest_charge).toBe('ch_1');
      expect((await client.retrieveSubscription('sub_1')).id).toBe('sub_1');
      expect((await client.retrieveInvoice('in_1')).id).toBe('in_1');
      expect((await client.retrieveCharge('ch_1')).id).toBe('ch_1');

      const failingFetch = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('secret sk_test_fixture_key error', { status: 404 }))
        .mockRejectedValueOnce(new Error('network boom sk_test_fixture_key'))
        .mockResolvedValueOnce(new Response('not-json', { status: 200 }))
        .mockResolvedValueOnce(Response.json({ id: 'cs_missing_url' }, { status: 200 }))
        // Stalled pagination cursor
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'cus_stuck' }], has_more: true }))
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'cus_stuck' }], has_more: true }));

      const errClient = createStripeClient('sk_test_fixture_key', failingFetch, 5000);
      await expect(errClient.retrieveSubscription('sub_missing')).rejects.toMatchObject({ name: 'StripeApiError', status: 404 });
      await expect(errClient.retrieveInvoice('in_net')).rejects.toMatchObject({ name: 'StripeApiError', status: 502 });
      await expect(errClient.retrieveCharge('ch_badjson')).rejects.toMatchObject({ name: 'StripeApiError', status: 502 });
      await expect(errClient.createCheckoutSession({
        priceId: 'price_1',
        successUrl: 'http://localhost:7878/s',
        cancelUrl: 'http://localhost:7878/c',
        customerEmail: 'fan@example.test',
      })).rejects.toMatchObject({ name: 'StripeApiError', status: 502 });
      await expect(errClient.listCustomersByEmail('stuck@example.test')).rejects.toMatchObject({ name: 'StripeApiError', status: 502 });
    });
  });
});
