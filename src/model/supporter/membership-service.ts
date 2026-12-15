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
  isOverlappingSubscriptionStatus,
  isSafePortalUrl,
  isSafeRedirectUrl,
  matchesMembershipPrice,
  normalizeEmail,
  normalizeMembershipStatus,
  summarizeMembership,
  type MembershipSummary,
} from './membership-rules.js';
import {
  StripeApiError,
  createStripeClient,
  extractInvoiceLinePriceId,
  extractInvoicePaymentLinks,
  extractInvoiceSubscriptionId,
  extractStripeId,
  extractSubscriptionItemPeriod,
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
const MAX_VERSION_RETRIES = 8;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export interface SupporterConfig {
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  membershipPriceId: string;
  portalUrl: string;
  returnOrigins: string[];
}

function parseExplicitReturnOrigins(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim());
      }
    } catch {
      return [];
    }
  }
  return trimmed.split(',').map((entry) => entry.trim()).filter(Boolean);
}

export function readSupporterConfig(env: NodeJS.ProcessEnv = process.env): SupporterConfig {
  return {
    stripeSecretKey: (env.STRIPE_SECRET_KEY ?? '').trim(),
    stripeWebhookSecret: (env.STRIPE_WEBHOOK_SECRET ?? '').trim(),
    membershipPriceId: (env.STRIPE_SUPPORTER_PRICE_ID ?? '').trim(),
    portalUrl: (env.STRIPE_SUPPORTER_PORTAL_URL ?? '').trim(),
    returnOrigins: parseExplicitReturnOrigins(env.STRIPE_SUPPORTER_RETURN_ORIGINS),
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
  verifiedEmail?: string | null;
  successUrl?: unknown;
  cancelUrl?: unknown;
  idempotencyKey?: unknown;
}

export type CheckoutResult =
  | { outcome: 'invalid'; message: string }
  | { outcome: 'forbidden'; message: string }
  | { outcome: 'unconfigured'; message: string }
  | { outcome: 'already_active'; message: string; manageUrl: string | null }
  | { outcome: 'created'; sessionId: string; url: string };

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

function isNotFoundStripeError(err: unknown): boolean {
  return err instanceof StripeApiError && err.status === 404;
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

function mergeUniqueStrings(...lists: (readonly string[] | undefined)[]): string[] {
  const set = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      if (item && item.trim()) set.add(item.trim());
    }
  }
  return Array.from(set);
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

  const inlineLinks = extractInvoicePaymentLinks(invoice.payments?.data ?? []);
  const legacyCharge = extractStripeId(invoice.charge);
  const legacyPi = extractStripeId(invoice.payment_intent);
  const chargeIds = mergeUniqueStrings(legacyCharge ? [legacyCharge] : [], inlineLinks.chargeIds);
  const paymentIntentIds = mergeUniqueStrings(legacyPi ? [legacyPi] : [], inlineLinks.paymentIntentIds);

  return {
    invoiceId: invoice.id,
    amountPaid,
    currency,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    paidAt: unixToDate(invoice.status_transitions?.paid_at) ?? fallbackPaidAt,
    chargeId: chargeIds[0] ?? null,
    paymentIntentId: paymentIntentIds[0] ?? null,
    chargeIds,
    paymentIntentIds,
    invoicePaymentIds: inlineLinks.invoicePaymentIds,
    refundedAmount: 0,
    refundedAt: null,
    fullyRefunded: false,
  };
}

function mergeConfirmedInvoice(
  existingInvoices: readonly ConfirmedInvoiceRecord[],
  incoming: ConfirmedInvoiceRecord,
): { inserted: boolean; invoices: ConfirmedInvoiceRecord[] } {
  const invoices = existingInvoices.map((inv) => ({
    ...inv,
    chargeIds: [...(inv.chargeIds ?? [])],
    paymentIntentIds: [...(inv.paymentIntentIds ?? [])],
    invoicePaymentIds: [...(inv.invoicePaymentIds ?? [])],
  }));
  const existing = invoices.find((inv) => inv.invoiceId === incoming.invoiceId);
  if (!existing) {
    invoices.push({
      ...incoming,
      chargeIds: [...(incoming.chargeIds ?? [])],
      paymentIntentIds: [...(incoming.paymentIntentIds ?? [])],
      invoicePaymentIds: [...(incoming.invoicePaymentIds ?? [])],
    });
    return { inserted: true, invoices };
  }

  const chargeIds = mergeUniqueStrings(
    existing.chargeId ? [existing.chargeId] : [],
    existing.chargeIds,
    incoming.chargeId ? [incoming.chargeId] : [],
    incoming.chargeIds,
  );
  const paymentIntentIds = mergeUniqueStrings(
    existing.paymentIntentId ? [existing.paymentIntentId] : [],
    existing.paymentIntentIds,
    incoming.paymentIntentId ? [incoming.paymentIntentId] : [],
    incoming.paymentIntentIds,
  );
  const invoicePaymentIds = mergeUniqueStrings(existing.invoicePaymentIds, incoming.invoicePaymentIds);
  existing.chargeIds = chargeIds;
  existing.paymentIntentIds = paymentIntentIds;
  existing.invoicePaymentIds = invoicePaymentIds;
  existing.chargeId ??= chargeIds[0] ?? null;
  existing.paymentIntentId ??= paymentIntentIds[0] ?? null;
  existing.refundedAmount = Math.max(existing.refundedAmount ?? 0, incoming.refundedAmount ?? 0);
  if (incoming.refundedAt && !existing.refundedAt) existing.refundedAt = incoming.refundedAt;
  if (incoming.fullyRefunded || existing.refundedAmount >= existing.amountPaid) {
    existing.fullyRefunded = true;
  }
  return { inserted: false, invoices };
}

