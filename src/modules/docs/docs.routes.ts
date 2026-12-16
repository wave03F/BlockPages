import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { parse } from 'yaml';

/**
 * `openapi.yaml` sits in the project root. The path is the same from `src/`
 * (tsx, tests) and from `dist/` (compiled), because both are two levels deep.
 */
export const OPENAPI_PATH = path.resolve(__dirname, '..', '..', '..', 'openapi.yaml');

export function readOpenApiSource(): string {
  return readFileSync(OPENAPI_PATH, 'utf8');
}

export function loadOpenApiSpec(): Record<string, unknown> {
  return parse(readOpenApiSource()) as Record<string, unknown>;
}

/** Swagger UI at `/docs` and the raw specification at `/openapi.yaml`, both public. */
export function createDocsRouter(): Router {
  const router = Router();
  const source = readOpenApiSource();
  const spec = parse(source) as Record<string, unknown>;

  router.get('/openapi.yaml', (_req, res) => {
    res.type('application/yaml').send(source);
  });

  router.use(
    '/docs',
    // The default policy upgrades every request to https, which breaks the UI on a plain-http local run.
    helmet({ contentSecurityPolicy: { useDefaults: true, directives: { upgradeInsecureRequests: null } } }),
    swaggerUi.serve,
    swaggerUi.setup(spec, { customSiteTitle: 'Block Pages API', swaggerOptions: { persistAuthorization: true } }),
  );

  return router;
}
