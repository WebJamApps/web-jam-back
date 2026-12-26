import { Request, Response } from 'express';
import mongoose from 'mongoose';
import crypto from 'node:crypto';
import { reportFailure } from '#src/lib/private-errors.js';
import Controller from '#src/lib/controller.js';
import { Icontroller } from '#src/lib/routeUtils.js';
import { isValidEmail } from '#src/lib/email.js';
import { htmlToText, sendMail } from '#src/lib/mailer.js';
import { escapeHtml } from '../inquiry/format-inquiry.js';
import { isOneClick, privateLink } from './subscriber-links.js';
import subscriberModel, { isDuplicateKey, REQUEST_LIFE_DAYS, type ConfirmResult } from './subscriber-facade.js';
import {
  activeTopics, includesNews, FREQUENCIES, TOPICS, TOPIC_NAMES,
  type Frequency, type PendingRequest, type SubscriberDoc, type Topic,
} from './subscriber-topics.js';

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

// Minimal branded HTML page returned when a fan clicks an email link, so it
// works without the SPA.
function page(title: string, body = '', form = ''): string {
  const paragraph = body ? `<p>${body}</p>` : '';
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + `<title>${title}</title><style>
      body{font:1rem/1.5 system-ui,sans-serif;color:#233045;background:#f6f5f1;margin:0;padding:clamp(1rem,6vw,4rem) 1rem}
      main{max-width:28rem;margin:auto;background:white;border:1px solid #deded8;border-radius:1rem;padding:clamp(1rem,5vw,2rem)}
      strong{font-size:.9rem;color:#17615c}h1{font-size:1.55rem;margin:.4rem 0 1.2rem}
      fieldset{padding:0;min-width:0;border:0;margin:0}legend{padding:0;font-weight:600}
      fieldset p{margin:0;border-bottom:1px solid #e9e9e4}label{display:block;padding:.7rem 0;cursor:pointer}
      input{width:1.15rem;height:1.15rem;margin:0 .4rem 0 0;vertical-align:middle;accent-color:#17615c}
      button,select{font:inherit;width:100%;padding:.65rem;border-radius:.4rem}
      select{display:block;margin-top:.4rem;background:white;color:inherit;border:1px solid #818893}
      button{background:#17615c;color:white;border:0;cursor:pointer;font-weight:600}button:hover{background:#104843}
    </style></head><body><main><strong>Josh &amp; Maria Music</strong>
    <h1>${title}</h1>${paragraph}${form}</main></body></html>`;
}

const REFUSED_LINKS: Record<Exclude<ConfirmResult['outcome'], 'confirmed'>, [number, string, string?]> = {
  invalid: [404, 'This confirmation link is no longer valid'],
  expired: [410, 'This confirmation link has expired', 'Please sign up again and we will email you a new one.'],
  'address-taken': [409, 'This address is already on our list'],
};

function readToken(req: Request): string {
  const { token } = req.query;
  if (typeof token !== 'string' || !token || token.trim() !== token) return '';
  // Check even beyond Express's query key limit.
  const params = new URLSearchParams(req.originalUrl?.split('?').slice(1).join('?'));
  if (params.getAll('token').length > 1 || params.keys().some((key) => key.startsWith('token['))) return '';
  return token;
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
  const greetingName = name ? ` ${escapeHtml(name)}` : '';
  const topicItems = topicLabels(topics).map((label) => `<li>${label}</li>`).join('');
  return `<p>Hi${greetingName},</p>`
    + (request.email ? '<p>Please confirm that Josh &amp; Maria Music should use this email address for you from now on.</p>' : '')
    + (topics.length ? '<p>Please confirm you would like email from Josh &amp; Maria Music about:</p>'
      + `<ul>${topicItems}</ul>` : '')
    // eslint-disable-next-line security/detect-object-injection
    + (includesNews(topics) && choice ? `<p>How often, for releases and stories: ${FREQUENCIES[choice]}.</p>` : '')
    + `<p><a href="${link}">${topics.length ? 'Confirm my subscription' : 'Confirm my address'}</a></p>`
    + `<p>This link works once, within ${REQUEST_LIFE_DAYS} days. If you did not request this, just ignore this email.</p>`;
}

// Omitting the action posts back to the same URL without echoing the secret.
function preferenceForm(doc: SubscriberDoc): string {
  const active = activeTopics(doc);
  const topics = Object.entries(TOPICS).map(([topic, label]) => (
    `<p><label><input type="checkbox" name="topics" value="${topic}"${active.includes(topic as Topic) ? ' checked' : ''}> ${label}</label></p>`
  ));
  const options = Object.entries(FREQUENCIES).map(([value, label]) => (
    `<option value="${value}"${value === doc.frequency?.choice ? ' selected' : ''}>${label}</option>`
  ));
  return '<form method="post"><fieldset><legend>Send me email about</legend>'
    + topics.join('') + '</fieldset><p><label>Releases and stories '
    + `<select name="frequency">${options.join('')}</select></label></p>`
    + '<p>Clear all topics to unsubscribe. New topics require email confirmation.</p>'
    + '<button name="save" value="yes">Save preferences</button></form>';
}

