import mongoose from 'mongoose';
import { Request, Response } from 'express';
import Controller from './controller.js';
import authUtils, { type AuthRequest } from '../auth/authUtils.js';
import Bands from '../model/sc2rs/band-schema.js';
import {
  DEFAULT_ARTIST,
  isArtistSlug,
  parseOwnerArtist,
  artistOwnershipFilter,
  authorizedOwnersFilter,
} from './artist.js';

// Base controller for collections shared across artists/tenants (#885, #1357):
// gigs, `book` docs, and songs (where catalog ownership lives in `ownerArtist`,
// separate from the performance credit in `artist`).
// It layers server-side artist scoping onto the generic CRUD controller:
//   - public reads are filtered by the owner field (legacy field-less records
//     read as the default artist), so nothing an existing front-end sees changes;
//   - private reads by ID, creates, updates and deletes resolve authorized
//     artists from the account's `artist` slug, SC2RS band `ownerUserIds` grants,
//     and explicit legacy grants, reserving unrestricted access strictly for
//     platform `Developer` operators;
//   - writes validate a single plain JSON object with no MongoDB operators and
//     enforce ownership atomically inside each database mutation.
type AnyDoc = Record<string, unknown>;

export type ArtistAccess =
  | { unrestricted: true }
  | { unrestricted: false; artists: Set<string> };

const LEGACY_DEFAULT_ROLES: ReadonlySet<string> = new Set(['JaM-admin', 'web-jam-llm']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSpecifiedValue(hasField: boolean, rawValue: unknown): boolean {
  return hasField && rawValue !== undefined && rawValue !== null
    && !(typeof rawValue === 'string' && !rawValue.trim());
}

type TargetArtistResolution =
  | { ok: true; targetArtist: string }
  | { ok: false; status: number; message: string };

function specifiedTarget(
  queryOwner: { specified: boolean; parsed: string | null },
  bodyOwner: { specified: boolean; parsed: string | null },
): string | null {
  if (queryOwner.specified) return queryOwner.parsed!;
  if (bodyOwner.specified) return bodyOwner.parsed!;
  return null;
}

function resolveFindOneTargetArtist(
  access: ArtistAccess,
  queryOwner: { present: boolean; specified: boolean; parsed: string | null },
  bodyOwner: { present: boolean; specified: boolean; parsed: string | null },
): TargetArtistResolution {
  if (!access.unrestricted && access.artists.size === 0) {
    return { ok: false, status: 403, message: 'not authorized for this artist' };
  }
  if (queryOwner.present && bodyOwner.present && queryOwner.parsed !== bodyOwner.parsed) {
    return { ok: false, status: 400, message: 'Conflicting owner artist in query and body' };
  }
  if (access.unrestricted) {
    return { ok: true, targetArtist: specifiedTarget(queryOwner, bodyOwner) ?? DEFAULT_ARTIST };
  }
  if (queryOwner.present && !access.artists.has(queryOwner.parsed!)) {
    return { ok: false, status: 403, message: 'not authorized for this artist' };
  }
  if (bodyOwner.present && !access.artists.has(bodyOwner.parsed!)) {
    return { ok: false, status: 403, message: 'not authorized for this artist' };
  }
  if (access.artists.size === 1) {
    const [soleArtist] = access.artists;
    return { ok: true, targetArtist: soleArtist };
  }
  const target = specifiedTarget(queryOwner, bodyOwner);
  if (target !== null) return { ok: true, targetArtist: target };
  return { ok: false, status: 400, message: 'Owner artist is required' };
}

function isPlainObject(value: unknown): value is AnyDoc {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function resolveCreateOwner(access: ArtistAccess, hasOwner: boolean, rawOwner: unknown): TargetArtistResolution {
  const parsedOwner = parseOwnerArtist(rawOwner);
  if (hasOwner && !parsedOwner) return { ok: false, status: 400, message: 'Invalid artist slug' };
  if (access.unrestricted) return { ok: true, targetArtist: parsedOwner ?? DEFAULT_ARTIST };
  if (access.artists.size === 1) return { ok: true, targetArtist: [...access.artists][0] };
  const missingOwner = !hasOwner || rawOwner === undefined || rawOwner === null
    || (typeof rawOwner === 'string' && !rawOwner.trim());
  if (missingOwner) return { ok: false, status: 400, message: 'Owner artist is required' };
  if (!access.artists.has(parsedOwner!)) return { ok: false, status: 403, message: 'not authorized for this artist' };
  return { ok: true, targetArtist: parsedOwner! };
}

function sanitizeFlatObject(value: unknown, omitId: boolean): { ok: true; data: AnyDoc } | { ok: false; message: string } {
  if (!isPlainObject(value)) {
    return { ok: false, message: 'Request body must be a single JSON object' };
  }
  const out: AnyDoc = {};
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key) || key.startsWith('$') || key.includes('.')) {
      return { ok: false, message: 'Unsupported update operator or field name' };
    }
    if (omitId && key === '_id') continue;
    // eslint-disable-next-line security/detect-object-injection
    out[key] = entry;
  }
  return { ok: true, data: out };
}

