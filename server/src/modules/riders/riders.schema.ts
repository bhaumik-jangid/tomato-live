import { z } from 'zod';
import { errorResponseSchema, registry } from '../../config/openapi.js';
import { latLngSchema, objectIdSchema } from '../../middleware/validate.js';

export const riderParamsSchema = z.object({
  id: objectIdSchema,
});

export const riderLocationBodySchema = latLngSchema;

export const riderLocationResponseSchema = registry.register(
  'RiderLocationResponse',
  z.object({
    ok: z.literal(true),
  }),
);

export type RiderLocationInput = z.infer<typeof riderLocationBodySchema>;
export type RiderLocationResponse = z.infer<typeof riderLocationResponseSchema>;

registry.registerPath({
  method: 'post',
  path: '/api/riders/{id}/location',
  tags: ['Riders'],
  summary: 'Ping rider location (Redis only; publishes to active order channels)',
  security: [{ bearerAuth: [] }],
  request: {
    params: riderParamsSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: riderLocationBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Location updated in Redis',
      content: { 'application/json': { schema: riderLocationResponseSchema } },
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
      description: 'Rider may only update their own location',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});
