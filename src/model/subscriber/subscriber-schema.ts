import mongoose from 'mongoose';
import { FREQUENCIES, TOPIC_NAMES } from './subscriber-topics.js';

const { Schema } = mongoose;

const frequencyType = { type: String, required: false, enum: Object.keys(FREQUENCIES) };
const topicList = { type: [{ type: String, enum: TOPIC_NAMES }], required: false, default: undefined };
// `confirmedAt` is missing when no confirmation was recorded: people an administrator
// added, and gig subscribers from before topics existed.
const topicState = { on: { type: Boolean, required: false }, confirmedAt: { type: Date, required: false } };

// One entry for each change the subscriber (or an administrator's opt-out) made. A sender
// reads the topics and frequency in force on a past date from here. Unconfirmed requests are
// never added, so a stranger submitting someone's address cannot grow or alter it.
const historySchema = new Schema({
  at: { type: Date, required: true },
  action: { type: String, required: true, enum: ['added', 'confirmed', 'address-changed', 'preferences', 'unsubscribed'] },
  topics: topicList,
  frequency: frequencyType,
  source: { type: String, required: false },
  requestedAt: { type: Date, required: false },
}, { _id: false });

// The private fan list, one record per address, for the artist site and the company site.
// Choose recipients with audienceFor(topic) in subscriber-topics.ts. Self-unsubscribe (token
// link) and admin removal both land on `unsubscribed`, and only a confirmed new request leaves it.
const subscriberSchema = new Schema({
  // Missing for someone who signed up with only an address.
  name: { type: String, required: false },
  email: {
    type: String, required: true, unique: true, lowercase: true, trim: true,
  },
  phone: { type: Number, required: false },
  channels: {
    email: { type: Boolean, required: false, default: true },
    sms: { type: Boolean, required: false, default: false },
  },
  status: {
    type: String, required: false, enum: ['pending', 'active', 'unsubscribed'], default: 'pending',
  },
  // An active record with no `topics` at all is a gig-only subscriber from before topics existed.
  topics: { releases: topicState, gigs: topicState, stories: topicState },
  // The choice in force now; earlier choices and their dates are in `history`.
  frequency: { choice: frequencyType, effectiveAt: { type: Date, required: false } },
  // What the link holding `confirmToken` will turn on. See PendingRequest in subscriber-topics.ts.
  pendingRequest: {
    topics: topicList,
    frequency: frequencyType,
    source: { type: String, required: false },
    name: { type: String, required: false },
    email: { type: String, required: false, lowercase: true, trim: true },
    emailChannel: { type: Boolean, required: false },
    requestedAt: { type: Date, required: false },
    expiresAt: { type: Date, required: false },
    mailFailed: { type: Boolean, required: false },
  },
  history: { type: [historySchema], required: false },
  // Single-use token emailed for double opt-in confirmation; cleared on confirm.
  confirmToken: { type: String, required: false, default: '' },
  // Stable per-subscriber token embedded in every send's unsubscribe link.
  unsubscribeToken: { type: String, required: false, default: '' },
  // Issued independently on first announcement. Mailbox and browser opt-out
  // links are stable, including after a preference edit.
  preferenceToken: String,
  mailboxToken: String,
  // Inert until SMS sprint; records TCPA opt-in consent.
  consent: {
    sms: {
      agreed: { type: Boolean, required: false },
      at: { type: Date, required: false },
      ip: { type: String, required: false },
    },
  },
  createdAt: { type: Date, required: false, default: Date.now },
});

export default mongoose.models.Subscriber || mongoose.model('Subscriber', subscriberSchema);
