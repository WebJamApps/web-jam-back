import crypto from 'node:crypto';
import musicMembershipModel, {
  type ConfirmedInvoiceRecord,
  type MembershipStatus,
  type MusicMembershipModel,
  type MusicMembershipRecord,
} from './membership-schema.js';
import {
  MEMBERSHIP_CURRENCY,
  effectivePaidThrough,
  hasCurrentPaidMembership,
  isSafePortalUrl,
  isSafeRedirectUrl,
  matchesMembershipPrice,
  normalizeEmail,
  normalizeMembershipStatus,
  summarizeMembership,
  type MembershipSummary,
} from './membership-rules.js';
import {
  createStripeClient,
  extractInvoiceLinePriceId,
  extractInvoiceSubscriptionId,
  extractStripeId,
  extractSubscriptionPriceIds,
  type StripeCharge,
  type StripeCheckoutSession,
  type StripeCustomer,
  type StripeEvent,
  type StripeInvoice,
  type StripeMembershipClient,
  type StripeSubscription,
} from './stripe-client.js';

const MAX_PROCESSED_EVENTS = 500;
const CHECKOUT_BUCKET_MS = 5 * 60 * 1000;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export interface SupporterConfig {
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  membershipPriceId: string;
  portalUrl: string;
}

export function readSupporterConfig(env: NodeJS.ProcessEnv = process.env): SupporterConfig {
  return {
    stripeSecretKey: (env.STRIPE_SECRET_KEY ?? '').trim(),
    stripeWebhookSecret: (env.STRIPE_WEBHOOK_SECRET ?? '').trim(),
    membershipPriceId: (env.STRIPE_SUPPORTER_PRICE_ID ?? '').trim(),
    portalUrl: (env.STRIPE_SUPPORTER_PORTAL_URL ?? '').trim(),
  };
}

export interface MembershipServiceDeps {
  model?: MusicMembershipModel;
  getConfig?: () => SupporterConfig;
  getStripeClient?: () => StripeMembershipClient | null;
  now?: () => Date;
}

export interface CheckoutInput {
  email?: unknown;
  successUrl?: unknown;
  cancelUrl?: unknown;
  idempotencyKey?: unknown;
}

export type CheckoutResult =
  | { outcome: 'invalid'; message: string }
  | { outcome: 'unconfigured'; message: string }
  | { outcome: 'already_active'; message: string; manageUrl: string | null }
  | { outcome: 'created'; sessionId: string; url: string; reusedCustomer: boolean };

export interface WebhookProcessResult {
  handled: boolean;
  outcome:
    | 'applied'
    | 'reconciled'
    | 'duplicate-event'
    | 'duplicate-invoice'
    | 'ignored';
  subscriptionId?: string;
}

export interface ReconcileEmailResult {
  email: string;
  duplicateCustomerDetected: boolean;
  customerIds: string[];
  memberships: MembershipSummary[];
}

function unixToDate(ts: number | null | undefined): Date | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  return new Date(ts * 1000);
}

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

function extractCustomerEmail(customer: StripeSubscription['customer']): string | null {
  if (customer && typeof customer === 'object') {
    return normalizeEmail(customer.email);
  }
  return null;
}

function appendBounded(list: readonly string[], item: string, maxItems: number): string[] {
  if (!item || list.includes(item)) return [...list];
  const next = [...list, item];
  return next.length > maxItems ? next.slice(next.length - maxItems) : next;
}

function extractMatchingInvoicePeriod(
  invoice: StripeInvoice,
  priceId: string,
): { periodStart: Date; periodEnd: Date } | null {
  const lines = invoice.lines?.data ?? [];
  const matchingLine = lines.find((line) => extractInvoiceLinePriceId(line) === priceId);
  if (!matchingLine) return null;
  const start = unixToDate(matchingLine.period?.start ?? invoice.period_start);
  const end = unixToDate(matchingLine.period?.end ?? invoice.period_end);
  if (!start || !end || end.getTime() <= start.getTime()) return null;
  return { periodStart: start, periodEnd: end };
}

function buildConfirmedInvoice(
  invoice: StripeInvoice,
  priceId: string,
  fallbackPaidAt: Date,
): ConfirmedInvoiceRecord | null {
  if (invoice.status !== 'paid') return null;
  const currency = (invoice.currency ?? '').trim().toLowerCase();
  const amountPaid = typeof invoice.amount_paid === 'number' ? invoice.amount_paid : 0;
  if (currency !== MEMBERSHIP_CURRENCY || amountPaid <= 0) return null;
  const period = extractMatchingInvoicePeriod(invoice, priceId);
  if (!period) return null;
  return {
    invoiceId: invoice.id,
    amountPaid,
    currency,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    paidAt: unixToDate(invoice.status_transitions?.paid_at) ?? fallbackPaidAt,
    chargeId: extractStripeId(invoice.charge),
    paymentIntentId: extractStripeId(invoice.payment_intent),
    refundedAmount: 0,
    refundedAt: null,
    fullyRefunded: false,
  };
}

