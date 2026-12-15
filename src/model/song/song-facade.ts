import type { QueryFilter, UpdateQuery } from 'mongoose';
import Model from '../../lib/facade.js';
import songSchema from './song-schema.js';

type AnyDoc = Record<string, unknown>;

class SongModel extends Model {
  // Mongoose skips schema checks on updates unless asked. Catalog evidence has to
  // meet the same rules when it is edited as when it is created.
  override findByIdAndUpdate(id: string, update: UpdateQuery<AnyDoc>): Promise<AnyDoc | null> {
    return this.Schema.findByIdAndUpdate(id, update, { returnDocument: 'after', runValidators: true })
      .lean().exec() as unknown as Promise<AnyDoc | null>;
  }

  override findOneAndUpdate(conditions: QueryFilter<AnyDoc>, update: UpdateQuery<AnyDoc>): Promise<AnyDoc | null> {
    return this.Schema.findOneAndUpdate(conditions, update, { returnDocument: 'after', runValidators: true })
      .lean().exec() as unknown as Promise<AnyDoc | null>;
  }
}

export default new SongModel(songSchema);
