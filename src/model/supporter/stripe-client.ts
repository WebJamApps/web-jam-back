import crypto from 'node:crypto';

export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
const DEFAULT_STRIPE_API_BASE = 'https://api.stripe.com/v1';
const DEFAULT_STRIPE_TIMEOUT_MS = 10_000;
const STRIPE_PAGE_LIMIT = '100';
const MAX_PAGINATION_PAGES = 100;
const HEX_64_RE = /^[0-9a-f]{64}$/i;

export class StripeWebhookSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StripeWebhookSignatureError';
  }
}

export class StripeApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'StripeApiError';
    this.status = status;
  }
}

export interface VerifySignatureOptions {
  now?: Date;
  toleranceSeconds?: number;
}

export function verifyStripeWebhookSignature(
  rawPayload: Buffer | string,
  signatureHeader: string | undefined,
  webhookSecret: string,
  opts: VerifySignatureOptions = {},
): { timestamp: number } {
  const secret = webhookSecret.trim();
  if (!secret) throw new StripeWebhookSignatureError('Webhook secret is not configured');
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    throw new StripeWebhookSignatureError('Missing Stripe-Signature header');
  }

  let timestampStr = '';
  const v1Signatures: string[] = [];
  for (const part of signatureHeader.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === 't' && !timestampStr) timestampStr = val;
    if (key === 'v1' && HEX_64_RE.test(val)) v1Signatures.push(val.toLowerCase());
  }

  if (!/^\d+$/.test(timestampStr) || v1Signatures.length === 0) {
    throw new StripeWebhookSignatureError('Malformed Stripe-Signature header');
  }

  const timestamp = Number.parseInt(timestampStr, 10);
  const nowSeconds = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const tolerance = opts.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    throw new StripeWebhookSignatureError('Stripe webhook timestamp outside tolerance');
  }

  const payloadText = Buffer.isBuffer(rawPayload) ? rawPayload.toString('utf8') : rawPayload;
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestampStr}.${payloadText}`, 'utf8')
    .digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  const matched = v1Signatures.some((sig) => {
    const candidateBuf = Buffer.from(sig, 'hex');
    return candidateBuf.length === expectedBuf.length && crypto.timingSafeEqual(candidateBuf, expectedBuf);
  });

  if (!matched) {
    throw new StripeWebhookSignatureError('Stripe webhook signature mismatch');
  }

  return { timestamp };
}

export interface StripePriceRef {
  id?: string;
}

export interface StripeSubscriptionItem {
  price?: StripePriceRef | string | null;
  current_period_start?: number | null;
  current_period_end?: number | null;
}

export interface StripeSubscription {
  id: string;
  customer: string | { id: string; email?: string | null };
  status: string;
  cancel_at_period_end?: boolean;
  current_period_start?: number | null;
  current_period_end?: number | null;
  canceled_at?: number | null;
  ended_at?: number | null;
  default_payment_method?: string | { id: string } | null;
  latest_invoice?: string | { id: string } | null;
  metadata?: Record<string, string>;
  items?: { data?: StripeSubscriptionItem[] };
}

export interface StripeInvoiceLine {
  price?: StripePriceRef | string | null;
  pricing?: { price_details?: { price?: string | null } | null } | null;
  period?: { start?: number | null; end?: number | null } | null;
}

export interface StripePaymentIntent {
  id: string;
  latest_charge?: string | { id: string } | null;
}

export interface StripeInvoicePayment {
  id: string;
  invoice?: string | { id: string } | null;
  status?: string | null;
  payment?: {
    type?: string | null;
    payment_intent?: string | StripePaymentIntent | null;
    charge?: string | { id: string } | null;
  } | null;
}

export interface StripeInvoice {
  id: string;
  customer?: string | { id: string } | null;
  customer_email?: string | null;
  subscription?: string | { id: string } | null;
  parent?: { subscription_details?: { subscription?: string | { id: string } | null } | null } | null;
  status?: string | null;
  amount_paid?: number | null;
  currency?: string | null;
  period_start?: number | null;
  period_end?: number | null;
  charge?: string | { id: string } | null;
  payment_intent?: string | { id: string } | null;
  payments?: { data?: StripeInvoicePayment[] } | null;
  status_transitions?: { paid_at?: number | null } | null;
  lines?: { data?: StripeInvoiceLine[] };
}

export interface StripeCheckoutSession {
  id: string;
  mode?: string | null;
  customer?: string | { id: string } | null;
  customer_email?: string | null;
  customer_details?: { email?: string | null } | null;
  subscription?: string | { id: string } | null;
  payment_status?: string | null;
  metadata?: Record<string, string>;
}

export interface StripeCharge {
  id: string;
  customer?: string | { id: string } | null;
  invoice?: string | { id: string } | null;
  payment_intent?: string | { id: string } | null;
  amount?: number | null;
  amount_refunded?: number | null;
  refunded?: boolean | null;
}

export interface StripeCustomer {
  id: string;
  deleted?: boolean | null;
  email?: string | null;
  created?: number | null;
  invoice_settings?: {
    default_payment_method?: string | { id: string } | null;
  } | null;
}

export interface StripeEvent {
  id: string;
  type: string;
  created: number;
  data: {
    object: Record<string, unknown>;
  };
}

export interface CreateCheckoutSessionParams {
  priceId: string;
  successUrl: string;
  cancelUrl: string;
  customerId?: string;
  customerEmail?: string;
  idempotencyKey?: string;
}

export interface StripeCheckoutSessionResult {
  id: string;
  url: string;
}

export interface InvoicePaymentQuery {
  paymentIntentId?: string | null;
  paymentRecordId?: string | null;
}

export interface StripeMembershipClient {
  createCheckoutSession(params: CreateCheckoutSessionParams): Promise<StripeCheckoutSessionResult>;
  listCustomersByEmail(email: string): Promise<StripeCustomer[]>;
  listSubscriptionsByCustomer(customerId: string): Promise<StripeSubscription[]>;
  listInvoicesBySubscription(subscriptionId: string): Promise<StripeInvoice[]>;
  listInvoicePaymentsByInvoice(invoiceId: string): Promise<StripeInvoicePayment[]>;
  listInvoicePaymentsByPayment(query: InvoicePaymentQuery): Promise<StripeInvoicePayment[]>;
  retrieveCustomer(customerId: string): Promise<StripeCustomer>;
  retrieveSubscription(subscriptionId: string): Promise<StripeSubscription>;
  retrieveInvoice(invoiceId: string): Promise<StripeInvoice>;
  retrievePaymentIntent(paymentIntentId: string): Promise<StripePaymentIntent>;
  retrieveCharge(chargeId: string): Promise<StripeCharge>;
}

interface StripeListResponse<T> {
  data?: T[];
  has_more?: boolean;
}

export function extractStripeId(value: string | { id?: string | null } | null | undefined): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object' && typeof value.id === 'string' && value.id.trim()) {
    return value.id.trim();
  }
  return null;
}

export function extractSubscriptionPriceIds(sub: StripeSubscription): string[] {
  const items = sub.items?.data ?? [];
  const ids: string[] = [];
  for (const item of items) {
    const id = extractStripeId(item.price);
    if (id) ids.push(id);
  }
  return ids;
}

// Stripe Basil moved current_period_start/end onto SubscriptionItem; prefer the
// matching price item's period and fall back to legacy top-level fields.
export function extractSubscriptionItemPeriod(
  sub: StripeSubscription,
  priceId: string,
): { start: number | null; end: number | null } {
  const items = sub.items?.data ?? [];
  const matching = items.find((item) => extractStripeId(item.price) === priceId);
  const start = matching?.current_period_start ?? sub.current_period_start ?? null;
  const end = matching?.current_period_end ?? sub.current_period_end ?? null;
  return { start, end };
}

export function extractInvoiceSubscriptionId(invoice: StripeInvoice): string | null {
  return extractStripeId(invoice.subscription)
    ?? extractStripeId(invoice.parent?.subscription_details?.subscription);
}

export function extractInvoiceLinePriceId(line: StripeInvoiceLine): string | null {
  return extractStripeId(line.price) ?? extractStripeId(line.pricing?.price_details?.price);
}

export function extractInvoicePaymentLinks(payments: readonly StripeInvoicePayment[]): {
  chargeIds: string[];
  paymentIntentIds: string[];
  invoicePaymentIds: string[];
} {
  const chargeIds = new Set<string>();
  const paymentIntentIds = new Set<string>();
  const invoicePaymentIds = new Set<string>();
  for (const entry of payments) {
    if (entry.id) invoicePaymentIds.add(entry.id);
    const chargeId = extractStripeId(entry.payment?.charge);
    if (chargeId) chargeIds.add(chargeId);
    const pi = entry.payment?.payment_intent;
    const piId = extractStripeId(pi);
    if (piId) paymentIntentIds.add(piId);
    if (pi && typeof pi === 'object') {
      const latestChargeId = extractStripeId(pi.latest_charge);
      if (latestChargeId) chargeIds.add(latestChargeId);
    }
  }
  return {
    chargeIds: Array.from(chargeIds),
    paymentIntentIds: Array.from(paymentIntentIds),
    invoicePaymentIds: Array.from(invoicePaymentIds),
  };
}

async function stripeRequest<T>(
  secretKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  method: 'GET' | 'POST',
  endpoint: string,
  opts: { body?: URLSearchParams; idempotencyKey?: string } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${secretKey}`,
    Accept: 'application/json',
  };
  if (opts.body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;

  let response: Response;
  try {
    response = await fetchImpl(`${DEFAULT_STRIPE_API_BASE}${endpoint}`, {
      method,
      headers,
      body: opts.body ? opts.body.toString() : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new StripeApiError(502, 'Stripe API network failure');
  }

  if (!response.ok) {
    throw new StripeApiError(response.status, 'Stripe API returned non-success status');
  }

  try {
    return await response.json() as T;
  } catch {
    throw new StripeApiError(502, 'Stripe API returned invalid JSON');
  }
}

async function paginateStripeList<T extends { id: string }>(
  secretKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  path: string,
  baseParams: Record<string, string>,
): Promise<T[]> {
  const all: T[] = [];
  let startingAfter: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_PAGINATION_PAGES; pageIndex += 1) {
    const qs = new URLSearchParams({ ...baseParams, limit: STRIPE_PAGE_LIMIT });
    if (startingAfter) qs.set('starting_after', startingAfter);
    // eslint-disable-next-line no-await-in-loop
    const res = await stripeRequest<StripeListResponse<T>>(
      secretKey,
      fetchImpl,
      timeoutMs,
      'GET',
      `${path}?${qs.toString()}`,
    );
    const items = Array.isArray(res.data) ? res.data : [];
    all.push(...items);
    if (!res.has_more || items.length === 0) return all;
    const lastId = items[items.length - 1]?.id;
    if (!lastId || lastId === startingAfter) {
      throw new StripeApiError(502, 'Stripe pagination cursor did not advance');
    }
    startingAfter = lastId;
  }

  throw new StripeApiError(502, 'Stripe pagination exceeded safety limit');
}

export function createStripeClient(
  secretKey: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = DEFAULT_STRIPE_TIMEOUT_MS,
): StripeMembershipClient {
  const trimmedKey = secretKey.trim();
  if (!trimmedKey) {
    throw new StripeApiError(503, 'Stripe API key is not configured');
  }

  return {
    async createCheckoutSession(params: CreateCheckoutSessionParams): Promise<StripeCheckoutSessionResult> {
      const form = new URLSearchParams();
      form.set('mode', 'subscription');
      form.set('line_items[0][price]', params.priceId);
      form.set('line_items[0][quantity]', '1');
      form.set('success_url', params.successUrl);
      form.set('cancel_url', params.cancelUrl);
      form.set('metadata[webjam_product]', 'monthly_membership');
      form.set('subscription_data[metadata][webjam_product]', 'monthly_membership');
      if (params.customerId) {
        form.set('customer', params.customerId);
      } else if (params.customerEmail) {
        form.set('customer_email', params.customerEmail);
      }

      const data = await stripeRequest<{ id?: string; url?: string }>(
        trimmedKey,
        fetchImpl,
        timeoutMs,
        'POST',
        '/checkout/sessions',
        { body: form, idempotencyKey: params.idempotencyKey },
      );
      if (!data.id || !data.url) {
        throw new StripeApiError(502, 'Stripe checkout session response missing id or url');
      }
      return { id: data.id, url: data.url };
    },

    listCustomersByEmail(email: string): Promise<StripeCustomer[]> {
      return paginateStripeList<StripeCustomer>(trimmedKey, fetchImpl, timeoutMs, '/customers', { email });
    },

    listSubscriptionsByCustomer(customerId: string): Promise<StripeSubscription[]> {
      return paginateStripeList<StripeSubscription>(trimmedKey, fetchImpl, timeoutMs, '/subscriptions', {
        customer: customerId,
        status: 'all',
      });
    },

    listInvoicesBySubscription(subscriptionId: string): Promise<StripeInvoice[]> {
      return paginateStripeList<StripeInvoice>(trimmedKey, fetchImpl, timeoutMs, '/invoices', {
        subscription: subscriptionId,
      });
    },

    listInvoicePaymentsByInvoice(invoiceId: string): Promise<StripeInvoicePayment[]> {
      return paginateStripeList<StripeInvoicePayment>(trimmedKey, fetchImpl, timeoutMs, '/invoice_payments', {
        invoice: invoiceId,
      });
    },

    async listInvoicePaymentsByPayment(query: InvoicePaymentQuery): Promise<StripeInvoicePayment[]> {
      const results: StripeInvoicePayment[] = [];
      const seen = new Set<string>();
      const pushUnique = (items: StripeInvoicePayment[]) => {
        for (const item of items) {
          if (item.id && !seen.has(item.id)) {
            seen.add(item.id);
            results.push(item);
          }
        }
      };

      // Stripe's /v1/invoice_payments list endpoint supports only payment[type]=payment_intent
      // and payment[type]=payment_record; never query payment[type]=charge.
      if (query.paymentIntentId) {
        const byPi = await paginateStripeList<StripeInvoicePayment>(
          trimmedKey,
          fetchImpl,
          timeoutMs,
          '/invoice_payments',
          { 'payment[type]': 'payment_intent', 'payment[payment_intent]': query.paymentIntentId },
        );
        pushUnique(byPi);
      }
      if (query.paymentRecordId) {
        const byRecord = await paginateStripeList<StripeInvoicePayment>(
          trimmedKey,
          fetchImpl,
          timeoutMs,
          '/invoice_payments',
          { 'payment[type]': 'payment_record', 'payment[payment_record]': query.paymentRecordId },
        );
        pushUnique(byRecord);
      }
      return results;
    },

    retrieveCustomer(customerId: string): Promise<StripeCustomer> {
      return stripeRequest<StripeCustomer>(
        trimmedKey,
        fetchImpl,
        timeoutMs,
        'GET',
        `/customers/${encodeURIComponent(customerId)}`,
      );
    },

    retrieveSubscription(subscriptionId: string): Promise<StripeSubscription> {
      return stripeRequest<StripeSubscription>(
        trimmedKey,
        fetchImpl,
        timeoutMs,
        'GET',
        `/subscriptions/${encodeURIComponent(subscriptionId)}`,
      );
    },

    retrieveInvoice(invoiceId: string): Promise<StripeInvoice> {
      return stripeRequest<StripeInvoice>(
        trimmedKey,
        fetchImpl,
        timeoutMs,
        'GET',
        `/invoices/${encodeURIComponent(invoiceId)}`,
      );
    },

    retrievePaymentIntent(paymentIntentId: string): Promise<StripePaymentIntent> {
      return stripeRequest<StripePaymentIntent>(
        trimmedKey,
        fetchImpl,
        timeoutMs,
        'GET',
        `/payment_intents/${encodeURIComponent(paymentIntentId)}`,
      );
    },

    retrieveCharge(chargeId: string): Promise<StripeCharge> {
      return stripeRequest<StripeCharge>(
        trimmedKey,
        fetchImpl,
        timeoutMs,
        'GET',
        `/charges/${encodeURIComponent(chargeId)}`,
      );
    },
  };
}
