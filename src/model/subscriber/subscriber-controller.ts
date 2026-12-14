import { Request, Response } from 'express';
import mongoose from 'mongoose';
import crypto from 'node:crypto';
import Debug from 'debug';
import Controller from '#src/lib/controller.js';
import { Icontroller } from '#src/lib/routeUtils.js';
import { isValidEmail } from '#src/lib/email.js';
import { sendMail } from '#src/lib/mailer.js';
import { escapeHtml } from '../inquiry/format-inquiry.js';
import subscriberModel, { isDuplicateKey, REQUEST_LIFE_DAYS, type ConfirmResult } from './subscriber-facade.js';
import {
  activeTopics, includesNews, FREQUENCIES, TOPICS, TOPIC_NAMES,
  type Frequency, type PendingRequest, type SubscriberDoc, type Topic,
} from './subscriber-topics.js';

const debug = Debug('web-jam-back:subscriber');
const STATUS_OPTIONS = ['pending', 'active', 'unsubscribed'];
const SOURCE_RE = /^[a-z0-9-]{1,40}$/;

// Public answers never say whether an address was already on the list, and never carry a
// storage or mail error, because those can contain the address.
const SIGNUP_RECEIVED = 'Almost there — check your email to confirm your subscription';
const SIGNUP_FAILED = 'We could not complete your sign-up. Please try again.';
const LINK_FAILED = 'Something went wrong. Please try the link again.';
const ADDRESS_KEPT = 'The address of an unsubscribed record cannot change, because it keeps the opt-out.';
const RECORD_KEPT = 'An unsubscribed record cannot be deleted, because it keeps the opt-out.';

interface SubscriberBody {
  name?: string;
  email?: string;
  phone?: number;
  status?: string;
  channels?: { email?: boolean; sms?: boolean };
  consent?: unknown;
  topics?: unknown;
  frequency?: unknown;
  source?: unknown;
}

type Signup = { error: string } | { email: string; choice: PendingRequest };

// Backend's own public base URL, for the confirm/unsubscribe links emailed to
// fans. Derived from the request so no extra Heroku env is needed; forces https
// in production (behind the Heroku proxy req.protocol can read as http).
function selfBaseUrl(req: Request): string {
  const proto = process.env.NODE_ENV === 'production' ? /* istanbul ignore next */ 'https' : req.protocol;
  return `${proto}://${req.get('host') ?? ''}`;
}

// Minimal branded HTML page returned when a fan clicks an email link, so it
// works without the SPA.
function page(title: string, body = ''): string {
  const bodyStyle = 'font-family:system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;text-align:center;color:#222';
  const para = body ? `<p style="color:#555">${body}</p>` : '';
  const link = '<a href="https://www.joshandmariamusic.com" style="color:#1565c0">joshandmariamusic.com</a>';
  return '<!doctype html><html><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + `<title>${title}</title></head><body style="${bodyStyle}">`
    + `<h1 style="font-size:1.5rem">${title}</h1>${para}`
    + `<p style="margin-top:2rem">${link}</p>`
    + '</body></html>';
}

const REFUSED_LINKS: Record<Exclude<ConfirmResult['outcome'], 'confirmed'>, [number, string, string?]> = {
  invalid: [404, 'This confirmation link is no longer valid'],
  expired: [410, 'This confirmation link has expired', 'Please sign up again and we will email you a new one.'],
  'address-taken': [409, 'This address is already on our list'],
};

// Only the kind of error is logged, because the message can contain the address.
function logFailure(step: string, e: unknown): void {
  const { name, code } = e as { name?: string; code?: string | number };
  debug('%s failed: %s %s', step, name, code ?? '');
}

