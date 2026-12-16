import { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from 'pino';
import { AppError, NotFound } from '../lib/errors';

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new NotFound('Route not found'));
};

interface HttpError {
  status?: number;
  statusCode?: number;
  type?: string;
  expose?: boolean;
}

function asBodyParserError(error: unknown): { status: number; code: string; message: string } | null {
  const candidate = error as HttpError | null;
  if (!candidate || typeof candidate !== 'object') return null;
  switch (candidate.type) {
    case 'entity.parse.failed':
      return { status: 400, code: 'BAD_REQUEST', message: 'Request body is not valid JSON' };
    case 'entity.too.large':
      return { status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' };
    case 'encoding.unsupported':
    case 'charset.unsupported':
      return { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Unsupported request encoding' };
    case 'request.aborted':
    case 'request.size.invalid':
    case 'stream.encoding.set':
      return { status: 400, code: 'BAD_REQUEST', message: 'Request body could not be read' };
    default:
      return null;
  }
}

/** Renders every error as `{ status, code, message, details? }`. Unknown errors become a generic 500. */
export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    if (error instanceof AppError) {
      res.status(error.status).json({
        status: error.status,
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
        ...error.extra,
      });
      return;
    }

    const parsed = asBodyParserError(error);
    if (parsed) {
      res.status(parsed.status).json(parsed);
      return;
    }

    logger.error({ err: error, requestId: req.requestId }, 'Unhandled error');
    res.status(500).json({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
      requestId: req.requestId,
    });
  };
}
