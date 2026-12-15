import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import { Request, Response } from 'express';
import ArtistController, { DEFAULT_ARTIST, type ArtistAccess } from '../../lib/artist-controller.js';
import { artistOwnershipFilter, normalizeArtist } from '../../lib/artist.js';
import type { AuthRequest as BaseAuthRequest } from '../../auth/authUtils.js';
import gigModel from './gig-facade.js';
import { Icontroller } from '../../lib/routeUtils.js';
import userModel from '../user/user-facade.js';
import { htmlCaptionToText } from '#src/lib/caption-text.js';
import {
  getFacebookPage, getInstagramKey, publishToFacebookPage, publishToInstagram, type InstagramTag, type InstagramOptions,
} from '#src/lib/meta-publish.js';
import { fetchAndProcessAnnounceImage } from '../../lib/announce-image.js';
import { isFacebookPageId, isInstagramUsername } from '#src/lib/instagram-fields.js';

// Role fallback for human admins who authorize by role (no privileges array).
// Mirrors TemplateController/VenueController/PromoController (#819/#822).
const ALLOWED_ROLES = ['JaM-admin', 'Developer'];
const GIG_ANNOUNCE_CAPS = ['gig:announce'];
const GIG_CREATE_CAPS = ['gig:create', 'tour:create'];
const GIG_EDIT_CAPS = ['gig:edit', 'tour:edit'];
const GIG_DELETE_CAPS = ['gig:delete', 'tour:delete'];
const NOT_CONFIGURED = 'Instagram announce is not configured';

interface AuthedUser { userType?: string; artist?: string; privileges?: string[] }
type AuthRequest = BaseAuthRequest;
type AuthIdRequest = Request<{ id: string }> & Pick<BaseAuthRequest, 'user' | 'userType' | 'userArtist' | 'userPrivileges'>;
type AuthzError = { status: number; message: string };
type AuthzResult = AuthzError | null;

interface AnnounceBody {
  announcementId?: unknown;
  caption?: string;
  imageUrl?: unknown;
  userTags?: unknown;
  collaborators?: unknown;
  locationId?: unknown;
}

interface GigDoc {
  _id?: unknown;
  artist?: string;
  announceImageUrl?: string;
  promoImageUrl?: string;
}

function readInstagramOptions(body: AnnounceBody): InstagramOptions | { error: string } {
  const collaborators = body.collaborators === undefined ? [] : body.collaborators;
  if (!Array.isArray(collaborators) || collaborators.length > 3 || collaborators.some((name) => !isInstagramUsername(name))) {
    return { error: 'collaborators must contain at most three Instagram usernames without @' };
  }
  if (body.locationId !== undefined && body.locationId !== '' && !isFacebookPageId(body.locationId)) {
    return { error: 'locationId must contain 1 to 20 digits' };
  }
  return { collaborators, locationId: isFacebookPageId(body.locationId) ? body.locationId : undefined };
}

function isAnnouncementId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{1,64}$/.test(value);
}

// Privilege-first, role-fallback gate (mirrors VenueController/TemplateController).
function checkAccess(user: AuthedUser, required: string[]): AuthzResult {
  const privileges = user.privileges || [];
  if (privileges.length) {
    if (!privileges.some((p) => required.indexOf(p) !== -1)) {
      return { status: 403, message: `missing ${required.join('/')} capability` };
    }
    return null;
  }
  if (ALLOWED_ROLES.indexOf(user.userType || '') === -1) {
    return { status: 403, message: `not authorized for ${required.join('/')}` };
  }
  return null;
}

// Backend's own public base URL (mirrors subscriber-controller's/promo-
// controller's selfBaseUrl) — used to build the default promo image's public
// URL, since Meta's Graph API needs an absolute, publicly-fetchable one.
function selfBaseUrl(req: Request): string {
  const proto = process.env.NODE_ENV === 'production' ? /* istanbul ignore next */ 'https' : req.protocol;
  return `${proto}://${req.get('host') ?? ''}`;
}

