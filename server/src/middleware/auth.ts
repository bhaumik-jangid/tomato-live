import type { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { getEnv } from '../config/env.js';
import { AppError } from './error.js';

export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthContext {
  userId: string;
  role: UserRole;
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthContext;
  }
}

const VALID_ROLES = new Set<UserRole>(['customer', 'restaurant', 'rider', 'admin']);

export const requireAuth: RequestHandler = (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required'));
    return;
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required'));
    return;
  }

  try {
    const payload = jwt.verify(token, getEnv().JWT_SECRET, {
      algorithms: ['HS256'],
    });
    if (
      typeof payload !== 'object' ||
      payload === null ||
      typeof payload.sub !== 'string' ||
      typeof payload.role !== 'string' ||
      !VALID_ROLES.has(payload.role as UserRole)
    ) {
      next(new AppError(401, 'UNAUTHENTICATED', 'Invalid authentication token'));
      return;
    }

    req.auth = {
      userId: payload.sub,
      role: payload.role as UserRole,
    };
    next();
  } catch {
    next(new AppError(401, 'UNAUTHENTICATED', 'Invalid or expired authentication token'));
  }
};

export function requireRole(...roles: UserRole[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) {
      next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required'));
      return;
    }
    if (!roles.includes(req.auth.role)) {
      next(new AppError(403, 'FORBIDDEN', 'Insufficient permissions'));
      return;
    }
    next();
  };
}

export function requireSelfParam(paramName = 'id'): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) {
      next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required'));
      return;
    }
    const targetId = req.params[paramName];
    if (typeof targetId !== 'string' || req.auth.userId !== targetId) {
      next(new AppError(403, 'FORBIDDEN', 'Access denied'));
      return;
    }
    next();
  };
}
