import express from 'express';
import controller from './song-controller.js';
import authUtils, { type AuthRequest } from '../../auth/authUtils.js';
import routeUtils from '../../lib/routeUtils.js';

const router = express.Router();

// Private song routes defer AUTH_ROLES evaluation to SongController (ArtistController),
// which enforces deleted-account rejection (401), configured AUTH_ROLES.song for legacy
// grants, and per-artist ownership (403) — limiting any AUTH_ROLES exception strictly to
// verified SC2RS band ownership or an explicit `<slug>-admin` artist-admin grant.
const artistAuth: typeof authUtils = {
  ...authUtils,
  ensureAuthenticated: (req: AuthRequest) => authUtils.ensureAuthenticated(req, { deferRoleCheck: true }),
};

routeUtils.setRoot(router, controller, artistAuth);
routeUtils.byId(router, controller, artistAuth);
export default router;
