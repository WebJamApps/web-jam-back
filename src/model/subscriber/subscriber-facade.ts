import crypto from 'node:crypto';
import Model from '../../lib/facade.js';
import subscriberSchema from './subscriber-schema.js';
import {
  activeTopics, includesNews, isGigOnlyFromBeforeTopics, TOPIC_NAMES, type Frequency,
  type PendingRequest, type SubscriberDoc, type Topic,
} from './subscriber-topics.js';

type AnyDoc = Record<string, unknown>;

export const REQUEST_LIFE_DAYS = 7;
const REQUEST_LIFE_MS = REQUEST_LIFE_DAYS * 24 * 60 * 60 * 1000;
// A double click or a browser retry inside this window is the same sign-up, not a new one.
const SAME_REQUEST_MS = 60 * 1000;

export type ConfirmResult =
  | { outcome: 'confirmed'; doc: SubscriberDoc; topicsConfirmed: boolean }
  | { outcome: 'invalid' | 'expired' | 'address-taken' };

export function isDuplicateKey(e: unknown): boolean {
  return (e as { code?: number } | null)?.code === 11000;
}

// What a link turns on. Links emailed before topics existed have no stored request: they
// asked for gig updates, and still count only while that sign-up is waiting.
function requestBehind(doc: SubscriberDoc): PendingRequest | null {
  if (doc.pendingRequest) return doc.pendingRequest;
  return doc.status === 'pending' && doc.confirmToken ? { topics: ['gigs'] } : null;
}

function hasExpired(request: PendingRequest, now: Date): boolean {
  return !!request.expiresAt && request.expiresAt <= now;
}

// The stored changes that confirming a request makes: its topics, its frequency, its address.
function changesFrom(doc: SubscriberDoc, request: PendingRequest, now: Date): { set: AnyDoc; history: AnyDoc[] } {
  const requested: Topic[] = request.topics ?? [];
  // eslint-disable-next-line security/detect-object-injection
  const added = requested.filter((topic) => !(doc.topics?.[topic]?.on && doc.topics[topic].confirmedAt));
  const set: AnyDoc = { confirmToken: '' };
  const history: AnyDoc[] = [];
  const { source, requestedAt } = request;

  if (requested.length) {
    set.status = 'active';
    if (request.emailChannel !== false) set['channels.email'] = true;
    if (request.name) set.name = request.name;
    if (isGigOnlyFromBeforeTopics(doc)) set['topics.gigs'] = { on: true };
    added.forEach((topic) => { set[`topics.${topic}`] = { on: true, confirmedAt: now }; });
  }
  // Signing up again never resets a frequency already in use.
  const frequency = includesNews(added) && !includesNews(activeTopics(doc)) ? request.frequency : undefined;
  if (frequency) set.frequency = { choice: frequency, effectiveAt: now };
  if (added.length) {
    history.push({
      at: now, action: 'confirmed', topics: added, frequency, source, requestedAt,
    });
  }
  if (request.email) {
    set.email = request.email;
    set.preferenceToken = crypto.randomUUID();
    history.push({ at: now, action: 'address-changed', requestedAt });
  }
  return { set, history };
}

class SubscriberModel extends Model {
  // Backfill older records without rotating a link that was already emailed.
  // Match the old values so concurrent sends cannot invalidate one another.
  async withLinks(doc: SubscriberDoc): Promise<SubscriberDoc> {
    if (doc.unsubscribeToken && doc.preferenceToken && doc.mailboxToken) return doc;
    const recipient = { _id: doc._id, email: doc.email, status: 'active' };
    const saved = await this.findOneAndUpdate({
      ...recipient,
      unsubscribeToken: doc.unsubscribeToken ?? null,
      preferenceToken: doc.preferenceToken ?? null,
      mailboxToken: doc.mailboxToken ?? null,
    }, {
      $set: {
        unsubscribeToken: doc.unsubscribeToken || crypto.randomUUID(),
        preferenceToken: doc.preferenceToken || crypto.randomUUID(),
        mailboxToken: doc.mailboxToken || crypto.randomUUID(),
      },
    }) ?? await this.findOne(recipient);
    if (!saved) throw new Error('Subscriber changed');
    return saved as unknown as SubscriberDoc;
  }

