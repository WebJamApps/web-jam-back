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
const PAGES_DEV_HOST_RE = /(?:^|\.)pages\.dev$/i;
const ATTEMPT_TOKEN_TTL_SECONDS = 3600;

export interface SupporterConfig {
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  membershipPriceId: string;
  portalUrl: string;
  returnOrigins: string[];
}

function normalizeExplicitOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (PAGES_DEV_HOST_RE.test(parsed.hostname)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function parseExplicitReturnOrigins(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  let entries: string[];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!Array.isArray(parsed)) return [];
      entries = parsed.filter((v): v is string => typeof v === 'string');
    } catch {
      return [];
    }
  } else {
    entries = trimmed.split(',');
  }
  const origins = new Set<string>();
  for (const entry of entries) {
    const normalized = normalizeExplicitOrigin(entry);
    if (normalized) origins.add(normalized);
  }
  return Array.from(origins);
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
  callerUserId?: string | null;
  successUrl?: unknown;
  cancelUrl?: unknown;
  idempotencyKey?: unknown;
  attemptToken?: unknown;
  cookieAttemptToken?: string | null;
}

export type CheckoutResult =
  | { outcome: 'invalid'; message: string }
  | { outcome: 'forbidden'; message: string }
  | { outcome: 'unconfigured'; message: string }
  | { outcome: 'already_active'; message: string; manageUrl: string | null }
  | { outcome: 'created'; sessionId: string; url: string; attemptToken: string };

export type AttemptTokenResult =
  | { ok: true; attemptToken: string; expiresAt: string }
  | { ok: false; message: string };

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

interface ReconciledSubscription {
  doc: MusicMembershipRecord | null;
  // The live subscription the write trusted, or null when a refresh found it deleted or
  // off the membership price; then the write recorded no new paid period.
  subscription: StripeSubscription | null;
  // The customer email Stripe returned during this reconciliation (from the refreshed
  // customer when the write refreshed), never a caller's fallback; null when it holds none.
  liveEmail: string | null;
}

interface ParsedAttemptToken {
  scope: string;
  nonce: string;
  exp: number;
  raw: string;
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

function attemptSigningSecret(config: SupporterConfig): string {
  return config.stripeWebhookSecret || config.stripeSecretKey;
}

function signAttemptPayload(payload: string, secret: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`supporter-attempt:${payload}`, 'utf8')
    .digest('hex');
}

function createSignedAttemptToken(
  callerUserId: string | null | undefined,
  secret: string,
  now: Date,
): ParsedAttemptToken {
  const scope = callerUserId ? `u:${callerUserId}` : 'a';
  const nonce = crypto.randomBytes(16).toString('hex');
  const exp = Math.floor(now.getTime() / 1000) + ATTEMPT_TOKEN_TTL_SECONDS;
  const payload = `v1.${scope}.${nonce}.${exp}`;
  const sig = signAttemptPayload(payload, secret);
  return { scope, nonce, exp, raw: `${payload}.${sig}` };
}

function verifySignedAttemptToken(
  rawToken: string,
  expectedUserId: string | null,
  secret: string,
  now: Date,
): { ok: true; token: ParsedAttemptToken } | { ok: false; reason: 'invalid' | 'forbidden' } {
  const parts = rawToken.trim().split('.');
  if (parts.length !== 5 || parts[0] !== 'v1') return { ok: false, reason: 'invalid' };
  const [version, scope, nonce, expStr, sigHex] = parts;
  if (!/^[a-f0-9]{32}$/.test(nonce) || !/^\d+$/.test(expStr) || !/^[a-f0-9]{64}$/.test(sigHex)) {
    return { ok: false, reason: 'invalid' };
  }
  const exp = Number(expStr);
  const nowUnix = Math.floor(now.getTime() / 1000);
  if (!Number.isSafeInteger(exp) || exp <= nowUnix) {
    return { ok: false, reason: 'invalid' };
  }
  const expectedSig = signAttemptPayload(`${version}.${scope}.${nonce}.${expStr}`, secret);
  const actualBuf = Buffer.from(sigHex, 'hex');
  const expectedBuf = Buffer.from(expectedSig, 'hex');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: 'invalid' };
  }
  const expectedScope = expectedUserId ? `u:${expectedUserId}` : 'a';
  if (scope !== expectedScope) {
    return { ok: false, reason: 'forbidden' };
  }
  return { ok: true, token: { scope, nonce, exp, raw: rawToken.trim() } };
}

function deriveStripeIdempotencyKey(
  secret: string,
  binding: string,
  clientKey: string,
): string {
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`supporter-checkout:${binding}:${clientKey}`, 'utf8')
    .digest('hex')
    .slice(0, 48);
  return `membership-checkout:${digest}`;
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
  if (!invoice.id) return null;
  const status = (invoice.status ?? '').toLowerCase();
  const amountPaid = typeof invoice.amount_paid === 'number' ? invoice.amount_paid : 0;
  if (status !== 'paid' || amountPaid <= 0) return null;

  const period = extractMatchingInvoicePeriod(invoice, priceId);
  if (!period) return null;

  const paidAt = unixToDate(invoice.status_transitions?.paid_at) ?? fallbackPaidAt;
  const currency = typeof invoice.currency === 'string' ? invoice.currency.trim().toLowerCase() : '';
  if (currency !== MEMBERSHIP_CURRENCY) return null;
  const inlineLinks = extractInvoicePaymentLinks(invoice.payments?.data ?? []);
  const chargeId = extractStripeId(invoice.charge) ?? inlineLinks.chargeIds[0] ?? null;
  const paymentIntentId = extractStripeId(invoice.payment_intent) ?? inlineLinks.paymentIntentIds[0] ?? null;
  const chargeIds = mergeUniqueStrings(chargeId ? [chargeId] : [], inlineLinks.chargeIds);
  const paymentIntentIds = mergeUniqueStrings(paymentIntentId ? [paymentIntentId] : [], inlineLinks.paymentIntentIds);

  return {
    invoiceId: invoice.id,
    amountPaid,
    currency,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    paidAt,
    chargeId,
    paymentIntentId,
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
  if (inv.chargeId === chargeId || (inv.chargeIds ?? []).includes(chargeId)) return true;
  if (paymentIntentId && (inv.paymentIntentId === paymentIntentId || (inv.paymentIntentIds ?? []).includes(paymentIntentId))) {
    return true;
  }
  return invoiceIds.has(inv.invoiceId);
}