function invoiceMatchesCharge(
  inv: ConfirmedInvoiceRecord,
  chargeId: string,
  paymentIntentId: string | null,
  invoiceIds: ReadonlySet<string>,
): boolean {
  if (chargeId && (inv.chargeId === chargeId || (inv.chargeIds ?? []).includes(chargeId))) return true;
  if (paymentIntentId && (inv.paymentIntentId === paymentIntentId || (inv.paymentIntentIds ?? []).includes(paymentIntentId))) {
    return true;
  }
  return invoiceIds.has(inv.invoiceId);
}

function applyChargeRefundToInvoices(
  existingInvoices: readonly ConfirmedInvoiceRecord[],
  charge: StripeCharge,
  eventDate: Date,
  extraInvoiceIds: readonly string[] = [],
): { matched: boolean; invoices: ConfirmedInvoiceRecord[] } {
  const chargeId = charge.id;
  const paymentIntentId = extractStripeId(charge.payment_intent);
  const legacyInvoiceId = extractStripeId(charge.invoice);
  const invoiceIdSet = new Set<string>(extraInvoiceIds.filter(Boolean));
  if (legacyInvoiceId) invoiceIdSet.add(legacyInvoiceId);

  const invoices = existingInvoices.map((inv) => ({
    ...inv,
    chargeIds: [...(inv.chargeIds ?? [])],
    paymentIntentIds: [...(inv.paymentIntentIds ?? [])],
    invoicePaymentIds: [...(inv.invoicePaymentIds ?? [])],
  }));

  let matched = false;
  for (const target of invoices) {
    if (!invoiceMatchesCharge(target, chargeId, paymentIntentId, invoiceIdSet)) continue;
    matched = true;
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
    target.chargeIds = mergeUniqueStrings(target.chargeId ? [target.chargeId] : [], target.chargeIds, [chargeId]);
    target.chargeId ??= chargeId;
    if (paymentIntentId) {
      target.paymentIntentIds = mergeUniqueStrings(
        target.paymentIntentId ? [target.paymentIntentId] : [],
        target.paymentIntentIds,
        [paymentIntentId],
      );
      target.paymentIntentId ??= paymentIntentId;
    }
  }
  return { matched, invoices };
}

