import { RequestHandler } from 'express';
import { Forbidden, Unauthorized } from '../lib/errors';
import type { AuthService } from '../modules/auth/auth.service';
import type { Role } from '../modules/users/users.repo';

/** Extracts the token from `Authorization: Bearer <jwt>`. */
function bearerToken(header: string | undefined): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return match ? match[1]! : null;
}

/** Verifies the JWT and attaches the user as stored in the database to `req.user`. */
export function createAuthenticate(auth: AuthService): RequestHandler {
  return async (req, _res, next) => {
    try {
      const token = bearerToken(req.headers.authorization);
      if (!token) throw new Unauthorized();
      req.user = await auth.verifyToken(token);
      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * For endpoints that anonymous visitors may also call. Without an
 * `Authorization` header the request continues with no user; a header that is
 * present must carry a valid token, otherwise the response is 401.
 */
export function createOptionalAuthenticate(auth: AuthService): RequestHandler {
  return async (req, _res, next) => {
    try {
      if (req.headers.authorization === undefined) return next();
      const token = bearerToken(req.headers.authorization);
      if (!token) throw new Unauthorized();
      req.user = await auth.verifyToken(token);
      next();
    } catch (error) {
      next(error);
    }
  };
}

/** Must run after `authenticate`. */
export function requireRole(role: Role): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) return next(new Unauthorized());
    next(req.user.role === role ? undefined : new Forbidden());
  };
}
