import { z } from 'zod';
import { errorResponseSchema, registry } from '../../config/openapi.js';
import { objectIdSchema } from '../../middleware/validate.js';

export const riderOffersParamsSchema = z.object({
  id: objectIdSchema,
});

export const acceptOfferParamsSchema = z.object({
  id: objectIdSchema,
  offerId: objectIdSchema,
});

export const offerItemSchema = registry.register(
  'OfferItem',
  z.object({
    offer_id: z.string(),
    order_id: z.string(),
  }),
);

export const listOffersResponseSchema = registry.register(
  'ListOffersResponse',
  z.object({
    offers: z.array(offerItemSchema),
  }),
);

export type OfferItem = z.infer<typeof offerItemSchema>;

registry.registerPath({
  method: 'get',
  path: '/api/riders/{id}/offers',
  tags: ['Dispatch'],
  summary: 'List pending, unexpired dispatch offers for a rider',
  security: [{ bearerAuth: [] }],
  request: {
    params: riderOffersParamsSchema,
  },
  responses: {
    200: {
      description: 'Pending unexpired offers',
      content: { 'application/json': { schema: listOffersResponseSchema } },
    },
    401: {
      description: 'Unauthenticated',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    403: {
      description: 'Rider may only view their own offers',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/riders/{id}/offers/{offerId}/accept',
  tags: ['Dispatch'],
  summary: 'Accept a pending dispatch offer for a rider',
  security: [{ bearerAuth: [] }],
  request: {
    params: acceptOfferParamsSchema,
  },
  responses: {
    200: {
      description: 'Offer accepted (or already accepted by this rider)',
      content: { 'application/json': { schema: offerItemSchema } },
    },
    401: {
      description: 'Unauthenticated',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    403: {
      description: 'Rider may only accept their own offers',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    404: {
      description: 'Offer not found',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
    409: {
      description: 'Offer expired or no longer available',
      content: { 'application/json': { schema: errorResponseSchema } },
    },
  },
});
