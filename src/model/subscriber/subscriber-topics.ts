// What a fan can choose to hear about, and who receives each topic. The labels are the
// ones the sign-up form, the confirmation email and the confirmation page all show.
export const TOPICS = {
  releases: 'New singles and album releases',
  gigs: 'Upcoming live performances',
  stories: 'Behind-the-scenes updates',
} as const;
export type Topic = keyof typeof TOPICS;
export const TOPIC_NAMES = Object.keys(TOPICS) as Topic[];

// One frequency covers releases and stories together. Gig mail keeps its own schedule.
export const FREQUENCIES = { monthly: 'Monthly newsletter', immediate: 'Immediate updates' } as const;
export type Frequency = keyof typeof FREQUENCIES;
const NEWS_TOPICS = new Set<Topic>(['releases', 'stories']);

export interface TopicState { on?: boolean; confirmedAt?: Date }

// The one request awaiting confirmation. `confirmToken` on the subscriber is its link.
export interface PendingRequest {
  topics?: Topic[];
  frequency?: Frequency;
  source?: string;
  name?: string;
  // A new address to switch to. Nothing is sent there except this confirmation until it is confirmed.
  email?: string;
  // false when the gig form asked for no email; confirming then leaves the email channel as it was.
  emailChannel?: boolean;
  requestedAt?: Date;
  expiresAt?: Date;
  mailFailed?: boolean;
}

export interface SubscriberDoc {
  _id: string;
  name?: string;
  email: string;
  status: string;
  channels?: { email?: boolean; sms?: boolean };
  topics?: Partial<Record<Topic, TopicState>>;
  frequency?: { choice?: Frequency; effectiveAt?: Date };
  pendingRequest?: PendingRequest;
  confirmToken?: string;
  unsubscribeToken?: string;
  preferenceToken?: string;
  mailboxToken?: string;
}

export function includesNews(topics: Topic[]): boolean {
  return topics.some((topic) => NEWS_TOPICS.has(topic));
}

// Everyone who was active before topics existed signed up for gig updates and nothing else.
// Their records have no `topics` field, so no data migration is needed.
export function isGigOnlyFromBeforeTopics(doc: SubscriberDoc): boolean {
  return doc.status === 'active' && !doc.topics;
}

export function activeTopics(doc: SubscriberDoc): Topic[] {
  if (doc.status !== 'active') return [];
  if (isGigOnlyFromBeforeTopics(doc)) return ['gigs'];
  // eslint-disable-next-line security/detect-object-injection
  return TOPIC_NAMES.filter((topic) => doc.topics?.[topic]?.on);
}

// The only query a sender should use to choose recipients for a topic.
export function audienceFor(topic: Topic): Record<string, unknown> {
  const chosen = { [`topics.${topic}.on`]: true };
  return {
    status: 'active',
    'channels.email': true,
    ...(topic === 'gigs' ? { $or: [chosen, { topics: { $exists: false } }] } : chosen),
  };
}