function versionOf(doc: MusicMembershipRecord | null): number | null {
  if (!doc) return null;
  return typeof doc.docVersion === 'number' ? doc.docVersion : 0;
}

function paidInvoicePatch(
  doc: MusicMembershipRecord, confirmed: ConfirmedInvoiceRecord, event: StripeEvent,
  verifiedSub: StripeSubscription, priceId: string, email: string | null,
): { patch: Record<string, unknown>; result: 'applied' | 'duplicate-invoice' } {
  const docEventCreated = doc.lastEventCreated ?? 0;
  const { inserted, invoices } = mergeConfirmedInvoice(doc.confirmedInvoices ?? [], confirmed);
  const patch: Record<string, unknown> = {
    confirmedInvoices: invoices,
    currentPeriodEnd: effectivePaidThrough(invoices),
    processedEventIds: appendBounded(doc.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS),
    lastEventCreated: Math.max(docEventCreated, event.created),
  };
  if (event.created >= docEventCreated) patch.lastEventId = event.id;
  if (email && !doc.email) patch.email = email;
  const subStatus = normalizeMembershipStatus(verifiedSub.status, doc.status);
  const itemPeriod = extractSubscriptionItemPeriod(verifiedSub, priceId);
  patch.status = subStatus;
  patch.cancelAtPeriodEnd = Boolean(verifiedSub.cancel_at_period_end);
  patch.canceledAt = unixToDate(verifiedSub.canceled_at) ?? doc.canceledAt ?? null;
  patch.endedAt = unixToDate(verifiedSub.ended_at) ?? doc.endedAt ?? null;
  patch.currentPeriodStart = unixToDate(itemPeriod.start) ?? doc.currentPeriodStart ?? confirmed.periodStart;
  if (subStatus === 'active') {
    patch.paymentFailedAt = null;
    patch.lastFailureInvoiceId = null;
  }
  return { patch, result: inserted ? 'applied' : 'duplicate-invoice' };
}

function applyRefundToInvoice(target: ConfirmedInvoiceRecord, charge: StripeCharge, eventDate: Date, paymentIntentId: string | null): void {
  let amountRefunded = charge.refunded ? target.amountPaid : 0;
  if (typeof charge.amount_refunded === 'number' && charge.amount_refunded >= 0) amountRefunded = charge.amount_refunded;
  target.refundedAmount = Math.max(target.refundedAmount ?? 0, amountRefunded);
  if (target.refundedAmount > 0 || charge.refunded) target.refundedAt ??= eventDate;
  if (charge.refunded === true || target.refundedAmount >= target.amountPaid) target.fullyRefunded = true;
  target.chargeIds = mergeUniqueStrings(target.chargeId ? [target.chargeId] : [], target.chargeIds, [charge.id]);
  target.chargeId ??= charge.id;
  if (paymentIntentId) {
    target.paymentIntentIds = mergeUniqueStrings(
      target.paymentIntentId ? [target.paymentIntentId] : [], target.paymentIntentIds, [paymentIntentId],
    );
    target.paymentIntentId ??= paymentIntentId;
  }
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
  const invoiceIdSet = new Set<string>(extraInvoiceIds);
  if (legacyInvoiceId) invoiceIdSet.add(legacyInvoiceId);

  let matched = false;
  const invoices = existingInvoices.map((inv) => ({
    ...inv,
    chargeIds: [...(inv.chargeIds ?? [])],
    paymentIntentIds: [...(inv.paymentIntentIds ?? [])],
    invoicePaymentIds: [...(inv.invoicePaymentIds ?? [])],
  }));

  for (const target of invoices) {
    if (!invoiceMatchesCharge(target, chargeId, paymentIntentId, invoiceIdSet)) continue;
    matched = true;
    applyRefundToInvoice(target, charge, eventDate, paymentIntentId);
  }
  return { matched, invoices };
}

// A signup is refused only on the state reconciliation just wrote: the refreshed live
// status, or a stored paid period or status that still overlaps.
function blocksNewSignup(liveStatus: MembershipStatus, doc: MusicMembershipRecord, now: Date): boolean {
  return isOverlappingSubscriptionStatus(liveStatus)
    || hasCurrentPaidMembership(doc, now)
    || isOverlappingSubscriptionStatus(doc.status);
}

function looksBlockingSignup(doc: MusicMembershipRecord, now: Date): boolean {
  return hasCurrentPaidMembership(doc, now) || isOverlappingSubscriptionStatus(doc.status);
}

function reconciliationBlocksSignup(
  status: MembershipStatus | null, reconciled: ReconciledSubscription | null, email: string, now: Date,
): boolean {
  return Boolean(status && reconciled?.doc && reconciled.liveEmail === email && blocksNewSignup(status, reconciled.doc, now));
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

  const invoiceSettings = customer.invoice_settings;
  if (invoiceSettings && Object.prototype.hasOwnProperty.call(invoiceSettings, 'default_payment_method')) {
    const paymentMethodId = extractStripeId(invoiceSettings.default_payment_method);
    const currentPm = doc.defaultPaymentMethodId ?? null;
    if (paymentMethodId !== currentPm) {
      updateSet.defaultPaymentMethodId = paymentMethodId;
      updateSet.paymentMethodUpdatedAt = eventDate;
    }
  }
}

export class MembershipService {
  private readonly model: MusicMembershipModel;

  private readonly getConfig: () => SupporterConfig;

