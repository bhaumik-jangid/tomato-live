import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { createSupportRateLimiter } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { supportAskRequestSchema, type SupportAskInput } from './support.schema.js';
import { askSupport } from './support.service.js';

export function createSupportRouter(): Router {
  const router = Router();
  const supportRateLimiter = createSupportRateLimiter();

  router.post(
    '/support/ask',
    requireAuth,
    requireRole('customer'),
    supportRateLimiter,
    validate({ body: supportAskRequestSchema }),
    async (req, res) => {
      const body = req.body as SupportAskInput;
      const result = await askSupport(req.auth!.userId, body);
      res.status(200).json(result);
    },
  );

  return router;
}
