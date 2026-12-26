import { Router } from 'express';
import { requireAuth, requireRole, requireSelfParam } from '../../middleware/auth.js';
import { validate, type ValidatedData } from '../../middleware/validate.js';
import { acceptOfferParamsSchema, riderOffersParamsSchema } from './dispatch.schema.js';
import { acceptOffer, listRiderOffers } from './dispatch.service.js';

export function createDispatchRouter(): Router {
  const router = Router();

  router.get(
    '/riders/:id/offers',
    requireAuth,
    requireRole('rider'),
    requireSelfParam('id'),
    validate({ params: riderOffersParamsSchema }),
    async (req, res) => {
      const validated = res.locals.validated as ValidatedData;
      const params = validated.params as { id: string };
      const result = await listRiderOffers(params.id);
      res.status(200).json(result);
    },
  );

  router.post(
    '/riders/:id/offers/:offerId/accept',
    requireAuth,
    requireRole('rider'),
    requireSelfParam('id'),
    validate({ params: acceptOfferParamsSchema }),
    async (req, res) => {
      const validated = res.locals.validated as ValidatedData;
      const params = validated.params as { id: string; offerId: string };
      const result = await acceptOffer(params.id, params.offerId);
      res.status(200).json(result);
    },
  );

  return router;
}
