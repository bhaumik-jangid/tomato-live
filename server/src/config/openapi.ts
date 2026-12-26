import {
  OpenAPIRegistry,
  OpenApiGeneratorV3,
  extendZodWithOpenApi,
} from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

extendZodWithOpenApi(z);

export const registry = new OpenAPIRegistry();

registry.registerComponent('securitySchemes', 'bearerAuth', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
});

export const errorDetailSchema = z.object({
  path: z.string().optional(),
  message: z.string(),
});

export const errorResponseSchema = registry.register(
  'ErrorResponse',
  z.object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.array(errorDetailSchema),
    }),
  }),
);

export const healthResponseSchema = registry.register(
  'HealthResponse',
  z.object({
    status: z.enum(['ok', 'degraded']),
    mongo: z.enum(['up', 'down']),
    redis: z.enum(['up', 'down']),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/health',
  tags: ['System'],
  summary: 'Service health check',
  responses: {
    200: {
      description: 'MongoDB and Redis are reachable',
      content: { 'application/json': { schema: healthResponseSchema } },
    },
    503: {
      description: 'One or more dependencies are down',
      content: { 'application/json': { schema: healthResponseSchema } },
    },
  },
});

export function buildOpenApiDocument() {
  const generator = new OpenApiGeneratorV3(registry.definitions);
  return generator.generateDocument({
    openapi: '3.0.3',
    info: {
      title: 'Tomato Live API',
      version: '0.1.0',
      description: 'Food order dispatch and live tracking API',
    },
  });
}
