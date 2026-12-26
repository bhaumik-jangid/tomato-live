import express, { Router } from 'express';
import { handlePaymentWebhook } from './payments.service.js';

export function createPaymentsRouter(): Router {
  const router = Router();

  router.post(
    '/api/payments/webhook',
    express.raw({ type: '*/*', limit: '100kb' }),
    async (req, res) => {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const signature = req.headers['x-signature'];
      const result = await handlePaymentWebhook(
        rawBody,
        typeof signature === 'string' ? signature : undefined,
      );
      res.status(200).json(result);
    },
  );

  return router;
}
