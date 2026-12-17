import express from 'express';
import controller from './book-controller.js';
import authUtils, { type AuthRequest } from '../../auth/authUtils.js';
import routeUtils from '../../lib/routeUtils.js';

const router = express.Router();

// ArtistController-guarded book/bio CRUD routes defer AUTH_ROLES evaluation to
// BookController (ArtistController), which enforces deleted-account rejection (401),
// configured AUTH_ROLES.book for legacy grants, and per-artist ownership (403) —
// limiting any exception to verified SC2RS band ownership or `<slug>-admin` grants.
const artistAuth: typeof authUtils = {
  ...authUtils,
  ensureAuthenticated: (req: AuthRequest) => authUtils.ensureAuthenticated(req, { deferRoleCheck: true }),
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
    const action = routeUtils.makeAction(req, res, 'findCheckedOut', controller, artistAuth);
    // eslint-disable-next-line no-void
    void action();
  });

export default router;
