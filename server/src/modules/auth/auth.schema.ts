import { z } from 'zod';
import { errorResponseSchema, registry } from '../../config/openapi.js';
import { latLngSchema } from '../../middleware/validate.js';

export const userRoleSchema = z.enum(['customer', 'restaurant', 'rider', 'admin']);
export const selfRegisterRoleSchema = z.enum(['customer', 'restaurant', 'rider']);

export const registerSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    email: z.email().trim().toLowerCase(),
    password: z.string().min(8).max(72),
    role: selfRegisterRoleSchema,
    location: latLngSchema.optional(),
    capacity: z.number().int().min(1).max(5).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.role === 'restaurant' && !data.location) {
      ctx.addIssue({
        code: 'custom',
        path: ['location'],
        message: 'location is required for restaurant accounts',
      });
    }
  });

export const loginSchema = z.object({
  email: z.email().trim().toLowerCase(),
  password: z.string().min(1).max(72),
});

export const userResponseSchema = registry.register(
  'User',
  z.object({
    id: z.string(),
    name: z.string(),
    email: z.email(),
    role: userRoleSchema,
    location: latLngSchema.optional(),
    capacity: z.number().int().optional(),
    load: z.number().int().optional(),
    created_at: z.string(),
  }),
);

export const authResponseSchema = registry.register(
  'AuthResponse',
  z.object({
    token: z.string(),
    user: userResponseSchema,
  }),
);

export const restaurantItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  location: latLngSchema,
});

export const restaurantsResponseSchema = registry.register(
  'RestaurantsResponse',
  z.object({
    restaurants: z.array(restaurantItemSchema),
  }),
);

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type SerializedUser = z.infer<typeof userResponseSchema>;

registry.registerPath({
  method: 'post',
  path: '/api/auth/register',
  tags: ['Auth'],
  summary: 'Register a customer, restaurant, or rider account',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: registerSchema } },
    },
  },
  responses: {
    201: {
      description: 'Account created',
      content: { 'application/json': { schema: authResponseSchema } },
    },
    400: {
      description: 'Validation error',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    409: {
      description: 'Email already taken',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    429: {
      description: 'Rate limited',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/auth/login',
  tags: ['Auth'],
  summary: 'Authenticate and receive a JWT token',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: loginSchema } },
    },
  },
  responses: {
    200: {
      description: 'Authenticated',
      content: { 'application/json': { schema: authResponseSchema } },
    },
    401: {
      description: 'Invalid credentials',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    429: {
      description: 'Rate limited',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/restaurants',
  tags: ['Restaurants'],
  summary: 'List all restaurants',
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'List of restaurants',
      content: { 'application/json': { schema: restaurantsResponseSchema } },
    },
    401: {
      description: 'Unauthenticated',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});