function isValidHttpUrl(str: unknown): str is string {
  if (typeof str !== 'string' || !str) return false;
  try {
    const url = new URL(str);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

// Resolve the bundled default promo image (Josh & Maria's template footer
// photo, reused here as the announce-endpoint's image-of-last-resort) on
// disk. Mirrors template-controller's/outreach-controller's
// resolveFooterAsset — the compiled controller runs from build/, where
// copy:assets places the jpg; fall back to the source tree so an un-copied
// dev build still finds it.
function resolveDefaultPromoAsset(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../template/assets', 'footer-josh-maria.jpg'),
    path.resolve(process.cwd(), 'src/model/template/assets', 'footer-josh-maria.jpg'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || /* istanbul ignore next */ null;
}

// Gigs are shared across artists (#885): reads scope by ?artist=, writes stamp
// the artist and respect artist-scoped admins.
class GigController extends ArtistController {
  // Load the token's user, then apply the access gate. The routes run
  // ensureAuthenticated first (valid token -> req.user); this adds
  // authorization on top, same pattern as TemplateController/VenueController.
  async authorize(req: AuthRequest, required: string[]): Promise<AuthzResult> { // eslint-disable-line class-methods-use-this
    let user: AuthedUser | null;
    try { user = await userModel.findById(req.user || '') as unknown as AuthedUser | null; } catch (e) {
      return { status: 500, message: (e as Error).message };
    }
    if (!user) return { status: 401, message: 'user not found' };
    if (req.userType === undefined && user.userType !== undefined) req.userType = user.userType;
    if (req.userArtist === undefined && user.artist !== undefined) req.userArtist = user.artist;
    if (req.userPrivileges === undefined && Array.isArray(user.privileges)) req.userPrivileges = user.privileges;
    return checkAccess(user, required);
  }

  async create(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, GIG_CREATE_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    return super.create(req, res);
  }

  async findByIdAndUpdate(req: AuthIdRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, GIG_EDIT_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    return super.findByIdAndUpdate(req, res);
  }

  async findByIdAndDelete(req: AuthIdRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, GIG_DELETE_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    return super.findByIdAndDelete(req, res);
  }

  // GET /gig/promo-default.jpg — public, no auth (#962). Serves the bundled
  // default promo image so Meta's Graph API can fetch a public URL for it
  // when a gig has neither an explicit imageUrl nor its own promoImageUrl.
  async getDefaultPromoImage(_req: Request, res: Response): Promise<unknown> { // eslint-disable-line class-methods-use-this
    const assetPath = resolveDefaultPromoAsset();
    if (!assetPath) return res.status(404).json({ message: 'default promo image not found' });
    return res.sendFile(assetPath);
  }

  // GET /gig/:id/announce-image.jpg and /gig/:id/announce-image/:stamp.jpg —
  // public, no auth (#1202). Serves the gig's announce image converted to JPEG
  // and padded to an allowed Instagram aspect ratio (4:5 to 1.91:1) without
  // cropping. The stamp is never read (#1252).
  async getAnnounceImage(req: Request<{ id: string }>, res: Response): Promise<unknown> {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ message: 'gig not found' });
    }

    let gig: GigDoc | null;
    try {
      gig = await this.model.findById(req.params.id) as unknown as GigDoc | null;
    } catch (e) {
      return res.status(500).json({ message: (e as Error).message });
    }
    if (!gig) return res.status(404).json({ message: 'gig not found' });

    const sourceUrl = gig.announceImageUrl
      || gig.promoImageUrl
      || `${selfBaseUrl(req)}/gig/promo-default.jpg`;

    try {
      const jpegBuffer = await fetchAndProcessAnnounceImage(sourceUrl, resolveDefaultPromoAsset());
      res.type('image/jpeg');
      return res.send(jpegBuffer);
    } catch {
      return res.status(502).json({ message: 'source image could not be fetched or read' });
    }
  }

  // Publish the approved caption and picture. A request without an announcementId comes
  // from a preview that names only the Josh Sherman Instagram, so it posts only there.
  // With one, the duo's Facebook Page gets its own post at the same time (#1255).
  async announce(req: AuthIdRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req, GIG_ANNOUNCE_CAPS);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: 'Find id is invalid' });

    const body = (req.body || {}) as AnnounceBody;
    if (typeof body.caption !== 'string' || !body.caption.trim()) return res.status(400).json({ message: 'caption is required' });

    const { announcementId } = body;
    if (announcementId !== undefined && !isAnnouncementId(announcementId)) {
      return res.status(400).json({ message: 'announcementId must be 1 to 64 letters, digits, hyphens or underscores' });
    }
    const usernames = body.userTags ?? [];
    if (!Array.isArray(usernames) || usernames.length > 2
      || usernames.some((name) => name !== '' && !isInstagramUsername(name))) {
      return res.status(400).json({ message: 'userTags must contain at most two Instagram usernames without @' });
    }
    const instagramOptions = readInstagramOptions(body);
    if ('error' in instagramOptions) return res.status(400).json({ message: instagramOptions.error });
    if (body.imageUrl !== undefined && !isValidHttpUrl(body.imageUrl)) {
      return res.status(400).json({ message: 'imageUrl must be a valid http or https URL' });
    }
    const tags: InstagramTag[] = usernames.flatMap((username: string, index: number) => (
      username ? [{ username, x: index === 0 ? 0.25 : 0.75, y: 0.85 }] : []
    ));
    let access: ArtistAccess;
    try { access = await this.resolveArtistAccess(req as AuthRequest); } catch (e) {
      return res.status(500).json({ message: (e as Error).message });
    }
    let gig: GigDoc | null;
    try { gig = await this.model.findById(req.params.id) as unknown as GigDoc | null; } catch (e) {
      return res.status(500).json({ message: (e as Error).message });
    }
    if (!gig) {
      if (!access.unrestricted && access.artists.size === 0) {
        return res.status(403).json({ message: 'not authorized for this artist' });
      }
      return res.status(400).json({ message: 'nothing found with id provided' });
    }
    const gigOwner = normalizeArtist(gig.artist);
    if (!access.unrestricted && !access.artists.has(gigOwner)) {
      return res.status(403).json({ message: 'not authorized for this artist' });
    }
    // Global Meta credentials belong exclusively to the default duo account.
    // Refuse non-default artists before touching announceImageUrl or either publisher.
    if (gigOwner !== DEFAULT_ARTIST) {
      return res.status(500).json({ message: 'Social announce is not configured for this artist' });
    }
    const key = getInstagramKey();
    const page = announcementId ? getFacebookPage() : null;
    if (!key && !page) return res.status(500).json({ message: NOT_CONFIGURED });

    const scopedFilter = { _id: req.params.id, ...artistOwnershipFilter(DEFAULT_ARTIST, this.ownerField) };
    const imageUrl = body.imageUrl || gig.promoImageUrl || `${selfBaseUrl(req)}/gig/promo-default.jpg`;
    let savedGig: unknown;
    try {
      savedGig = await this.model.findOneAndUpdate(scopedFilter, { announceImageUrl: imageUrl });
    } catch {
      return res.status(500).json({ message: 'Announce image could not be saved' });
    }
    if (!savedGig) {
      return res.status(403).json({ message: 'not authorized for this artist' });
    }
    const captionText = htmlCaptionToText(body.caption);
    // A new address for every announcement, so Meta cannot post a copy it kept from
    // an earlier fetch of this gig (#1252).
    const publicImageUrl = `${selfBaseUrl(req)}/gig/${req.params.id}/announce-image/${Date.now()}.jpg`;
    // Neither post waits on the other, and neither call throws.
    const [instagram, facebook] = await Promise.all([
      key ? publishToInstagram(captionText, publicImageUrl, tags, key, instagramOptions) : { ok: false, error: NOT_CONFIGURED },
      announcementId ? publishToFacebookPage(captionText, publicImageUrl, page, instagramOptions.locationId) : null,
    ]);
    if (instagram.ok || facebook?.state === 'posted') {
      // A stamp failure must not invite a duplicate post by hiding publish success.
      const at = new Date();
      try {
        await this.model.findOneAndUpdate(scopedFilter, {
          $set: { announcedAt: at }, $push: { announcements: { at, imageUrl } },
        });
      } catch { /* ignore */ }
    }

    return res.status(200).json(facebook ? { announcementId, instagram, facebook } : { instagram });
  }
}

export default new GigController(gigModel) as unknown as Icontroller;
