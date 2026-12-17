import type { QueryFilter, UpdateQuery } from 'mongoose';
import Model from '../../lib/facade.js';
import songSchema from './song-schema.js';
import { withSongOwner } from './public-song.js';

type AnyDoc = Record<string, unknown>;

// The private song routes return these documents as they are, so a legacy song
// gets its owner here, the same way publicSong() fills it in on public reads.
const ownedSong = (doc: AnyDoc | null): AnyDoc | null => (doc ? withSongOwner(doc) : null);

class SongModel extends Model {
  override async findOne(query: QueryFilter<AnyDoc>): Promise<AnyDoc | null> {
    return ownedSong(await super.findOne(query));
  }

  override async findById(id: string): Promise<AnyDoc | null> {
    return ownedSong(await super.findById(id));
  }

  // Mongoose skips schema checks on updates unless asked. Catalog evidence has to
  // meet the same rules when it is edited as when it is created.
  override findByIdAndUpdate(id: string, update: UpdateQuery<AnyDoc>): Promise<AnyDoc | null> {
    return this.Schema.findByIdAndUpdate(id, update, { returnDocument: 'after', runValidators: true })
      .lean().exec() as unknown as Promise<AnyDoc | null>;
  }

  override async findOneAndUpdate(conditions: QueryFilter<AnyDoc>, update: UpdateQuery<AnyDoc>): Promise<AnyDoc | null> {
    return ownedSong(await this.Schema.findOneAndUpdate(conditions, update, { returnDocument: 'after', runValidators: true })
      .lean().exec() as unknown as AnyDoc | null);
  }
}

export default new SongModel(songSchema);
