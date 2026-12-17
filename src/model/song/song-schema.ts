import mongoose from 'mongoose';
import { isArtistSlug } from '../../lib/artist.js';

const { Schema } = mongoose;

// Catalog details remain optional until verified from the rights sources. In
// particular, neither a performer credit nor legacy composer text supplies shares.
//
// Credit, ownership and release evidence are separate records. A person who holds
// several roles gets an entry in each list, and no list is ever filled from another.
// An absent or empty entry means "not recorded", never "none".
// See docs/song-catalog.md.

// Ownership of the composition.
const writerSchema = new Schema({
  name: { type: String, required: true },
  contribution: { type: String, enum: ['music', 'lyrics', 'both'] },
  share: { type: Number, min: 0, max: 100 },
}, { _id: false });

// Links one agreed version. The signed document holds the terms.
const splitSheetSchema = new Schema({
  version: { type: String, required: true },
  document: { type: String, required: true },
  effectiveDate: Date,
  collectionInstructions: String,
}, { _id: false });

const performerAgreementSchema = new Schema({
  performer: { type: String, required: true },
  version: { type: String, required: true },
  document: { type: String, required: true },
  effectiveDate: Date,
}, { _id: false });

// Creative credit on one recording.
const performerSchema = new Schema({
  name: { type: String, required: true },
  roles: [String],
}, { _id: false });

const midiProgrammerSchema = new Schema({
  name: { type: String, required: true },
  part: { type: String, required: true },
}, { _id: false });

// Release evidence.
const licenseEvidenceSchema = new Schema({
  covers: { type: String, required: true },
  document: { type: String, required: true },
  checkedOn: Date,
}, { _id: false });

// Mixing, pitch correction or mastering, including by an AI tool. Generated
// material belongs in generativeAi instead.
const technicalProcessingSchema = new Schema({
  process: { type: String, required: true },
  tool: String,
}, { _id: false });

const serviceDecisionSchema = new Schema({
  service: { type: String, required: true },
  decision: { type: String, required: true, enum: ['pending', 'eligible', 'ineligible'] },
  reason: String,
  decidedOn: Date,
}, { _id: false });

const generativeUseSchema = new Schema({
  tool: { type: String, required: true },
  passage: { type: String, required: true },
  contributedTo: { type: String, required: true, enum: ['composition', 'sound', 'both'] },
  // Left out until someone has compared the submitted version.
  inSubmittedVersion: Boolean,
  serviceDecisions: [serviceDecisionSchema],
}, { _id: false });

const generativeAiSchema = new Schema({
  status: { type: String, required: true, enum: ['none', 'used'] },
  uses: [generativeUseSchema],
}, { _id: false });

// Leaving generativeAi out means nobody has checked. "none" is a statement that
// someone did, so it cannot sit beside a recorded use, and "used" needs its details.
const generativeAi = {
  type: generativeAiSchema,
  validate: {
    validator: (value?: { status?: string; uses?: unknown[] } | null) => !value
      || (value.status === 'used') === Boolean(value.uses?.length),
    message: 'generativeAi must list its uses when status is "used", and none when status is "none"',
  },
};

// Where the song sits in an original file, as HH:MM:SS from the start of that file.
// A song that runs across an automatic split has one entry per file.
const filePosition = { type: String, match: /^\d{2}:[0-5]\d:[0-5]\d(\.\d{1,3})?$/ };
const sourceFileSchema = new Schema({
  file: { type: String, required: true },
  start: filePosition,
  end: filePosition,
}, { _id: false });

// Date and venue are kept here as well as on the gig, because an older performance
// may have no gig record and a gig can be deleted.
const livePerformanceSchema = new Schema({
  gigId: { type: Schema.Types.ObjectId, ref: 'Gig' },
  date: Date,
  venue: String,
  sourceFiles: [sourceFileSchema],
}, { _id: false });

// One entry per version, including each live take kept for review. The _id stays
// with the recording so agreements and statements can refer to it before it has an ISRC.
const recordingSchema = new Schema({
  isrc: String,
  release: String,
  artist: String,
  url: String,
  year: Number,
  take: String,
  sourceSession: String,
  livePerformance: livePerformanceSchema,
  performers: [performerSchema],
  midiProgrammers: [midiProgrammerSchema],
  performerAgreements: [performerAgreementSchema],
  licenseEvidence: [licenseEvidenceSchema],
  technicalProcessing: [technicalProcessingSchema],
  generativeAi,
});

const songSchema = new Schema({
  title: { type: String, required: true },
  // Display / performance credit (may name guest performers or ensembles).
  // Kept strictly separate from catalog/site ownership (`ownerArtist`).
  artist: { type: String, required: true },
  // Owning site/artist tenant slug (e.g. 'jammusic', 'tim'). Absent/null reads
  // as the legacy default artist ('jammusic'), preserving backward compatibility.
  ownerArtist: {
    type: String,
    required: false,
    trim: true,
    lowercase: true,
    validate: {
      validator: (value?: string | null) => value === undefined || value === null || isArtistSlug(value),
      message: 'ownerArtist must be a canonical artist slug (2-64 lowercase letters, digits, or hyphens)',
    },
    index: true,
  },
  composer: { type: String, required: false },
  category: { type: String, required: true, enum: ['original', 'pub', 'mission'] },
  album: { type: String, required: false },
  year: { type: Number, required: false },
  // Sparse uniqueness allows multiple songs which have not been recorded yet.
  // The migration adjusts the pre-existing non-sparse database index explicitly.
  url: { type: String, unique: true, sparse: true },
  image: { type: String, required: false },
  orderBy: { type: Number, required: false },
  writers: { type: [writerSchema], default: [] },
  bmiWorkNumber: String,
  iswc: String,
  copyrightRegistration: String,
  splitSheets: [splitSheetSchema],
  licenseEvidence: [licenseEvidenceSchema],
  generativeAi,
  recordings: { type: [recordingSchema], default: [] },
}, { autoIndex: false }); // Index transition belongs to the staged migration, not app startup.

export default mongoose.models.Song || mongoose.model('Song', songSchema);
