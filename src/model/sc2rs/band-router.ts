import express, { type NextFunction, type Request, type Response } from 'express';
import { Error as MongoError, Types, isObjectIdOrHexString } from 'mongoose';
import type { AuthRequest } from '../../auth/authUtils.js';
import { privateAuth } from '../../auth/private-auth.js';
import { artistOwnershipFilter, isArtistSlug } from '../../lib/artist.js';
import Song from '../song/song-schema.js';
import { publicSong } from '../song/public-song.js';
import Bands from './band-schema.js';
import {
  PUBLIC_BAND_FIELDS,
  isValidDomain,
  parseBandCreate,
  parseBandUpdate,
  resolveBookingRouting,
} from './band-input.js';

const router = express.Router();
const missing = { message: 'Artist not found' };
const invalid = { message: 'Invalid artist request' };
const forbidden = { message: 'Not authorized for this artist' };
const conflict = { message: 'Artist has changed or conflicts with an existing record' };

interface BandRecord {
  _id: unknown;
  slug: string;
  displayName: string;
  domains?: string[];
  ownerUserIds?: unknown[];
  bio?: string;
  genres?: string[];
  homeArea?: string;
  services?: Record<string, boolean>;
  bookingDestination?: { email?: string | null; verifiedAt?: Date | null } | null;
  privateNotes?: string;
  version: number;
}

const publicSelect = PUBLIC_BAND_FIELDS.join(' ');
const privateSelect = `${publicSelect} ownerUserIds bookingDestination privateNotes version`;

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

function isPlatformAdmin(req: AuthRequest): boolean {
  return req.userType === 'Developer' && !req.userArtist;
}

function ownerFilter(req: AuthRequest): Record<string, unknown> | null {
  if (isPlatformAdmin(req)) return {};
  const branches: Record<string, unknown>[] = [];
  if (isObjectIdOrHexString(req.user)) branches.push({ ownerUserIds: new Types.ObjectId(req.user) });
  const scoped = typeof req.userArtist === 'string' ? req.userArtist.trim().toLowerCase() : '';
  if (isArtistSlug(scoped) && req.userType === `${scoped}-admin`) branches.push({ slug: scoped });
  if (branches.length === 0) return null;
  return branches.length === 1 ? branches[0] : { $or: branches };
}

function toPublicBand(record: BandRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {
    _id: record._id,
    slug: record.slug,
    displayName: record.displayName,
    domains: record.domains ?? [],
    genres: record.genres ?? [],
    services: record.services ?? {},
  };
  if (record.bio !== undefined) out.bio = record.bio;
  if (record.homeArea !== undefined) out.homeArea = record.homeArea;
  return out;
}

function toPrivateBand(record: BandRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...toPublicBand(record),
    ownerUserIds: (record.ownerUserIds ?? []).map(String),
    bookingRouting: resolveBookingRouting(record.bookingDestination),
    version: record.version,
  };
  if (record.privateNotes !== undefined) out.privateNotes = record.privateNotes;
  return out;
}

// Public routes project only public site/profile fields at the MongoDB boundary
// and match strictly by exact canonical slug or domain — never substring or display name.
router.get('/public/bands', async (req, res) => {
  const filter: Record<string, unknown> = {};
  if (req.query.slug !== undefined) {
    const slug = typeof req.query.slug === 'string' ? req.query.slug.trim().toLowerCase() : '';
    if (!isArtistSlug(slug)) return res.json([]);
    filter.slug = slug;
  }
  if (req.query.domain !== undefined) {
    if (!isValidDomain(req.query.domain)) return res.json([]);
    filter.domains = req.query.domain.trim().toLowerCase();
  }
  const records = await Bands.find(filter).select(publicSelect).sort({ slug: 1, _id: 1 }).lean();
  return res.json(records.map((record) => toPublicBand(record as unknown as BandRecord)));
});

router.get('/public/bands/:slug', async (req, res) => {
  const slug = req.params.slug.trim().toLowerCase();
  if (!isArtistSlug(slug)) return res.status(404).json(missing);
  const record = await Bands.findOne({ slug }).select(publicSelect).lean();
  if (!record) return res.status(404).json(missing);
  return res.json(toPublicBand(record as unknown as BandRecord));
});

// Public site catalog for one managed artist: always scoped by Song.ownerArtist,
// never by Song.artist (performance credit) or guest performer lists.
router.get('/public/bands/:slug/catalog', async (req, res) => {
  const slug = req.params.slug.trim().toLowerCase();
  if (!isArtistSlug(slug)) return res.status(404).json(missing);
  const exists = await Bands.exists({ slug });
  if (!exists) return res.status(404).json(missing);
  const songs = await Song.find(artistOwnershipFilter(slug, 'ownerArtist'))
    .sort({ orderBy: 1, title: 1, _id: 1 })
    .lean();
  return res.json(songs.map((song) => publicSong(song as unknown as Record<string, unknown>)));
});

router.param('id', (_req, res, next, id: string) => {
  if (isObjectIdOrHexString(id)) next();
  else res.status(404).json(missing);
});

