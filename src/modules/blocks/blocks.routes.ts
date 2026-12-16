import { RequestHandler, Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/asyncHandler';
import { BLOCK_TYPES } from '../../lib/blockSchemas';
import { PreconditionRequired, ValidationError } from '../../lib/errors';
import { paginationShape } from '../../lib/pagination';
import { isUuid } from '../../lib/text';
import { PagePermission } from '../../middleware/pagePermission';
import { uuidParams, validate } from '../../middleware/validate';
import { BlockService } from './blocks.service';

const identifier = z
  .string({ required_error: 'is required', invalid_type_error: 'must be a string' })
  .refine(isUuid, { message: 'must be a valid identifier' });

export const placementSchema = z.discriminatedUnion(
  'type',
  [
    z.object({ type: z.literal('top') }).strict(),
    z.object({ type: z.literal('after'), referenceBlockId: identifier }).strict(),
    z.object({ type: z.literal('inside'), referenceBlockId: identifier }).strict(),
  ],
  { errorMap: () => ({ message: 'must be an object with type top, after or inside' }) },
);

const version = z
  .number({ required_error: 'is required', invalid_type_error: 'must be a positive integer' })
  .int('must be a positive integer')
  .min(1, 'must be a positive integer');

const createSchema = z
  .object({
    type: z.enum(BLOCK_TYPES, {
      errorMap: () => ({ message: `must be one of ${BLOCK_TYPES.join(', ')}` }),
    }),
    data: z.unknown(),
    placement: placementSchema.optional(),
  })
  .strict();

const updateSchema = z.object({ data: z.unknown(), version }).strict();

const moveSchema = z
  .object({ version, targetPageId: identifier.optional(), placement: placementSchema })
  .strict();

const historyQuerySchema = z.object(paginationShape);

/**
 * Checks that run before body validation on version-carrying requests: the
 * block type is immutable (Req 11.3) and a missing version is 428 (Req 15.3).
 */
function versionPrecondition(options: { rejectType: boolean }): RequestHandler {
  return (req, _res, next) => {
    const body: unknown = req.body;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      if (options.rejectType && 'type' in body) {
        return next(new ValidationError([{ field: 'type', rule: 'cannot be changed after creation' }]));
      }
      if ((body as { version?: unknown }).version !== undefined) return next();
    }
    next(new PreconditionRequired());
  };
}

/**
 * Block routes, mounted on `/api`. Authentication is attached per route, not
 * with `router.use`, so paths this router does not own pass through untouched.
 */
export function createBlocksRouter(
  blocks: BlockService,
  authenticate: RequestHandler,
  pagePermission: PagePermission,
): Router {
  const router = Router();
  uuidParams(router, 'pageId', 'blockId');

  router.post(
    '/pages/:pageId/blocks',
    authenticate,
    pagePermission('edit'),
    validate({ body: createSchema }),
    asyncHandler(async (req, res) => {
      res.status(201).json(await blocks.create(req.access!, req.body));
    }),
  );

  router.get(
    '/pages/:pageId/blocks/deleted',
    authenticate,
    pagePermission('edit'),
    asyncHandler(async (req, res) => {
      res.json(await blocks.listDeleted(req.access!));
    }),
  );

  router.get(
    '/blocks/:blockId',
    authenticate,
    pagePermission('read', 'block'),
    asyncHandler(async (req, res) => {
      res.json(await blocks.get(req.access!, req.params.blockId!));
    }),
  );

  router.patch(
    '/blocks/:blockId',
    authenticate,
    pagePermission('edit', 'block'),
    versionPrecondition({ rejectType: true }),
    validate({ body: updateSchema }),
    asyncHandler(async (req, res) => {
      res.json(await blocks.update(req.access!, req.params.blockId!, req.body));
    }),
  );

  router.post(
    '/blocks/:blockId/move',
    authenticate,
    pagePermission('edit', 'block'),
    versionPrecondition({ rejectType: false }),
    validate({ body: moveSchema }),
    asyncHandler(async (req, res) => {
      res.json(await blocks.move(req.access!, req.params.blockId!, req.body));
    }),
  );

  router.delete(
    '/blocks/:blockId',
    authenticate,
    pagePermission('edit', 'block'),
    asyncHandler(async (req, res) => {
      res.json(await blocks.softDelete(req.access!, req.params.blockId!));
    }),
  );

  router.post(
    '/blocks/:blockId/restore',
    authenticate,
    pagePermission('edit', 'block'),
    asyncHandler(async (req, res) => {
      res.json(await blocks.restore(req.access!, req.params.blockId!));
    }),
  );

  // Read-only on purpose: no route updates or deletes history (Req 18.8).
  router.get(
    '/blocks/:blockId/history',
    authenticate,
    pagePermission('read', 'block'),
    validate({ query: historyQuerySchema }),
    asyncHandler(async (req, res) => {
      const { page, limit } = req.query as unknown as { page: number; limit: number };
      res.json(await blocks.history(req.access!, req.params.blockId!, { page, limit }));
    }),
  );

  return router;
}