function readToken(req: Request): string {
  return typeof req.query.token === 'string' ? req.query.token : '';
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

// eslint-disable-next-line security/detect-object-injection
const topicLabels = (topics: Topic[]): string[] => topics.map((topic) => TOPICS[topic]);

// Two public forms share this route. Without `topics` it is the gig-only form, which needs
// a name. With `topics` the fan has ticked each one, and a name is optional.
function readSignup(body: SubscriberBody): Signup {
  const name = trimmed(body.name) || undefined;
  const email = trimmed(body.email).toLowerCase();
  const gigForm = body.topics === undefined;
  if (gigForm && !name) return { error: 'Name is required' };
  if (!isValidEmail(email)) return { error: 'A valid email is required' };
  const source = body.source ?? (gigForm ? 'gig-form' : 'topic-form');
  if (typeof source !== 'string' || !SOURCE_RE.test(source)) return { error: 'source not valid' };
  if (gigForm) {
    return { email, choice: { topics: ['gigs'], source, name, emailChannel: body.channels?.email !== false } };
  }
  const chosen = Array.isArray(body.topics) ? body.topics as unknown[] : [];
  if (!chosen.length) return { error: 'Choose at least one topic' };
  if (chosen.some((topic) => !TOPIC_NAMES.includes(topic as Topic))) return { error: 'topics not valid' };
  const topics = TOPIC_NAMES.filter((topic) => chosen.includes(topic));
  if (!includesNews(topics)) return { email, choice: { topics, source, name } };
  const frequency = (body.frequency ?? 'monthly') as Frequency;
  if (!Object.keys(FREQUENCIES).includes(frequency)) return { error: 'frequency not valid' };
  return {
    email, choice: {
      topics, frequency, source, name,
    },
  };
}

// Names exactly what the link will do. A fan who already gets releases or stories keeps
// that frequency, so the email shows the one that will apply.
function confirmationHtml(doc: SubscriberDoc, link: string): string {
  const request = doc.pendingRequest ?? {};
  const topics = request.topics ?? [];
  const name = request.name ?? doc.name;
  const choice = includesNews(activeTopics(doc)) ? doc.frequency?.choice : request.frequency;
  return `<p>Hi${name ? ` ${escapeHtml(name)}` : ''},</p>`
    + (request.email ? '<p>Please confirm that Josh &amp; Maria Music should use this email address for you from now on.</p>' : '')
    + (topics.length ? '<p>Please confirm you would like email from Josh &amp; Maria Music about:</p>'
      + `<ul>${topicLabels(topics).map((label) => `<li>${label}</li>`).join('')}</ul>` : '')
    // eslint-disable-next-line security/detect-object-injection
    + (includesNews(topics) && choice ? `<p>How often, for releases and stories: ${FREQUENCIES[choice]}.</p>` : '')
    + `<p><a href="${link}">${topics.length ? 'Confirm my subscription' : 'Confirm my address'}</a></p>`
    + `<p>This link works once, within ${REQUEST_LIFE_DAYS} days. If you did not request this, just ignore this email.</p>`;
}

// The fields an administrator may write directly. Email can only be switched off here.
function editableFields(body: SubscriberBody): Record<string, unknown> {
  const { name, phone, consent } = body;
  const fields = {
    name,
    phone,
    consent,
    'channels.sms': body.channels?.sms,
    'channels.email': body.channels?.email === false ? false : undefined,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

class SubscriberController extends Controller {
  declare model: typeof subscriberModel;

  resErr(res: Response, e: Error) { // eslint-disable-line class-methods-use-this
    return res.status(500).json({ message: e.message });
  }

  // Emails the link for the request just stored on `doc`. A failure is recorded so the same
  // sign-up can be sent again straight away.
  async sendConfirmation(req: Request, doc: SubscriberDoc): Promise<void> {
    const token = doc.confirmToken ?? '';
    try {
      await sendMail({
        to: doc.pendingRequest?.email ?? doc.email,
        subject: 'Confirm your Josh & Maria Music subscription',
        html: confirmationHtml(doc, `${selfBaseUrl(req)}/subscriber/confirm?token=${token}`),
      });
    } catch (e) {
      await this.model.markMailFailed(token);
      throw e;
    }
  }

  // PUBLIC — fan opt-in from a website form. Stores the choice and emails a
  // confirmation link (double opt-in). Nothing changes for an address already on
  // the list until its owner opens the link.
  async optIn(req: Request, res: Response): Promise<unknown> {
    const signup = readSignup((req.body || {}) as SubscriberBody);
    if ('error' in signup) return res.status(400).json({ message: signup.error });
    try {
      const doc = await this.model.requestTopics(signup.email, signup.choice);
      if (doc) await this.sendConfirmation(req, doc);
    } catch (e) {
      logFailure('sign-up', e);
      return res.status(500).json({ message: SIGNUP_FAILED });
    }
    return res.status(200).json({ message: SIGNUP_RECEIVED });
  }

  // PUBLIC — double opt-in confirmation link target.
  async confirm(req: Request, res: Response): Promise<unknown> {
    const token = readToken(req);
    if (!token) return res.status(400).send(page('Invalid confirmation link'));
    let result;
    try { result = await this.model.confirm(token); } catch (e) {
      logFailure('confirmation', e);
      return res.status(500).json({ message: LINK_FAILED });
    }
    if (result.outcome !== 'confirmed') {
      const [status, title, body] = REFUSED_LINKS[result.outcome];
      return res.status(status).send(page(title, body));
    }
    if (!result.topicsConfirmed) return res.status(200).send(page('Your email address is updated'));
    const labels = topicLabels(activeTopics(result.doc)).join(', ');
    return res.status(200).send(page("You're subscribed!", `Thanks for joining. We will email you about: ${labels}.`));
  }

  // PUBLIC — unsubscribe link target embedded in every send. Stops every topic.
  async unsubscribe(req: Request, res: Response): Promise<unknown> {
    const token = readToken(req);
    if (!token) return res.status(400).send(page('Invalid unsubscribe link'));
    let doc: SubscriberDoc | null;
    try {
      doc = await this.model.optOut({ unsubscribeToken: token }, 'unsubscribe-link');
    } catch (e) {
      logFailure('unsubscribe', e);
      return res.status(500).json({ message: LINK_FAILED });
    }
    if (!doc) return res.status(404).send(page('This unsubscribe link is no longer valid'));
    return res.status(200).send(page("You've been unsubscribed", 'You will not receive any more emails from us. Sorry to see you go!'));
  }

  // ADMIN — manually add a subscriber to gig mail (defaults to active/trusted; mints an
  // unsubscribe token so admin-added people can still opt out). An address already on the
  // list is left exactly as it is, so an import never undoes an opt-out. Other topics need
  // the subscriber's own confirmation.
  async create(req: Request, res: Response): Promise<unknown> {
    const body = (req.body || {}) as SubscriberBody;
    const name = trimmed(body.name);
    const email = trimmed(body.email).toLowerCase();
    if (!name) return res.status(400).json({ message: 'Name is required' });
    if (!isValidEmail(email)) return res.status(400).json({ message: 'A valid email is required' });
    if (body.status && STATUS_OPTIONS.indexOf(body.status) === -1) return res.status(400).json({ message: 'status not valid' });
    const status = body.status || 'active';
    let doc;
    try {
      doc = await this.model.create({
        name,
        email,
        phone: body.phone,
        channels: { email: body.channels?.email !== false, sms: !!body.channels?.sms },
        status,
        ...(status === 'active' ? {
          topics: { gigs: { on: true } },
          history: [{
            at: new Date(), action: 'added', topics: ['gigs'], source: 'admin',
          }],
        } : {}),
        unsubscribeToken: crypto.randomUUID(),
      });
    } catch (e) {
      if (isDuplicateKey(e)) return res.status(409).json({ message: 'This address is already on the list. Nothing was changed.' });
      return this.resErr(res, e as Error);
    }
    return res.status(201).json(doc);
  }

  // ADMIN — edit name, phone, text-message settings, or stop mail. An administrator can
  // turn mail off but never on, and a new address is only asked to confirm. Any other
  // field sent (topics, frequency, history, tokens) is ignored.
  async findByIdAndUpdate(req: Request<{ id: string }>, res: Response): Promise<unknown> {
    const { id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: 'Update id is invalid' });
    const body = (req.body || {}) as SubscriberBody;
    if (body.status && STATUS_OPTIONS.indexOf(body.status) === -1) return res.status(400).json({ message: 'status not valid' });
    if (body.name === '') return res.status(400).json({ message: 'Name is required' });
    const email = trimmed(body.email).toLowerCase();
    if (body.email !== undefined && !isValidEmail(email)) return res.status(400).json({ message: 'A valid email is required' });
    try {
      const found = await this.model.findById(id) as unknown as SubscriberDoc | null;
      if (!found) return res.status(400).json({ message: 'Id Not Found' });
      const refusal = await this.refuseUpdate(found, body, email);
      if (refusal) return res.status(409).json({ message: refusal });

      const edits = editableFields(body);
      const moving = !!email && email !== found.email;
      let doc = moving
        ? await this.model.requestAddress(found, email, edits)
        : await this.model.findByIdAndUpdate(id, { $set: edits }) as unknown as SubscriberDoc | null;
      if (doc && body.status === 'unsubscribed') doc = await this.model.optOut({ _id: id }, 'admin');
      if (!doc) {
        // Opted out or deleted since it was read above.
        const optedOut = moving && await this.model.findById(id);
        return optedOut ? res.status(409).json({ message: ADDRESS_KEPT }) : res.status(400).json({ message: 'Id Not Found' });
      }
      if (moving) await this.sendConfirmation(req, doc);
      return res.status(200).json(doc);
    } catch (e) { return this.resErr(res, e as Error); }
  }

  // The edits an administrator may not make, or null when the edit is allowed.
  async refuseUpdate(doc: SubscriberDoc, body: SubscriberBody, email: string): Promise<string | null> {
    const startsMail = (body.status && body.status !== 'unsubscribed' && body.status !== doc.status)
      || (body.channels?.email === true && doc.channels?.email === false);
    if (startsMail) return 'Only the subscriber can start email, by signing up and confirming.';
    if (!email || email === doc.email) return null;
    if (doc.status === 'unsubscribed' || body.status === 'unsubscribed') return ADDRESS_KEPT;
    return await this.model.findOne({ email }) ? 'That address is already on the list.' : null;
  }

  // ADMIN — remove a record. An unsubscribed one stays, so a later import cannot add the
  // address back.
  async findByIdAndDelete(req: Request<{ id: string }>, res: Response): Promise<unknown> {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: 'id is invalid' });
    try {
      if (await this.model.findByIdAndDelete(id)) return res.status(200).json({ message: 'Subscriber was deleted successfully' });
      // Nothing was deleted: the record is either opted out or not there.
      const kept = await this.model.findById(id);
      return kept ? res.status(409).json({ message: RECORD_KEPT }) : res.status(400).json({ message: 'Delete id is invalid' });
    } catch (e) { return this.resErr(res, e as Error); }
  }
}

export default new SubscriberController(subscriberModel) as unknown as Icontroller;
