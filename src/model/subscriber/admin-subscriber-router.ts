import express from 'express';
import controller from './subscriber-controller.js';
import { privateAuth } from '../../auth/private-auth.js';

const router = express.Router();

// Keep the /admin role check, without passing authentication errors to clients.
router.route('/')
  .get(privateAuth, (req, res) => controller.find(req, res))
  .post(privateAuth, (req, res) => controller.create(req, res));

router.route('/:id')
  .get(privateAuth, (req, res) => controller.findById(req, res))
  .put(privateAuth, (req, res) => controller.findByIdAndUpdate(req, res))
  .delete(privateAuth, (req, res) => controller.findByIdAndDelete(req, res));

export default router;
