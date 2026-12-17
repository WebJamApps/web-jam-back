import { Schema, model, type InferSchemaType } from 'mongoose';
import { isArtistSlug } from '../../lib/artist.js';

const nested = { _id: false, strict: 'throw' } as const;
const text = <R extends boolean = true>(maxlength: number, required: R = true as R) => ({
  maxlength, required, type: String, trim: true, cast: false,
});
const count = (min: number) => ({ min, type: Number, required: true, validate: Number.isSafeInteger, cast: false });

const servicesSchema = new Schema({
  catalog: { type: Boolean, default: false, cast: false },
  gigs: { type: Boolean, default: false, cast: false },
  inquiries: { type: Boolean, default: false, cast: false },
  mailingList: { type: Boolean, default: false, cast: false },
  merchandise: { type: Boolean, default: false, cast: false },
  supporters: { type: Boolean, default: false, cast: false },
}, nested);

// Kept strictly private to the owning artist and Web Jam platform operators.
// Verification is server-controlled; missing or unverified routing is flagged
// for Web Jam to resolve rather than falling back to Josh & Maria's address.
const bookingDestinationSchema = new Schema({
  email: { ...text(254, false), lowercase: true },
  verifiedAt: { type: Date, required: false },
}, nested);

const bandSchema = new Schema({
  slug: {
    type: String,
    required: true,
    unique: true,
    immutable: true,
    trim: true,
    lowercase: true,
    validate: isArtistSlug,
    cast: false,
  },
  displayName: text(120),
  domains: { type: [{ type: String, maxlength: 253, trim: true, lowercase: true, cast: false }], default: [] },
  ownerUserIds: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [], index: true },
  bio: text(2000, false),
  genres: { type: [{ type: String, maxlength: 50, trim: true, cast: false }], default: [] },
  homeArea: text(120, false),
  services: { type: servicesSchema, default: () => ({}) },
  bookingDestination: { type: bookingDestinationSchema, required: false },
  privateNotes: text(2000, false),
  version: { ...count(1), default: 1 },
}, { collection: 'sc2rs.bands', strict: 'throw', timestamps: true, optimisticConcurrency: true });

bandSchema.index({ domains: 1 }, { unique: true, partialFilterExpression: { 'domains.0': { $exists: true } } });

export type BandServices = InferSchemaType<typeof servicesSchema>;
export type BookingDestination = InferSchemaType<typeof bookingDestinationSchema>;
export type Sc2rsBand = InferSchemaType<typeof bandSchema>;
export default model('Sc2rsBand', bandSchema);
