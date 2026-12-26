import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { validate, type ValidatedData } from '../../middleware/validate.js';
import { adminOrdersQuerySchema, type AdminOrdersQuery } from './admin.schema.js';
import { listAdminDelays, listAdminOrders } from './admin.service.js';

export function createAdminRouter(): Router {
  const router = Router();

  router.get(
    '/admin/orders',
    requireAuth,
    requireRole('admin'),
    validate({ query: adminOrdersQuerySchema }),
    async (_req, res) => {
      const validated = res.locals.validated as ValidatedData;
      const query = validated.query as AdminOrdersQuery;
      const result = await listAdminOrders(query.status);
      res.status(200).json(result);
    },
  );

  router.get('/admin/delays', requireAuth, requireRole('admin'), async (_req, res) => {
    const result = await listAdminDelays();
    res.status(200).json(result);
  });

  return router;
}
