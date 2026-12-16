export interface ErrorDetail {
  field: string;
  rule: string;
}

/** An error that is safe to render to the client. */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class BadRequest extends AppError {
  constructor(message = 'Bad request', code = 'BAD_REQUEST', details?: unknown) {
    super(400, code, message, details);
  }
}

export class ValidationError extends AppError {
  constructor(details: ErrorDetail[], message = 'Validation failed') {
    super(400, 'VALIDATION_ERROR', message, details);
  }
}

export class Unauthorized extends AppError {
  constructor(message = 'Authentication required') {
    super(401, 'UNAUTHORIZED', message);
  }
}

export class Forbidden extends AppError {
  constructor(message = 'You do not have permission to perform this action', code = 'FORBIDDEN') {
    super(403, code, message);
  }
}

export class NotFound extends AppError {
  constructor(message = 'Resource not found') {
    super(404, 'NOT_FOUND', message);
  }
}

export class Conflict extends AppError {
  constructor(message: string, code = 'CONFLICT', details?: unknown, extra?: Record<string, unknown>) {
    super(409, code, message, details, extra);
  }
}

export class Gone extends AppError {
  constructor(message: string, code = 'RESTORE_EXPIRED') {
    super(410, code, message);
  }
}

export class PayloadTooLarge extends AppError {
  constructor(message = 'Payload too large') {
    super(413, 'PAYLOAD_TOO_LARGE', message);
  }
}

export class UnsupportedMediaType extends AppError {
  constructor(message = 'Unsupported media type') {
    super(415, 'UNSUPPORTED_MEDIA_TYPE', message);
  }
}

export class Unprocessable extends AppError {
  constructor(message: string, details?: unknown) {
    super(422, 'UNPROCESSABLE', message, details);
  }
}

export class PreconditionRequired extends AppError {
  constructor(message = 'The version field is required') {
    super(428, 'VERSION_REQUIRED', message);
  }
}

export class TooManyRequests extends AppError {
  constructor(message = 'Too many attempts, try again later') {
    super(429, 'RATE_LIMITED', message);
  }
}
