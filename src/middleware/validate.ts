import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { ZodError, ZodTypeAny } from 'zod';
import { BadRequest, ErrorDetail, ValidationError } from '../lib/errors';
import { isUuid } from '../lib/text';

export function toDetails(error: ZodError, prefix?: string): ErrorDetail[] {
  return error.issues.map((issue) => ({
    field: [prefix, ...issue.path].filter((part) => part !== undefined && part !== '').join('.') || '(root)',
    rule: issue.message,
  }));
}

interface Schemas {
  body?: ZodTypeAny;
  query?: ZodTypeAny;
}

/**
 * Validates and replaces `req.body` and `req.query` with the parsed values.
 * Failures become a 400 listing every invalid field and the violated rule.
 */
export function validate(schemas: Schemas): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const details: ErrorDetail[] = [];
    if (schemas.body) {
      const result = schemas.body.safeParse(req.body);
      if (result.success) req.body = result.data;
      else details.push(...toDetails(result.error));
    }
    if (schemas.query) {
      const result = schemas.query.safeParse(req.query);
      if (result.success) req.query = result.data as Request['query'];
      else details.push(...toDetails(result.error));
    }
    next(details.length > 0 ? new ValidationError(details) : undefined);
  };
}

/**
 * Registers a UUID check for each named route parameter on a router, so a
 * malformed identifier is a 400 before any handler or query runs.
 */
export function uuidParams(router: Router, ...names: string[]): void {
  for (const name of names) {
    router.param(name, (_req, _res, next, value: string) => {
      next(isUuid(value) ? undefined : new BadRequest(`${name} must be a valid identifier`));
    });
  }
}
