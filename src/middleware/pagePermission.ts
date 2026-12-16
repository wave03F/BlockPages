import { RequestHandler } from 'express';
import type { Pool } from 'pg';
import { NotFound, Unauthorized } from '../lib/errors';
import { pagesRepo } from '../modules/pages/pages.repo';
import { authorize, Capability, resolveRole } from '../modules/pages/permissions';

export type PagePermission = (
  capability: Capability,
  source?: 'page' | 'block',
) => RequestHandler;

/**
 * Returns a middleware factory. The middleware resolves the target page (from
 * `:pageId`, or from `:blockId` through the block's page), computes the
 * requester's effective role, checks the capability and attaches `req.access`.
 * Run it after `authenticate`.
 */
export function createPagePermission(pool: Pool): PagePermission {
  return (capability, source = 'page') =>
    async (req, _res, next) => {
      try {
        const user = req.user;
        if (!user) throw new Unauthorized();

        const pageId =
          source === 'block'
            ? await pagesRepo.findPageIdOfBlock(pool, req.params.blockId!)
            : req.params.pageId;
        if (!pageId) throw new NotFound('Block not found');

        const page = await pagesRepo.findWithShare(pool, user.id, pageId);
        if (!page) throw new NotFound('Page not found');

        const role = resolveRole(user, page, page.shareRole);
        authorize(role, capability);
        req.access = { user, page, role };
        next();
      } catch (error) {
        next(error);
      }
    };
}
