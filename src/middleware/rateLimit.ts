import rateLimit from 'express-rate-limit';
import { TooManyRequests } from '../lib/errors';

const WINDOW_MS = 15 * 60 * 1000;

/** Counts failed attempts only, per source address. Successful requests are skipped. */
export function createFailedLoginLimiter(limit: number) {
  return rateLimit({
    windowMs: WINDOW_MS,
    limit,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, _res, next) => next(new TooManyRequests()),
  });
}
