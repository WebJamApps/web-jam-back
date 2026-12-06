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
  // Set once, when a record is created, from its batch or weekend identity, and
  // unique among records that carry it, so two requests that both find no
  // approval cannot both create one (web-jam-back#1299). Legacy records lack it.
  createKey: {
    type: String,
    required: false,
  },
};

export function indexCreateKey(schema: { index: (fields: Record<string, 1>, options: Record<string, unknown>) => unknown }): void {
  schema.index({ createKey: 1 }, { unique: true, partialFilterExpression: { createKey: { $type: 'string' } } });
}
