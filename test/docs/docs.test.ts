import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Validator } from '@seriousme/openapi-schema-validator';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadOpenApiSpec } from '../../src/modules/docs/docs.routes';
import { bearer } from '../helpers/app';
import { blockApi, makeActor, newPage, uploadPng } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();

type Operation = {
  security?: unknown[];
  responses: Record<string, unknown>;
  requestBody?: { content: Record<string, { examples?: Record<string, { value: any }> }> };
};
type Spec = {
  openapi: string;
  info: { description: string };
  paths: Record<string, Record<string, Operation>>;
  components: { securitySchemes: Record<string, unknown> };
  security: unknown[];
};

const spec = loadOpenApiSpec() as unknown as Spec;
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

/** Every endpoint of the design's REST table, as `METHOD path`. */
const EXPECTED_OPERATIONS = [
  'POST /auth/register',
  'POST /auth/login',
  'GET /auth/me',
  'GET /users',
  'PATCH /users/{userId}',
  'POST /users/{userId}/activate',
  'DELETE /users/{userId}',
  'POST /pages',
  'GET /pages',
  'GET /pages/{pageId}',
  'PATCH /pages/{pageId}',
  'DELETE /pages/{pageId}',
  'GET /pages/{pageId}/shares',
  'PUT /pages/{pageId}/shares/{userId}',
  'DELETE /pages/{pageId}/shares/{userId}',
  'PUT /pages/{pageId}/publish',
  'GET /public/pages/{pageId}',
  'POST /pages/{pageId}/blocks',
  'GET /pages/{pageId}/blocks/deleted',
  'GET /blocks/{blockId}',
  'PATCH /blocks/{blockId}',
  'POST /blocks/{blockId}/move',
  'DELETE /blocks/{blockId}',
  'POST /blocks/{blockId}/restore',
  'GET /blocks/{blockId}/history',
  'POST /pages/{pageId}/uploads',
  'GET /uploads/{uploadId}',
  'GET /search',
  'GET /pages/{pageId}/events',
  'GET /health',
];

const PUBLIC_OPERATIONS = new Set([
  'POST /auth/register',
  'POST /auth/login',
  'GET /public/pages/{pageId}',
  'GET /uploads/{uploadId}',
  'GET /health',
]);

function operations(): [string, Operation][] {
  return Object.entries(spec.paths).flatMap(([route, item]) =>
    METHODS.filter((method) => item[method]).map((method): [string, Operation] => [
      `${method.toUpperCase()} ${route}`,
      item[method]!,
    ]),
  );
}

describe('API documentation', () => {
  it('serves Swagger UI at /api/docs', async () => {
    // Without the trailing slash the UI's relative asset URLs would break, so Express redirects.
    const redirect = await request(ctx.app).get('/api/docs');
    expect(redirect.status).toBe(301);
    expect(redirect.headers.location).toBe('/api/docs/');

    const res = await request(ctx.app).get('/api/docs').redirects(1);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.text).toContain('swagger-ui');
    // The default Helmet policy would upgrade the UI's own requests to https and break a plain-http run.
    expect(res.headers['content-security-policy']).not.toContain('upgrade-insecure-requests');
  });

  it('serves the specification itself without authentication', async () => {
    const res = await request(ctx.app).get('/api/openapi.yaml');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('yaml');
    expect(res.text).toContain('openapi: 3.0.3');
  });

  it('passes an OpenAPI 3 validator', async () => {
    const result = await new Validator().validate(loadOpenApiSpec());
    expect(result.errors ?? []).toEqual([]);
    expect(result.valid).toBe(true);
    expect(spec.openapi).toMatch(/^3\./);
  });

  it('describes every endpoint with its authentication, responses and error codes', () => {
    const documented = operations().map(([name]) => name);
    expect([...documented].sort()).toEqual([...EXPECTED_OPERATIONS].sort());

    for (const [name, operation] of operations()) {
      const codes = Object.keys(operation.responses);
      expect(codes.some((code) => code.startsWith('2')), `${name} documents a success response`).toBe(true);
      if (name === 'GET /health') continue;
      if (PUBLIC_OPERATIONS.has(name)) {
        // Public operations opt out of the global bearer requirement.
        expect(operation.security, `${name} is public`).toBeDefined();
        expect(codes.some((code) => code.startsWith('4')), `${name} documents an error`).toBe(true);
      } else {
        expect(operation.security, `${name} uses the global bearer requirement`).toBeUndefined();
        expect(codes, `${name} documents 401`).toContain('401');
      }
    }
    expect(spec.security).toEqual([{ bearerAuth: [] }]);
    expect(spec.components.securitySchemes).toHaveProperty('bearerAuth');
  });

  it('documents the Bearer token and the seeded accounts of .env.example', () => {
    const description = spec.info.description;
    expect(description).toContain('Authorization: Bearer');
    expect(description).toContain('POST /auth/login');

    const env = readFileSync(path.resolve(__dirname, '..', '..', '.env.example'), 'utf8');
    for (const name of ['SEED_ADMIN', 'SEED_USER', 'SEED_USER2', 'SEED_PENDING']) {
      for (const field of ['EMAIL', 'PASSWORD']) {
        const value = new RegExp(`^${name}_${field}=(.+)$`, 'm').exec(env)?.[1]?.trim();
        expect(value, `${name}_${field} has a sample value in .env.example`).toBeTruthy();
        expect(description, `${name}_${field} appears in the docs`).toContain(value!);
      }
    }
  });

  it('has a working request example for each of the six block types', async () => {
    const owner = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    const imageId = await uploadPng(ctx, owner.token, pageId);
    const api = blockApi(ctx, owner.token);
    const toggle = (await api.toggle(pageId, 'target')).body.id as string;

    const examples =
      spec.paths['/pages/{pageId}/blocks']!.post!.requestBody!.content['application/json']!.examples!;
    const seen = new Set<string>();
    for (const [name, example] of Object.entries(examples)) {
      const body = structuredClone(example.value);
      // Example identifiers are placeholders; point them at real objects.
      if (body.type === 'image') body.data.imageId = imageId;
      if (body.placement) body.placement.referenceBlockId = toggle;
      const res = await api.create(pageId, body);
      expect(res.status, `example "${name}": ${JSON.stringify(res.body)}`).toBe(201);
      seen.add(body.type);
    }
    expect([...seen].sort()).toEqual(['checklist', 'heading', 'image', 'post', 'text', 'toggle']);
  });

  it('has working examples for the other request bodies', async () => {
    const user = await makeActor(ctx);
    const registered = await request(ctx.app)
      .post('/api/auth/register')
      .send(exampleOf('/auth/register', 'post'));
    expect(registered.status).toBe(201);

    const created = await request(ctx.app).post('/api/pages').set(bearer(user.token)).send(exampleOf('/pages', 'post'));
    expect(created.status).toBe(201);
    const renamed = await request(ctx.app)
      .patch(`/api/pages/${created.body.id}`)
      .set(bearer(user.token))
      .send({ title: 'Renamed' });
    expect(renamed.status).toBe(200);
  });
});

function exampleOf(route: string, method: string): any {
  const content = (spec.paths[route]![method]!.requestBody!.content['application/json'] as any);
  return content.example;
}
