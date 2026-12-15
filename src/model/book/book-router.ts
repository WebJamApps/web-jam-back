import express from 'express';
import controller from './book-controller.js';
import authUtils, { type AuthRequest } from '../../auth/authUtils.js';
import routeUtils from '../../lib/routeUtils.js';

const router = express.Router();

// ArtistController-guarded book/bio CRUD routes enforce deleted-account rejection (401)
// and per-artist ownership (403) so SC2RS band owners can edit their own bios without
// requiring legacy AUTH_ROLES.book entries.
const artistAuth: typeof authUtils = {
  ...authUtils,
  ensureAuthenticated: (req: AuthRequest) => authUtils.ensureAuthenticated(req, { skipRoleCheck: true }),
};

routeUtils.setRoot(router, controller, artistAuth);
router.route('/one')
  .get((req, res) => { (async () => { await controller.findOne(req, res); })(); })
  .put((req, res) => {
    const action = routeUtils.makeAction(req, res, 'findOneAndUpdate', controller, artistAuth);
    // eslint-disable-next-line no-void
    void action();
  });

routeUtils.byId(router, controller, artistAuth);

router.route('/findcheckedout/:id')
  .get((req, res) => {
    const action = routeUtils.makeAction(req, res, 'findCheckedOut', controller, authUtils);
    // eslint-disable-next-line no-void
    void action();
  });

export default router;
