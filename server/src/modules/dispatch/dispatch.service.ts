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
}

export interface DispatchResult {
  offered: boolean;
  offerId?: string;
  riderId?: string;
  reason?: 'not_eligible' | 'already_offered' | 'no_candidate';
}

export async function dispatchOrder(
  orderId: string,
  options: DispatchOptions = {},
): Promise<DispatchResult> {
  const now = options.now ?? new Date();
  const order = await Order.findById(orderId)
    .select({ status: 1, riderId: 1, restaurantId: 1, triedRiderIds: 1 })
    .lean()
    .exec();

  if (!order || order.status !== 'READY' || order.riderId !== null) {
    return { offered: false, reason: 'not_eligible' };
  }

  const existingPending = await Offer.findOne({ orderId: order._id, status: 'PENDING' })
    .select({ _id: 1 })
    .lean()
    .exec();
  if (existingPending) {
    return { offered: false, reason: 'already_offered' };
  }

  const restaurant = await User.findById(order.restaurantId).select({ location: 1 }).lean().exec();
  if (!restaurant?.location) {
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

  const triedSet = new Set(order.triedRiderIds.map((id) => id.toString()));

  for (const candidateId of rawCandidates) {
    if (triedSet.has(candidateId)) {
      continue;
    }

    const online = await isRiderOnline(candidateId, now.getTime());
    if (!online) {
      continue;
    }

    const riderCheck = await User.findOne({
      _id: candidateId,
      role: 'rider',
    })
      .select({ load: 1, capacity: 1 })
      .lean()
      .exec();
    if (!riderCheck || riderCheck.load >= riderCheck.capacity) {
      continue;
    }

    const session = await mongoose.startSession();
    try {
      let createdOfferId: string | null = null;
      let abortAll = false;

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

      if (abortAll) {
        return { offered: false, reason: 'not_eligible' };
      }

      if (createdOfferId) {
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
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        return { offered: false, reason: 'already_offered' };
      }
      if (err instanceof Error && err.message === 'ORDER_NO_LONGER_READY') {
        return { offered: false, reason: 'not_eligible' };
      }
      if (isWriteConflictError(err)) {
        const nowPending = await Offer.findOne({ orderId: order._id, status: 'PENDING' })
          .select({ _id: 1 })
          .lean()
          .exec();
        if (nowPending) {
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
  await Order.updateOne(
    { _id: order._id, status: 'READY', riderId: null },
    { $set: { triedRiderIds: [] } },
  ).exec();

  if (!options.skipEnqueue) {
    try {
      await enqueueDispatch(orderId, NO_CANDIDATE_RETRY_MS);
    } catch (err) {
      logger.error({ err, orderId }, 'Failed to schedule retry dispatch');
    }
  }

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
