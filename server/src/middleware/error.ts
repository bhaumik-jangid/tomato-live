import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { logger } from '../config/logger.js';

export interface ErrorDetail {
  path?: string;
  message: string;
}

export class AppError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details: ErrorDetail[];

  constructor(status: number, code: string, message: string, details: ErrorDetail[] = []) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new AppError(404, 'NOT_FOUND', 'Resource not found'));
};

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof AppError) {
    res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request data',
        details: err.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
    });
    return;
  }

  if (err && typeof err === 'object' && 'type' in err) {
    const bodyErr = err as { type?: string; status?: number };
    if (bodyErr.type === 'entity.parse.failed') {
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Malformed JSON body',
          details: [],
        },
      });
      return;
    }
    if (bodyErr.type === 'entity.too.large') {
      res.status(413).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request body exceeds 100kb limit',
          details: [],
        },
      });
      return;
    }
  }

  logger.error({ err, requestId: req.id }, 'Unhandled error');
  res.status(500).json({
    error: {
      code: 'INTERNAL',
      message: 'Internal server error',
      details: [],
    },
  });
};
