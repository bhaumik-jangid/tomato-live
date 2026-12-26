import { Router } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import { createAuthRateLimiter } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { loginSchema, registerSchema } from './auth.schema.js';
import { listRestaurants, loginUser, registerUser } from './auth.service.js';

export function createAuthRouter(): Router {
  const router = Router();
  const authRateLimiter = createAuthRateLimiter();

  router.post(
    '/auth/register',
    authRateLimiter,
    validate({ body: registerSchema }),
    async (req, res) => {
      const result = await registerUser(req.body);
      res.status(201).json(result);
    },
  );

  router.post(
    '/auth/login',
    authRateLimiter,
    validate({ body: loginSchema }),
    async (req, res) => {
      const result = await loginUser(req.body);
      res.status(200).json(result);
    },
  );

  router.get('/restaurants', requireAuth, async (_req, res) => {
    const result = await listRestaurants();
    res.status(200).json(result);
  });

  return router;
}