function deriveCheckoutIdempotencyKey(
  explicitKey: unknown,
  email: string | null,
  successUrl: string,
  cancelUrl: string,
  now: Date,
): string | undefined {
  if (typeof explicitKey === 'string' && IDEMPOTENCY_KEY_RE.test(explicitKey.trim())) {
    return `membership-checkout:${explicitKey.trim()}`;
  }
  if (!email) return undefined;
  const bucket = Math.floor(now.getTime() / CHECKOUT_BUCKET_MS);
  const hash = crypto
    .createHash('sha256')
    .update(`${email}|${successUrl}|${cancelUrl}|${bucket}`)
    .digest('hex')
    .slice(0, 32);
  return `membership-checkout:${hash}`;
}

export class MembershipService {
  private readonly model: MusicMembershipModel;

  private readonly getConfig: () => SupporterConfig;

  private readonly customStripeClient?: () => StripeMembershipClient | null;

  private readonly nowFn: () => Date;

  constructor(deps: MembershipServiceDeps = {}) {
    this.model = deps.model ?? musicMembershipModel;
    this.getConfig = deps.getConfig ?? (() => readSupporterConfig());
    this.customStripeClient = deps.getStripeClient;
    this.nowFn = deps.now ?? (() => new Date());
  }

  private stripe(): StripeMembershipClient | null {
    if (this.customStripeClient) return this.customStripeClient();
    const { stripeSecretKey } = this.getConfig();
    if (!stripeSecretKey) return null;
    return createStripeClient(stripeSecretKey);
  }

  private async relatedCustomersForEmail(email: string | null | undefined, fallbackCustomerId: string): Promise<string[]> {
    const normalized = normalizeEmail(email);
    if (!normalized) return fallbackCustomerId ? [fallbackCustomerId] : [];
    const docs = await this.model.find({ email: normalized }, { stripeCustomerId: 1 }).lean().exec();
    const ids = new Set<string>();
    if (fallbackCustomerId) ids.add(fallbackCustomerId);
    for (const d of docs) {
      if (d.stripeCustomerId) ids.add(d.stripeCustomerId);
    }
    return Array.from(ids).sort();
  }

  private async ensureRecord(
    subscriptionId: string,
    customerId: string,
    priceId: string,
    email: string | null,
    initialStatus: MembershipStatus = 'incomplete',
  ): Promise<MusicMembershipRecord> {
    const insertFields: Partial<MusicMembershipRecord> = {
      stripeSubscriptionId: subscriptionId,
      stripeCustomerId: customerId,
      priceId,
      status: initialStatus,
      cancelAtPeriodEnd: false,
      lastEventCreated: 0,
      checkoutSessionIds: [],
      processedEventIds: [],
      confirmedInvoices: [],
    };
    if (email) insertFields.email = email;

    try {
      const doc = await this.model.findOneAndUpdate(
        { stripeSubscriptionId: subscriptionId },
        { $setOnInsert: insertFields },
        { upsert: true, returnDocument: 'after', lean: true },
      ).exec();
      return doc as MusicMembershipRecord;
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      const existing = await this.model.findOne({ stripeSubscriptionId: subscriptionId }).lean().exec();
      if (!existing) throw err;
      return existing as MusicMembershipRecord;
    }
  }

  private async recordConfirmedInvoiceAtomic(
    subscriptionId: string,
    invoiceRecord: ConfirmedInvoiceRecord,
  ): Promise<{ inserted: boolean; doc: MusicMembershipRecord }> {
    const insertedDoc = await this.model.findOneAndUpdate(
      {
        stripeSubscriptionId: subscriptionId,
        'confirmedInvoices.invoiceId': { $ne: invoiceRecord.invoiceId },
      },
      { $push: { confirmedInvoices: invoiceRecord } },
      { returnDocument: 'after', lean: true },
    ).exec();

    if (insertedDoc) {
      return { inserted: true, doc: insertedDoc as MusicMembershipRecord };
    }

    const existing = await this.model.findOne({ stripeSubscriptionId: subscriptionId }).lean().exec();
    if (!existing) throw new Error('Membership record disappeared during invoice update');
    return { inserted: false, doc: existing as MusicMembershipRecord };
  }

