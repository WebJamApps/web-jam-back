import mongoose from 'mongoose';

const { Schema } = mongoose;

export const targetWeekendSchema = new Schema({
  start: { type: Date, required: false },
  end: { type: Date, required: false },
}, { _id: false });

export const approvalTimeField = {
  type: Date,
  required: true,
  default: Date.now,
};

export const baseApprovalFields = {
  batchId: {
    type: String,
    required: true,
    index: true,
    trim: true,
  },
  weekend: {
    type: String,
    required: false,
    index: true,
    trim: true,
  },
  targetWeekend: {
    type: targetWeekendSchema,
    required: false,
  },
  approver: {
    type: String,
    required: true,
    trim: true,
  },
  approvedAt: approvalTimeField,
  notes: {
    type: String,
    required: false,
    trim: true,
  },
  metadata: {
    type: Schema.Types.Mixed,
    required: false,
    default: () => ({}),
  },
  // Every identity a lookup resolves the record by (its batch and, when it has
  // one, its weekend), written on creation and on every update so it follows the
  // record when it is re-recorded under another batch or weekend. Each key is
  // unique across records, so two requests that both find no approval cannot both
  // create one, whatever shape each used (web-jam-back#1299). Legacy records lack
  // it until their next write.
  createKeys: {
    type: [String],
    default: undefined,
  },
};

export function indexCreateKey(schema: { index: (fields: Record<string, 1>, options: Record<string, unknown>) => unknown }): void {
  schema.index({ createKeys: 1 }, { unique: true, partialFilterExpression: { createKeys: { $exists: true } } });
}
