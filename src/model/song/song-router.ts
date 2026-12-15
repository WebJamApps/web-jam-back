import express from 'express';
import controller from './song-controller.js';
import authUtils, { type AuthRequest } from '../../auth/authUtils.js';
import routeUtils from '../../lib/routeUtils.js';

const router = express.Router();

// Private song routes enforce deleted-account rejection (401) and per-artist
// ownership (403) inside ArtistController so SC2RS band owners and artist-scoped
// admins can manage their own catalog without needing legacy AUTH_ROLES entries.
const artistAuth: typeof authUtils = {
  ...authUtils,
  ensureAuthenticated: (req: AuthRequest) => authUtils.ensureAuthenticated(req, { skipRoleCheck: true }),
};

routeUtils.setRoot(router, controller, artistAuth);
routeUtils.byId(router, controller, artistAuth);
export default router;
