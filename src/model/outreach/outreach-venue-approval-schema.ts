import mongoose from 'mongoose';
import { approvalTimeField, baseApprovalFields, indexCreateKey } from './approval-schema-base.js';

const { Schema } = mongoose;

const options = {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
};

// Gate 1: Target venue-set approval (web-jam-back#1078, D-39, D-40, D-41).
// Records server-side explicit approval of the target venue set for a batch
// before any draft copy is reviewed or dispatched.
const outreachVenueApprovalSchema = new Schema({
  ...baseApprovalFields,
  venueIds: [{
    type: Schema.Types.ObjectId,
    ref: 'Venue',
    required: true,
  }],
  // Absence on a legacy record must not renew every venue on a later widening.
  venueApprovals: {
    type: [new Schema({
      venueId: { type: Schema.Types.ObjectId, ref: 'Venue', required: true },
      approvedAt: approvalTimeField,
    }, { _id: false })],
    default: undefined,
  },
  // The venues approved for the current run (web-jam-back#1299). Absent on a
  // legacy record, where batch membership falls back to venueIds.
  activeVenueIds: {
    type: [{ type: Schema.Types.ObjectId, ref: 'Venue' }],
    default: undefined,
  },
  // Server-generated on every write. A write names the revision it read, so a
  // competing approval is never silently replaced; previousRevision and
  // requestHash let a retried request after a lost response return this record.
  revision: { type: String, required: false, trim: true },
  previousRevision: { type: String, required: false, trim: true },
  requestHash: { type: String, required: false, trim: true },
  // Set when the write carried expectedRevision: a run opened by a client that
  // tracks revisions, whose copy and batches must then name the revision.
  revisionRequired: { type: Boolean, required: false },
}, options);
indexCreateKey(outreachVenueApprovalSchema);

export default mongoose.models.OutreachVenueApproval
  || mongoose.model('OutreachVenueApproval', outreachVenueApprovalSchema);
