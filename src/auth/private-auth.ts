import type { NextFunction, Request, Response } from 'express';
import authUtils, { AuthLookupError } from './authUtils.js';
import { reportFailure } from '../lib/private-errors.js';

export async function privateAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await authUtils.ensureAuthenticated(req);
  } catch (error) {
    const lookup = error instanceof AuthLookupError;
    reportFailure('authentication', lookup ? 'storage' : 'invalid');
    res.status(lookup ? 500 : 401).json({ message: 'Authentication failed' });
    return;
  }
  next();
}
