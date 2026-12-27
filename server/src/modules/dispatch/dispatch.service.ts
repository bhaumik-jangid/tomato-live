import mongoose from 'mongoose';
import { logger } from '../../config/logger.js';
import { getRedis } from '../../config/redis.js';
import {
  NO_CANDIDATE_RETRY_MS,
  OFFER_TTL_MS,
  enqueueDispatch,
  enqueueOfferExpiry,
} from '../../jobs/queues.js';
import { AppError } from '../../middleware/error.js';
import { User } from '../auth/auth.model.js';
import { Order } from '../orders/orders.model.js';
import { RIDERS_GEO_KEY, isRiderOnline, riderOrdersKey } from '../riders/riders.service.js';
import { publishOrderStatusEvent } from '../tracking/tracking.service.js';
import { Offer } from './dispatch.model.js';
import type { OfferItem } from './dispatch.schema.js';

const SEARCH_RADIUS_KM = 5;

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 11000
  );
}

function isWriteConflictError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 112
  );
}

export interface DispatchOptions {
  now?: Date;
  skipEnqueue?: boolean;
  queueWaitMs?: number;
  inWorker?: boolean;
}

export interface DispatchResult {
  offered: boolean;
  offerId?: string;
  riderId?: string;
  reason?: 'not_eligible' | 'already_offered' | 'no_candidate';
}

// Per-order no_candidate retry counter for Stage 1 latency diagnostics.
const noCandidateRetryCounts = new Map<string, number>();

