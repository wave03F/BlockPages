import { RequestHandler, Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/asyncHandler';
import { paginationShape } from '../../lib/pagination';
import { boundedText } from '../../lib/text';
import { PagePermission } from '../../middleware/pagePermission';
import { uuidParams, validate } from '../../middleware/validate';
import { PageService } from './pages.service';

export const titleSchema = boundedText(1, 200, 'title');

const titleBodySchema = z.object({ title: titleSchema });
const listQuerySchema = z.object(paginationShape);
const shareSchema = z.object({
  role: z.enum(['editor', 'viewer'], {
    errorMap: () => ({ message: 'must be editor or viewer' }),
  }),
});
const publishSchema = z.object({
  published: z.boolean({
    required_error: 'is required',
    invalid_type_error: 'must be a boolean',
  }),
});

export function createPagesRouter(
  pages: PageService,
  authenticate: RequestHandler,
  pagePermission: PagePermission,
): Router {
  const router = Router();
  uuidParams(router, 'pageId', 'userId');
  router.use(authenticate);

  router.post(
    '/',
    validate({ body: titleBodySchema }),
    asyncHandler(async (req, res) => {
      res.status(201).json(await pages.create(req.user!, req.body.title));
    }),
  );

  router.get(
    '/',
    validate({ query: listQuerySchema }),
    asyncHandler(async (req, res) => {
      const { page, limit } = req.query as unknown as { page: number; limit: number };
      res.json(await pages.list(req.user!, { page, limit }));
    }),
  );

  router.get(
    '/:pageId',
    pagePermission('read'),
    asyncHandler(async (req, res) => {
      res.json(await pages.getWithTree(req.access!));
    }),
  );

  router.patch(
    '/:pageId',
    pagePermission('edit'),
    validate({ body: titleBodySchema }),
    asyncHandler(async (req, res) => {
      res.json(await pages.rename(req.access!.page.id, req.body.title));
    }),
  );

  router.delete(
    '/:pageId',
    pagePermission('delete'),
    asyncHandler(async (req, res) => {
      await pages.delete(req.access!.page.id);
      res.status(204).end();
    }),
  );

  router.get(
    '/:pageId/shares',
    pagePermission('share'),
    asyncHandler(async (req, res) => {
      res.json(await pages.listShares(req.access!.page.id));
    }),
  );

  router.put(
    '/:pageId/shares/:userId',
    pagePermission('share'),
    validate({ body: shareSchema }),
    asyncHandler(async (req, res) => {
      res.json(await pages.share(req.access!, req.params.userId!, req.body.role));
    }),
  );

  router.delete(
    '/:pageId/shares/:userId',
    pagePermission('share'),
    asyncHandler(async (req, res) => {
      await pages.unshare(req.access!.page.id, req.params.userId!);
      res.status(204).end();
    }),
  );

  router.put(
    '/:pageId/publish',
    pagePermission('publish'),
    validate({ body: publishSchema }),
    asyncHandler(async (req, res) => {
      res.json(await pages.setPublished(req.access!.page.id, req.body.published));
    }),
  );

  return router;
}

/** Anonymous, read-only access to published pages. */
export function createPublicRouter(pages: PageService): Router {
  const router = Router();
  uuidParams(router, 'pageId');

  router.get(
    '/pages/:pageId',
    asyncHandler(async (req, res) => {
      res.json(await pages.getPublic(req.params.pageId!));
    }),
  );

  return router;
}