function applyCustomerFieldsToPatch(
  doc: MusicMembershipRecord,
  customer: StripeCustomer,
  eventDate: Date,
  updateSet: Record<string, unknown>,
): void {
  const email = normalizeEmail(customer.email);
  if (email && email !== doc.email) {
    updateSet.email = email;
  }
  if (customer.invoice_settings && Object.prototype.hasOwnProperty.call(customer.invoice_settings, 'default_payment_method')) {
    const nextPm = extractStripeId(customer.invoice_settings.default_payment_method);
    const currentPm = doc.defaultPaymentMethodId ?? null;
    if (nextPm !== currentPm) {
      updateSet.defaultPaymentMethodId = nextPm;
      updateSet.paymentMethodUpdatedAt = eventDate;
    }
  }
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
      lastCustomerEventCreated: 0,
      docVersion: 0,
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

  // Optimistic-concurrency conditional update loop: re-reads on version conflict
  // so concurrent webhooks (e.g. renewal + prior-month refund) never clobber
  // each other's invoices, processedEventIds, or derived state.
  private async updateMembershipVersioned<T>(
    subscriptionId: string,
    mutator: (doc: MusicMembershipRecord) => { patch: Record<string, unknown>; result: T } | null,
  ): Promise<{ applied: boolean; doc: MusicMembershipRecord | null; result?: T }> {
    for (let attempt = 0; attempt < MAX_VERSION_RETRIES; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const current = await this.model.findOne({ stripeSubscriptionId: subscriptionId }).lean().exec() as MusicMembershipRecord | null;
      if (!current) return { applied: false, doc: null };

      const decision = mutator(current);
      if (!decision) return { applied: false, doc: current };

      const currentVersion = typeof current.docVersion === 'number' ? current.docVersion : 0;
      const versionMatch = currentVersion === 0
        ? { $or: [{ docVersion: 0 }, { docVersion: { $exists: false } }] }
        : { docVersion: currentVersion };

      // eslint-disable-next-line no-await-in-loop
      const updated = await this.model.findOneAndUpdate(
        { stripeSubscriptionId: subscriptionId, ...versionMatch },
        { $set: { ...decision.patch, docVersion: currentVersion + 1 } },
        { returnDocument: 'after', lean: true },
      ).exec() as MusicMembershipRecord | null;

      if (updated) {
        return { applied: true, doc: updated, result: decision.result };
      }
    }
    throw new Error('Membership concurrent write conflict');
  }

  private async enrichInvoicePaymentLinks(
    confirmed: ConfirmedInvoiceRecord,
    client: StripeMembershipClient | null,
  ): Promise<ConfirmedInvoiceRecord> {
    if (!client) return confirmed;
    const payments = await client.listInvoicePaymentsByInvoice(confirmed.invoiceId);
    const extracted = extractInvoicePaymentLinks(payments);
    const chargeIds = mergeUniqueStrings(
      confirmed.chargeId ? [confirmed.chargeId] : [],
      confirmed.chargeIds,
      extracted.chargeIds,
    );
    const paymentIntentIds = mergeUniqueStrings(
      confirmed.paymentIntentId ? [confirmed.paymentIntentId] : [],
      confirmed.paymentIntentIds,
      extracted.paymentIntentIds,
    );
    const invoicePaymentIds = mergeUniqueStrings(confirmed.invoicePaymentIds, extracted.invoicePaymentIds);
    return {
      ...confirmed,
      chargeId: chargeIds[0] ?? null,
      paymentIntentId: paymentIntentIds[0] ?? null,
      chargeIds,
      paymentIntentIds,
      invoicePaymentIds,
    };
  }

  async resolvePortalUrl(): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
    const safeUrl = isSafePortalUrl(this.getConfig().portalUrl);
    if (!safeUrl) {
      return { ok: false, message: 'Membership portal is not configured' };
    }
    return { ok: true, url: safeUrl };
  }

  async startMembershipCheckout(input: CheckoutInput, allowedOrigins: readonly string[]): Promise<CheckoutResult> {
    const config = this.getConfig();
    if (!config.membershipPriceId) {
      return { outcome: 'unconfigured', message: 'Membership checkout is not configured' };
    }
    const client = this.stripe();
    if (!client) {
      return { outcome: 'unconfigured', message: 'Membership checkout is not configured' };
    }

    const effectiveOrigins = config.returnOrigins.length > 0 ? config.returnOrigins : allowedOrigins;
    const successUrl = isSafeRedirectUrl(input.successUrl, effectiveOrigins);
    const cancelUrl = isSafeRedirectUrl(input.cancelUrl, effectiveOrigins);
    if (!successUrl || !cancelUrl) {
      return { outcome: 'invalid', message: 'Valid successUrl and cancelUrl on an allowed artist-site origin are required' };
    }

    const rawIdempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    if (!rawIdempotencyKey || !IDEMPOTENCY_KEY_RE.test(rawIdempotencyKey)) {
      return { outcome: 'invalid', message: 'A valid idempotencyKey is required' };
    }

    let providedEmail: string | null = null;
    if (input.email !== undefined && input.email !== null && String(input.email).trim() !== '') {
      providedEmail = normalizeEmail(input.email);
      if (!providedEmail) {
        return { outcome: 'invalid', message: 'A valid email address is required when email is provided' };
      }
    }

    const verifiedEmail = normalizeEmail(input.verifiedEmail);
    if (verifiedEmail && providedEmail && providedEmail !== verifiedEmail) {
      return { outcome: 'forbidden', message: 'Email does not match the verified signed-in account' };
    }

    const now = this.nowFn();
    const manageUrl = isSafePortalUrl(config.portalUrl);
    let reusedCustomerId: string | undefined;

    // Customer lookup, overlapping-subscription detection, and customer reuse
    // run ONLY when the caller proved ownership of the email address.
    if (verifiedEmail) {
      const localDocs = await this.model.find({ email: verifiedEmail }).lean().exec() as MusicMembershipRecord[];
      if (localDocs.some((doc) => hasCurrentPaidMembership(doc, now) || isOverlappingSubscriptionStatus(doc.status))) {
        return {
          outcome: 'already_active',
          message: 'An active or recoverable monthly membership already exists for your account. Use the portal to manage it.',
          manageUrl,
        };
      }

      const customers = await client.listCustomersByEmail(verifiedEmail);
      const sortedCustomers = [...customers].sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
      const priorMembershipCustomerIds: string[] = [];

      for (const customer of sortedCustomers) {
        // eslint-disable-next-line no-await-in-loop
        const subs = await client.listSubscriptionsByCustomer(customer.id);
        let customerHadMembershipSub = false;
        for (const sub of subs) {
          if (!matchesMembershipPrice(extractSubscriptionPriceIds(sub), config.membershipPriceId)) continue;
          customerHadMembershipSub = true;
          // eslint-disable-next-line no-await-in-loop
          const reconciled = await this.reconcileSubscriptionRecord(sub, { fallbackEmail: verifiedEmail, now });
          const subStatus = normalizeMembershipStatus(sub.status);
          if (
            isOverlappingSubscriptionStatus(subStatus)
            || (reconciled && (hasCurrentPaidMembership(reconciled, now) || isOverlappingSubscriptionStatus(reconciled.status)))
          ) {
            return {
              outcome: 'already_active',
              message: 'An active or recoverable monthly membership already exists for your account. Use the portal to manage it.',
              manageUrl,
            };
          }
        }
        if (customerHadMembershipSub) {
          priorMembershipCustomerIds.push(customer.id);
        }
      }

      if (priorMembershipCustomerIds.length > 0) {
        reusedCustomerId = priorMembershipCustomerIds[0];
      }
    }

    const customerEmail = reusedCustomerId ? undefined : (verifiedEmail ?? providedEmail ?? undefined);
    const session = await client.createCheckoutSession({
      priceId: config.membershipPriceId,
      successUrl,
      cancelUrl,
      customerId: reusedCustomerId,
      customerEmail,
      idempotencyKey: `membership-checkout:${rawIdempotencyKey}`,
    });

    return {
      outcome: 'created',
      sessionId: session.id,
      url: session.url,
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
    await this.ensureRecord(subscriptionId, customerId, priceId, email, 'incomplete');

    const updated = await this.updateMembershipVersioned<'applied' | 'duplicate-event'>(subscriptionId, (doc) => {
      if (doc.processedEventIds.includes(event.id)) {
        return null;
      }
      const patch: Record<string, unknown> = {
        checkoutSessionIds: appendBounded(doc.checkoutSessionIds ?? [], session.id, 50),
        processedEventIds: appendBounded(doc.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS),
      };
      if (email && !doc.email) patch.email = email;
      if (!doc.stripeCustomerId) patch.stripeCustomerId = customerId;
      return { patch, result: 'applied' };
    });

    return { handled: true, outcome: updated.applied ? 'applied' : 'duplicate-event', subscriptionId };
  }

  private async handleInvoicePaid(event: StripeEvent, priceId: string): Promise<WebhookProcessResult> {
    const invoice = event.data.object as unknown as StripeInvoice;
    const subscriptionId = extractInvoiceSubscriptionId(invoice);
    const customerId = extractStripeId(invoice.customer);
    if (!subscriptionId || !customerId) return { handled: false, outcome: 'ignored' };

    const eventDate = unixToDate(event.created) ?? this.nowFn();
    const rawConfirmed = buildConfirmedInvoice(invoice, priceId, eventDate);
    if (!rawConfirmed) return { handled: false, outcome: 'ignored' };

    const client = this.stripe();
    let liveSub: StripeSubscription | null = null;
    if (client) {
      try {
        liveSub = await client.retrieveSubscription(subscriptionId);
      } catch (err) {
        if (isNotFoundStripeError(err)) return { handled: false, outcome: 'ignored' };
        throw err;
      }
      if (!matchesMembershipPrice(extractSubscriptionPriceIds(liveSub), priceId)) {
        return { handled: false, outcome: 'ignored' };
      }
    }

    const confirmed = await this.enrichInvoicePaymentLinks(rawConfirmed, client);
    const email = normalizeEmail(invoice.customer_email) ?? (liveSub ? extractCustomerEmail(liveSub.customer) : null);
    await this.ensureRecord(
      subscriptionId,
      customerId,
      priceId,
      email,
      liveSub ? normalizeMembershipStatus(liveSub.status) : 'incomplete',
    );

    const updated = await this.updateMembershipVersioned<'applied' | 'duplicate-invoice'>(subscriptionId, (doc) => {
      if (doc.processedEventIds.includes(event.id)) {
        return null;
      }

      const { inserted, invoices } = mergeConfirmedInvoice(doc.confirmedInvoices ?? [], confirmed);
      const paidThrough = effectivePaidThrough(invoices);
      const processedEventIds = appendBounded(doc.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS);

      const patch: Record<string, unknown> = {
        confirmedInvoices: invoices,
        currentPeriodEnd: paidThrough,
        processedEventIds,
      };
      if (email && !doc.email) patch.email = email;

      if (liveSub) {
        const subStatus = normalizeMembershipStatus(liveSub.status, doc.status);
        const itemPeriod = extractSubscriptionItemPeriod(liveSub, priceId);
        patch.status = subStatus;
        patch.cancelAtPeriodEnd = Boolean(liveSub.cancel_at_period_end);
        patch.canceledAt = unixToDate(liveSub.canceled_at) ?? doc.canceledAt ?? null;
        patch.endedAt = unixToDate(liveSub.ended_at) ?? doc.endedAt ?? null;
        patch.currentPeriodStart = unixToDate(itemPeriod.start) ?? doc.currentPeriodStart ?? confirmed.periodStart;
        patch.lastEventCreated = Math.max(doc.lastEventCreated ?? 0, event.created);
        patch.lastEventId = event.id;
        if (subStatus === 'active') {
          patch.paymentFailedAt = null;
          patch.lastFailureInvoiceId = null;
        }
        return { patch, result: inserted ? 'applied' : 'duplicate-invoice' };
      }

      // Offline path (no Stripe client): never erase a newer failure or promote
      // status on duplicate/stale/older-invoice arrivals.
      const isStale = doc.lastEventCreated > 0 && event.created < doc.lastEventCreated;
      const unresolvedLaterFailure = Boolean(doc.lastFailureInvoiceId && doc.lastFailureInvoiceId !== confirmed.invoiceId);
      const isTerminal = doc.status === 'canceled' || doc.status === 'unpaid';

      if (inserted && !isStale && !unresolvedLaterFailure && !isTerminal) {
        const nextStart = !doc.currentPeriodStart
          || confirmed.periodStart.getTime() > new Date(doc.currentPeriodStart).getTime()
          ? confirmed.periodStart
          : doc.currentPeriodStart;
        patch.status = 'active';
        patch.currentPeriodStart = nextStart;
        patch.paymentFailedAt = null;
        patch.lastFailureInvoiceId = null;
        patch.lastEventCreated = Math.max(doc.lastEventCreated ?? 0, event.created);
        patch.lastEventId = event.id;
      }

      return { patch, result: inserted ? 'applied' : 'duplicate-invoice' };
    });

    if (!updated.applied) {
      return { handled: true, outcome: 'duplicate-event', subscriptionId };
    }
    return { handled: true, outcome: updated.result ?? 'applied', subscriptionId };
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

    if (existing.lastEventCreated > 0 && event.created < existing.lastEventCreated && this.stripe()) {
      await this.reconcileSubscription(subscriptionId, { eventId: event.id });
      return { handled: true, outcome: 'reconciled', subscriptionId };
    }

    const eventDate = unixToDate(event.created) ?? this.nowFn();
    const updated = await this.updateMembershipVersioned<'applied'>(subscriptionId, (doc) => {
      if (doc.processedEventIds.includes(event.id)) return null;
      const processedEventIds = appendBounded(doc.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS);
      if (doc.lastEventCreated > 0 && event.created < doc.lastEventCreated) {
        return { patch: { processedEventIds }, result: 'applied' };
      }
      const nextStatus: MembershipStatus = doc.status === 'canceled' || doc.status === 'unpaid'
        ? doc.status
        : 'past_due';
      const patch: Record<string, unknown> = {
        status: nextStatus,
        paymentFailedAt: eventDate,
        lastFailureInvoiceId: invoice.id,
        processedEventIds,
        lastEventCreated: Math.max(doc.lastEventCreated ?? 0, event.created),
        lastEventId: event.id,
      };
      if (email && !doc.email) patch.email = email;
      return { patch, result: 'applied' };
    });

    return { handled: true, outcome: updated.applied ? 'applied' : 'duplicate-event', subscriptionId };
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

    if (existing.lastEventCreated > 0 && event.created < existing.lastEventCreated && this.stripe()) {
      await this.reconcileSubscription(sub.id, { eventId: event.id });
      return { handled: true, outcome: 'reconciled', subscriptionId: sub.id };
    }

    const eventDate = unixToDate(event.created) ?? this.nowFn();
    const paymentMethodId = extractStripeId(sub.default_payment_method);
    const itemPeriod = extractSubscriptionItemPeriod(sub, priceId);

    const updated = await this.updateMembershipVersioned<'applied'>(sub.id, (doc) => {
      if (doc.processedEventIds.includes(event.id)) return null;
      const processedEventIds = appendBounded(doc.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS);
      if (doc.lastEventCreated > 0 && event.created < doc.lastEventCreated) {
        return { patch: { processedEventIds }, result: 'applied' };
      }

      const paymentMethodChanged = Boolean(paymentMethodId && paymentMethodId !== doc.defaultPaymentMethodId);
      const nextStatus = normalizeMembershipStatus(sub.status, doc.status);
      const patch: Record<string, unknown> = {
        stripeCustomerId: customerId,
        status: nextStatus,
        cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
        currentPeriodStart: unixToDate(itemPeriod.start) ?? doc.currentPeriodStart ?? null,
        canceledAt: unixToDate(sub.canceled_at) ?? doc.canceledAt ?? null,
        endedAt: unixToDate(sub.ended_at) ?? doc.endedAt ?? null,
        processedEventIds,
        lastEventCreated: Math.max(doc.lastEventCreated ?? 0, event.created),
        lastEventId: event.id,
      };
      if (email) patch.email = email;
      if (paymentMethodId) patch.defaultPaymentMethodId = paymentMethodId;
      if (paymentMethodChanged) patch.paymentMethodUpdatedAt = eventDate;
      if (nextStatus === 'active') {
        patch.paymentFailedAt = null;
        patch.lastFailureInvoiceId = null;
      }
      return { patch, result: 'applied' };
    });

    return { handled: true, outcome: updated.applied ? 'applied' : 'duplicate-event', subscriptionId: sub.id };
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
    if (!existingLookup) {
      await this.ensureRecord(sub.id, customerId, priceId, email, 'canceled');
    }

    const eventDate = unixToDate(event.created) ?? this.nowFn();
    const updated = await this.updateMembershipVersioned<'applied'>(sub.id, (doc) => {
      if (doc.processedEventIds.includes(event.id)) return null;
      const patch: Record<string, unknown> = {
        status: 'canceled',
        cancelAtPeriodEnd: false,
        canceledAt: unixToDate(sub.canceled_at) ?? doc.canceledAt ?? eventDate,
        endedAt: unixToDate(sub.ended_at) ?? eventDate,
        processedEventIds: appendBounded(doc.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS),
        lastEventCreated: Math.max(doc.lastEventCreated ?? 0, event.created),
        lastEventId: event.id,
      };
      if (email && !doc.email) patch.email = email;
      return { patch, result: 'applied' };
    });

    return { handled: true, outcome: updated.applied ? 'applied' : 'duplicate-event', subscriptionId: sub.id };
  }

  private async resolveInvoiceIdsForCharge(
    charge: StripeCharge,
    client: StripeMembershipClient,
  ): Promise<string[]> {
    const ids = new Set<string>();
    const legacyInvoiceId = extractStripeId(charge.invoice);
    if (legacyInvoiceId) ids.add(legacyInvoiceId);

    const paymentIntentId = extractStripeId(charge.payment_intent);
    const payments = await client.listInvoicePaymentsByPayment({
      paymentIntentId,
      chargeId: charge.id,
    });
    for (const payment of payments) {
      const invId = extractStripeId(payment.invoice);
      if (invId) ids.add(invId);
    }
    return Array.from(ids);
  }

  private async handleChargeRefunded(event: StripeEvent): Promise<WebhookProcessResult> {
    const charge = event.data.object as unknown as StripeCharge;
    if (!charge.id) return { handled: false, outcome: 'ignored' };

    const paymentIntentId = extractStripeId(charge.payment_intent);
    const legacyInvoiceId = extractStripeId(charge.invoice);
    const orFilters: Record<string, unknown>[] = [
      { 'confirmedInvoices.chargeId': charge.id },
      { 'confirmedInvoices.chargeIds': charge.id },
    ];
    if (paymentIntentId) {
      orFilters.push(
        { 'confirmedInvoices.paymentIntentId': paymentIntentId },
        { 'confirmedInvoices.paymentIntentIds': paymentIntentId },
      );
    }
    if (legacyInvoiceId) orFilters.push({ 'confirmedInvoices.invoiceId': legacyInvoiceId });

    const doc = await this.model.findOne({ $or: orFilters }).lean().exec() as MusicMembershipRecord | null;
    const eventDate = unixToDate(event.created) ?? this.nowFn();

    if (!doc) {
      const client = this.stripe();
      if (!client) return { handled: false, outcome: 'ignored' };
      const invoiceIds = await this.resolveInvoiceIdsForCharge(charge, client);
      for (const invoiceId of invoiceIds) {
        let invoice: StripeInvoice;
        try {
          // eslint-disable-next-line no-await-in-loop
          invoice = await client.retrieveInvoice(invoiceId);
        } catch (err) {
          if (isNotFoundStripeError(err)) continue;
          throw err;
        }
        const subId = extractInvoiceSubscriptionId(invoice);
        if (!subId) continue;
        // eslint-disable-next-line no-await-in-loop
        const reconciled = await this.reconcileSubscription(subId, {
          eventId: event.id,
          refundedCharge: charge,
          matchedInvoiceIds: [invoiceId],
        });
        if (reconciled.matched) {
          return { handled: true, outcome: 'reconciled', subscriptionId: subId };
        }
      }
      return { handled: false, outcome: 'ignored' };
    }

    const updated = await this.updateMembershipVersioned<'applied' | 'ignored'>(doc.stripeSubscriptionId, (latest) => {
      if (latest.processedEventIds.includes(event.id)) return null;
      const { matched, invoices } = applyChargeRefundToInvoices(latest.confirmedInvoices ?? [], charge, eventDate);
      if (!matched) {
        return {
          patch: { processedEventIds: appendBounded(latest.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS) },
          result: 'ignored',
        };
      }
      return {
        patch: {
          confirmedInvoices: invoices,
          currentPeriodEnd: effectivePaidThrough(invoices),
          processedEventIds: appendBounded(latest.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS),
        },
        result: 'applied',
      };
    });

    if (!updated.applied) {
      return { handled: true, outcome: 'duplicate-event', subscriptionId: doc.stripeSubscriptionId };
    }
    return { handled: true, outcome: updated.result === 'ignored' ? 'ignored' : 'applied', subscriptionId: doc.stripeSubscriptionId };
  }

  private async handleCustomerUpdated(event: StripeEvent): Promise<WebhookProcessResult> {
    const customer = event.data.object as unknown as StripeCustomer;
    if (!customer.id) return { handled: false, outcome: 'ignored' };

    const docs = await this.model.find({ stripeCustomerId: customer.id }).lean().exec() as MusicMembershipRecord[];
    if (docs.length === 0) return { handled: false, outcome: 'ignored' };

    const eventDate = unixToDate(event.created) ?? this.nowFn();
    const needsAuthoritativeRead = docs.some((d) => (
      !d.processedEventIds.includes(event.id)
      && (d.lastCustomerEventCreated ?? 0) > 0
      && event.created <= (d.lastCustomerEventCreated ?? 0)
    ));

    let liveCustomer: StripeCustomer | null = null;
    if (needsAuthoritativeRead) {
      const client = this.stripe();
      if (client) {
        liveCustomer = await client.retrieveCustomer(customer.id);
      }
    }

    let appliedAny = false;
    let reconciledAny = false;

    for (const doc of docs) {
      // eslint-disable-next-line no-await-in-loop
      const updated = await this.updateMembershipVersioned<'applied' | 'reconciled'>(doc.stripeSubscriptionId, (latest) => {
        if (latest.processedEventIds.includes(event.id)) return null;
        const processedEventIds = appendBounded(latest.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS);
        const lastCustomerCreated = latest.lastCustomerEventCreated ?? 0;
        const isDelayedOrTie = lastCustomerCreated > 0 && event.created <= lastCustomerCreated;

        const patch: Record<string, unknown> = { processedEventIds };
        if (isDelayedOrTie) {
          if (liveCustomer) {
            applyCustomerFieldsToPatch(latest, liveCustomer, eventDate, patch);
            patch.lastCustomerEventCreated = Math.max(lastCustomerCreated, event.created);
            return { patch, result: 'reconciled' };
          }
          // Offline delayed/tied customer update: record event ID without regressing newer state.
          return { patch, result: 'applied' };
        }

        applyCustomerFieldsToPatch(latest, customer, eventDate, patch);
        patch.lastCustomerEventCreated = event.created;
        patch.lastCustomerEventId = event.id;
        return { patch, result: 'applied' };
      });

      if (updated.applied) {
        appliedAny = true;
        if (updated.result === 'reconciled') reconciledAny = true;
      }
    }

    const outcome = !appliedAny ? 'duplicate-event' : (reconciledAny ? 'reconciled' : 'applied');
    return {
      handled: true,
      outcome,
      subscriptionId: docs[0].stripeSubscriptionId,
    };
  }

  private async reconcileSubscriptionRecord(
    sub: StripeSubscription,
    opts: {
      fallbackEmail?: string | null;
      eventId?: string;
      refundedCharge?: StripeCharge;
      matchedInvoiceIds?: readonly string[];
      now: Date;
    },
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
    await this.ensureRecord(
      sub.id,
      customerId,
      config.membershipPriceId,
      subEmail,
      normalizeMembershipStatus(sub.status),
    );

    const invoices = await client.listInvoicesBySubscription(sub.id);
    let invoiceEmail: string | null = subEmail;
    const confirmedInvoices: ConfirmedInvoiceRecord[] = [];

    for (const inv of invoices) {
      const invEmail = normalizeEmail(inv.customer_email);
      if (!invoiceEmail && invEmail) invoiceEmail = invEmail;
      const rawConfirmed = buildConfirmedInvoice(inv, config.membershipPriceId, opts.now);
      if (!rawConfirmed) continue;
      // eslint-disable-next-line no-await-in-loop
      let enriched = await this.enrichInvoicePaymentLinks(rawConfirmed, client);

      const chargeIdsToInspect = new Set<string>(enriched.chargeIds);
      if (chargeIdsToInspect.size === 0 && (enriched.paymentIntentIds?.length ?? 0) > 0) {
        for (const piId of enriched.paymentIntentIds ?? []) {
          // eslint-disable-next-line no-await-in-loop
          const pi = await client.retrievePaymentIntent(piId);
          const latestChargeId = extractStripeId(pi.latest_charge);
          if (latestChargeId) {
            chargeIdsToInspect.add(latestChargeId);
            enriched = {
              ...enriched,
              chargeId: enriched.chargeId ?? latestChargeId,
              chargeIds: mergeUniqueStrings(enriched.chargeIds, [latestChargeId]),
            };
          }
        }
      }

      for (const chargeId of chargeIdsToInspect) {
        // Propagate transient Stripe errors instead of swallowing them as null.
        // eslint-disable-next-line no-await-in-loop
        const charge = await client.retrieveCharge(chargeId);
        if ((charge.amount_refunded ?? 0) > 0 || charge.refunded) {
          const applied = applyChargeRefundToInvoices([enriched], charge, opts.now, [enriched.invoiceId]);
          enriched = applied.invoices[0];
        }
      }

      if (opts.refundedCharge) {
        const applied = applyChargeRefundToInvoices(
          [enriched],
          opts.refundedCharge,
          opts.now,
          opts.matchedInvoiceIds ?? [],
        );
        enriched = applied.invoices[0];
      }

      confirmedInvoices.push(enriched);
    }

    const paymentMethodId = extractStripeId(sub.default_payment_method);
    const nextStatus = normalizeMembershipStatus(sub.status);
    const itemPeriod = extractSubscriptionItemPeriod(sub, config.membershipPriceId);

    const updated = await this.updateMembershipVersioned<'reconciled'>(sub.id, (doc) => {
      let mergedInvoices = [...(doc.confirmedInvoices ?? [])];
      for (const inv of confirmedInvoices) {
        mergedInvoices = mergeConfirmedInvoice(mergedInvoices, inv).invoices;
      }
      if (opts.refundedCharge) {
        mergedInvoices = applyChargeRefundToInvoices(
          mergedInvoices,
          opts.refundedCharge,
          opts.now,
          opts.matchedInvoiceIds ?? [],
        ).invoices;
      }

      const paidThrough = effectivePaidThrough(mergedInvoices);
      const paymentMethodChanged = Boolean(paymentMethodId && paymentMethodId !== doc.defaultPaymentMethodId);
      const patch: Record<string, unknown> = {
        stripeCustomerId: customerId,
        status: nextStatus,
        cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
        currentPeriodStart: unixToDate(itemPeriod.start) ?? doc.currentPeriodStart ?? null,
        currentPeriodEnd: paidThrough,
        canceledAt: unixToDate(sub.canceled_at) ?? doc.canceledAt ?? null,
        endedAt: unixToDate(sub.ended_at) ?? doc.endedAt ?? null,
        lastReconciledAt: opts.now,
        confirmedInvoices: mergedInvoices,
      };
      if (invoiceEmail) patch.email = invoiceEmail;
      if (paymentMethodId) patch.defaultPaymentMethodId = paymentMethodId;
      if (paymentMethodChanged) patch.paymentMethodUpdatedAt = opts.now;
      if (nextStatus === 'active') {
        patch.paymentFailedAt = null;
        patch.lastFailureInvoiceId = null;
      }
      if (opts.eventId) {
        patch.processedEventIds = appendBounded(doc.processedEventIds ?? [], opts.eventId, MAX_PROCESSED_EVENTS);
      }
      return { patch, result: 'reconciled' };
    });

    return updated.doc;
  }

  async reconcileSubscription(
    subscriptionId: string,
    opts: { eventId?: string; refundedCharge?: StripeCharge; matchedInvoiceIds?: readonly string[] } = {},
  ): Promise<{ matched: boolean; membership: MembershipSummary | null }> {
    const client = this.stripe();
    if (!client) throw new Error('Stripe client is not configured');
    const now = this.nowFn();
    const sub = await client.retrieveSubscription(subscriptionId);
    const doc = await this.reconcileSubscriptionRecord(sub, {
      eventId: opts.eventId,
      refundedCharge: opts.refundedCharge,
      matchedInvoiceIds: opts.matchedInvoiceIds,
      now,
    });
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