export async function dispatchOrder(
  orderId: string,
  options: DispatchOptions = {},
): Promise<DispatchResult> {
  const jobStartMs = Date.now();
  const queueWaitMs = options.queueWaitMs ?? 0;
  let candidatesTotal = 0;
  let candidatesExamined = 0;
  let dbTimeMs = 0;
  let txRetries = 0;
  const now = options.now ?? new Date();

  const logTiming = (
    outcome: 'offered' | 'not_eligible' | 'already_offered' | 'no_candidate',
    extra: Record<string, unknown> = {},
  ): void => {
    logger.info(
      {
        orderId,
        outcome,
        queueWaitMs,
        candidatesTotal,
        candidatesExamined,
        dbTimeMs: Math.round(dbTimeMs),
        txRetries,
        noCandidateRetries: noCandidateRetryCounts.get(orderId) ?? 0,
        totalMs: Date.now() - jobStartMs,
        ...extra,
      },
      'Dispatch job timing',
    );
  };

  let t = Date.now();
  const order = await Order.findById(orderId)
    .select({ status: 1, riderId: 1, restaurantId: 1, triedRiderIds: 1, readyAt: 1 })
    .lean()
    .exec();
  dbTimeMs += Date.now() - t;

  if (!order || order.status !== 'READY' || order.riderId !== null) {
    logTiming('not_eligible');
    return { offered: false, reason: 'not_eligible' };
  }

  t = Date.now();
  const existingPending = await Offer.findOne({ orderId: order._id, status: 'PENDING' })
    .select({ _id: 1 })
    .lean()
    .exec();
  dbTimeMs += Date.now() - t;
  if (existingPending) {
    logTiming('already_offered');
    return { offered: false, reason: 'already_offered' };
  }

  t = Date.now();
  const restaurant = await User.findById(order.restaurantId).select({ location: 1 }).lean().exec();
  dbTimeMs += Date.now() - t;
  if (!restaurant?.location) {
    const retries = (noCandidateRetryCounts.get(orderId) ?? 0) + 1;
    noCandidateRetryCounts.set(orderId, retries);
    logTiming('no_candidate');
    return { offered: false, reason: 'no_candidate' };
  }

  const rawCandidates = (await getRedis().geosearch(
    RIDERS_GEO_KEY,
    'FROMLONLAT',
    restaurant.location.lng,
    restaurant.location.lat,
    'BYRADIUS',
    SEARCH_RADIUS_KM,
    'km',
    'ASC',
  )) as string[];
  candidatesTotal = rawCandidates.length;

  const triedSet = new Set(order.triedRiderIds.map((id) => id.toString()));

  for (const candidateId of rawCandidates) {
    candidatesExamined += 1;
    if (triedSet.has(candidateId)) {
      continue;
    }

    const online = await isRiderOnline(candidateId, now.getTime());
    if (!online) {
      continue;
    }

    t = Date.now();
    const riderCheck = await User.findOne({
      _id: candidateId,
      role: 'rider',
    })
      .select({ load: 1, capacity: 1 })
      .lean()
      .exec();
    dbTimeMs += Date.now() - t;
    if (!riderCheck || riderCheck.load >= riderCheck.capacity) {
      continue;
    }

    const session = await mongoose.startSession();
    try {
      let createdOfferId: string | null = null;
      let abortAll = false;
      t = Date.now();

      await session.withTransaction(async () => {
        const currentOrder = await Order.findOne({
          _id: order._id,
          status: 'READY',
          riderId: null,
        })
          .select({ _id: 1 })
          .session(session)
          .exec();
        if (!currentOrder) {
          abortAll = true;
          return;
        }

        const reservedRider = await User.findOneAndUpdate(
          {
            _id: candidateId,
            role: 'rider',
            $expr: { $lt: ['$load', '$capacity'] },
          },
          { $inc: { load: 1 } },
          { returnDocument: 'after', session },
        ).exec();
        if (!reservedRider) {
          return;
        }

        const [offerDoc] = await Offer.create(
          [
            {
              orderId: order._id,
              riderId: new mongoose.Types.ObjectId(candidateId),
              status: 'PENDING',
              expiresAt: new Date(now.getTime() + OFFER_TTL_MS),
            },
          ],
          { session },
        );
        if (!offerDoc) {
          throw new Error('Failed to create offer document');
        }

        const updatedOrder = await Order.findOneAndUpdate(
          { _id: order._id, status: 'READY', riderId: null },
          { $addToSet: { triedRiderIds: new mongoose.Types.ObjectId(candidateId) } },
          { returnDocument: 'after', session },
        ).exec();
        if (!updatedOrder) {
          throw new Error('ORDER_NO_LONGER_READY');
        }

        createdOfferId = offerDoc._id.toString();
      });
      dbTimeMs += Date.now() - t;

      if (abortAll) {
        logTiming('not_eligible');
        return { offered: false, reason: 'not_eligible' };
      }

      if (createdOfferId) {
        const readyToOfferMs = order.readyAt ? Date.now() - order.readyAt.getTime() : null;
        logTiming('offered', { riderId: candidateId, offerId: createdOfferId, readyToOfferMs });
        noCandidateRetryCounts.delete(orderId);
        logger.info(
          { orderId, riderId: candidateId, offerId: createdOfferId },
          'Dispatch offer created',
        );
        if (!options.skipEnqueue) {
          try {
            await enqueueOfferExpiry(createdOfferId, OFFER_TTL_MS);
          } catch (err) {
            logger.error({ err, orderId, offerId: createdOfferId }, 'Failed to enqueue offer expiry');
          }
        }
        return { offered: true, offerId: createdOfferId, riderId: candidateId };
      }
      txRetries += 1;
    } catch (err) {
      dbTimeMs += Date.now() - t;
      if (isDuplicateKeyError(err)) {
        logTiming('already_offered');
        return { offered: false, reason: 'already_offered' };
      }
      if (err instanceof Error && err.message === 'ORDER_NO_LONGER_READY') {
        logTiming('not_eligible');
        return { offered: false, reason: 'not_eligible' };
      }
      if (isWriteConflictError(err)) {
        txRetries += 1;
        t = Date.now();
        const nowPending = await Offer.findOne({ orderId: order._id, status: 'PENDING' })
          .select({ _id: 1 })
          .lean()
          .exec();
        dbTimeMs += Date.now() - t;
        if (nowPending) {
          logTiming('already_offered');
          return { offered: false, reason: 'already_offered' };
        }
        continue;
      }
      throw err;
    } finally {
      await session.endSession();
    }
  }

  // No candidate available: reset triedRiderIds and retry in 10 s.
  t = Date.now();
  await Order.updateOne(
    { _id: order._id, status: 'READY', riderId: null },
    { $set: { triedRiderIds: [] } },
  ).exec();
  dbTimeMs += Date.now() - t;

  if (!options.skipEnqueue && !options.inWorker) {
    try {
      await enqueueDispatch(orderId, NO_CANDIDATE_RETRY_MS);
    } catch (err) {
      logger.error({ err, orderId }, 'Failed to schedule retry dispatch');
    }
  }

  const retries = (noCandidateRetryCounts.get(orderId) ?? 0) + 1;
  noCandidateRetryCounts.set(orderId, retries);
  logTiming('no_candidate');
  logger.info({ orderId }, 'No dispatch candidate available, scheduled retry');
  return { offered: false, reason: 'no_candidate' };
}

