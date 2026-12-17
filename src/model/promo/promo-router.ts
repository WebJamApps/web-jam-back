import express from 'express';
import controller from './promo-controller.js';
import { privateAuth } from '../../auth/private-auth.js';

const router = express.Router();

router.post('/gig/email', privateAuth, (req, res) => controller.sendGigEmail(req, res));

export default router;
