import { RequestHandler, Router } from 'express';
import { asyncHandler } from '../../lib/asyncHandler';
import { validate } from '../../middleware/validate';
import { toPublicUser } from '../users/users.repo';
import { AuthService, LoginInput, loginSchema, RegisterInput, registerSchema } from './auth.service';

export function createAuthRouter(
  auth: AuthService,
  authenticate: RequestHandler,
  failedLoginLimiter: RequestHandler,
): Router {
  const router = Router();

  router.post(
    '/register',
    validate({ body: registerSchema }),
    asyncHandler(async (req, res) => {
      res.status(201).json(await auth.register(req.body as RegisterInput));
    }),
  );

  router.post(
    '/login',
    failedLoginLimiter,
    validate({ body: loginSchema }),
    asyncHandler(async (req, res) => {
      res.json(await auth.login(req.body as LoginInput));
    }),
  );

  router.get('/me', authenticate, (req, res) => {
    res.json(toPublicUser(req.user!));
  });

  return router;
}
