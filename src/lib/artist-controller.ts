import mongoose from 'mongoose';
import { Request, Response } from 'express';
import Controller from './controller.js';
import type { AuthRequest } from '../auth/authUtils.js';
import { DEFAULT_ARTIST, normalizeArtist, artistOwnershipFilter } from './artist.js';

// Base controller for collections shared across artists/tenants (#885, #1357):
// gigs, `book` docs, and songs (where catalog ownership lives in `ownerArtist`,
// separate from the performance credit in `artist`).
// It layers server-side artist scoping onto the generic CRUD controller:
//   - reads are filtered by the owner field (legacy field-less records read
//     as the default artist), so nothing an existing front-end sees changes;
//   - private reads by ID, creates, updates and deletes enforce that an
//     artist-SCOPED admin can only read or touch their own artist's records.
//
// Who is "scoped": any user whose account carries an `artist` slug (set at login
// from the ArtistAdmins config, e.g. Tim). Josh and every legacy account have no
// artist slug, so they are UNSCOPED — their pre-#885 write behaviour is
// unchanged. Coarse route access is still governed by the existing AUTH_ROLES
// guard; this adds per-record ownership on top.
type AnyDoc = Record<string, unknown>;

class ArtistController extends Controller {
  // Field storing the owning artist/site slug (`artist` on gigs/books, `ownerArtist` on songs).
  protected ownerField = 'artist';

  // The single artist the caller is scoped to, or null (unscoped: Josh / ordinary
  // accounts). Public GETs run without auth, so this is null there too.
  scopedArtist(req: Request): string | null { // eslint-disable-line class-methods-use-this
    const artist = (req as AuthRequest).userArtist;
    return typeof artist === 'string' && artist ? artist : null;
  }

  // 403 (returns false) when a scoped admin targets a record outside their
  // artist, or tries to move a record to another artist. Otherwise true.
  private guardScopedArtist(req: Request, res: Response, scope: string, recordOwner: unknown): boolean {
    const owns = normalizeArtist(recordOwner) === scope;
    const bodyOwner = (req.body as AnyDoc)?.[this.ownerField];
    const keepsOwner = bodyOwner === undefined || normalizeArtist(bodyOwner) === scope;
    if (owns && keepsOwner) return true;
    res.status(403).json({ message: 'not authorized for this artist' });
    return false;
  }

  // Public list, scoped by the owner query param (`?artist=` or `?ownerArtist=`).
  async find(req: Request, res: Response): Promise<unknown> {
    const query = (req.query || {}) as AnyDoc;
    const { [this.ownerField]: owner, ...rest } = query;
    let collection;
    try { collection = await this.model.find({ ...rest, ...artistOwnershipFilter(owner, this.ownerField) }); } catch (e) {
      return this.readFailure(res, e as Error);
    }
    return res.status(200).json(collection);
  }

  // Public single fetch (e.g. GET /book/one for a bio doc), scoped by owner field.
  async findOne(req: Request, res: Response): Promise<unknown> {
    const query = (req.query || {}) as AnyDoc;
    const { [this.ownerField]: owner, ...rest } = query;
    let doc;
    try { doc = await this.model.findOne({ ...rest, ...artistOwnershipFilter(owner, this.ownerField) }); } catch (e) {
      return this.readFailure(res, e as Error);
    }
    if (!doc || doc._id === null || doc._id === undefined) return res.status(400).json({ message: 'invalid request' });
    return res.status(200).json(doc);
  }

  // Private single fetch by ID: scoped admins may read only records owned by their artist.
  async findById(req: Request<{ id: string }>, res: Response): Promise<unknown> {
    const scope = this.scopedArtist(req);
    if (!scope) return super.findById(req, res);
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Find id is invalid' });
    let existing: AnyDoc | null;
    try { existing = await this.model.findById(req.params.id); } catch (e) {
      return this.readFailure(res, e as Error);
    }
    if (!existing || normalizeArtist(existing[this.ownerField]) !== scope) {
      return res.status(403).json({ message: 'not authorized for this artist' });
    }
    if (existing.password !== null && existing.password !== undefined) existing.password = '';
    return res.status(200).json(existing);
  }

  // Stamp the record's owner: forced to a scoped admin's artist, otherwise the
  // (unscoped) caller may pass one, defaulting to the original artist.
  async create(req: Request, res: Response): Promise<unknown> {
    const scope = this.scopedArtist(req);
    const body = req.body as AnyDoc;
    body[this.ownerField] = scope || normalizeArtist(body[this.ownerField]);
    return super.create(req, res);
  }

  async findByIdAndUpdate(req: Request<{ id: string }>, res: Response): Promise<unknown> {
    const scope = this.scopedArtist(req);
    if (scope) {
      const existing = await this.model.findById(req.params.id).catch(() => null);
      if (!this.guardScopedArtist(req, res, scope, existing?.[this.ownerField])) return undefined;
    } else if ((req.body as AnyDoc)?.[this.ownerField] !== undefined) {
      (req.body as AnyDoc)[this.ownerField] = normalizeArtist((req.body as AnyDoc)[this.ownerField]);
    }
    return super.findByIdAndUpdate(req, res);
  }

  async findByIdAndDelete(req: Request<{ id: string }>, res: Response): Promise<unknown> {
    const scope = this.scopedArtist(req);
    if (scope) {
      const existing = await this.model.findById(req.params.id).catch(() => null);
      if (!this.guardScopedArtist(req, res, scope, existing?.[this.ownerField])) return undefined;
    }
    return super.findByIdAndDelete(req, res);
  }

  // Update-by-query (e.g. PUT /book/one). Scope the match to the caller's artist
  // and stamp it on the write so a scoped admin can only edit their own doc.
  async findOneAndUpdate(req: Request, res: Response): Promise<unknown> {
    const scope = this.scopedArtist(req);
    const reqQuery = (req.query || {}) as AnyDoc;
    const { [this.ownerField]: owner, ...rest } = reqQuery;
    const query = scope
      ? { ...reqQuery, [this.ownerField]: scope }
      : { ...rest, ...artistOwnershipFilter(owner, this.ownerField) };
    const body = req.body as AnyDoc;
    if (scope) body[this.ownerField] = scope;
    else if (body[this.ownerField] !== undefined) body[this.ownerField] = normalizeArtist(body[this.ownerField]);
    let updated;
    try { updated = await this.model.findOneAndUpdate(query, req.body); } catch (e) {
      return res.status(500).json({ message: (e as Error).message });
    }
    if (updated === null || updated === undefined) return res.status(400).json({ message: 'invalid request' });
    return res.status(200).json(updated);
  }
}

export { DEFAULT_ARTIST };
export default ArtistController;
