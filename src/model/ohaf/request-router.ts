import express, { type NextFunction, type Request, type Response } from 'express';
import { Error as MongoError, isObjectIdOrHexString } from 'mongoose';
import type { AuthRequest } from '../../auth/authUtils.js';
import { privateAuth } from '../../auth/private-auth.js';
import Requests from './request-schema.js';
import { isSubmission, listingFields, validListing } from './request-input.js';

const router = express.Router();
const missing = { message: 'Request not found' };
const invalid = { message: 'Invalid request' };
const conflict = { message: 'Request has changed or is complete' };

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.param('id', (_req, res, next, id: string) => {
  if (isObjectIdOrHexString(id)) next();
  else res.status(404).json(missing);
});

router.use('/requests', privateAuth, (req: AuthRequest, res, next) => {
  // A deleted account can still have a valid signature until the login expires.
  if (req.userType === 'none' || !isObjectIdOrHexString(req.user)) {
    res.status(401).json({ message: 'Authentication failed' });
    return;
  }
  next();
});

const ownerFields = 'kind charityName listing privateDetails version reviewStatus acceptedCount completedAt';

router.get('/requests', async (req: AuthRequest, res) => {
  res.json(await Requests.find({ ownerId: req.user }).sort({ createdAt: -1, _id: -1 }).select(ownerFields).lean());
});

router.get('/requests/:id', async (req: AuthRequest, res) => {
  const record = await Requests.findOne({ _id: req.params.id, ownerId: req.user }).select(ownerFields).lean();
  if (!record) return res.status(404).json(missing);
  return res.json(record);
});

router.post('/requests', async (req: AuthRequest, res) => {
  const body: unknown = req.body;
  if (!isSubmission(body)) return res.status(400).json(invalid);
  const record = await Requests.create({ ...body, ownerId: req.user });
  return res.status(201).json({ _id: record._id, version: record.version, reviewStatus: record.reviewStatus });
});

// Replace only the owner's submission. The review and matching handlers
// alone control the approved snapshot, accepted count and completion.
router.put('/requests/:id', async (req: AuthRequest, res) => {
  const { version, ...body } = req.body ?? {};
  if (!isSubmission(body) || !Number.isSafeInteger(version) || version < 1) return res.status(400).json(invalid);
  const record = await Requests.findOne({ _id: req.params.id, ownerId: req.user });
  if (!record) return res.status(404).json(missing);
  if (record.kind !== body.kind) return res.status(400).json(invalid);
  if (record.version !== version || record.completedAt) return res.status(409).json(conflict);
  record.$where = { ownerId: record.ownerId, version, completedAt: null };
  record.listing = body.listing;
  record.privateDetails = body.privateDetails;
  record.charityName = body.charityName;
  record.reviewStatus = 'pending';
  record.version++;
  await record.save();
  return res.json({ _id: record._id, version: record.version, reviewStatus: record.reviewStatus });
});

// Both public routes project only reviewed fields at the database boundary.
// Never fall back to the submission, even for an incomplete review record.
async function opportunities(id?: string) {
  const records = await Requests.find({
    ...(id ? { _id: id } : {}),
    'published.reviewerId': { $type: 'objectId' },
    'published.approvedAt': { $type: 'date' },
    'published.version': { $gte: 1 },
    completedAt: null,
  }).sort({ 'published.approvedAt': -1, _id: -1 })
    .select(['acceptedCount', ...listingFields.map(field => `published.listing.${field}`)])
    .lean();
  return records.flatMap(({ _id, published, acceptedCount }) => {
    const listing = published?.listing;
    if (!validListing(listing) || !Number.isSafeInteger(acceptedCount) || acceptedCount < 0) return [];
    const remaining = Math.max(0, listing.volunteersNeeded - acceptedCount);
    return [{ _id, ...listing, remaining, filled: remaining === 0 }];
  });
}

router.get('/opportunities', async (_req, res) => {
  res.json(await opportunities());
});

router.get('/opportunities/:id', async (req, res) => {
  const [listing] = await opportunities(req.params.id);
  if (!listing) return res.status(404).json(missing);
  return res.json(listing);
});

router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof MongoError.ValidationError) res.status(400).json(invalid);
  else if (error instanceof MongoError.VersionError || error instanceof MongoError.DocumentNotFoundError) res.status(409).json(conflict);
  else next(error);
});

export default router;
