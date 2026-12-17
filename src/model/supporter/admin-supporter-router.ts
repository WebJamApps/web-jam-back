import express, { type NextFunction, type Response } from 'express';
import type { AuthRequest } from '#src/auth/authUtils.js';
import { privateAuth } from '#src/auth/private-auth.js';
import defaultController, { SupporterController } from './supporter-controller.js';

const ADMIN_ROLES = new Set(['Developer', 'JaM-admin']);

function requireSupporterAdmin(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!ADMIN_ROLES.has(req.userType ?? '')) {
    res.status(403).json({ message: 'Forbidden' });
    return;
  }
  next();
}

export function createAdminSupporterRouter(controller: SupporterController = defaultController): express.Router {
  const router = express.Router();

  router.use(privateAuth, requireSupporterAdmin);

  router.route('/memberships')
    .get((req, res) => { controller.listMemberships(req, res).catch(() => res.status(500).json({ message: 'Request failed' })); });

  router.route('/memberships/reconcile-email')
    .post((req, res) => { controller.reconcileEmail(req, res).catch(() => res.status(500).json({ message: 'Request failed' })); });

  router.route('/memberships/:subscriptionId/reconcile')
    .post((req, res) => {
      controller.reconcileSubscription(req, res).catch(() => res.status(500).json({ message: 'Request failed' }));
    });

  return router;
}

export default createAdminSupporterRouter();
