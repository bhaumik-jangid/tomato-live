import { Worker } from 'bullmq';
import { logger } from '../config/logger.js';
import { dispatchOrder, expireOffer } from '../modules/dispatch/dispatch.service.js';
import {
  DISPATCH_QUEUE_NAME,
  OFFER_EXPIRY_QUEUE_NAME,
  createBullMqConnection,
  type DispatchJobData,
  type OfferExpiryJobData,
} from './queues.js';

export interface DispatchWorkerHandle {
  stop: () => Promise<void>;
}

export function startDispatchWorkers(): DispatchWorkerHandle {
  const dispatchConn = createBullMqConnection();
  const expiryConn = createBullMqConnection();

  const dispatchWorker = new Worker<DispatchJobData>(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      await dispatchOrder(job.data.orderId);
    },
    {
      connection: dispatchConn,
      concurrency: 10,
    },
  );

  const expiryWorker = new Worker<OfferExpiryJobData>(
    OFFER_EXPIRY_QUEUE_NAME,
    async (job) => {
      await expireOffer(job.data.offerId);
    },
    {
      connection: expiryConn,
      concurrency: 10,
    },
  );

  dispatchWorker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err: err.message }, 'Dispatch job failed');
  });

  expiryWorker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err: err.message }, 'Offer expiry job failed');
  });

  return {
    stop: async () => {
      await Promise.all([dispatchWorker.close(), expiryWorker.close()]);
      await Promise.all(
        [dispatchConn, expiryConn].map(async (conn) => {
          try {
            await conn.quit();
          } catch {
            conn.disconnect();
          }
        }),
      );
    },
  };
}
