import { randomUUID } from 'node:crypto';
import cors from 'cors';
import express, { Express, Router } from 'express';
import helmet from 'helmet';
import type { Pool } from 'pg';
import pino, { Logger } from 'pino';
import pinoHttp from 'pino-http';
import type { Env } from './config/env';
import { asyncHandler } from './lib/asyncHandler';
import { createAuthenticate, createOptionalAuthenticate } from './middleware/authenticate';
import { createErrorHandler, notFoundHandler } from './middleware/errorHandler';
import { createPagePermission } from './middleware/pagePermission';
import { createFailedLoginLimiter } from './middleware/rateLimit';
import { createAuthRouter } from './modules/auth/auth.routes';
import { AuthService } from './modules/auth/auth.service';
import { createBlocksRouter } from './modules/blocks/blocks.routes';
import { BlockService } from './modules/blocks/blocks.service';
import { createDocsRouter } from './modules/docs/docs.routes';
import { createEventsRouter } from './modules/notifications/events.routes';
import { Hub, InProcessHub, noopHub } from './modules/notifications/hub';
import { createPagesRouter, createPublicRouter } from './modules/pages/pages.routes';
import { createSearchRouter } from './modules/search/search.routes';
import { SearchService } from './modules/search/search.service';
import { createUploadsRouter } from './modules/uploads/uploads.routes';
import { UploadService } from './modules/uploads/uploads.service';
import { PageService } from './modules/pages/pages.service';
import { createUsersRouter } from './modules/users/users.routes';
import { UserService } from './modules/users/users.service';

export interface AppDependencies {
  pool: Pool;
  env: Env;
  logger?: Logger;
  /** Replaces the in-process hub, for tests that inspect published events. */
  hub?: Hub;
}

/** The query string may carry `access_token` (SSE), which must never reach the logs. */
export function redactUrl(url: string | undefined): string | undefined {
  return url?.replace(/([?&]access_token=)[^&]*/gi, '$1[REDACTED]');
}

/** Builds the Express app. It does not listen, so tests can drive it with supertest. */
export function createApp({
  pool,
  env,
  logger = pino({ level: env.LOG_LEVEL }),
  hub = env.ENABLE_SSE ? new InProcessHub(env.SSE_HEARTBEAT_MS) : noopHub,
}: AppDependencies): Express {
  const app = express();
  if (env.TRUST_PROXY) app.set('trust proxy', 1);

  app.use((req, res, next) => {
    req.requestId = randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    next();
  });
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).requestId,
      serializers: {
        req: (req) => ({ id: req.id, method: req.method, url: redactUrl(req.url) }),
      },
    }),
  );
  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGINS }));
  app.use(express.json({ limit: '1mb' }));

  const auth = new AuthService(pool, env);
  const authenticate = createAuthenticate(auth);
  const pagePermission = createPagePermission(pool);
  const optionalAuthenticate = createOptionalAuthenticate(auth);
  const pages = new PageService(pool, undefined, hub);
  const users = new UserService(pool, undefined, hub);
  const blocks = new BlockService(pool, undefined, hub);
  const uploads = new UploadService(pool, env.UPLOAD_DIR);

  const api = Router();
  api.get(
    '/health',
    asyncHandler(async (_req, res) => {
      try {
        await pool.query('SELECT 1');
        res.json({ status: 'ok' });
      } catch (error) {
        logger.error({ err: error }, 'Health check failed');
        res.status(503).json({ status: 503, code: 'UNAVAILABLE', message: 'Database unreachable' });
      }
    }),
  );
  api.use(createDocsRouter());
  api.use('/auth', createAuthRouter(auth, authenticate, createFailedLoginLimiter(env.LOGIN_RATE_LIMIT)));
  api.use('/users', createUsersRouter(users, authenticate));
  // Mounted before the pages router, which authenticates everything under /pages.
  api.use(createBlocksRouter(blocks, authenticate, pagePermission));
  if (env.ENABLE_SSE) api.use(createEventsRouter(hub, authenticate, pagePermission));
  api.use(createUploadsRouter(uploads, authenticate, optionalAuthenticate, pagePermission));
  api.use('/search', createSearchRouter(new SearchService(pool), authenticate));
  api.use('/pages', createPagesRouter(pages, authenticate, pagePermission));
  api.use('/public', createPublicRouter(pages));
  app.use('/api', api);

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));
  return app;
}
