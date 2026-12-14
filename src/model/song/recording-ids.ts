import mongoose from 'mongoose';

// Catalog scripts write through the raw driver, so they must supply the recording
// id that the Song schema adds on its own. An id, once given, is never replaced.
export function withRecordingIds<T extends object>(recordings: T[]): (T & { _id: unknown })[] {
  return recordings.map((recording) => ({
    ...recording,
    _id: (recording as { _id?: unknown })._id ?? new mongoose.Types.ObjectId(),
  }));
}