router.use('/bands', privateAuth, (req: AuthRequest, res, next) => {
  // A deleted account can still have a valid signature until the login expires.
  if (req.userType === 'none' || !isObjectIdOrHexString(req.user)) {
    res.status(401).json({ message: 'Authentication failed' });
    return;
  }
  next();
});

router.get('/bands', async (req: AuthRequest, res) => {
  const filter = ownerFilter(req);
  if (!filter) return res.json([]);
  const records = await Bands.find(filter).select(privateSelect).sort({ slug: 1, _id: 1 }).lean();
  return res.json(records.map((record) => toPrivateBand(record as unknown as BandRecord)));
});

router.post('/bands', async (req: AuthRequest, res) => {
  if (!isPlatformAdmin(req)) return res.status(403).json(forbidden);
  const parsed = parseBandCreate(req.body);
  if (!parsed.ok) return res.status(parsed.status).json(invalid);
  const { data } = parsed;

  const conflictClauses: Record<string, unknown>[] = [{ slug: data.slug }];
  if (data.domains.length > 0) conflictClauses.push({ domains: { $in: data.domains } });
  if (await Bands.exists({ $or: conflictClauses })) return res.status(409).json(conflict);

  const bookingDestination = data.bookingEmail
    ? { email: data.bookingEmail, ...(data.bookingVerified ? { verifiedAt: new Date() } : {}) }
    : undefined;
  const created = await Bands.create({
    slug: data.slug,
    displayName: data.displayName,
    domains: data.domains,
    ownerUserIds: data.ownerUserIds.map((id) => new Types.ObjectId(id)),
    bio: data.bio,
    genres: data.genres,
    homeArea: data.homeArea,
    services: data.services,
    bookingDestination,
    privateNotes: data.privateNotes,
  });
  return res.status(201).json(toPrivateBand(created.toObject() as unknown as BandRecord));
});

router.get('/bands/:id', async (req: AuthRequest, res) => {
  const filter = ownerFilter(req);
  if (!filter) return res.status(404).json(missing);
  const record = await Bands.findOne({ _id: req.params.id, ...filter }).select(privateSelect).lean();
  if (!record) return res.status(404).json(missing);
  return res.json(toPrivateBand(record as unknown as BandRecord));
});

router.get('/bands/:id/booking-destination', async (req: AuthRequest, res) => {
  const filter = ownerFilter(req);
  if (!filter) return res.status(404).json(missing);
  const record = await Bands.findOne({ _id: req.params.id, ...filter }).select('slug bookingDestination').lean();
  if (!record) return res.status(404).json(missing);
  return res.json({
    bandId: String(record._id),
    slug: record.slug,
    ...resolveBookingRouting(record.bookingDestination),
  });
});

router.put('/bands/:id', async (req: AuthRequest, res) => {
  const admin = isPlatformAdmin(req);
  const parsed = parseBandUpdate(req.body, admin);
  if (!parsed.ok) return res.status(parsed.status).json(parsed.status === 403 ? forbidden : invalid);
  const filter = ownerFilter(req);
  if (!filter) return res.status(404).json(missing);
  const record = await Bands.findOne({ _id: req.params.id, ...filter });
  if (!record) return res.status(404).json(missing);

  const { data } = parsed;
  if (record.version !== data.version) return res.status(409).json(conflict);
  if (data.domains && data.domains.length > 0) {
    const domainTaken = await Bands.exists({ _id: { $ne: record._id }, domains: { $in: data.domains } });
    if (domainTaken) return res.status(409).json(conflict);
  }

  const prevEmail = record.bookingDestination?.email;
  const prevVerifiedAt = record.bookingDestination?.verifiedAt;
  let nextBooking: { email: string; verifiedAt?: Date } | undefined;
  if (data.bookingEmail) {
    let verifiedAt: Date | undefined;
    if (admin && data.bookingVerified !== undefined) {
      verifiedAt = data.bookingVerified ? (prevEmail === data.bookingEmail && prevVerifiedAt ? prevVerifiedAt : new Date()) : undefined;
    } else if (prevEmail === data.bookingEmail && prevVerifiedAt) {
      verifiedAt = prevVerifiedAt;
    }
    nextBooking = { email: data.bookingEmail, ...(verifiedAt ? { verifiedAt } : {}) };
  }

  record.$where = { version: data.version };
  record.displayName = data.displayName;
  record.bio = data.bio;
  record.genres = data.genres;
  record.homeArea = data.homeArea;
  record.services = data.services;
  record.privateNotes = data.privateNotes;
  record.bookingDestination = nextBooking;
  if (data.domains !== undefined) record.domains = data.domains;
  if (data.ownerUserIds !== undefined) record.ownerUserIds = data.ownerUserIds.map((id) => new Types.ObjectId(id));
  record.version++;
  await record.save();
  return res.json(toPrivateBand(record.toObject() as unknown as BandRecord));
});

router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  const code = (error as { code?: number })?.code;
  if (error instanceof MongoError.ValidationError) res.status(400).json(invalid);
  else if (error instanceof MongoError.VersionError || error instanceof MongoError.DocumentNotFoundError || code === 11000) {
    res.status(409).json(conflict);
  } else {
    next(error);
  }
});

export default router;
