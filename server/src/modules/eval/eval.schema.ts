import { z } from 'zod';
import { errorResponseSchema, registry } from '../../config/openapi.js';
import { latLngSchema } from '../../middleware/validate.js';

export const evalActorsRequestSchema = z.object({
  riders: z.number().int().min(0).max(500),
  restaurants: z.number().int().min(0).max(500),
  customers: z.number().int().min(0).max(500),
  near: latLngSchema,
  rider_capacity: z.number().int().min(1).max(5).default(2),
});

export const evalActorsResponseSchema = registry.register(
  'EvalActorsResponse',
  z.object({
    riders: z.array(
      z.object({
        id: z.string(),
        token: z.string(),
        capacity: z.number().int(),
      }),
    ),
    restaurants: z.array(
      z.object({
        id: z.string(),
        token: z.string(),
      }),
    ),
    customers: z.array(
      z.object({
        id: z.string(),
        token: z.string(),
      }),
    ),
  }),
);

export type EvalActorsInput = z.infer<typeof evalActorsRequestSchema>;
export type EvalActorsResponse = z.infer<typeof evalActorsResponseSchema>;

registry.registerPath({
  method: 'post',
  path: '/api/eval/actors',
  tags: ['Eval'],
  summary: 'Create seeded test actors when EVAL_MODE=true',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: evalActorsRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Created actors and 24h JWT tokens',
      content: { 'application/json': { schema: evalActorsResponseSchema } },
    },
    400: {
      description: 'Validation error',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    404: {
      description: 'Eval mode disabled',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});
