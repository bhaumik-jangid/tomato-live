import { logger } from '../config/logger.js';
import { getRedis } from '../config/redis.js';
import { Offer } from '../modules/dispatch/dispatch.model.js';
import { expireOffer } from '../modules/dispatch/dispatch.service.js';
import { Order } from '../modules/orders/orders.model.js';
import { riderOrdersKey, sweepStaleRiders } from '../modules/riders/riders.service.js';
import { enqueueDispatch } from './queues.js';

export const STALE_RIDER_SWEEP_INTERVAL_MS = 10_000;
export const DISPATCH_SWEEP_INTERVAL_MS = 5_000;

export function startStaleRiderSweeper(
  intervalMs: number = STALE_RIDER_SWEEP_INTERVAL_MS,
): () => void {
  let running = false;

  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const removed = await sweepStaleRiders();
      if (removed > 0) {
        logger.info({ removed }, 'Swept stale riders from riders:geo');
      }
    } catch (err) {
      logger.error({ err }, 'Stale rider sweep failed');
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();

  return () => {
    clearInterval(timer);
  };
}

export async function sweepDispatch(
  now: Date = new Date(),
  skipEnqueue = false,
): Promise<{ expiredCount: number; requeuedCount: number }> {
  let expiredCount = 0;
  let requeuedCount = 0;

  const overdueOffers = await Offer.find({
    status: 'PENDING',
    expiresAt: { $lte: now },
  })
    .select({ _id: 1 })
    .limit(100)
    .lean()
    .exec();

  for (const offer of overdueOffers) {
    const expired = await expireOffer(offer._id.toString(), now, skipEnqueue);
    if (expired) {
      expiredCount += 1;
    }
  }

  const readyOrders = await Order.find({
    status: 'READY',
    riderId: null,
  })
    .select({ _id: 1 })
    .limit(100)
    .lean()
    .exec();

  if (readyOrders.length > 0) {
    const readyIds = readyOrders.map((o) => o._id);
    const pendingOffers = await Offer.find({
      orderId: { $in: readyIds },
      status: 'PENDING',
    })
      .select({ orderId: 1 })
      .lean()
      .exec();
    const withPending = new Set(pendingOffers.map((o) => o.orderId.toString()));

    for (const order of readyOrders) {
      const orderId = order._id.toString();
      if (withPending.has(orderId)) continue;
      requeuedCount += 1;
      if (!skipEnqueue) {
        try {
          await enqueueDispatch(orderId);
        } catch (err) {
          logger.error({ err, orderId }, 'Sweeper failed to enqueue dispatch');
        }
      }
    }
  }

  return { expiredCount, requeuedCount };
}

export function startDispatchSweeper(intervalMs: number = DISPATCH_SWEEP_INTERVAL_MS): () => void {
  let running = false;

  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const { expiredCount, requeuedCount } = await sweepDispatch();
      if (expiredCount > 0 || requeuedCount > 0) {
        logger.info({ expiredCount, requeuedCount }, 'Dispatch sweep completed');
      }
    } catch (err) {
      logger.error({ err }, 'Dispatch sweep failed');
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();

  return () => {
    clearInterval(timer);
  };
}

export async function rebuildRiderOrderSets(): Promise<number> {
  const redis = getRedis();

  const existingKeys = await redis.keys('rider:*:orders');
  if (existingKeys.length > 0) {
    await redis.del(...existingKeys);
  }

  const activeOrders = await Order.find({
    status: { $in: ['READY', 'PICKED_UP'] },
    riderId: { $ne: null },
  })
    .select({ _id: 1, riderId: 1 })
    .lean()
    .exec();

  if (activeOrders.length === 0) {
    return 0;
  }

  const pipeline = redis.pipeline();
  for (const order of activeOrders) {
    if (!order.riderId) continue;
    pipeline.sadd(riderOrdersKey(order.riderId.toString()), order._id.toString());
  }
  await pipeline.exec();
  return activeOrders.length;
}
