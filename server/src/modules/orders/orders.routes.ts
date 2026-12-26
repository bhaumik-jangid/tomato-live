import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { validate, type ValidatedData } from '../../middleware/validate.js';
import {
  createOrderSchema,
  idempotencyHeadersSchema,
  orderParamsSchema,
  updateOrderStatusSchema,
  type UpdateOrderStatusInput,
} from './orders.schema.js';
import { createOrder, getOrderById, listOrders, updateOrderStatus } from './orders.service.js';

export function createOrdersRouter(): Router {
  const router = Router();

  router.post(
    '/orders',
    requireAuth,
    requireRole('customer'),
    validate({ body: createOrderSchema, headers: idempotencyHeadersSchema }),
    async (req, res) => {
      const validated = res.locals.validated as ValidatedData;
      const headers = validated.headers as { 'idempotency-key': string };

      const { order, replayed } = await createOrder(
        req.auth!.userId,
        req.body,
        headers['idempotency-key'],
      );
      res.status(replayed ? 200 : 201).json(order);
    },
  );

  router.get('/orders', requireAuth, async (req, res) => {
    const result = await listOrders(req.auth!);
    res.status(200).json(result);
  });

  router.get(
    '/orders/:id',
    requireAuth,
    validate({ params: orderParamsSchema }),
    async (req, res) => {
      const validated = res.locals.validated as ValidatedData;
      const params = validated.params as { id: string };
      const order = await getOrderById(params.id, req.auth!);
      res.status(200).json(order);
    },
  );

  router.post(
    '/orders/:id/status',
    requireAuth,
    validate({ params: orderParamsSchema, body: updateOrderStatusSchema }),
    async (req, res) => {
      const validated = res.locals.validated as ValidatedData;
      const params = validated.params as { id: string };
      const body = req.body as UpdateOrderStatusInput;
      const order = await updateOrderStatus(params.id, req.auth!, body.status);
      res.status(200).json(order);
    },
  );

  return router;
}
