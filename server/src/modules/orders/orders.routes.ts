import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { validate, type ValidatedData } from '../../middleware/validate.js';
import {
  createOrderSchema,
  idempotencyHeadersSchema,
  listOrdersQuerySchema,
  orderParamsSchema,
  transitionOrderSchema,
  type ListOrdersQuery,
} from './orders.schema.js';
import { createOrder, getOrderById, listOrders, transitionOrder } from './orders.service.js';

export function createOrdersRouter(): Router {
  const router = Router();

  router.post(
    '/orders',
    requireAuth,
    requireRole('customer'),
    validate({ body: createOrderSchema, headers: idempotencyHeadersSchema }),
    async (req, res) => {
      const validated = res.locals.validated as ValidatedData;
      const headers = validated.headers as { 'idempotency-key'?: string } | undefined;
      const idempotencyKey = headers?.['idempotency-key'];

      const { order, replayed } = await createOrder(req.auth!.userId, req.body, idempotencyKey);
      if (replayed) {
        res.setHeader('Idempotency-Replayed', 'true');
        res.status(200).json(order);
        return;
      }
      res.status(201).json(order);
    },
  );

  router.get(
    '/orders',
    requireAuth,
    validate({ query: listOrdersQuerySchema }),
    async (req, res) => {
      const validated = res.locals.validated as ValidatedData;
      const query = validated.query as ListOrdersQuery;
      const result = await listOrders(req.auth!, query);
      res.status(200).json(result);
    },
  );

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
    '/orders/:id/transition',
    requireAuth,
    validate({ params: orderParamsSchema, body: transitionOrderSchema }),
    async (req, res) => {
      const validated = res.locals.validated as ValidatedData;
      const params = validated.params as { id: string };
      const order = await transitionOrder(params.id, req.auth!, req.body);
      res.status(200).json(order);
    },
  );

  return router;
}