  private readonly getStripeClientFn: () => StripeMembershipClient | null;

  private readonly nowFn: () => Date;

  constructor(deps: MembershipServiceDeps = {}) {
    this.model = deps.model ?? musicMembershipModel;
    this.getConfig = deps.getConfig ?? (() => readSupporterConfig());
    this.getStripeClientFn = deps.getStripeClient ?? (() => {
      const { stripeSecretKey } = this.getConfig();
      return stripeSecretKey ? createStripeClient(stripeSecretKey) : null;
    });
    this.nowFn = deps.now ?? (() => new Date());
  }

  private stripe(): StripeMembershipClient | null {
    return this.getStripeClientFn();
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
  // so concurrent webhooks (e.g. renewal + prior-month refund, or paused invoice
  // lookup + newer payment failure) never clobber each other's state.
  private async updateMembershipVersioned<T>(
    subscriptionId: string,
    mutator: (
      doc: MusicMembershipRecord,
      attempt: number,
    ) => Promise<{ patch: Record<string, unknown>; result: T } | null> | { patch: Record<string, unknown>; result: T } | null,
  ): Promise<{ applied: boolean; doc: MusicMembershipRecord | null; result?: T }> {
    for (let attempt = 0; attempt < MAX_VERSION_RETRIES; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const current = await this.model.findOne({ stripeSubscriptionId: subscriptionId }).lean().exec() as MusicMembershipRecord | null;
      if (!current) return { applied: false, doc: null };

      // eslint-disable-next-line no-await-in-loop
      const decision = await mutator(current, attempt);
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
    client: StripeMembershipClient,
  ): Promise<ConfirmedInvoiceRecord> {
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

  // Reuse a prior membership customer only while Stripe still holds the verified
  // address on it: a customer deleted, emptied or moved to another address since the
  // listing would otherwise prefill someone else's billing details in Checkout.
  private async firstCustomerStillOwnedBy(
    client: StripeMembershipClient,
    customerIds: readonly string[],
    email: string,
  ): Promise<string | undefined> {
    for (const customerId of customerIds) {
      let current: StripeCustomer;
      try {
        // eslint-disable-next-line no-await-in-loop
        current = await client.retrieveCustomer(customerId);
      } catch (err) {
        if (isNotFoundStripeError(err)) continue;
        throw err;
      }
      if (!current.deleted && normalizeEmail(current.email) === email) return customerId;
    }
    return undefined;
  }

  issueCheckoutAttemptToken(callerUserId?: string | null): AttemptTokenResult {
    const config = this.getConfig();
    const secret = attemptSigningSecret(config);
    if (!config.membershipPriceId || !secret) {
      return { ok: false, message: 'Membership checkout is not configured' };
    }
    const issued = createSignedAttemptToken(callerUserId ?? null, secret, this.nowFn());
    return {
      ok: true,
      attemptToken: issued.raw,
      expiresAt: new Date(issued.exp * 1000).toISOString(),
    };
  }

  async resolvePortalUrl(): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
    const safeUrl = isSafePortalUrl(this.getConfig().portalUrl);
    if (!safeUrl) {
      return { ok: false, message: 'Membership portal is not configured' };
    }
    return { ok: true, url: safeUrl };
  }

  private async hasBlockingLocalMembership(
    verifiedEmail: string, client: StripeMembershipClient, config: SupporterConfig, now: Date,
    decidedStatusBySubId: Map<string, MembershipStatus>,
  ): Promise<boolean> {
    const localDocs = await this.model.find({ email: verifiedEmail }).lean().exec() as MusicMembershipRecord[];
    for (const localDoc of localDocs) {
      const looksBlocking = looksBlockingSignup(localDoc, now);
      if (!looksBlocking) continue;

      // eslint-disable-next-line no-await-in-loop
      const liveSub = await this.retrieveSubscriptionIfPresent(client, localDoc.stripeSubscriptionId);
      if (!liveSub) continue;
      if (!matchesMembershipPrice(extractSubscriptionPriceIds(liveSub), config.membershipPriceId)) {
        continue;
      }
      // Do not pass verifiedEmail as fallback when refreshing a potentially stale
      // local email match — verify the live customer email from Stripe first.
      // eslint-disable-next-line no-await-in-loop
      const reconciled = await this.reconcileSubscriptionRecord(liveSub, { now });
      const refreshedStatus = reconciled?.subscription ? normalizeMembershipStatus(reconciled.subscription.status) : null;
      // The stored email can be stale or a caller's fallback: block only on the email
      // Stripe returned for the customer during this reconciliation.
      if (!refreshedStatus || !reconciled?.doc || reconciled.liveEmail !== verifiedEmail) {
        continue;
      }
      if (blocksNewSignup(refreshedStatus, reconciled.doc, now)) return true;
      decidedStatusBySubId.set(liveSub.id, refreshedStatus);
    }

    return false;
  }

  private async retrieveSubscriptionIfPresent(client: StripeMembershipClient, id: string): Promise<StripeSubscription | null> {
    try {
      return await client.retrieveSubscription(id);
    } catch (err) {
      if (isNotFoundStripeError(err)) return null;
      throw err;
    }
  }

  private async inspectCheckoutCustomer(
    customer: StripeCustomer, verifiedEmail: string, client: StripeMembershipClient,
    config: SupporterConfig, now: Date, decidedStatusBySubId: Map<string, MembershipStatus>,
  ): Promise<{ alreadyActive: boolean; customerHadMembershipSub: boolean }> {
    const subs = await client.listSubscriptionsByCustomer(customer.id);
    let customerHadMembershipSub = false;
    for (const sub of subs) {
      if (!matchesMembershipPrice(extractSubscriptionPriceIds(sub), config.membershipPriceId)) continue;
      let refreshedStatus: MembershipStatus | null;
      const firstLoopStatus = decidedStatusBySubId.get(sub.id);
      if (firstLoopStatus !== undefined && firstLoopStatus === normalizeMembershipStatus(sub.status)) {
        // The first loop's refresh and this listing agree on price and status, and that
        // refresh already found it not blocking.
        refreshedStatus = firstLoopStatus;
      } else {
        // Not decided by the first loop, or the listing disagrees with its refresh
        // (another status, or back on the membership price): refresh again and decide.
        // eslint-disable-next-line no-await-in-loop
        const reconciled = await this.reconcileSubscriptionRecord(sub, {
          fallbackEmail: verifiedEmail,
          liveCustomer: customer,
          now,
        });
        refreshedStatus = reconciled?.subscription ? normalizeMembershipStatus(reconciled.subscription.status) : null;
        if (reconciliationBlocksSignup(refreshedStatus, reconciled, verifiedEmail, now)) {
          return { alreadyActive: true, customerHadMembershipSub };
        }
      }
      // Only a subscription still on the membership price after its refresh makes the
      // customer a prior member.
      if (refreshedStatus) customerHadMembershipSub = true;
    }
    return { alreadyActive: false, customerHadMembershipSub };
  }

  private async findCheckoutCustomer(
    verifiedEmail: string, client: StripeMembershipClient, config: SupporterConfig, now: Date,
  ): Promise<{ alreadyActive: boolean; customerId?: string }> {
    // Refreshed status of each subscription the first loop decided not to block: still on
    // the membership price, with the live Stripe customer holding the verified email. The
    // customer loop reuses that decision only while its own listing agrees on the status.
    const decidedStatusBySubId = new Map<string, MembershipStatus>();
    if (await this.hasBlockingLocalMembership(verifiedEmail, client, config, now, decidedStatusBySubId)) {
      return { alreadyActive: true };
    }

    const customers = await client.listCustomersByEmail(verifiedEmail);
    const sortedCustomers = [...customers].sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
    const priorMembershipCustomerIds: string[] = [];

    for (const customer of sortedCustomers) {
      // eslint-disable-next-line no-await-in-loop
      const result = await this.inspectCheckoutCustomer(customer, verifiedEmail, client, config, now, decidedStatusBySubId);
      if (result.alreadyActive) return { alreadyActive: true };
      if (result.customerHadMembershipSub) priorMembershipCustomerIds.push(customer.id);
    }

    const customerId = await this.firstCustomerStillOwnedBy(client, priorMembershipCustomerIds, verifiedEmail);
    return { alreadyActive: false, customerId };
  }

  private readCheckoutAttempt(
    input: CheckoutInput, callerUserId: string | null, secret: string, now: Date,
  ): { ok: true; token: ParsedAttemptToken | null } | { ok: false; error: CheckoutResult } {
    let explicitAttemptToken: ParsedAttemptToken | null = null;
    const rawExplicitAttempt = input.attemptToken;
    const hasExplicitAttempt = rawExplicitAttempt !== undefined
      && rawExplicitAttempt !== null
      && String(rawExplicitAttempt).trim() !== '';
    if (hasExplicitAttempt) {
      if (typeof rawExplicitAttempt !== 'string') {
        return { ok: false, error: { outcome: 'invalid', message: 'Invalid or expired checkout attemptToken' } };
      }
      const verifiedToken = verifySignedAttemptToken(rawExplicitAttempt, callerUserId, secret, now);
      if (!verifiedToken.ok) {
        const error: CheckoutResult = verifiedToken.reason === 'forbidden'
          ? { outcome: 'forbidden', message: 'Checkout attemptToken does not match the signed-in account' }
          : { outcome: 'invalid', message: 'Invalid or expired checkout attemptToken' };
        return { ok: false, error };
      }
      explicitAttemptToken = verifiedToken.token;
    }

    let cookieAttemptToken: ParsedAttemptToken | null = null;
    if (!explicitAttemptToken && input.cookieAttemptToken) {
      const verifiedCookie = verifySignedAttemptToken(input.cookieAttemptToken, callerUserId, secret, now);
      if (verifiedCookie.ok) {
        cookieAttemptToken = verifiedCookie.token;
      }
    }
    return { ok: true, token: explicitAttemptToken ?? cookieAttemptToken };
  }

  private prepareCheckoutAttempt(
    input: CheckoutInput, callerUserId: string | null, secret: string, now: Date, rawIdempotencyKey: string,
  ): { ok: true; idempotencyBinding: string; responseAttemptToken: ParsedAttemptToken } | { ok: false; error: CheckoutResult } {
    const attempt = this.readCheckoutAttempt(input, callerUserId, secret, now);
    if (!attempt.ok) return attempt;

    // Anonymous checkout MUST carry a stable server-issued attemptToken (from
    // POST /supporter/membership/attempt or the signed cookie) so simultaneous
    // double-submissions share one Stripe Idempotency-Key while independent
    // visitors always receive distinct Checkout Sessions.
    // A verified caller's own idempotencyKey binds to their userId, so the attempt
    // token may arrive in the body, in the cookie or not at all (and be echoed back
    // from the first response) without changing the Stripe Idempotency-Key.
    const activeAttemptToken = attempt.token;
    let idempotencyBinding: string;
    if (callerUserId && rawIdempotencyKey) {
      idempotencyBinding = `user:${callerUserId}`;
    } else if (activeAttemptToken) {
      idempotencyBinding = `attempt:${activeAttemptToken.scope}:${activeAttemptToken.nonce}`;
    } else if (!callerUserId) {
      return { ok: false, error: {
        outcome: 'invalid',
        message: 'A server-issued attemptToken is required for anonymous checkout',
      } };
    } else {
      return { ok: false, error: { outcome: 'invalid', message: 'A valid attemptToken or idempotencyKey is required' } };
    }
    const responseAttemptToken = activeAttemptToken ?? createSignedAttemptToken(callerUserId, secret, now);

    return { ok: true, idempotencyBinding, responseAttemptToken };
  }

  private readCheckoutIdentity(input: CheckoutInput):
    | { ok: true; rawIdempotencyKey: string; providedEmail: string | null; verifiedEmail: string | null; callerUserId: string | null }
    | { ok: false; error: CheckoutResult } {
    const rawIdempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== null && (!rawIdempotencyKey || !IDEMPOTENCY_KEY_RE.test(rawIdempotencyKey))) {
      return { ok: false, error: { outcome: 'invalid', message: 'A valid idempotencyKey is required when provided' } };
    }

    let providedEmail: string | null = null;
    if (input.email !== undefined && input.email !== null && String(input.email).trim() !== '') {
      providedEmail = normalizeEmail(input.email);
      if (!providedEmail) {
        return { ok: false, error: { outcome: 'invalid', message: 'A valid email address is required when email is provided' } };
      }
    }

    const verifiedEmail = normalizeEmail(input.verifiedEmail);
    const callerUserId = verifiedEmail && input.callerUserId ? input.callerUserId : null;
    if (verifiedEmail && providedEmail && providedEmail !== verifiedEmail) {
      return { ok: false, error: { outcome: 'forbidden', message: 'Email does not match the verified signed-in account' } };
    }

    return { ok: true, rawIdempotencyKey, providedEmail, verifiedEmail, callerUserId };
  }

  async startMembershipCheckout(input: CheckoutInput, allowedOrigins: readonly string[]): Promise<CheckoutResult> {
    const config = this.getConfig();
    const secret = attemptSigningSecret(config);
    if (!config.membershipPriceId || !secret) {
      return { outcome: 'unconfigured', message: 'Membership checkout is not configured' };
    }
    const client = this.stripe();
    if (!client) {
      return { outcome: 'unconfigured', message: 'Membership checkout is not configured' };
    }

    const effectiveOrigins = config.returnOrigins.length > 0 ? config.returnOrigins : allowedOrigins;
    if (effectiveOrigins.length === 0) {
      return { outcome: 'unconfigured', message: 'Membership checkout return origins are not configured' };
    }
    const successUrl = isSafeRedirectUrl(input.successUrl, effectiveOrigins);
    const cancelUrl = isSafeRedirectUrl(input.cancelUrl, effectiveOrigins);
    if (!successUrl || !cancelUrl) {
      return { outcome: 'invalid', message: 'Valid successUrl and cancelUrl on an allowed artist-site origin are required' };
    }

    const identity = this.readCheckoutIdentity(input);
    if (!identity.ok) return identity.error;
    const { rawIdempotencyKey, providedEmail, verifiedEmail, callerUserId } = identity;

    const now = this.nowFn();
    const attempt = this.prepareCheckoutAttempt(input, callerUserId, secret, now, rawIdempotencyKey);
    if (!attempt.ok) return attempt.error;
    const { idempotencyBinding, responseAttemptToken } = attempt;

    const manageUrl = isSafePortalUrl(config.portalUrl);
    let reusedCustomerId: string | undefined;
    // Customer lookup and reuse require a verified email address.
    if (verifiedEmail) {
      const customer = await this.findCheckoutCustomer(verifiedEmail, client, config, now);
      if (customer.alreadyActive) {
        return {
          outcome: 'already_active',
          message: 'An active or recoverable monthly membership already exists for your account. Use the portal to manage it.',
          manageUrl,
        };
      }
      reusedCustomerId = customer.customerId;
    }

    const stripeIdempotencyKey = deriveStripeIdempotencyKey(
      secret,
      idempotencyBinding,
      rawIdempotencyKey || 'default',
    );

    const customerEmail = reusedCustomerId ? undefined : (verifiedEmail ?? providedEmail ?? undefined);
    const session = await client.createCheckoutSession({
      priceId: config.membershipPriceId,
      successUrl,
      cancelUrl,
      customerId: reusedCustomerId,
      customerEmail,
      idempotencyKey: stripeIdempotencyKey,
    });

    return {
      outcome: 'created',
      sessionId: session.id,
      url: session.url,
      attemptToken: responseAttemptToken.raw,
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
      if (!client) {
        throw new StripeApiError(503, 'Stripe API client is not configured to verify checkout subscription');
      }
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

    // Require live Stripe subscription verification before granting membership or
    // clearing payment failures; fail retryably (503) if the API client is absent.
    const client = this.stripe();
    if (!client) {
      throw new StripeApiError(503, 'Stripe API client is not configured to verify subscription');
    }

    // Sample local version BEFORE the first external Stripe lookup so any newer
    // failure committed during retrieveSubscription or enrichInvoicePaymentLinks
    // triggers a live refresh inside the versioned update loop.
    const preExisting = await this.model.findOne({ stripeSubscriptionId: subscriptionId }).lean().exec() as MusicMembershipRecord | null;
    let snapshotVersion = versionOf(preExisting);
    let snapshotEventCreated = preExisting?.lastEventCreated ?? 0;

    let liveSub: StripeSubscription | null;
    try {
      liveSub = await client.retrieveSubscription(subscriptionId);
    } catch (err) {
      if (isNotFoundStripeError(err)) return { handled: false, outcome: 'ignored' };
      throw err;
    }
    if (!matchesMembershipPrice(extractSubscriptionPriceIds(liveSub), priceId)) {
      return { handled: false, outcome: 'ignored' };
    }

    const email = normalizeEmail(invoice.customer_email) ?? extractCustomerEmail(liveSub.customer);
    await this.ensureRecord(
      subscriptionId,
      customerId,
      priceId,
      email,
      normalizeMembershipStatus(liveSub.status),
    );

    const confirmed = await this.enrichInvoicePaymentLinks(rawConfirmed, client);

    let verificationLost = false;
    const updated = await this.updateMembershipVersioned<'applied' | 'duplicate-invoice'>(subscriptionId, async (doc, attempt) => {
      if (doc.processedEventIds.includes(event.id)) {
        return null;
      }

      const currentVersion = typeof doc.docVersion === 'number' ? doc.docVersion : 0;
      const docEventCreated = doc.lastEventCreated ?? 0;
      const racedDuringInitialFetch = snapshotVersion === null
        ? (currentVersion > 0 || docEventCreated > 0 || doc.processedEventIds.length > 0)
        : (currentVersion !== snapshotVersion || docEventCreated > snapshotEventCreated);

      if (attempt > 0 || racedDuringInitialFetch) {
        try {
          const refreshed = await client.retrieveSubscription(subscriptionId);
          liveSub = matchesMembershipPrice(extractSubscriptionPriceIds(refreshed), priceId) ? refreshed : null;
        } catch (err) {
          if (isNotFoundStripeError(err)) {
            liveSub = null;
          } else {
            throw err;
          }
        }
        snapshotVersion = currentVersion;
        snapshotEventCreated = docEventCreated;
      }

      // A refresh that finds the subscription deleted or off the membership price is
      // treated like a failed first lookup: no paid period, and the event stays unrecorded.
      const verifiedSub = liveSub;
      if (!verifiedSub) {
        verificationLost = true;
        return null;
      }

      return paidInvoicePatch(doc, confirmed, event, verifiedSub, priceId, email);
    });

    if (verificationLost) {
      return { handled: false, outcome: 'ignored' };
    }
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

    const eventDate = unixToDate(event.created) ?? this.nowFn();
    const failedInvoice = { invoiceId: invoice.id, failedAt: eventDate };
    const client = this.stripe();
    if (existing.lastEventCreated > 0 && event.created <= existing.lastEventCreated) {
      if (!client) {
        throw new StripeApiError(503, 'Stripe API client is not configured to reconcile tied payment failure');
      }
      await this.reconcileSubscription(subscriptionId, { eventId: event.id, failedInvoice });
      return { handled: true, outcome: 'reconciled', subscriptionId };
    }

    let needsReconcile = false;
    const updated = await this.updateMembershipVersioned<'applied'>(subscriptionId, (doc) => {
      if (doc.processedEventIds.includes(event.id)) return null;
      if (doc.lastEventCreated > 0 && event.created <= doc.lastEventCreated) {
        if (!client) {
          throw new StripeApiError(503, 'Stripe API client is not configured to reconcile tied payment failure');
        }
        needsReconcile = true;
        return null;
      }
      const processedEventIds = appendBounded(doc.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS);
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

    if (needsReconcile) {
      await this.reconcileSubscription(subscriptionId, { eventId: event.id, failedInvoice });
      return { handled: true, outcome: 'reconciled', subscriptionId };
    }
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

    const client = this.stripe();
    if (existing.lastEventCreated > 0 && event.created <= existing.lastEventCreated) {
      if (!client) {
        throw new StripeApiError(503, 'Stripe API client is not configured to reconcile tied subscription update');
      }
      await this.reconcileSubscription(sub.id, { eventId: event.id });
      return { handled: true, outcome: 'reconciled', subscriptionId: sub.id };
    }

    const eventDate = unixToDate(event.created) ?? this.nowFn();
    const paymentMethodId = extractStripeId(sub.default_payment_method);
    const itemPeriod = extractSubscriptionItemPeriod(sub, priceId);

    let needsReconcile = false;
    const updated = await this.updateMembershipVersioned<'applied'>(sub.id, (doc) => {
      if (doc.processedEventIds.includes(event.id)) return null;
      if (doc.lastEventCreated > 0 && event.created <= doc.lastEventCreated) {
        if (!client) {
          throw new StripeApiError(503, 'Stripe API client is not configured to reconcile tied subscription update');
        }
        needsReconcile = true;
        return null;
      }
      const processedEventIds = appendBounded(doc.processedEventIds ?? [], event.id, MAX_PROCESSED_EVENTS);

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

    if (needsReconcile) {
      await this.reconcileSubscription(sub.id, { eventId: event.id });
      return { handled: true, outcome: 'reconciled', subscriptionId: sub.id };
    }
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

    // Only call /v1/invoice_payments with supported Stripe payment_intent filter.
    const paymentIntentId = extractStripeId(charge.payment_intent);
    if (paymentIntentId) {
      const payments = await client.listInvoicePaymentsByPayment({ paymentIntentId });
      for (const payment of payments) {
        const invId = extractStripeId(payment.invoice);
        if (invId) ids.add(invId);
      }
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

    if (!doc) return this.reconcileRefundedCharge(event, charge);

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

  private async reconcileRefundedCharge(event: StripeEvent, charge: StripeCharge): Promise<WebhookProcessResult> {
    const client = this.stripe();
    if (!client) throw new StripeApiError(503, 'Stripe API client is not configured to resolve refunded charge');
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
        eventId: event.id, refundedCharge: charge, matchedInvoiceIds: [invoiceId],
      });
      if (reconciled.matched) return { handled: true, outcome: 'reconciled', subscriptionId: subId };
    }
    return { handled: false, outcome: 'ignored' };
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

    let outcome: 'duplicate-event' | 'reconciled' | 'applied' = 'duplicate-event';
    if (appliedAny) outcome = reconciledAny ? 'reconciled' : 'applied';
    return {
      handled: true,
      outcome,
      subscriptionId: docs[0].stripeSubscriptionId,
    };
  }

  private async enrichReconciledInvoice(
    rawConfirmed: ConfirmedInvoiceRecord, client: StripeMembershipClient,
    opts: { now: Date; refundedCharge?: StripeCharge; matchedInvoiceIds?: readonly string[] },
  ): Promise<ConfirmedInvoiceRecord> {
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

    return enriched;
  }

  private async collectReconciliationInvoices(
    subscriptionId: string, client: StripeMembershipClient, priceId: string,
    opts: { now: Date; refundedCharge?: StripeCharge; matchedInvoiceIds?: readonly string[] },
  ): Promise<{ historicalInvoiceEmail: string | null; confirmedInvoices: ConfirmedInvoiceRecord[] }> {
    const invoices = await client.listInvoicesBySubscription(subscriptionId);
    let historicalInvoiceEmail: string | null = null;
    const confirmedInvoices: ConfirmedInvoiceRecord[] = [];

    for (const inv of invoices) {
      const invEmail = normalizeEmail(inv.customer_email);
      if (!historicalInvoiceEmail && invEmail) historicalInvoiceEmail = invEmail;
      const rawConfirmed = buildConfirmedInvoice(inv, priceId, opts.now);
      if (!rawConfirmed) continue;
      // eslint-disable-next-line no-await-in-loop
      const enriched = await this.enrichReconciledInvoice(rawConfirmed, client, opts);
      confirmedInvoices.push(enriched);
    }

    return { historicalInvoiceEmail, confirmedInvoices };
  }

  private async reconcileSubscriptionRecord(
    sub: StripeSubscription,
    opts: {
      fallbackEmail?: string | null;
      liveCustomer?: StripeCustomer | null;
      eventId?: string;
      refundedCharge?: StripeCharge;
      matchedInvoiceIds?: readonly string[];
      failedInvoice?: { invoiceId: string; failedAt: Date };
      preExistingVersion?: number | null;
      preExistingCustomerEventCreated?: number;
      now: Date;
    },
  ): Promise<ReconciledSubscription | null> {
    const config = this.getConfig();
    if (!matchesMembershipPrice(extractSubscriptionPriceIds(sub), config.membershipPriceId)) {
      return null;
    }
    const client = this.stripe();
    if (!client) return null;

    const customerId = extractStripeId(sub.customer);
    if (!customerId) return null;

    // Sample local version & customer event baseline BEFORE external lookups so
    // concurrent subscription or customer updates during reconciliation trigger a refresh.
    // A caller that passes no baseline fetched `sub` (and any `liveCustomer`) before this
    // sample, so an event committed during that fetch is already inside the baseline:
    // refresh both inside the versioned write before trusting them.
    const inputsPredateBaseline = opts.preExistingVersion === undefined;
    let snapshotVersion: number | null;
    let snapshotCustomerEventCreated: number;
    if (opts.preExistingVersion !== undefined) {
      snapshotVersion = opts.preExistingVersion;
      snapshotCustomerEventCreated = opts.preExistingCustomerEventCreated ?? 0;
    } else {
      const preExisting = await this.model.findOne({ stripeSubscriptionId: sub.id }).lean().exec() as MusicMembershipRecord | null;
      snapshotVersion = versionOf(preExisting);
      snapshotCustomerEventCreated = preExisting?.lastCustomerEventCreated ?? 0;
    }

    // Resolve authoritative live customer email instead of overwriting newer
    // customer updates with historical finalized-invoice customer_email values.
    let activeCustomer: StripeCustomer | null = opts.liveCustomer ?? null;
    if (!activeCustomer && !(sub.customer && typeof sub.customer === 'object')) {
      try {
        activeCustomer = await client.retrieveCustomer(customerId);
      } catch (err) {
        if (!isNotFoundStripeError(err)) throw err;
      }
    }
    let liveEmail = extractCustomerEmail(sub.customer) ?? normalizeEmail(activeCustomer?.email);
    let authoritativeEmail = liveEmail ?? normalizeEmail(opts.fallbackEmail);

    await this.ensureRecord(
      sub.id,
      customerId,
      config.membershipPriceId,
      authoritativeEmail,
      normalizeMembershipStatus(sub.status),
    );

    const { historicalInvoiceEmail, confirmedInvoices } = await this.collectReconciliationInvoices(
      sub.id, client, config.membershipPriceId, opts,
    );

    let activeSub: StripeSubscription | null = sub;
    const applyPaymentMethod = (doc: MusicMembershipRecord, active: StripeSubscription, patch: Record<string, unknown>) => {
      const subPaymentMethodId = extractStripeId(active.default_payment_method);
      if (subPaymentMethodId) {
        patch.defaultPaymentMethodId = subPaymentMethodId;
        if (subPaymentMethodId !== doc.defaultPaymentMethodId) {
          patch.paymentMethodUpdatedAt = opts.now;
        }
      } else if (
        activeCustomer?.invoice_settings
        && Object.prototype.hasOwnProperty.call(activeCustomer.invoice_settings, 'default_payment_method')
      ) {
        const custPm = extractStripeId(activeCustomer.invoice_settings.default_payment_method);
        if (custPm !== (doc.defaultPaymentMethodId ?? null)) {
          patch.defaultPaymentMethodId = custPm;
          patch.paymentMethodUpdatedAt = opts.now;
        }
      }
    };
    const applyFailureStatus = (
      doc: MusicMembershipRecord, active: StripeSubscription, nextStatus: MembershipStatus, patch: Record<string, unknown>,
    ) => {
      if (nextStatus === 'active') {
        patch.paymentFailedAt = null;
        patch.lastFailureInvoiceId = null;
      } else if ((nextStatus === 'past_due' || nextStatus === 'unpaid') && opts.failedInvoice) {
        // While Stripe confirms the subscription is failing, record a late failure only
        // when it is no older than the stored one and is for the invoice Stripe lists as
        // the subscription's latest, so an older failure never replaces a newer one.
        const { failedAt, invoiceId } = opts.failedInvoice;
        const storedFailedAt = doc.paymentFailedAt ? new Date(doc.paymentFailedAt).getTime() : Number.NaN;
        const latestInvoiceId = extractStripeId(active.latest_invoice);
        if (
          (Number.isNaN(storedFailedAt) || failedAt.getTime() >= storedFailedAt)
          && (!latestInvoiceId || latestInvoiceId === invoiceId)
        ) {
          patch.paymentFailedAt = failedAt;
          patch.lastFailureInvoiceId = invoiceId;
        }
      }
    };
    const buildReconciliationPatch = (
      doc: MusicMembershipRecord, customerAdvancedWithoutRefresh: boolean,
    ): { patch: Record<string, unknown>; result: 'reconciled' } => {
      let mergedInvoices = [...(doc.confirmedInvoices ?? [])];
      // A subscription that a refresh found deleted or off the membership price gains no
      // new paid invoice, but invoices already stored still take the refunds read from
      // their charges: merging an existing invoice never extends its paid period.
      const storedInvoiceIds = new Set(mergedInvoices.map((inv) => inv.invoiceId));
      for (const inv of confirmedInvoices) {
        if (!activeSub && !storedInvoiceIds.has(inv.invoiceId)) continue;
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
      const patch: Record<string, unknown> = {
        stripeCustomerId: customerId,
        currentPeriodEnd: paidThrough,
        lastReconciledAt: opts.now,
        confirmedInvoices: mergedInvoices,
      };

      // Only write email/payment-method from customer when authoritative or refreshed,
      // never reverting a newer customer.updated commit with stale pre-lookup fields.
      if (!customerAdvancedWithoutRefresh) {
        if (authoritativeEmail) {
          patch.email = authoritativeEmail;
        } else if (!doc.email && historicalInvoiceEmail) {
          patch.email = historicalInvoiceEmail;
        }
      }

      if (activeSub) {
        const nextStatus = normalizeMembershipStatus(activeSub.status);
        const itemPeriod = extractSubscriptionItemPeriod(activeSub, config.membershipPriceId);
        patch.status = nextStatus;
        patch.cancelAtPeriodEnd = Boolean(activeSub.cancel_at_period_end);
        patch.currentPeriodStart = unixToDate(itemPeriod.start) ?? doc.currentPeriodStart ?? null;
        patch.canceledAt = unixToDate(activeSub.canceled_at) ?? doc.canceledAt ?? null;
        patch.endedAt = unixToDate(activeSub.ended_at) ?? doc.endedAt ?? null;

        if (!customerAdvancedWithoutRefresh) applyPaymentMethod(doc, activeSub, patch);

        applyFailureStatus(doc, activeSub, nextStatus, patch);
      }
      if (opts.eventId) {
        patch.processedEventIds = appendBounded(doc.processedEventIds ?? [], opts.eventId, MAX_PROCESSED_EVENTS);
      }
      return { patch, result: 'reconciled' };
    };
    const refreshReconciliation = async (currentVersion: number, docCustomerEventCreated: number): Promise<boolean> => {
      let refreshed = false;
      try {
        const refreshedSub = await client.retrieveSubscription(sub.id);
        activeSub = matchesMembershipPrice(extractSubscriptionPriceIds(refreshedSub), config.membershipPriceId)
          ? refreshedSub
          : null;
      } catch (err) {
        if (isNotFoundStripeError(err)) {
          activeSub = null;
        } else {
          throw err;
        }
      }
      try {
        activeCustomer = await client.retrieveCustomer(customerId);
        refreshed = true;
      } catch (err) {
        if (isNotFoundStripeError(err)) {
          activeCustomer = null;
        } else {
          throw err;
        }
      }
      liveEmail = (activeSub ? extractCustomerEmail(activeSub.customer) : null)
        ?? normalizeEmail(activeCustomer?.email);
      authoritativeEmail = liveEmail ?? normalizeEmail(opts.fallbackEmail);
      snapshotVersion = currentVersion;
      snapshotCustomerEventCreated = docCustomerEventCreated;
      return refreshed;
    };
    const updated = await this.updateMembershipVersioned<'reconciled'>(sub.id, async (doc, attempt) => {
      const currentVersion = typeof doc.docVersion === 'number' ? doc.docVersion : 0;
      const docCustomerEventCreated = doc.lastCustomerEventCreated ?? 0;
      const customerAdvanced = docCustomerEventCreated > snapshotCustomerEventCreated;
      const racedBeforeWrite = snapshotVersion === null
        ? (currentVersion > 0 || (doc.lastEventCreated ?? 0) > 0 || docCustomerEventCreated > 0 || doc.processedEventIds.length > 0)
        : (currentVersion !== snapshotVersion || customerAdvanced);

      let customerRefreshed = false;
      if (attempt > 0 || racedBeforeWrite || inputsPredateBaseline) {
        customerRefreshed = await refreshReconciliation(currentVersion, docCustomerEventCreated);
      }

      return buildReconciliationPatch(doc, !customerRefreshed && customerAdvanced);
    });

    return { doc: updated.doc, subscription: activeSub, liveEmail };
  }

  async reconcileSubscription(
    subscriptionId: string,
    opts: {
      eventId?: string;
      refundedCharge?: StripeCharge;
      matchedInvoiceIds?: readonly string[];
      failedInvoice?: { invoiceId: string; failedAt: Date };
    } = {},
  ): Promise<{ matched: boolean; membership: MembershipSummary | null }> {
    const client = this.stripe();
    if (!client) throw new Error('Stripe client is not configured');
    const now = this.nowFn();
    const preExisting = await this.model.findOne({ stripeSubscriptionId: subscriptionId }).lean().exec() as MusicMembershipRecord | null;
    const preExistingVersion = versionOf(preExisting);
    const preExistingCustomerEventCreated = preExisting?.lastCustomerEventCreated ?? 0;

    const sub = await client.retrieveSubscription(subscriptionId);
    const reconciled = await this.reconcileSubscriptionRecord(sub, {
      eventId: opts.eventId,
      refundedCharge: opts.refundedCharge,
      matchedInvoiceIds: opts.matchedInvoiceIds,
      failedInvoice: opts.failedInvoice,
      preExistingVersion,
      preExistingCustomerEventCreated,
      now,
    });
    const doc = reconciled?.subscription ? reconciled.doc : null;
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
        await this.reconcileSubscriptionRecord(sub, { fallbackEmail: email, liveCustomer: customer, now });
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
