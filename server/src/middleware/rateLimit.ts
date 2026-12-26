import { rateLimit } from 'express-rate-limit';

export function createAuthRateLimiter() {
  return rateLimit({
    windowMs: 60_000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many authentication requests, please try again later',
          details: [],
        },
      });
    },
  });
}
