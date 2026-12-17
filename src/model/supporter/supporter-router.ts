import express from 'express';
import defaultController, { SupporterController } from './supporter-controller.js';

export function createSupporterRouter(controller: SupporterController = defaultController): express.Router {
  const router = express.Router();

  router.route('/webhook')
    .post((req, res) => { controller.handleWebhook(req, res).catch(() => res.status(500).json({ message: 'Webhook failed' })); })
    .all((_req, res) => { res.set('Allow', 'POST').sendStatus(405); });

  router.route('/membership/attempt')
    .post((req, res) => { controller.createAttempt(req, res).catch(() => res.status(500).json({ message: 'Attempt failed' })); })
    .all((_req, res) => { res.set('Allow', 'POST').sendStatus(405); });

  router.route('/membership/checkout')
    .post((req, res) => { controller.createCheckout(req, res).catch(() => res.status(500).json({ message: 'Checkout failed' })); })
    .all((_req, res) => { res.set('Allow', 'POST').sendStatus(405); });

  router.route('/membership/portal')
    .post((req, res) => { controller.getPortal(req, res).catch(() => res.status(500).json({ message: 'Portal lookup failed' })); })
    .all((_req, res) => { res.set('Allow', 'POST').sendStatus(405); });

  return router;
}

export default createSupporterRouter();
