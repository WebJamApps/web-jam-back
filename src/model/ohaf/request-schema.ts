import { Schema, model, type InferSchemaType } from 'mongoose';

const nested = { _id: false, strict: 'throw' } as const;
const text = (maxlength: number, required = true) => ({ maxlength, required, type: String, trim: true, cast: false });
const count = (min: number) => ({ min, type: Number, required: true, validate: Number.isSafeInteger, cast: false });

const listing = new Schema({
  task: text(1000),
  generalArea: text(120),
  timing: text(200),
  volunteersNeeded: count(1),
  minimumAge: { ...count(0), required: false },
  supervision: text(200, false),
}, nested);

const privateDetails = new Schema({
  contact: text(250, false),
  address: text(250, false),
}, nested);

// A review publishes a snapshot. Editing a submission must never change
// the text or capacity a volunteer sees before the next human approval.
const publication = new Schema({
  listing: { type: listing, required: true },
  version: count(1),
  reviewerId: { type: Schema.Types.ObjectId, required: true },
  approvedAt: { type: Date, required: true },
}, nested);

const request = new Schema({
  ownerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
  kind: { type: String, enum: ['household', 'charity'], required: true, immutable: true },
  charityName: text(150, false),
  listing: { type: listing, required: true },
  privateDetails: { type: privateDetails, required: false },
  version: { ...count(1), default: 1 },
  reviewStatus: { type: String, enum: ['pending', 'changesRequested', 'declined', 'approved'], default: 'pending' },
  published: publication,
  acceptedCount: { ...count(0), default: 0 },
  completedAt: Date,
}, { collection: 'ohaf.requests', strict: 'throw', timestamps: true, optimisticConcurrency: true });

request.index({ ownerId: 1, createdAt: -1, _id: -1 });
request.index({ completedAt: 1, 'published.approvedAt': -1, _id: -1 });

export type Listing = InferSchemaType<typeof listing>;
export type NeighborhoodRequest = InferSchemaType<typeof request>;
export default model('OhafRequest', request);
