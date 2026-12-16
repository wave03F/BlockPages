import { RequestHandler, Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/asyncHandler';
import { paginationShape } from '../../lib/pagination';
import { requireRole } from '../../middleware/authenticate';
import { uuidParams, validate } from '../../middleware/validate';
import type { Status } from './users.repo';
import { UpdateUserInput, updateUserSchema, UserService } from './users.service';

const listQuerySchema = z.object({
  ...paginationShape,
  status: z
    .enum(['pending', 'active'], { errorMap: () => ({ message: 'must be pending or active' }) })
    .optional(),
});

export function createUsersRouter(users: UserService, authenticate: RequestHandler): Router {
  const router = Router();
  uuidParams(router, 'userId');
  router.use(authenticate, requireRole('super_admin'));

  router.get(
    '/',
    validate({ query: listQuerySchema }),
    asyncHandler(async (req, res) => {
      const { page, limit, status } = req.query as unknown as {
        page: number;
        limit: number;
        status?: Status;
      };
      res.json(await users.list({ status }, { page, limit }));
    }),
  );

  router.patch(
    '/:userId',
    validate({ body: updateUserSchema }),
    asyncHandler(async (req, res) => {
      res.json(await users.update(req.params.userId!, req.body as UpdateUserInput, req.user!.id));
    }),
  );

  router.post(
    '/:userId/activate',
    asyncHandler(async (req, res) => {
      res.json(await users.activate(req.params.userId!));
    }),
  );

  router.delete(
    '/:userId',
    asyncHandler(async (req, res) => {
      await users.delete(req.params.userId!, req.user!.id);
      res.status(204).end();
    }),
  );

  return router;
}
