import type { Request, Response } from 'express';
import { readStaticOrigins } from '#src/lib/cors.js';
import { reportFailure } from '#src/lib/private-errors.js';
import {
  MembershipService,
  readSupporterConfig,
  type SupporterConfig,
} from './membership-service.js';
import {
  StripeApiError,
  StripeWebhookSignatureError,
  verifyStripeWebhookSignature,
  type StripeEvent,
} from './stripe-client.js';

const SUBSCRIPTION_ID_RE = /^sub_[A-Za-z0-9_]{4,120}$/;

function isValidStripeEvent(value: unknown): value is StripeEvent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) return false;
  if (typeof candidate.type !== 'string' || !candidate.type.trim()) return false;
  if (typeof candidate.created !== 'number' || !Number.isFinite(candidate.created)) return false;
  const data = candidate.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
  const obj = (data as Record<string, unknown>).object;
  return typeof obj === 'object' && obj !== null && !Array.isArray(obj);
}

export interface SupporterControllerDeps {
  service?: MembershipService;
  getConfig?: () => SupporterConfig;
  getAllowedOrigins?: () => string[];
  now?: () => Date;
}

export class SupporterController {
  private readonly service: MembershipService;

  private readonly getConfig: () => SupporterConfig;

  private readonly getAllowedOrigins: () => string[];

  private readonly nowFn: () => Date;

  constructor(deps: SupporterControllerDeps = {}) {
    this.service = deps.service ?? new MembershipService();
    this.getConfig = deps.getConfig ?? (() => readSupporterConfig());
    this.getAllowedOrigins = deps.getAllowedOrigins ?? (() => readStaticOrigins());
    this.nowFn = deps.now ?? (() => new Date());
  }

  async createCheckout(req: Request, res: Response): Promise<void> {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const result = await this.service.startMembershipCheckout(
        {
          email: body.email,
          successUrl: body.successUrl,
          cancelUrl: body.cancelUrl,
          idempotencyKey: body.idempotencyKey,
        },
        this.getAllowedOrigins(),
      );
      if (result.outcome === 'invalid') {
        res.status(400).json({ message: result.message });
        return;
      }
      if (result.outcome === 'unconfigured') {
        res.status(503).json({ message: result.message });
        return;
      }
      if (result.outcome === 'already_active') {
        res.status(409).json({
          code: 'already_active',
          message: result.message,
          manageUrl: result.manageUrl,
        });
        return;
      }
      res.status(201).json({
        sessionId: result.sessionId,
        url: result.url,
        reusedCustomer: result.reusedCustomer,
      });
    } catch (err) {
      const category = err instanceof StripeApiError ? 'delivery' : 'storage';
      reportFailure('supporter-checkout', category);
      res.status(502).json({ message: 'Unable to start membership checkout right now.' });
    }
  }

  async getPortal(_req: Request, res: Response): Promise<void> {
    const result = await this.service.resolvePortalUrl();
    if (!result.ok) {
      res.status(503).json({ message: result.message });
      return;
    }
    res.status(200).json({ url: result.url });
  }

  async handleWebhook(req: Request, res: Response): Promise<void> {
    const rawBody = req.body;
    if (!Buffer.isBuffer(rawBody)) {
      reportFailure('supporter-webhook', 'invalid');
      res.status(400).json({ message: 'Webhook payload must be raw JSON bytes' });
      return;
    }

    const { stripeWebhookSecret } = this.getConfig();
    if (!stripeWebhookSecret) {
      reportFailure('supporter-webhook', 'internal');
      res.status(503).json({ message: 'Webhook endpoint is not configured' });
      return;
    }

    const signatureHeader = req.get('stripe-signature') ?? undefined;
    try {
      verifyStripeWebhookSignature(rawBody, signatureHeader, stripeWebhookSecret, { now: this.nowFn() });
    } catch (err) {
      if (err instanceof StripeWebhookSignatureError) {
        reportFailure('supporter-webhook', 'invalid');
        res.status(400).json({ message: 'Invalid webhook signature' });
        return;
      }
      reportFailure('supporter-webhook', 'internal');
      res.status(500).json({ message: 'Webhook verification failed' });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      reportFailure('supporter-webhook', 'invalid');
      res.status(400).json({ message: 'Invalid webhook JSON payload' });
      return;
    }

    if (!isValidStripeEvent(parsed)) {
      reportFailure('supporter-webhook', 'invalid');
      res.status(400).json({ message: 'Invalid Stripe event payload' });
      return;
    }

    try {
      const result = await this.service.processStripeWebhookEvent(parsed);
      res.status(200).json({ received: true, handled: result.handled, outcome: result.outcome });
    } catch (err) {
      const category = err instanceof StripeApiError ? 'delivery' : 'storage';
      reportFailure('supporter-webhook', category);
      res.status(500).json({ message: 'Unable to reconcile membership event' });
    }
  }

  async listMemberships(req: Request, res: Response): Promise<void> {
    try {
      const memberships = await this.service.listMemberships({
        email: req.query.email,
        status: req.query.status,
      });
      res.status(200).json({ memberships });
    } catch {
      reportFailure('supporter-admin', 'storage');
      res.status(500).json({ message: 'Unable to load memberships' });
    }
  }

  async reconcileSubscription(req: Request, res: Response): Promise<void> {
    const subscriptionId = typeof req.params.subscriptionId === 'string' ? req.params.subscriptionId.trim() : '';
    if (!SUBSCRIPTION_ID_RE.test(subscriptionId)) {
      res.status(400).json({ message: 'Invalid subscriptionId' });
      return;
    }
    try {
      const result = await this.service.reconcileSubscription(subscriptionId);
      if (!result.matched || !result.membership) {
        res.status(404).json({ message: 'Subscription does not match the monthly membership price' });
        return;
      }
      res.status(200).json({ membership: result.membership });
    } catch (err) {
      const category = err instanceof StripeApiError ? 'delivery' : 'storage';
      reportFailure('supporter-admin', category);
      const status = err instanceof StripeApiError && err.status === 404 ? 404 : 502;
      res.status(status).json({ message: status === 404 ? 'Subscription not found' : 'Unable to reconcile subscription' });
    }
  }

  async reconcileEmail(req: Request, res: Response): Promise<void> {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rawEmail = typeof body.email === 'string' ? body.email : '';
    try {
      const result = await this.service.reconcileEmail(rawEmail);
      if (!result) {
        res.status(400).json({ message: 'A valid email is required' });
        return;
      }
      res.status(200).json(result);
    } catch (err) {
      const category = err instanceof StripeApiError ? 'delivery' : 'storage';
      reportFailure('supporter-admin', category);
      res.status(502).json({ message: 'Unable to reconcile memberships for email' });
    }
  }
}

export default new SupporterController();
