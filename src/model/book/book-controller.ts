import { Request, Response } from 'express';
import { Icontroller } from '#src/lib/routeUtils.js';
import ArtistController from '#src/lib/artist-controller.js';
import { authorizedOwnersFilter } from '#src/lib/artist.js';
import type { AuthRequest } from '#src/auth/authUtils.js';
import bookModel from './book-facade.js';

const BOOK_LEGACY_DEFAULT_ROLES: ReadonlySet<string> = new Set(['JaM-admin', 'clc-admin', 'web-jam-llm']);

// The `book` collection is shared across artists/tenants (#885): JaMmusic
// slideshow photos, per-artist bio/page-content docs, and CollegeLutheran's
// library. Artist scoping is backward compatible — legacy field-less records
// (all of CollegeLutheran's) read as the default artist.
class BookController extends ArtistController {
  protected override authRouteKey = 'book';

  protected override legacyDefaultRoles = BOOK_LEGACY_DEFAULT_ROLES;

  // One borrower can hold books from several artists, so the lookup returns only
  // the books of artists the caller's current account is authorized for.
  async findCheckedOut(req: Request, res: Response): Promise<unknown> {
    if ((req as AuthRequest).userType === 'none') {
      return res.status(401).json({ message: 'Authentication failed' });
    }
    try {
      const access = await this.resolveArtistAccess(req as AuthRequest);
      if (!access.unrestricted && access.artists.size === 0) {
        return res.status(403).json({ message: 'not authorized for this artist' });
      }
      const ownerScope = access.unrestricted ? {} : authorizedOwnersFilter(access.artists, this.ownerField);
      return res.status(200).json(await this.model.find({ checkedOutBy: req.params.id, ...ownerScope }));
    } catch (e) {
      return this.readFailure(res, e as Error);
    }
  }
}

export default new BookController(bookModel) as unknown as Icontroller;
