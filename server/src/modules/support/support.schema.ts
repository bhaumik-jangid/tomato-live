import { z } from 'zod';
import { errorResponseSchema, registry } from '../../config/openapi.js';
import { objectIdSchema } from '../../middleware/validate.js';
import { orderStatusSchema } from '../orders/orders.schema.js';

export const supportAskRequestSchema = z.object({
  question: z.string().trim().min(1).max(500),
  order_id: objectIdSchema.optional(),
});

export const supportAskResponseSchema = registry.register(
  'SupportAskResponse',
  z.object({
    answer: z.string(),
    order_id: z.string().nullable(),
    status: orderStatusSchema.nullable(),
    delay_reason: z.string().nullable(),
    source: z.enum(['llm', 'fallback']),
  }),
);

export type SupportAskInput = z.infer<typeof supportAskRequestSchema>;
export type SupportAskResponse = z.infer<typeof supportAskResponseSchema>;

registry.registerPath({
  method: 'post',
  path: '/api/support/ask',
  tags: ['Support'],
  summary: 'Ask a grounded support question about your order',
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: supportAskRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Support answer grounded in database order state',
      content: { 'application/json': { schema: supportAskResponseSchema } },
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
      description: 'Customers only',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    404: {
      description: 'Order not found',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    429: {
      description: 'Rate limited (10 requests/min/user)',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});
