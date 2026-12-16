import { RequestHandler, Router } from 'express';
import { asyncHandler } from '../../lib/asyncHandler';
import { PagePermission } from '../../middleware/pagePermission';
import { uuidParams } from '../../middleware/validate';
import { Hub } from './hub';

/**
 * Browsers' EventSource cannot set an Authorization header, so a token in the
 * `access_token` query parameter is accepted when the header is absent. The
 * request logger redacts the parameter.
 */
export const acceptQueryToken: RequestHandler = (req, _res, next) => {
  const token = req.query.access_token;
  if (req.headers.authorization === undefined && typeof token === 'string' && token !== '') {
    req.headers.authorization = `Bearer ${token}`;
  }
  next();
};

/** `GET /pages/:pageId/events`, mounted on `/api` only when notifications are enabled. */
export function createEventsRouter(hub: Hub, authenticate: RequestHandler, pagePermission: PagePermission): Router {
  const router = Router();
  uuidParams(router, 'pageId');

  router.get(
    '/pages/:pageId/events',
    acceptQueryToken,
    authenticate,
    pagePermission('read'),
    asyncHandler(async (req, res) => {
      res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();
      res.write(': connected\n\n');

      const unsubscribe = hub.subscribe(req.access!.page.id, req.user!.id, res);
      res.on('close', unsubscribe);
    }),
  );

  return router;
}
