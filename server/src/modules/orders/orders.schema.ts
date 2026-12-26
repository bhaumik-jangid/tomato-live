import { z } from 'zod';
import { errorResponseSchema, registry } from '../../config/openapi.js';
import { latLngSchema, objectIdSchema } from '../../middleware/validate.js';
import { userRoleSchema } from '../auth/auth.schema.js';
import { ORDER_STATUSES } from './orders.stateMachine.js';

export const orderStatusSchema = z.enum(ORDER_STATUSES);

export const orderItemInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  qty: z.number().int().min(1).max(100),
  unit_price_cents: z.number().int().min(1),
});

export const createOrderSchema = z.object({
  restaurant_id: objectIdSchema,
  items: z.array(orderItemInputSchema).min(1).max(50),
  dropoff: latLngSchema,
});

export const idempotencyHeadersSchema = z.object({
  'idempotency-key': z.string().trim().min(1).max(128).optional(),
});

export const orderParamsSchema = z.object({
  id: objectIdSchema,
});

export const transitionOrderSchema = z.object({
  to: orderStatusSchema,
  reason: z.string().trim().min(1).max(280).optional(),
  rider_id: objectIdSchema.optional(),
});

export const listOrdersQuerySchema = z.object({
  status: orderStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: objectIdSchema.optional(),
});

export const orderEventResponseSchema = registry.register(
  'OrderEvent',
  z.object({
    id: z.string(),
    order_id: z.string(),
    from: orderStatusSchema.nullable(),
    to: orderStatusSchema,
    actor_id: z.string(),
    actor_role: userRoleSchema,
    reason: z.string().optional(),
    created_at: z.string(),
  }),
);

export const orderResponseSchema = registry.register(
  'Order',
  z.object({
    id: z.string(),
    customer_id: z.string(),
    restaurant_id: z.string(),
    rider_id: z.string().nullable(),
    items: z.array(orderItemInputSchema),
    total_cents: z.number().int(),
    dropoff: latLngSchema,
    status: orderStatusSchema,
    version: z.number().int(),
    cancel_reason: z.string().optional(),
    created_at: z.string(),
    updated_at: z.string(),
  }),
);

export const orderWithEventsResponseSchema = registry.register(
  'OrderWithEvents',
  orderResponseSchema.extend({
    events: z.array(orderEventResponseSchema),
  }),
);

export const listOrdersResponseSchema = registry.register(
  'ListOrdersResponse',
  z.object({
    orders: z.array(orderResponseSchema),
    next_cursor: z.string().nullable(),
  }),
);

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type TransitionOrderInput = z.infer<typeof transitionOrderSchema>;
export type ListOrdersQuery = z.infer<typeof listOrdersQuerySchema>;
export type SerializedOrder = z.infer<typeof orderResponseSchema>;
export type SerializedOrderEvent = z.infer<typeof orderEventResponseSchema>;
export type SerializedOrderWithEvents = z.infer<typeof orderWithEventsResponseSchema>;

registry.registerPath({
  method: 'post',
  path: '/api/orders',
  tags: ['Orders'],
  summary: 'Create a new order (supports Idempotency-Key header)',
  security: [{ bearerAuth: [] }],
  request: {
    headers: idempotencyHeadersSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: createOrderSchema } },
    },
  },
  responses: {
    201: {
      description: 'Order created',
      content: { 'application/json': { schema: orderResponseSchema } },
    },
    200: {
      description: 'Idempotent replay returning previously created order',
      content: { 'application/json': { schema: orderResponseSchema } },
    },
    400: {
      description: 'Validation error',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    401: {
      description: 'Unauthenticated',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    403: {
      description: 'Only customers can create orders',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    404: {
      description: 'Restaurant not found',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    409: {
      description: 'Idempotency key reused with a different request payload',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/orders',
  tags: ['Orders'],
  summary: 'List orders scoped to the authenticated actor',
  security: [{ bearerAuth: [] }],
  request: {
    query: listOrdersQuerySchema,
  },
  responses: {
    200: {
      description: 'List of orders',
      content: { 'application/json': { schema: listOrdersResponseSchema } },
    },
    401: {
      description: 'Unauthenticated',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/orders/{id}',
  tags: ['Orders'],
  summary: 'Get an order and its transition event history',
  security: [{ bearerAuth: [] }],
  request: {
    params: orderParamsSchema,
  },
  responses: {
    200: {
      description: 'Order details with events',
      content: { 'application/json': { schema: orderWithEventsResponseSchema } },
    },
    401: {
      description: 'Unauthenticated',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    403: {
      description: 'Forbidden',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    404: {
      description: 'Order not found',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/orders/{id}/transition',
  tags: ['Orders'],
  summary: 'Transition an order to a new status',
  security: [{ bearerAuth: [] }],
  request: {
    params: orderParamsSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: transitionOrderSchema } },
    },
  },
  responses: {
    200: {
      description: 'Order transitioned',
      content: { 'application/json': { schema: orderWithEventsResponseSchema } },
    },
    400: {
      description: 'Validation error',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    401: {
      description: 'Unauthenticated',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    403: {
      description: 'Forbidden for actor or role',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    404: {
      description: 'Order or rider not found',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    409: {
      description: 'Invalid state transition',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});
