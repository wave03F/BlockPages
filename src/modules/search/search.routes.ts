import { RequestHandler, Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../lib/asyncHandler';
import { paginationShape } from '../../lib/pagination';
import { charLength, isStorableText, isUuid } from '../../lib/text';
import { validate } from '../../middleware/validate';
import { MAX_QUERY_LENGTH, SearchService } from './search.service';

const searchQuerySchema = z.object({
  q: z
    .string({ required_error: 'is required', invalid_type_error: 'must be a string' })
    .refine(isStorableText, 'contains characters that cannot be searched')
    .transform((value) => value.trim())
    .refine((value) => value.length > 0, 'must not be empty')
    .refine((value) => charLength(value) <= MAX_QUERY_LENGTH, `must be at most ${MAX_QUERY_LENGTH} characters`),
  pageId: z
    .string({ invalid_type_error: 'must be a valid identifier' })
    .refine(isUuid, 'must be a valid identifier')
    .optional(),
  ...paginationShape,
});

export function createSearchRouter(search: SearchService, authenticate: RequestHandler): Router {
  const router = Router();

  router.get(
    '/',
    authenticate,
    validate({ query: searchQuerySchema }),
    asyncHandler(async (req, res) => {
      const { q, pageId, page, limit } = req.query as unknown as {
        q: string;
        pageId?: string;
        page: number;
        limit: number;
      };
      res.json(await search.search(req.user!, { q, pageId, page, limit }));
    }),
  );

  return router;
}