  private async applyChargeRefundToDoc(
    doc: MusicMembershipRecord,
    charge: StripeCharge,
    eventDate: Date,
    eventId?: string,
  ): Promise<MusicMembershipRecord | null> {
    const chargeId = charge.id;
    const paymentIntentId = extractStripeId(charge.payment_intent);
    const invoiceId = extractStripeId(charge.invoice);
    const invoices = (doc.confirmedInvoices ?? []).map((inv) => ({ ...inv }));
    const target = invoices.find((inv) => (
      (chargeId && inv.chargeId === chargeId)
      || (paymentIntentId && inv.paymentIntentId === paymentIntentId)
      || (invoiceId && inv.invoiceId === invoiceId)
    ));
    if (!target) return null;

    const amountRefunded = typeof charge.amount_refunded === 'number' && charge.amount_refunded >= 0
      ? charge.amount_refunded
      : (charge.refunded ? target.amountPaid : 0);
    target.refundedAmount = Math.max(target.refundedAmount ?? 0, amountRefunded);
    if (target.refundedAmount > 0 || charge.refunded) {
      target.refundedAt ??= eventDate;
    }
    if (charge.refunded === true || target.refundedAmount >= target.amountPaid) {
      target.fullyRefunded = true;
    }
    if (!target.chargeId && chargeId) target.chargeId = chargeId;
    if (!target.paymentIntentId && paymentIntentId) target.paymentIntentId = paymentIntentId;

    const paidThrough = effectivePaidThrough(invoices);
    const processedEventIds = eventId
      ? appendBounded(doc.processedEventIds ?? [], eventId, MAX_PROCESSED_EVENTS)
      : (doc.processedEventIds ?? []);

    const updated = await this.model.findOneAndUpdate(
      { stripeSubscriptionId: doc.stripeSubscriptionId },
      {
        $set: {
          confirmedInvoices: invoices,
          currentPeriodEnd: paidThrough,
          processedEventIds,
        },
      },
      { returnDocument: 'after', lean: true },
    ).exec();
    return (updated as MusicMembershipRecord | null) ?? doc;
  }