  // Stores a sign-up as the one request awaiting confirmation, creating the record if the
  // address is new. Nothing already confirmed changes, and an opted-out record stays opted
  // out. Returns null when the same request was stored moments ago, so no second email goes out.
  async requestTopics(email: string, choice: PendingRequest, now = new Date()): Promise<SubscriberDoc | null> {
    const filter = {
      email,
      $nor: [{
        'pendingRequest.requestedAt': { $gt: new Date(now.getTime() - SAME_REQUEST_MS) },
        'pendingRequest.topics': choice.topics,
        'pendingRequest.frequency': choice.frequency ?? null,
        'pendingRequest.email': null,
        'pendingRequest.mailFailed': { $ne: true },
      }],
    };
    const update = {
      $set: {
        confirmToken: crypto.randomUUID(),
        pendingRequest: { ...choice, requestedAt: now, expiresAt: new Date(now.getTime() + REQUEST_LIFE_MS) },
      },
      $setOnInsert: {
        name: choice.name,
        status: 'pending',
        channels: { email: choice.emailChannel !== false, sms: false },
        unsubscribeToken: crypto.randomUUID(),
      },
    };
    // The unique address index refuses a second insert. That means either another request
    // created the record first, which the second try then updates, or the same request is
    // already stored, which the second try hits again.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop
        return await this.Schema.findOneAndUpdate(filter, update, { upsert: true, returnDocument: 'after' })
          .lean().exec() as unknown as SubscriberDoc;
      } catch (e) { if (!isDuplicateKey(e)) throw e; }
    }
    return null;
  }

  // Asks a new address to confirm before anything uses it. Topics still waiting move to the
  // new link, because this replaces the old one. Returns null for an opted-out record:
  // moving it would drop the opt-out for the old address. `edits` are saved in the same
  // write, so a refusal saves none of them.
  async requestAddress(
    doc: SubscriberDoc, email: string, edits: AnyDoc = {}, now = new Date(),
  ): Promise<SubscriberDoc | null> {
    const waiting = requestBehind(doc);
    const carried = waiting && !hasExpired(waiting, now) ? waiting : { source: 'admin' };
    return await this.findOneAndUpdate({
      _id: doc._id, status: { $ne: 'unsubscribed' }, confirmToken: doc.confirmToken ?? null,
    }, {
      $set: {
        ...edits,
        confirmToken: crypto.randomUUID(),
        pendingRequest: {
          ...carried, email, requestedAt: now, expiresAt: new Date(now.getTime() + REQUEST_LIFE_MS), mailFailed: false,
        },
      },
    }) as unknown as SubscriberDoc | null;
  }

  // Lets the same sign-up be sent again at once when its confirmation email did not go out.
  async markMailFailed(confirmToken: string): Promise<void> {
    await this.findOneAndUpdate({ confirmToken }, { $set: { 'pendingRequest.mailFailed': true } });
  }

  // Turns on exactly what the link asked for. The update only matches while the record still
  // holds this token, so a used, replaced or opted-out link changes nothing.
  async confirm(confirmToken: string, now = new Date()): Promise<ConfirmResult> {
    const doc = await this.findOne({ confirmToken }) as unknown as SubscriberDoc | null;
    const request = doc && requestBehind(doc);
    if (!doc || !request) return { outcome: 'invalid' };
    if (hasExpired(request, now)) return { outcome: 'expired' };

    const { set, history } = changesFrom(doc, request, now);
    let after: SubscriberDoc | null;
    try {
      after = await this.findOneAndUpdate({ _id: doc._id, confirmToken }, {
        $set: set, $unset: { pendingRequest: 1 }, $push: { history: { $each: history } },
      }) as unknown as SubscriberDoc | null;
    } catch (e) {
      if (isDuplicateKey(e)) return { outcome: 'address-taken' };
      throw e;
    }
    return after ? { outcome: 'confirmed', doc: after, topicsConfirmed: !!request.topics?.length } : { outcome: 'invalid' };
  }

  async preferences(preferenceToken: string): Promise<SubscriberDoc | null> {
    return await this.findOne({ preferenceToken, status: 'active' }) as unknown as SubscriberDoc | null;
  }

  // The form is a complete selection. Apply removals immediately and bind only
  // the additions to a fresh confirmation. A concurrent edit or opt-out wins
  // over this snapshot, so a stale write can never restore a removed topic.
  async savePreferences(
    doc: SubscriberDoc, topics: Topic[], frequency: Frequency, now = new Date(),
  ): Promise<SubscriberDoc | null> {
    const current = activeTopics(doc);
    const retained = current.filter((topic) => topics.includes(topic));
    const added = topics.filter((topic) => !current.includes(topic));
    const source = 'preferences';
    const set: AnyDoc = { confirmToken: '' };
    const unset: AnyDoc = {};
    const filter: AnyDoc = {
      _id: doc._id, status: 'active', preferenceToken: doc.preferenceToken,
      confirmToken: doc.confirmToken ?? null, 'frequency.choice': doc.frequency?.choice ?? null,
    };
    if (isGigOnlyFromBeforeTopics(doc)) set['topics.gigs'] = { on: true };
    for (const topic of TOPIC_NAMES) {
      // eslint-disable-next-line security/detect-object-injection
      filter[`topics.${topic}.on`] = doc.topics?.[topic]?.on ?? null;
      if (current.includes(topic) && !retained.includes(topic)) set[`topics.${topic}`] = { on: false };
    }
    const choice = includesNews(retained) ? frequency : undefined;
    if (!choice) unset.frequency = 1;
    else if (choice !== doc.frequency?.choice) set.frequency = { choice, effectiveAt: now };
    if (added.length) {
      set.confirmToken = crypto.randomUUID();
      set.pendingRequest = {
        topics: added, source, frequency: includesNews(added) ? frequency : undefined,
        requestedAt: now, expiresAt: new Date(now.getTime() + REQUEST_LIFE_MS),
      };
    } else unset.pendingRequest = 1;
    const changed = current.length !== retained.length || choice !== doc.frequency?.choice;
    const history = { at: now, action: source, topics: retained, frequency: choice, source };
    return await this.findOneAndUpdate(filter, {
      $set: set, $unset: unset, ...(changed ? { $push: { history } } : {}),
    }) as unknown as SubscriberDoc | null;
  }

  // Stops all mail and cancels anything waiting for confirmation. The record stays, so the
  // opt-out outlives later imports. Topics and frequency go: rejoining starts from a new choice.
  // Only the request that makes the change adds to the history, so a double click is one entry.
  async optOut(filter: AnyDoc, source: string, now = new Date()): Promise<SubscriberDoc | null> {
    const doc = await this.findOne(filter) as unknown as SubscriberDoc | null;
    if (!doc) return null;
    const entry = {
      at: now, action: 'unsubscribed', topics: activeTopics(doc), source,
    };
    const stop = {
      $set: { status: 'unsubscribed', confirmToken: '' },
      $unset: { pendingRequest: 1, topics: 1, frequency: 1, preferenceToken: 1 },
    };
    const changed = await this.findOneAndUpdate(
      { ...filter, _id: doc._id, status: { $ne: 'unsubscribed' } },
      { ...stop, $push: { history: entry } },
    );
    return (changed ?? await this.findOneAndUpdate({ ...filter, _id: doc._id, status: 'unsubscribed' }, stop)) as unknown as SubscriberDoc | null;
  }

  // Never deletes an opted-out record, even when the opt-out lands at the same moment.
  // Returns null when nothing was deleted.
  findByIdAndDelete(id: string): Promise<AnyDoc | null> {
    return this.Schema.findOneAndDelete({ _id: id, status: { $ne: 'unsubscribed' } })
      .lean().exec() as unknown as Promise<AnyDoc | null>;
  }
}

export default new SubscriberModel(subscriberSchema);
