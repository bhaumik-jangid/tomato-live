import { z } from 'zod';
import { errorResponseSchema, registry } from '../../config/openapi.js';
import { objectIdSchema } from '../../middleware/validate.js';

export const paymentSucceededDataSchema = z.object({
  order_id: objectIdSchema,
  amount: z.number().int().min(0),
});

export const paymentWebhookEnvelopeSchema = z.object({
  id: z.string().trim().min(1).max(128),
  type: z.string().min(1),
  data: z.record(z.string(), z.unknown()),
});

export const paymentWebhookRequestDocSchema = z.object({
  id: z.string(),
  type: z.literal('payment.succeeded'),
  data: paymentSucceededDataSchema,
});

export const paymentWebhookResponseSchema = registry.register(
  'PaymentWebhookResponse',
  z.object({
    received: z.literal(true),
    duplicate: z.boolean().optional(),
  }),
);

export type PaymentSucceededData = z.infer<typeof paymentSucceededDataSchema>;
export type PaymentWebhookEnvelope = z.infer<typeof paymentWebhookEnvelopeSchema>;
export type PaymentWebhookResponse = z.infer<typeof paymentWebhookResponseSchema>;

registry.registerPath({
  method: 'post',
  path: '/api/payments/webhook',
  tags: ['Payments'],
  summary: 'Receive HMAC-SHA256 signed payment webhook events',
  request: {
    headers: z.object({
      'x-signature': z.string().describe('t=<unix seconds>,v1=<hex HMAC-SHA256>'),
    }),
    body: {
      required: true,
      content: { 'application/json': { schema: paymentWebhookRequestDocSchema } },
    },
  },
  responses: {
    200: {
      description: 'Webhook received (or duplicate/unknown event acknowledged)',
      content: { 'application/json': { schema: paymentWebhookResponseSchema } },
    },
    400: {
      description: 'Invalid JSON or payload',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    401: {
      description: 'Missing, forged, or stale signature',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    404: {
      description: 'Order not found',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    422: {
      description: 'Amount does not match order total',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});
