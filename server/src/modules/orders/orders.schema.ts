import { z } from 'zod';
import { errorResponseSchema, registry } from '../../config/openapi.js';
import { latLngSchema, objectIdSchema } from '../../middleware/validate.js';
import { ORDER_STATUSES, PAYMENT_STATUSES } from './orders.stateMachine.js';

export const orderStatusSchema = z.enum(ORDER_STATUSES);
export const paymentStatusSchema = z.enum(PAYMENT_STATUSES);

export const orderItemInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  qty: z.number().int().min(1).max(50),
  price: z.number().int().min(0),
});

export const createOrderSchema = z.object({
  restaurant_id: objectIdSchema,
  items: z.array(orderItemInputSchema).min(1).max(50),
  drop: latLngSchema.optional(),
});

export const idempotencyHeadersSchema = z.object({
  'idempotency-key': z.string().trim().min(1).max(128),
});

export const orderParamsSchema = z.object({
  id: objectIdSchema,
});

export const updateOrderStatusSchema = z.object({
  status: orderStatusSchema,
});

export const orderResponseSchema = registry.register(
  'Order',
  z.object({
    id: z.string(),
    status: orderStatusSchema,
    total: z.number().int().min(0),
    payment_status: paymentStatusSchema,
    restaurant_id: z.string(),
    customer_id: z.string(),
    rider_id: z.string().nullable(),
    items: z.array(orderItemInputSchema),
    drop: latLngSchema,
    eta_seconds: z.number().int().nullable(),
    delay_reason: z.string().nullable(),
    created_at: z.string(),
  }),
);

export const listOrdersResponseSchema = registry.register(
  'ListOrdersResponse',
  z.object({
    orders: z.array(orderResponseSchema),
  }),
);

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
export type SerializedOrder = z.infer<typeof orderResponseSchema>;

registry.registerPath({
  method: 'post',
  path: '/api/orders',
  tags: ['Orders'],
  summary: 'Create a new order (requires Idempotency-Key header)',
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
    422: {
      description: 'Idempotency key reused with different payload, or drop location required',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/orders',
  tags: ['Orders'],
  summary: 'List newest 50 orders scoped to the authenticated actor',
  security: [{ bearerAuth: [] }],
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
  summary: 'Get an order by ID',
  security: [{ bearerAuth: [] }],
  request: {
    params: orderParamsSchema,
  },
  responses: {
    200: {
      description: 'Order details',
      content: { 'application/json': { schema: orderResponseSchema } },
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
  path: '/api/orders/{id}/status',
  tags: ['Orders'],
  summary: 'Transition an order to a new status',
  security: [{ bearerAuth: [] }],
  request: {
    params: orderParamsSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: updateOrderStatusSchema } },
    },
  },
  responses: {
    200: {
      description: 'Order updated',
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
      description: 'Forbidden for actor or role',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    404: {
      description: 'Order not found',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    409: {
      description: 'Illegal state transition or payment required',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});