function validateUpdate(doc: AnyDoc, userRoles: string[]): string | null {
  if (doc.userType && userRoles.indexOf(String(doc.userType)) === -1) return 'userType not valid';
  if (doc.name === '') return 'Name is required';
  return null;
}

class ArtistController extends Controller {
  // Field storing the owning artist/site slug (`artist` on gigs/books, `ownerArtist` on songs).
  protected ownerField = 'artist';

  // When set (e.g. 'song', 'book'), private CRUD enforces AUTH_ROLES[authRouteKey]
  // for legacy/role-based grants and limits any exception strictly to verified SC2RS
  // band ownership (`Bands.ownerUserIds`) or an explicit `<slug>-admin` grant.
  // GigController leaves this null because it runs its own capability/role authorize() gate.
  protected authRouteKey: string | null = null;

  // Legacy default-artist roles permitted to access DEFAULT_ARTIST when no userArtist
  // is set (and, when authRouteKey is set, only when also allowed by AUTH_ROLES).
  protected legacyDefaultRoles: ReadonlySet<string> = LEGACY_DEFAULT_ROLES;

  // Resolve the caller's authorized artist set.
  // - Deleted/missing accounts (`userType === 'none'`) receive no artist grants.
  // - Unrestricted cross-tenant access is reserved strictly for slugless platform
  //   `Developer` operators who also satisfy any configured AUTH_ROLES route gate.
  // - Verified SC2RS band ownership (`Bands.ownerUserIds`) grants access to ONLY
  //   those owned band slugs, independent of legacy AUTH_ROLES.
  // - Account-level `userArtist` assignment: when `authRouteKey` is enforced (songs/books),
  //   artist scope alone (e.g. a gig-only announcer) does NOT confer resource permission;
  //   access requires either an explicit `<slug>-admin` grant or a route-authorized admin role.
  // - The slugless default-artist grant requires an explicit legacy role
  //   (`this.legacyDefaultRoles`) AND any configured AUTH_ROLES[authRouteKey] list.
  //   Passing the route list alone (e.g. an ordinary `User` admitted for band owners)
  //   never makes a caller an owner of the default catalog.
  async resolveArtistAccess(req: AuthRequest): Promise<ArtistAccess> {
    if (req.userType === 'none') {
      return { unrestricted: false, artists: new Set<string>() };
    }

    const rawArtist = typeof req.userArtist === 'string' ? req.userArtist.trim() : '';
    const canonicalUserArtist = rawArtist ? parseOwnerArtist(rawArtist) : null;
    const enforceRouteRole = this.authRouteKey !== null;
    const roleCheck = enforceRouteRole
      ? authUtils.checkRouteRole(req, this.authRouteKey!)
      : { configured: false, allowed: true };

    if (req.userType === 'Developer' && !rawArtist && roleCheck.allowed) {
      return { unrestricted: true };
    }

    const artists = new Set<string>();

    await this.addOwnedBands(req, artists);

    const hasLegacyDefaultRole = typeof req.userType === 'string' && this.legacyDefaultRoles.has(req.userType);
    const hasConfiguredOrLegacyAdminRole = roleCheck.configured
      ? roleCheck.allowed
      : (req.userType === 'Developer' || hasLegacyDefaultRole);

    if (canonicalUserArtist) {
      const isExplicitArtistAdmin = req.userType === `${canonicalUserArtist}-admin`;
      if (!enforceRouteRole || isExplicitArtistAdmin || hasConfiguredOrLegacyAdminRole) {
        artists.add(canonicalUserArtist);
      }
    }

    if (!rawArtist && hasLegacyDefaultRole && roleCheck.allowed) {
      artists.add(DEFAULT_ARTIST);
    }

    return { unrestricted: false, artists };
  }

  private async addOwnedBands(req: AuthRequest, artists: Set<string>): Promise<void> {
    if (typeof req.user !== 'string' || !mongoose.isObjectIdOrHexString(req.user)) return;
    const ownedBands = await Bands.find({ ownerUserIds: new mongoose.Types.ObjectId(req.user) })
      .select('slug').lean().exec() as { slug?: unknown }[];
    for (const band of ownedBands) {
      const slug = typeof band.slug === 'string' ? band.slug.trim().toLowerCase() : '';
      if (isArtistSlug(slug)) artists.add(slug);
    }
  }