function readPreferences(body: SubscriberBody & { save?: unknown }): { topics: Topic[]; frequency: Frequency } | null {
  const { frequency, topics } = body;
  if (Object.keys(body).some((key) => !['topics', 'frequency', 'save'].includes(key))) return null;
  if (body.save !== undefined && body.save !== 'yes') return null;
  if (typeof frequency !== 'string' || !Object.hasOwn(FREQUENCIES, frequency)) return null;
  if (topics === undefined && body.save !== 'yes') return null;
  const chosen: unknown[] = topics === undefined ? [] : [topics].flat();
  const allowed = TOPIC_NAMES.filter((topic) => chosen.includes(topic));
  if (allowed.length !== chosen.length) return null;
  return { topics: allowed, frequency: frequency as Frequency };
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

  protected readFailure(res: Response) { // eslint-disable-line class-methods-use-this
    reportFailure('subscriber-admin', 'storage');
    return res.status(500).json({ message: 'Subscriber request failed' });
  }

  // Emails the link for the request just stored on `doc`. A failure is recorded so the same
  // sign-up can be sent again straight away.
  async sendConfirmation(doc: SubscriberDoc): Promise<void> {
    const token = doc.confirmToken ?? '';
    const link = privateLink('confirm', token);
    const html = confirmationHtml(doc, link);
    try {
      await sendMail({
        to: doc.pendingRequest?.email ?? doc.email,
        subject: 'Confirm your Josh & Maria Music subscription',
        html,
        text: `${htmlToText(html)}\n${link}`,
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
      if (doc) await this.sendConfirmation(doc);
    } catch {
      reportFailure('sign-up', 'internal');
      return res.status(500).json({ message: SIGNUP_FAILED });
    }
    return res.status(200).json({ message: SIGNUP_RECEIVED });
  }

  // PUBLIC — double opt-in confirmation link target.
  async confirm(req: Request, res: Response): Promise<unknown> {
    const token = readToken(req);
    if (!token) return res.status(400).send(page('Invalid confirmation link'));
    let result;
    try { result = await this.model.confirm(token); } catch {
      reportFailure('confirmation', 'internal');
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

  async preferences(req: Request, res: Response): Promise<unknown> {
    const token = readToken(req);
    if (!token) return res.status(400).send(page('Invalid preference link'));
    const doc = await this.model.preferences(token);
    if (!doc) return res.status(404).send(page('This preference link is no longer valid'));
    return res.send(page('Manage preferences', '', preferenceForm(doc)));
  }

  async savePreferences(req: Request, res: Response): Promise<unknown> {
    const token = readToken(req);
    const choice = readPreferences(req.body ?? {});
    if (!token || !choice) return res.status(400).send(page('Invalid preference request'));
    if (!choice.topics.length) return this.stop({ preferenceToken: token }, 'preferences', res);
    try {
      const doc = await this.model.preferences(token);
      if (!doc) return res.status(404).send(page('This preference link is no longer valid'));
      const after = await this.model.savePreferences(doc, choice.topics, choice.frequency);
      if (!after) return res.status(409).send(page('Preferences changed. Please reload the link.'));
      if (after.confirmToken) await this.sendConfirmation(after);
      return res.send(page('Preferences saved', after.confirmToken ? 'Check your email to confirm the new topics.' : ''));
    } catch {
      reportFailure('preferences', 'internal');
      return res.status(500).json({ message: LINK_FAILED });
    }
  }

  async mailbox(req: Request, res: Response): Promise<unknown> {
    const token = readToken(req);
    if (!token || !await isOneClick(req.get('content-type') ?? '', req.body)) return res.sendStatus(400);
    return this.stop({ mailboxToken: token }, 'mailbox', res);
  }

  async unsubscribe(req: Request, res: Response): Promise<unknown> {
    const token = readToken(req);
    if (!token) return res.status(400).send(page('Invalid unsubscribe link'));
    return this.stop({ unsubscribeToken: token }, 'unsubscribe-link', res);
  }

  private async stop(filter: Record<string, string>, source: string, res: Response): Promise<unknown> {
    let doc: SubscriberDoc | null;
    try {
      doc = await this.model.optOut(filter, source);
    } catch {
      reportFailure('unsubscribe', 'internal');
      return res.status(500).json({ message: LINK_FAILED });
    }
    if (!doc) return res.status(404).send(page('This unsubscribe link is no longer valid'));
    return res.status(200).send(page("You've been unsubscribed", 'You will not receive any more emails from us.'));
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
      return this.readFailure(res);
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
        return await this.missingUpdate(res, id, moving);
      }
      if (moving) await this.sendConfirmation(doc);
      return res.status(200).json(doc);
    } catch { return this.readFailure(res); }
  }

  private async missingUpdate(res: Response, id: string, moving: boolean): Promise<Response> {
    const current = moving && await this.model.findById(id);
    if (!current) return res.status(400).json({ message: 'Id Not Found' });
    const message = current.status === 'unsubscribed' ? ADDRESS_KEPT : 'Subscription changed. Please reload.';
    return res.status(409).json({ message });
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
    } catch { return this.readFailure(res); }
  }
}

export default new SubscriberController(subscriberModel) as unknown as Icontroller;
