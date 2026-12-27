import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { getEnv } from '../config/env.js';
import { logger } from '../config/logger.js';

export const DISPATCH_QUEUE_NAME = 'dispatch';
export const OFFER_EXPIRY_QUEUE_NAME = 'offer-expiry';
export const OFFER_TTL_MS = 30_000;
export const NO_CANDIDATE_RETRY_MS = 10_000;

export interface DispatchJobData {
  orderId: string;
}

export interface OfferExpiryJobData {
  offerId: string;
}

export function createBullMqConnection(): Redis {
  const client = new Redis(getEnv().REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
  client.on('error', (err) => {
    logger.error({ err: err.message }, 'BullMQ Redis connection error');
  });
  return client;
}

let dispatchQueue: Queue<DispatchJobData> | null = null;
let dispatchQueueConn: Redis | null = null;
let offerExpiryQueue: Queue<OfferExpiryJobData> | null = null;
let offerExpiryQueueConn: Redis | null = null;

export function getDispatchQueue(): Queue<DispatchJobData> {
  if (!dispatchQueue) {
    dispatchQueueConn = createBullMqConnection();
    dispatchQueue = new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
      connection: dispatchQueueConn,
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: true,
      },
    });
  }
  return dispatchQueue;
}

export function getOfferExpiryQueue(): Queue<OfferExpiryJobData> {
  if (!offerExpiryQueue) {
    offerExpiryQueueConn = createBullMqConnection();
    offerExpiryQueue = new Queue<OfferExpiryJobData>(OFFER_EXPIRY_QUEUE_NAME, {
      connection: offerExpiryQueueConn,
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: 100,
      },
    });
  }
  return offerExpiryQueue;
}

export async function enqueueDispatch(orderId: string, delayMs = 0): Promise<void> {
  // BullMQ job ids must not contain ':'.
  // Always use a stable jobId so each order has at most one waiting/delayed dispatch job.
  await getDispatchQueue().add(
    'dispatch-order',
    { orderId },
    {
      jobId: `dispatch-${orderId}`,
      delay: delayMs > 0 ? delayMs : undefined,
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
}

export async function enqueueOfferExpiry(
  offerId: string,
  delayMs: number = OFFER_TTL_MS,
): Promise<void> {
  // BullMQ job ids must not contain ':'.
  await getOfferExpiryQueue().add(
    'expire-offer',
    { offerId },
    {
      jobId: `expire-${offerId}`,
      delay: delayMs > 0 ? delayMs : undefined,
      removeOnComplete: true,
      removeOnFail: 100,
    },
  );
}

export async function closeQueues(): Promise<void> {
  const closers: Array<Promise<unknown>> = [];
  if (dispatchQueue) {
    const q = dispatchQueue;
    dispatchQueue = null;
    closers.push(q.close());
  }
  if (offerExpiryQueue) {
    const q = offerExpiryQueue;
    offerExpiryQueue = null;
    closers.push(q.close());
  }
  await Promise.all(closers);

  const conns: Redis[] = [];
  if (dispatchQueueConn) {
    conns.push(dispatchQueueConn);
    dispatchQueueConn = null;
  }
  if (offerExpiryQueueConn) {
    conns.push(offerExpiryQueueConn);
    offerExpiryQueueConn = null;
  }
  await Promise.all(
    conns.map(async (conn) => {
      try {
        await conn.quit();
      } catch {
        conn.disconnect();
      }
    }),
  );
}
