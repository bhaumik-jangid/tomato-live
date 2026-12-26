import { Router } from 'express';
import { requireAuth, requireRole, requireSelfParam } from '../../middleware/auth.js';
import { validate, type ValidatedData } from '../../middleware/validate.js';
import {
  riderLocationBodySchema,
  riderParamsSchema,
  type RiderLocationInput,
} from './riders.schema.js';
import { pingRiderLocation } from './riders.service.js';

export function createRidersRouter(): Router {
  const router = Router();

  router.post(
    '/riders/:id/location',
    requireAuth,
    requireRole('rider'),
    requireSelfParam('id'),
    validate({ params: riderParamsSchema, body: riderLocationBodySchema }),
    async (req, res) => {
      const validated = res.locals.validated as ValidatedData;
      const params = validated.params as { id: string };
      const body = req.body as RiderLocationInput;
      const result = await pingRiderLocation(params.id, body);
      res.status(200).json(result);
    },
  );

  return router;
}