export async function listRiderOffers(
  riderId: string,
  now: Date = new Date(),
): Promise<{ offers: OfferItem[] }> {
  const docs = await Offer.find({
    riderId: new mongoose.Types.ObjectId(riderId),
    status: 'PENDING',
    expiresAt: { $gt: now },
  })
    .select({ _id: 1, orderId: 1 })
    .sort({ createdAt: 1 })
    .lean()
    .exec();

  return {
    offers: docs.map((doc) => ({
      offer_id: doc._id.toString(),
      order_id: doc.orderId.toString(),
    })),
  };
}

export async function acceptOffer(
  riderId: string,
  offerId: string,
  now: Date = new Date(),
): Promise<OfferItem> {
  const session = await mongoose.startSession();
  let result: OfferItem | null = null;
  let needsRedisAdd = false;

  try {
    await session.withTransaction(async () => {
      const offer = await Offer.findById(offerId).session(session).exec();
      if (!offer) {
        throw new AppError(404, 'NOT_FOUND', 'Offer not found');
      }

      if (offer.riderId.toString() !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Offer belongs to another rider');
      }

      if (offer.status === 'ACCEPTED') {
        result = {
          offer_id: offer._id.toString(),
          order_id: offer.orderId.toString(),
        };
        return;
      }

      if (offer.status === 'EXPIRED') {
        throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
      }

      if (offer.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_NOT_AVAILABLE', 'Offer is no longer available');
      }

      if (offer.expiresAt.getTime() <= now.getTime()) {
        throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
      }

      const acceptedOffer = await Offer.findOneAndUpdate(
        {
          _id: offer._id,
          riderId: new mongoose.Types.ObjectId(riderId),
          status: 'PENDING',
          expiresAt: { $gt: now },
        },
        { $set: { status: 'ACCEPTED' } },
        { returnDocument: 'after', session },
      ).exec();
      if (!acceptedOffer) {
        throw new AppError(409, 'OFFER_NOT_AVAILABLE', 'Offer is no longer available');
      }

      const assignedOrder = await Order.findOneAndUpdate(
        {
          _id: offer.orderId,
          status: 'READY',
          riderId: null,
        },
        { $set: { riderId: new mongoose.Types.ObjectId(riderId) } },
        { returnDocument: 'after', session },
      ).exec();
      if (!assignedOrder) {
        throw new AppError(409, 'OFFER_NOT_AVAILABLE', 'Order is no longer available');
      }

      // Rider load is unchanged because creating the offer already reserved the slot.
      result = {
        offer_id: acceptedOffer._id.toString(),
        order_id: acceptedOffer.orderId.toString(),
      };
      needsRedisAdd = true;
    });
  } finally {
    await session.endSession();
  }

  if (!result) {
    throw new Error('Accept offer transaction completed without a result');
  }

  const finalResult = result as OfferItem;
  if (needsRedisAdd) {
    try {
      await getRedis().sadd(riderOrdersKey(riderId), finalResult.order_id);
    } catch (err) {
      logger.error(
        { err, riderId, orderId: finalResult.order_id },
        'Failed to add accepted order to Redis active set',
      );
    }
    await publishOrderStatusEvent(finalResult.order_id, 'READY', riderId);
    logger.info(
      { orderId: finalResult.order_id, riderId, offerId: finalResult.offer_id },
      'Dispatch offer accepted',
    );
  }

  return finalResult;
}

export async function expireOffer(
  offerId: string,
  now: Date = new Date(),
  skipEnqueue = false,
): Promise<boolean> {
  const session = await mongoose.startSession();
  let expiredOrderId: string | null = null;
  let expiredRiderId: string | null = null;

  try {
    await session.withTransaction(async () => {
      const updatedOffer = await Offer.findOneAndUpdate(
        {
          _id: offerId,
          status: 'PENDING',
          expiresAt: { $lte: now },
        },
        { $set: { status: 'EXPIRED' } },
        { returnDocument: 'after', session },
      ).exec();

      if (!updatedOffer) {
        return;
      }

      await User.updateOne(
        { _id: updatedOffer.riderId, load: { $gt: 0 } },
        { $inc: { load: -1 } },
        { session },
      ).exec();

      expiredOrderId = updatedOffer.orderId.toString();
      expiredRiderId = updatedOffer.riderId.toString();
    });
  } finally {
    await session.endSession();
  }

  if (!expiredOrderId) {
    return false;
  }

  logger.info({ orderId: expiredOrderId, riderId: expiredRiderId, offerId }, 'Dispatch offer expired');
  if (!skipEnqueue) {
    try {
      await enqueueDispatch(expiredOrderId);
    } catch (err) {
      logger.error({ err, orderId: expiredOrderId, offerId }, 'Failed to requeue order after expiry');
    }
  }
  return true;
}
