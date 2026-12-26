import { z } from 'zod';
import { errorResponseSchema, registry } from '../../config/openapi.js';
import { listOrdersResponseSchema, orderStatusSchema } from '../orders/orders.schema.js';

export const adminOrdersQuerySchema = z.object({
  status: orderStatusSchema.optional(),
});

export const adminDelayItemSchema = registry.register(
  'AdminDelayItem',
  z.object({
    order_id: z.string(),
    status: orderStatusSchema,
    reason: z.enum(['RESTAURANT_SLOW', 'NO_RIDER_NEARBY', 'RIDER_OFFLINE', 'RIDER_SLOW', 'UNKNOWN']),
    minutes_late: z.number().int().min(0),
  }),
);

export const adminDelaysResponseSchema = registry.register(
  'AdminDelaysResponse',
  z.object({
    delays: z.array(adminDelayItemSchema),
  }),
);

export type AdminOrdersQuery = z.infer<typeof adminOrdersQuerySchema>;
export type AdminDelayItem = z.infer<typeof adminDelayItemSchema>;

registry.registerPath({
  method: 'get',
  path: '/api/admin/orders',
  tags: ['Admin'],
  summary: 'List orders (admin only, optional status filter)',
  security: [{ bearerAuth: [] }],
  request: {
    query: adminOrdersQuerySchema,
  },
  responses: {
    200: {
      description: 'Orders list',
      content: { 'application/json': { schema: listOrdersResponseSchema } },
    },
    401: {
      description: 'Unauthenticated',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    403: {
      description: 'Admin role required',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/admin/delays',
  tags: ['Admin'],
  summary: 'List currently delayed orders with deterministic delay reasons',
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'Delayed orders',
      content: { 'application/json': { schema: adminDelaysResponseSchema } },
    },
    401: {
      description: 'Unauthenticated',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    403: {
      description: 'Admin role required',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});