  // A failed ownership lookup comes before the caller is known to have any access,
  // so the response never carries the storage error.
  protected requestFailure(res: Response): Response { // eslint-disable-line class-methods-use-this
    return res.status(500).json({ message: 'Request failed' });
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

  // Private single fetch by ID: enforced atomically with the caller's authorized owners.
  async findById(req: Request<{ id: string }>, res: Response): Promise<unknown> {
    if ((req as AuthRequest).userType === 'none') {
      return res.status(401).json({ message: 'Authentication failed' });
    }
    let access: ArtistAccess;
    try { access = await this.resolveArtistAccess(req as AuthRequest); } catch { return this.requestFailure(res); }
    if (access.unrestricted) return super.findById(req, res);
    if (access.artists.size === 0) return res.status(403).json({ message: 'not authorized for this artist' });
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Find id is invalid' });
    let existing: AnyDoc | null;
    try {
      existing = await this.model.findOne({
        _id: req.params.id,
        ...authorizedOwnersFilter(access.artists, this.ownerField),
      });
    } catch (e) {
      return this.readFailure(res, e as Error);
    }
    if (!existing) {
      return res.status(403).json({ message: 'not authorized for this artist' });
    }
    if (existing.password !== null && existing.password !== undefined) existing.password = '';
    return res.status(200).json(existing);
  }

  // Validate a single plain object, normalize/validate owner slug, and stamp ownership.
  async create(req: Request, res: Response): Promise<unknown> {
    if ((req as AuthRequest).userType === 'none') {
      return res.status(401).json({ message: 'Authentication failed' });
    }
    let access: ArtistAccess;
    try { access = await this.resolveArtistAccess(req as AuthRequest); } catch { return this.requestFailure(res); }
    if (!access.unrestricted && access.artists.size === 0) {
      return res.status(403).json({ message: 'not authorized for this artist' });
    }

    const sanitized = sanitizeFlatObject(req.body, true);
    if (!sanitized.ok) return res.status(400).json({ message: sanitized.message });
    const doc = sanitized.data;

    const hasOwner = Object.prototype.hasOwnProperty.call(doc, this.ownerField);
    const rawOwner = doc[this.ownerField];
    const owner = resolveCreateOwner(access, hasOwner, rawOwner);
    if (!owner.ok) return res.status(owner.status).json({ message: owner.message });
    doc[this.ownerField] = owner.targetArtist;

    let created;
    try { created = await this.model.create(doc); } catch (e) {
      return res.status(500).json({ message: (e as Error).message });
    }
    return res.status(201).json(created);
  }

  async findByIdAndUpdate(req: Request<{ id: string }>, res: Response): Promise<unknown> {
    if ((req as AuthRequest).userType === 'none') {
      return res.status(401).json({ message: 'Authentication failed' });
    }
    let access: ArtistAccess;
    try { access = await this.resolveArtistAccess(req as AuthRequest); } catch { return this.requestFailure(res); }
    if (!access.unrestricted && access.artists.size === 0) {
      return res.status(403).json({ message: 'not authorized for this artist' });
    }
    if (!req.params.id || !mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Update id is invalid' });
    }
    const sanitized = sanitizeFlatObject(req.body, true);
    if (!sanitized.ok) return res.status(400).json({ message: sanitized.message });
    const doc = sanitized.data;

    const validationError = validateUpdate(doc, this.userRoles);
    if (validationError) return res.status(400).json({ message: validationError });

    const hasOwner = Object.prototype.hasOwnProperty.call(doc, this.ownerField);
    if (hasOwner) {
      const parsedOwner = parseOwnerArtist(doc[this.ownerField]);
      if (!parsedOwner) return res.status(400).json({ message: 'Invalid artist slug' });
      doc[this.ownerField] = parsedOwner;
    }

    if (!access.unrestricted) {
      return this.updateAuthorized(req.params.id, res, doc, hasOwner, access.artists);
    }

    let updated: AnyDoc | null;
    try {
      updated = await this.model.findOneAndUpdate({ _id: req.params.id }, { $set: doc });
    } catch (e) {
      return res.status(500).json({ message: (e as Error).message });
    }
    if (!updated) return res.status(400).json({ message: 'Id Not Found' });
    if (updated.password !== null && updated.password !== undefined) updated.password = '';
    return res.status(200).json(updated);
  }

  private async updateAuthorized(id: string, res: Response, doc: AnyDoc, hasOwner: boolean, artists: Set<string>): Promise<Response> {
    if (hasOwner && !artists.has(doc[this.ownerField] as string)) {
      return res.status(403).json({ message: 'not authorized for this artist' });
    }
    let updated: AnyDoc | null;
    try {
      updated = await this.model.findOneAndUpdate(
        { _id: id, ...authorizedOwnersFilter(artists, this.ownerField) }, { $set: doc },
      );
    } catch (e) {
      return res.status(500).json({ message: (e as Error).message });
    }
    if (!updated) return res.status(403).json({ message: 'not authorized for this artist' });
    if (updated.password !== null && updated.password !== undefined) updated.password = '';
    return res.status(200).json(updated);
  }

  async findByIdAndDelete(req: Request<{ id: string }>, res: Response): Promise<unknown> {
    if ((req as AuthRequest).userType === 'none') {
      return res.status(401).json({ message: 'Authentication failed' });
    }
    let access: ArtistAccess;
    try { access = await this.resolveArtistAccess(req as AuthRequest); } catch { return this.requestFailure(res); }
    if (!access.unrestricted && access.artists.size === 0) {
      return res.status(403).json({ message: 'not authorized for this artist' });
    }
    if (!req.params.id || !mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'id is invalid' });
    }
    if (!access.unrestricted) {
      let deleted: AnyDoc | null;
      try {
        deleted = await this.model.findOneAndDelete!({
          _id: req.params.id,
          ...authorizedOwnersFilter(access.artists, this.ownerField),
        });
      } catch (e) {
        return res.status(500).json({ message: (e as Error).message });
      }
      if (!deleted) return res.status(403).json({ message: 'not authorized for this artist' });
      return res.status(200).json({ message: `${this.model.Schema.modelName} was deleted successfully` });
    }
    return super.findByIdAndDelete(req, res);
  }

  // Update-by-query (e.g. PUT /book/one). Validates payload shape, requires an
  // unambiguous target artist, rejects conflicting selectors, and constructs `$set` on the server.
  async findOneAndUpdate(req: Request, res: Response): Promise<unknown> {
    if ((req as AuthRequest).userType === 'none') {
      return res.status(401).json({ message: 'Authentication failed' });
    }
    let access: ArtistAccess;
    try { access = await this.resolveArtistAccess(req as AuthRequest); } catch { return this.requestFailure(res); }
    if (!access.unrestricted && access.artists.size === 0) {
      return res.status(403).json({ message: 'not authorized for this artist' });
    }
    const sanitizedBody = sanitizeFlatObject(req.body, true);
    if (!sanitizedBody.ok) return res.status(400).json({ message: sanitizedBody.message });
    const sanitizedQuery = sanitizeFlatObject(req.query || {}, false);
    if (!sanitizedQuery.ok) return res.status(400).json({ message: sanitizedQuery.message });

    const doc = sanitizedBody.data;
    const reqQuery = sanitizedQuery.data;

    const hasQueryOwner = Object.prototype.hasOwnProperty.call(reqQuery, this.ownerField);
    const { [this.ownerField]: rawQueryOwner, ...restQuery } = reqQuery;
    const parsedQueryOwner = parseOwnerArtist(rawQueryOwner);
    if (hasQueryOwner && !parsedQueryOwner) return res.status(400).json({ message: 'Invalid artist slug' });

    const hasBodyOwner = Object.prototype.hasOwnProperty.call(doc, this.ownerField);
    const rawBodyOwner = doc[this.ownerField];
    const parsedBodyOwner = parseOwnerArtist(rawBodyOwner);
    if (hasBodyOwner && !parsedBodyOwner) return res.status(400).json({ message: 'Invalid artist slug' });

    const resolved = resolveFindOneTargetArtist(
      access,
      { present: hasQueryOwner, specified: isSpecifiedValue(hasQueryOwner, rawQueryOwner), parsed: parsedQueryOwner },
      { present: hasBodyOwner, specified: isSpecifiedValue(hasBodyOwner, rawBodyOwner), parsed: parsedBodyOwner },
    );
    if (!resolved.ok) return res.status(resolved.status).json({ message: resolved.message });

    if (!access.unrestricted || hasBodyOwner) {
      doc[this.ownerField] = resolved.targetArtist;
    }

    const query: AnyDoc = { ...restQuery, ...artistOwnershipFilter(resolved.targetArtist, this.ownerField) };

    let updated;
    try { updated = await this.model.findOneAndUpdate(query, { $set: doc }); } catch (e) {
      return res.status(500).json({ message: (e as Error).message });
    }
    if (updated === null || updated === undefined) return res.status(400).json({ message: 'invalid request' });
    return res.status(200).json(updated);
  }
}

export { DEFAULT_ARTIST };
export default ArtistController;
