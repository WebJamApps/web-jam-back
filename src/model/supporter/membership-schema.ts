import mongoose from 'mongoose';

export const MUSIC_MEMBERSHIP_COLLECTION = 'musicmemberships';
export const MUSIC_RECOGNITION_COLLECTION = 'musicrecognition';

export const MEMBERSHIP_STATUSES = [
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
] as const;

export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

export interface ConfirmedInvoiceRecord {
  invoiceId: string;
  amountPaid: number;
  currency: string;
  periodStart: Date;
  periodEnd: Date;
  paidAt: Date;
  chargeId?: string | null;
  paymentIntentId?: string | null;
  chargeIds?: string[];
  paymentIntentIds?: string[];
  invoicePaymentIds?: string[];
  refundedAmount: number;
  refundedAt?: Date | null;
  fullyRefunded: boolean;
}

export interface MusicMembershipRecord {
  _id?: mongoose.Types.ObjectId;
  stripeSubscriptionId: string;
  stripeCustomerId: string;
  email?: string | null;
  priceId: string;
  status: MembershipStatus;
  cancelAtPeriodEnd: boolean;
  currentPeriodStart?: Date | null;
  currentPeriodEnd?: Date | null;
  canceledAt?: Date | null;
  endedAt?: Date | null;
  paymentFailedAt?: Date | null;
  lastFailureInvoiceId?: string | null;
  defaultPaymentMethodId?: string | null;
  paymentMethodUpdatedAt?: Date | null;
  lastEventCreated: number;
  lastEventId?: string | null;
  lastCustomerEventCreated: number;
  lastCustomerEventId?: string | null;
  lastReconciledAt?: Date | null;
  docVersion: number;
  checkoutSessionIds: string[];
  processedEventIds: string[];
  confirmedInvoices: ConfirmedInvoiceRecord[];
  createdAt?: Date;
  updatedAt?: Date;
}

const confirmedInvoiceSchema = new mongoose.Schema<ConfirmedInvoiceRecord>({
  invoiceId: { type: String, required: true },
  amountPaid: { type: Number, required: true, min: 0 },
  currency: { type: String, required: true, lowercase: true },
  periodStart: { type: Date, required: true },
  periodEnd: { type: Date, required: true },
  paidAt: { type: Date, required: true },
  chargeId: { type: String, default: null },
  paymentIntentId: { type: String, default: null },
  chargeIds: { type: [String], default: [] },
  paymentIntentIds: { type: [String], default: [] },
  invoicePaymentIds: { type: [String], default: [] },
  refundedAmount: { type: Number, default: 0, min: 0 },
  refundedAt: { type: Date, default: null },
  fullyRefunded: { type: Boolean, default: false },
}, { _id: false });

const musicMembershipSchema = new mongoose.Schema<MusicMembershipRecord>({
  stripeSubscriptionId: { type: String, required: true, unique: true, trim: true },
  stripeCustomerId: { type: String, required: true, index: true, trim: true },
  email: { type: String, lowercase: true, trim: true, index: true, default: null },
  priceId: { type: String, required: true, trim: true },
  status: { type: String, enum: MEMBERSHIP_STATUSES, required: true, default: 'incomplete' },
  cancelAtPeriodEnd: { type: Boolean, default: false },
  currentPeriodStart: { type: Date, default: null },
  currentPeriodEnd: { type: Date, default: null },
  canceledAt: { type: Date, default: null },
  endedAt: { type: Date, default: null },
  paymentFailedAt: { type: Date, default: null },
  lastFailureInvoiceId: { type: String, default: null },
  defaultPaymentMethodId: { type: String, default: null },
  paymentMethodUpdatedAt: { type: Date, default: null },
  lastEventCreated: { type: Number, default: 0 },
  lastEventId: { type: String, default: null },
  lastCustomerEventCreated: { type: Number, default: 0 },
  lastCustomerEventId: { type: String, default: null },
  lastReconciledAt: { type: Date, default: null },
  docVersion: { type: Number, default: 0 },
  checkoutSessionIds: { type: [String], default: [] },
  processedEventIds: { type: [String], default: [] },
  confirmedInvoices: { type: [confirmedInvoiceSchema], default: [] },
}, {
  collection: MUSIC_MEMBERSHIP_COLLECTION,
  timestamps: true,
});

musicMembershipSchema.index({ 'confirmedInvoices.invoiceId': 1 });
musicMembershipSchema.index({ 'confirmedInvoices.chargeId': 1 });
musicMembershipSchema.index({ 'confirmedInvoices.paymentIntentId': 1 });
musicMembershipSchema.index({ 'confirmedInvoices.chargeIds': 1 });
musicMembershipSchema.index({ 'confirmedInvoices.paymentIntentIds': 1 });

export type MusicMembershipModel = mongoose.Model<MusicMembershipRecord>;

const model: MusicMembershipModel = (mongoose.models.MusicMembership as MusicMembershipModel | undefined)
  ?? mongoose.model<MusicMembershipRecord>('MusicMembership', musicMembershipSchema, MUSIC_MEMBERSHIP_COLLECTION);

export default model;
