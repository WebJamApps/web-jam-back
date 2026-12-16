import ArtistController from '../../lib/artist-controller.js';
import { artistOwnershipFilter } from '../../lib/artist.js';
import songModel from './song-facade.js';
import { Icontroller } from '../../lib/routeUtils.js';
import type { Request, Response } from 'express';
import { publicSong } from './public-song.js';

const PUBLIC_SONG_FILTERS = new Set(['title', 'artist', 'composer', 'category', 'album', 'year', 'url', 'orderBy', '_id']);

// Catalog ownership lives in `ownerArtist` (separate from the display/performance
// credit in `artist`). Extending ArtistController with `ownerField = 'ownerArtist'`
// enforces cross-tenant access checks on private reads, creates, updates and deletes
// while keeping guest performer credits independent of site ownership.
class SongController extends ArtistController {
  protected override ownerField = 'ownerArtist';

  protected override authRouteKey = 'song';

  protected override readFailure(res: Response): Response { // eslint-disable-line class-methods-use-this
    return res.status(500).json({ message: 'Unable to read songs' });
  }

  override async find(req: Request, res: Response): Promise<unknown> {
    try {
      // Public filters may only name public fields; private rights must not be
      // discoverable by probing query results even though they are not returned.
      // Catalog reads always scope by exact `ownerArtist` (defaulting to jammusic),
      // independent of the performance credit (`artist`).
      const publicFilters = Object.fromEntries(
        Object.entries(req.query).filter(([key, value]) => PUBLIC_SONG_FILTERS.has(key) && typeof value === 'string'),
      );
      const ownerParam = typeof req.query.ownerArtist === 'string' ? req.query.ownerArtist : undefined;
      const filter = { ...publicFilters, ...artistOwnershipFilter(ownerParam, 'ownerArtist') };
      const songs = await this.model.find(filter);
      return res.status(200).json(songs.map(publicSong));
    } catch {
      return this.readFailure(res);
    }
  }
}

export default new SongController(songModel) as unknown as Icontroller;