  async resolvePortalUrl(): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
    const safeUrl = isSafePortalUrl(this.getConfig().portalUrl);
    if (!safeUrl) {
      return { ok: false, message: 'Membership portal is not configured' };
    }
    return { ok: true, url: safeUrl };
  }

  async startMembershipCheckout(input: CheckoutInput, allowedOrigins: string[]): Promise<CheckoutResult> {
    const config = this.getConfig();
    if (!config.membershipPriceId) {
      return { outcome: 'unconfigured', message: 'Membership checkout is not configured' };
    }
    const client = this.stripe();
    if (!client) {
      return { outcome: 'unconfigured', message: 'Membership checkout is not configured' };
    }

    const successUrl = isSafeRedirectUrl(input.successUrl, allowedOrigins);
    const cancelUrl = isSafeRedirectUrl(input.cancelUrl, allowedOrigins);
    if (!successUrl || !cancelUrl) {
      return { outcome: 'invalid', message: 'Valid successUrl and cancelUrl on an allowed origin are required' };
    }

    let email: string | null = null;
    if (input.email !== undefined && input.email !== null && String(input.email).trim() !== '') {
      email = normalizeEmail(input.email);
      if (!email) {
        return { outcome: 'invalid', message: 'A valid email address is required when email is provided' };
      }
    }

    const now = this.nowFn();
    const manageUrl = isSafePortalUrl(config.portalUrl);
    let reusedCustomerId: string | undefined;

    if (email) {
      const localDocs = await this.model.find({ email }).lean().exec();
      if (localDocs.some((doc) => hasCurrentPaidMembership(doc as MusicMembershipRecord, now))) {
        return {
          outcome: 'already_active',
          message: 'An active monthly membership already exists for this email. Use the portal to manage it.',
          manageUrl,
        };
      }

      const customers = await client.listCustomersByEmail(email);
      const sortedCustomers = [...customers].sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
      for (const customer of sortedCustomers) {
        // eslint-disable-next-line no-await-in-loop
        const subs = await client.listSubscriptionsByCustomer(customer.id);
        for (const sub of subs) {
          if (!matchesMembershipPrice(extractSubscriptionPriceIds(sub), config.membershipPriceId)) continue;
          // eslint-disable-next-line no-await-in-loop
          const reconciled = await this.reconcileSubscriptionRecord(sub, { fallbackEmail: email, now });
          const activeInStripe = sub.status === 'active' || sub.status === 'trialing';
          if (reconciled && (hasCurrentPaidMembership(reconciled, now) || activeInStripe)) {
            return {
              outcome: 'already_active',
              message: 'An active monthly membership already exists for this email. Use the portal to manage it.',
              manageUrl,
            };
          }
        }
      }
      if (sortedCustomers.length > 0) {
        reusedCustomerId = sortedCustomers[0].id;
      }
    }

    const idempotencyKey = deriveCheckoutIdempotencyKey(
      input.idempotencyKey,
      email,
      successUrl,
      cancelUrl,
      now,
    );
    const session = await client.createCheckoutSession({
      priceId: config.membershipPriceId,
      successUrl,
      cancelUrl,
      customerId: reusedCustomerId,
      customerEmail: reusedCustomerId ? undefined : (email ?? undefined),
      idempotencyKey,
    });

    return {
      outcome: 'created',
      sessionId: session.id,
      url: session.url,
      reusedCustomer: Boolean(reusedCustomerId),
    };
  }

  async processStripeWebhookEvent(event: StripeEvent): Promise<WebhookProcessResult> {
    const config = this.getConfig();
    if (!config.membershipPriceId) return { handled: false, outcome: 'ignored' };

    switch (event.type) {
      case 'checkout.session.completed':
        return this.handleCheckoutCompleted(event, config.membershipPriceId);
      case 'invoice.paid':
      case 'invoice.payment_succeeded':
        return this.handleInvoicePaid(event, config.membershipPriceId);
      case 'invoice.payment_failed':
        return this.handleInvoicePaymentFailed(event, config.membershipPriceId);
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
        return this.handleSubscriptionUpdated(event, config.membershipPriceId);
      case 'customer.subscription.deleted':
        return this.handleSubscriptionDeleted(event, config.membershipPriceId);
      case 'charge.refunded':
        return this.handleChargeRefunded(event);
      case 'customer.updated':
        return this.handleCustomerUpdated(event);
      default:
        return { handled: false, outcome: 'ignored' };
    }
  }

  private async handleCheckoutCompleted(event: StripeEvent, priceId: string): Promise<WebhookProcessResult> {
    const session = event.data.object as unknown as StripeCheckoutSession;
    if (session.mode !== 'subscription') return { handled: false, outcome: 'ignored' };

    const subscriptionId = extractStripeId(session.subscription);
    const customerId = extractStripeId(session.customer);
    if (!subscriptionId || !customerId) return { handled: false, outcome: 'ignored' };

    const isTaggedMembership = session.metadata?.webjam_product === 'monthly_membership';
    if (!isTaggedMembership) {
      const client = this.stripe();
      if (!client) return { handled: false, outcome: 'ignored' };
      const sub = await client.retrieveSubscription(subscriptionId);
      if (!matchesMembershipPrice(extractSubscriptionPriceIds(sub), priceId)) {
        return { handled: false, outcome: 'ignored' };
      }
    }

    const email = normalizeEmail(session.customer_details?.email) ?? normalizeEmail(session.customer_email);
    const doc = await this.ensureRecord(subscriptionId, customerId, priceId, email, 'incomplete');
    if (doc.processedEventIds.includes(event.id)) {
      return { handled: true, outcome: 'duplicate-event', subscriptionId };
    }

    const updateFields: Record<string, unknown> = {
      checkoutSessionIds: appendBounded(doc.checkoutSessionIds ?? [], session.id, 50),
      processedEventIds: appendBounded(doc.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS),
    };
    if (email && !doc.email) updateFields.email = email;
    if (!doc.stripeCustomerId) updateFields.stripeCustomerId = customerId;

    await this.model.updateOne({ stripeSubscriptionId: subscriptionId }, { $set: updateFields }).exec();
    return { handled: true, outcome: 'applied', subscriptionId };
  }

  private async handleInvoicePaid(event: StripeEvent, priceId: string): Promise<WebhookProcessResult> {
    const invoice = event.data.object as unknown as StripeInvoice;
    const subscriptionId = extractInvoiceSubscriptionId(invoice);
    const customerId = extractStripeId(invoice.customer);
    if (!subscriptionId || !customerId) return { handled: false, outcome: 'ignored' };

    const eventDate = unixToDate(event.created) ?? this.nowFn();
    const confirmed = buildConfirmedInvoice(invoice, priceId, eventDate);
    if (!confirmed) return { handled: false, outcome: 'ignored' };

    const email = normalizeEmail(invoice.customer_email);
    const existing = await this.ensureRecord(subscriptionId, customerId, priceId, email, 'incomplete');
    if (existing.processedEventIds.includes(event.id)) {
      return { handled: true, outcome: 'duplicate-event', subscriptionId };
    }

    const { inserted, doc: afterPush } = await this.recordConfirmedInvoiceAtomic(subscriptionId, confirmed);
    const paidThrough = effectivePaidThrough(afterPush.confirmedInvoices);
    const isStale = existing.lastEventCreated > 0 && event.created < existing.lastEventCreated;

    if (isStale) {
      if (this.stripe()) {
        await this.reconcileSubscription(subscriptionId, { eventId: event.id });
        return { handled: true, outcome: 'reconciled', subscriptionId };
      }
      const staleSet: Record<string, unknown> = {
        currentPeriodEnd: paidThrough,
        processedEventIds: appendBounded(afterPush.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS),
      };
      if (email && !afterPush.email) staleSet.email = email;
      await this.model.updateOne({ stripeSubscriptionId: subscriptionId }, { $set: staleSet }).exec();
      return { handled: true, outcome: inserted ? 'applied' : 'duplicate-invoice', subscriptionId };
    }

    const nextStatus: MembershipStatus = existing.status === 'canceled' && existing.endedAt
      ? existing.status
      : 'active';
    const nextStart = !afterPush.currentPeriodStart
      || confirmed.periodStart.getTime() > new Date(afterPush.currentPeriodStart).getTime()
      ? confirmed.periodStart
      : afterPush.currentPeriodStart;

    const updateSet: Record<string, unknown> = {
      status: nextStatus,
      currentPeriodStart: nextStart,
      currentPeriodEnd: paidThrough,
      paymentFailedAt: null,
      lastFailureInvoiceId: null,
      processedEventIds: appendBounded(afterPush.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS),
      lastEventCreated: Math.max(afterPush.lastEventCreated ?? 0, event.created),
      lastEventId: event.id,
    };
    if (email && !afterPush.email) updateSet.email = email;

    await this.model.updateOne({ stripeSubscriptionId: subscriptionId }, { $set: updateSet }).exec();
    return { handled: true, outcome: inserted ? 'applied' : 'duplicate-invoice', subscriptionId };
  }

  private async handleInvoicePaymentFailed(event: StripeEvent, priceId: string): Promise<WebhookProcessResult> {
    const invoice = event.data.object as unknown as StripeInvoice;
    const subscriptionId = extractInvoiceSubscriptionId(invoice);
    const customerId = extractStripeId(invoice.customer);
    if (!subscriptionId || !customerId) return { handled: false, outcome: 'ignored' };

    const linePriceIds = (invoice.lines?.data ?? [])
      .map((line) => extractInvoiceLinePriceId(line))
      .filter((id): id is string => Boolean(id));
    if (!matchesMembershipPrice(linePriceIds, priceId)) {
      return { handled: false, outcome: 'ignored' };
    }

    const email = normalizeEmail(invoice.customer_email);
    const existing = await this.ensureRecord(subscriptionId, customerId, priceId, email, 'past_due');
    if (existing.processedEventIds.includes(event.id)) {
      return { handled: true, outcome: 'duplicate-event', subscriptionId };
    }

    if (existing.lastEventCreated > 0 && event.created < existing.lastEventCreated) {
      if (this.stripe()) {
        await this.reconcileSubscription(subscriptionId, { eventId: event.id });
        return { handled: true, outcome: 'reconciled', subscriptionId };
      }
      await this.model.updateOne(
        { stripeSubscriptionId: subscriptionId },
        { $set: { processedEventIds: appendBounded(existing.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS) } },
      ).exec();
      return { handled: true, outcome: 'applied', subscriptionId };
    }

    const eventDate = unixToDate(event.created) ?? this.nowFn();
    const nextStatus: MembershipStatus = existing.status === 'canceled' || existing.status === 'unpaid'
      ? existing.status
      : 'past_due';

    const updateSet: Record<string, unknown> = {
      status: nextStatus,
      paymentFailedAt: eventDate,
      lastFailureInvoiceId: invoice.id,
      processedEventIds: appendBounded(existing.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS),
      lastEventCreated: Math.max(existing.lastEventCreated ?? 0, event.created),
      lastEventId: event.id,
    };
    if (email && !existing.email) updateSet.email = email;

    await this.model.updateOne({ stripeSubscriptionId: subscriptionId }, { $set: updateSet }).exec();
    return { handled: true, outcome: 'applied', subscriptionId };
  }

  private async handleSubscriptionUpdated(event: StripeEvent, priceId: string): Promise<WebhookProcessResult> {
    const sub = event.data.object as unknown as StripeSubscription;
    const customerId = extractStripeId(sub.customer);
    if (!sub.id || !customerId) return { handled: false, outcome: 'ignored' };
    if (!matchesMembershipPrice(extractSubscriptionPriceIds(sub), priceId)) {
      return { handled: false, outcome: 'ignored' };
    }

    const email = extractCustomerEmail(sub.customer);
    const existing = await this.ensureRecord(sub.id, customerId, priceId, email, normalizeMembershipStatus(sub.status));
    if (existing.processedEventIds.includes(event.id)) {
      return { handled: true, outcome: 'duplicate-event', subscriptionId: sub.id };
    }

    if (existing.lastEventCreated > 0 && event.created < existing.lastEventCreated) {
      if (this.stripe()) {
        await this.reconcileSubscription(sub.id, { eventId: event.id });
        return { handled: true, outcome: 'reconciled', subscriptionId: sub.id };
      }
      await this.model.updateOne(
        { stripeSubscriptionId: sub.id },
        { $set: { processedEventIds: appendBounded(existing.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS) } },
      ).exec();
      return { handled: true, outcome: 'applied', subscriptionId: sub.id };
    }

    const eventDate = unixToDate(event.created) ?? this.nowFn();
    const paymentMethodId = extractStripeId(sub.default_payment_method);
    const paymentMethodChanged = Boolean(paymentMethodId && paymentMethodId !== existing.defaultPaymentMethodId);
    const nextStatus = normalizeMembershipStatus(sub.status, existing.status);

    const updateSet: Record<string, unknown> = {
      stripeCustomerId: customerId,
      status: nextStatus,
      cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
      canceledAt: unixToDate(sub.canceled_at) ?? existing.canceledAt ?? null,
      endedAt: unixToDate(sub.ended_at) ?? existing.endedAt ?? null,
      processedEventIds: appendBounded(existing.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS),
      lastEventCreated: Math.max(existing.lastEventCreated ?? 0, event.created),
      lastEventId: event.id,
    };
    if (email) updateSet.email = email;
    if (paymentMethodId) updateSet.defaultPaymentMethodId = paymentMethodId;
    if (paymentMethodChanged) updateSet.paymentMethodUpdatedAt = eventDate;
    if (nextStatus === 'active') {
      updateSet.paymentFailedAt = null;
      updateSet.lastFailureInvoiceId = null;
    }

    await this.model.updateOne({ stripeSubscriptionId: sub.id }, { $set: updateSet }).exec();
    return { handled: true, outcome: 'applied', subscriptionId: sub.id };
  }

  private async handleSubscriptionDeleted(event: StripeEvent, priceId: string): Promise<WebhookProcessResult> {
    const sub = event.data.object as unknown as StripeSubscription;
    const customerId = extractStripeId(sub.customer);
    if (!sub.id || !customerId) return { handled: false, outcome: 'ignored' };

    const matchesPrice = matchesMembershipPrice(extractSubscriptionPriceIds(sub), priceId);
    const existingLookup = await this.model.findOne({ stripeSubscriptionId: sub.id }).lean().exec();
    if (!matchesPrice && !existingLookup) {
      return { handled: false, outcome: 'ignored' };
    }

    const email = extractCustomerEmail(sub.customer);
    const existing = existingLookup
      ? (existingLookup as MusicMembershipRecord)
      : await this.ensureRecord(sub.id, customerId, priceId, email, 'canceled');
    if (existing.processedEventIds.includes(event.id)) {
      return { handled: true, outcome: 'duplicate-event', subscriptionId: sub.id };
    }

    const eventDate = unixToDate(event.created) ?? this.nowFn();
    const updateSet: Record<string, unknown> = {
      status: 'canceled',
      cancelAtPeriodEnd: false,
      canceledAt: unixToDate(sub.canceled_at) ?? existing.canceledAt ?? eventDate,
      endedAt: unixToDate(sub.ended_at) ?? eventDate,
      processedEventIds: appendBounded(existing.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS),
      lastEventCreated: Math.max(existing.lastEventCreated ?? 0, event.created),
      lastEventId: event.id,
    };
    if (email && !existing.email) updateSet.email = email;

    await this.model.updateOne({ stripeSubscriptionId: sub.id }, { $set: updateSet }).exec();
    return { handled: true, outcome: 'applied', subscriptionId: sub.id };
  }

  private async handleChargeRefunded(event: StripeEvent): Promise<WebhookProcessResult> {
    const charge = event.data.object as unknown as StripeCharge;
    if (!charge.id) return { handled: false, outcome: 'ignored' };

    const orFilters: Record<string, unknown>[] = [{ 'confirmedInvoices.chargeId': charge.id }];
    const paymentIntentId = extractStripeId(charge.payment_intent);
    const invoiceId = extractStripeId(charge.invoice);
    if (paymentIntentId) orFilters.push({ 'confirmedInvoices.paymentIntentId': paymentIntentId });
    if (invoiceId) orFilters.push({ 'confirmedInvoices.invoiceId': invoiceId });

    const doc = await this.model.findOne({ $or: orFilters }).lean().exec() as MusicMembershipRecord | null;
    if (!doc) {
      if (invoiceId && this.stripe()) {
        const client = this.stripe();
        const invoice = await client?.retrieveInvoice(invoiceId).catch(() => null);
        const subId = invoice ? extractInvoiceSubscriptionId(invoice) : null;
        if (subId) {
          const reconciled = await this.reconcileSubscription(subId, { eventId: event.id });
          if (reconciled.matched) {
            return { handled: true, outcome: 'reconciled', subscriptionId: subId };
          }
        }
      }
      return { handled: false, outcome: 'ignored' };
    }
    if (doc.processedEventIds.includes(event.id)) {
      return { handled: true, outcome: 'duplicate-event', subscriptionId: doc.stripeSubscriptionId };
    }

    const eventDate = unixToDate(event.created) ?? this.nowFn();
    await this.applyChargeRefundToDoc(doc, charge, eventDate, event.id);
    return { handled: true, outcome: 'applied', subscriptionId: doc.stripeSubscriptionId };
  }

  private async handleCustomerUpdated(event: StripeEvent): Promise<WebhookProcessResult> {
    const customer = event.data.object as unknown as StripeCustomer;
    if (!customer.id) return { handled: false, outcome: 'ignored' };

    const docs = await this.model.find({ stripeCustomerId: customer.id }).lean().exec() as MusicMembershipRecord[];
    if (docs.length === 0) return { handled: false, outcome: 'ignored' };

    const email = normalizeEmail(customer.email);
    const paymentMethodId = extractStripeId(customer.invoice_settings?.default_payment_method);
    const eventDate = unixToDate(event.created) ?? this.nowFn();
    let appliedAny = false;

    for (const doc of docs) {
      if (doc.processedEventIds.includes(event.id)) continue;
      const updateSet: Record<string, unknown> = {
        processedEventIds: appendBounded(doc.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS),
      };
      if (email && email !== doc.email) updateSet.email = email;
      if (paymentMethodId && paymentMethodId !== doc.defaultPaymentMethodId) {
        updateSet.defaultPaymentMethodId = paymentMethodId;
        updateSet.paymentMethodUpdatedAt = eventDate;
      }
      // eslint-disable-next-line no-await-in-loop
      await this.model.updateOne({ stripeSubscriptionId: doc.stripeSubscriptionId }, { $set: updateSet }).exec();
      appliedAny = true;
    }

    return {
      handled: true,
      outcome: appliedAny ? 'applied' : 'duplicate-event',
      subscriptionId: docs[0].stripeSubscriptionId,
    };
  }

  private async reconcileSubscriptionRecord(
    sub: StripeSubscription,
    opts: { fallbackEmail?: string | null; eventId?: string; now: Date },
  ): Promise<MusicMembershipRecord | null> {
    const config = this.getConfig();
    if (!matchesMembershipPrice(extractSubscriptionPriceIds(sub), config.membershipPriceId)) {
      return null;
    }
    const client = this.stripe();
    if (!client) return null;

    const customerId = extractStripeId(sub.customer);
    if (!customerId) return null;

    const subEmail = extractCustomerEmail(sub.customer) ?? normalizeEmail(opts.fallbackEmail);
    let doc = await this.ensureRecord(
      sub.id,
      customerId,
      config.membershipPriceId,
      subEmail,
      normalizeMembershipStatus(sub.status),
    );

    const invoices = await client.listInvoicesBySubscription(sub.id);
    let invoiceEmail: string | null = subEmail;
    for (const inv of invoices) {
      const invEmail = normalizeEmail(inv.customer_email);
      if (!invoiceEmail && invEmail) invoiceEmail = invEmail;
      const confirmed = buildConfirmedInvoice(inv, config.membershipPriceId, opts.now);
      if (!confirmed) continue;
      // eslint-disable-next-line no-await-in-loop
      const pushed = await this.recordConfirmedInvoiceAtomic(sub.id, confirmed);
      doc = pushed.doc;
      if (confirmed.chargeId) {
        // eslint-disable-next-line no-await-in-loop
        const charge = await client.retrieveCharge(confirmed.chargeId).catch(() => null);
        if (charge && ((charge.amount_refunded ?? 0) > 0 || charge.refunded)) {
          // eslint-disable-next-line no-await-in-loop
          const afterRefund = await this.applyChargeRefundToDoc(doc, charge, opts.now);
          if (afterRefund) doc = afterRefund;
        }
      }
    }

    const paidThrough = effectivePaidThrough(doc.confirmedInvoices);
    const paymentMethodId = extractStripeId(sub.default_payment_method);
    const paymentMethodChanged = Boolean(paymentMethodId && paymentMethodId !== doc.defaultPaymentMethodId);
    const nextStatus = normalizeMembershipStatus(sub.status, doc.status);
    const updateSet: Record<string, unknown> = {
      stripeCustomerId: customerId,
      status: nextStatus,
      cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
      currentPeriodStart: unixToDate(sub.current_period_start) ?? doc.currentPeriodStart ?? null,
      currentPeriodEnd: paidThrough,
      canceledAt: unixToDate(sub.canceled_at) ?? doc.canceledAt ?? null,
      endedAt: unixToDate(sub.ended_at) ?? doc.endedAt ?? null,
      lastReconciledAt: opts.now,
    };
    if (invoiceEmail) updateSet.email = invoiceEmail;
    if (paymentMethodId) updateSet.defaultPaymentMethodId = paymentMethodId;
    if (paymentMethodChanged) updateSet.paymentMethodUpdatedAt = opts.now;
    if (nextStatus === 'active') {
      updateSet.paymentFailedAt = null;
      updateSet.lastFailureInvoiceId = null;
    }
    if (opts.eventId) {
      updateSet.processedEventIds = appendBounded(doc.processedEventIds ?? [], opts.eventId, MAX_PROCESSED_EVENTS);
    }

    const updated = await this.model.findOneAndUpdate(
      { stripeSubscriptionId: sub.id },
      { $set: updateSet },
      { returnDocument: 'after', lean: true },
    ).exec();
    return (updated as MusicMembershipRecord | null) ?? doc;
  }

  async reconcileSubscription(
    subscriptionId: string,
    opts: { eventId?: string } = {},
  ): Promise<{ matched: boolean; membership: MembershipSummary | null }> {
    const client = this.stripe();
    if (!client) throw new Error('Stripe client is not configured');
    const now = this.nowFn();
    const sub = await client.retrieveSubscription(subscriptionId);
    const doc = await this.reconcileSubscriptionRecord(sub, { eventId: opts.eventId, now });
    if (!doc) return { matched: false, membership: null };
    const relatedCustomers = await this.relatedCustomersForEmail(doc.email, doc.stripeCustomerId);
    return {
      matched: true,
      membership: summarizeMembership(doc, relatedCustomers, now),
    };
  }

  async reconcileEmail(rawEmail: string): Promise<ReconcileEmailResult | null> {
    const email = normalizeEmail(rawEmail);
    if (!email) return null;
    const client = this.stripe();
    if (!client) throw new Error('Stripe client is not configured');
    const config = this.getConfig();
    const now = this.nowFn();

    const customers = await client.listCustomersByEmail(email);
    const customerIds = new Set<string>(customers.map((c) => c.id));
    for (const customer of customers) {
      // eslint-disable-next-line no-await-in-loop
      const subs = await client.listSubscriptionsByCustomer(customer.id);
      for (const sub of subs) {
        if (!matchesMembershipPrice(extractSubscriptionPriceIds(sub), config.membershipPriceId)) continue;
        // eslint-disable-next-line no-await-in-loop
        await this.reconcileSubscriptionRecord(sub, { fallbackEmail: email, now });
      }
    }

    const docs = await this.model.find({ email }).sort({ updatedAt: -1 }).lean().exec() as MusicMembershipRecord[];
    for (const doc of docs) {
      if (doc.stripeCustomerId) customerIds.add(doc.stripeCustomerId);
    }
    const sortedCustomerIds = Array.from(customerIds).sort();
    return {
      email,
      duplicateCustomerDetected: sortedCustomerIds.length > 1,
      customerIds: sortedCustomerIds,
      memberships: docs.map((doc) => summarizeMembership(doc, sortedCustomerIds, now)),
    };
  }

  async listMemberships(filter: { email?: unknown; status?: unknown } = {}): Promise<MembershipSummary[]> {
    const now = this.nowFn();
    const query: Record<string, unknown> = {};
    if (filter.email !== undefined && String(filter.email).trim() !== '') {
      const normalized = normalizeEmail(filter.email);
      if (!normalized) return [];
      query.email = normalized;
    }
    if (typeof filter.status === 'string' && filter.status.trim()) {
      query.status = filter.status.trim();
    }

    const docs = await this.model.find(query).sort({ updatedAt: -1 }).lean().exec() as MusicMembershipRecord[];
    const customersByEmail = new Map<string, Set<string>>();
    const allEmails = Array.from(new Set(docs.map((d) => d.email).filter((e): e is string => Boolean(e))));
    if (allEmails.length > 0) {
      const peerDocs = await this.model.find(
        { email: { $in: allEmails } },
        { email: 1, stripeCustomerId: 1 },
      ).lean().exec();
      for (const peer of peerDocs) {
        if (!peer.email || !peer.stripeCustomerId) continue;
        const set = customersByEmail.get(peer.email) ?? new Set<string>();
        set.add(peer.stripeCustomerId);
        customersByEmail.set(peer.email, set);
      }
    }

    return docs.map((doc) => {
      const related = doc.email
        ? Array.from(customersByEmail.get(doc.email) ?? [doc.stripeCustomerId])
        : [doc.stripeCustomerId];
      return summarizeMembership(doc, related, now);
    });
  }
}

export default new MembershipService();
