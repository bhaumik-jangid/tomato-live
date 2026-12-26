import { z } from 'zod';
import { errorResponseSchema, registry } from '../../config/openapi.js';
import { orderParamsSchema } from '../orders/orders.schema.js';

registry.registerPath({
  method: 'get',
  path: '/api/orders/{id}/track',
  tags: ['Tracking'],
  summary: 'Subscribe to live order status, rider location, and ETA via SSE',
  security: [{ bearerAuth: [] }],
  request: {
    params: orderParamsSchema,
  },
  responses: {
    200: {
      description: 'Server-Sent Events stream (snapshot, status, location, heartbeat)',
      content: {
        'text/event-stream': {
          schema: z.string(),
        },
      },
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
