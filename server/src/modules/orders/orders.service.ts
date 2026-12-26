import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { logger } from '../../config/logger.js';
import { getRedis } from '../../config/redis.js';
import { enqueueDispatch } from '../../jobs/queues.js';
import type { AuthContext } from '../../middleware/auth.js';
import { AppError } from '../../middleware/error.js';
import { User } from '../auth/auth.model.js';
import { Offer } from '../dispatch/dispatch.model.js';
import { riderOrdersKey } from '../riders/riders.service.js';
import { publishOrderStatusEvent, travelSeconds } from '../tracking/tracking.service.js';
import { Order, type OrderDoc } from './orders.model.js';
import type { CreateOrderInput, SerializedOrder } from './orders.schema.js';
import { assertTransitionAllowed, type OrderStatus } from './orders.stateMachine.js';

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 11000
  );
}

function hashOrderRequest(
  restaurantId: string,
  items: CreateOrderInput['items'],
  drop: { lat: number; lng: number },
): string {
  const canonical = JSON.stringify({
    restaurant_id: restaurantId,
    items: items.map((item) => ({
      name: item.name,
      qty: item.qty,
      price: item.price,
    })),
    drop: {
      lat: drop.lat,
      lng: drop.lng,
    },
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function serializeOrder(order: OrderDoc): SerializedOrder {
  return {
    id: order._id.toString(),
    status: order.status,
    total: order.total,
    payment_status: order.paymentStatus,
    restaurant_id: order.restaurantId.toString(),
    customer_id: order.customerId.toString(),
    rider_id: order.riderId ? order.riderId.toString() : null,
    items: order.items.map((item) => ({
      name: item.name,
      qty: item.qty,
      price: item.price,
    })),
    drop: {
      lat: order.drop.lat,
      lng: order.drop.lng,
    },
    eta_seconds: order.status === 'DELIVERED' ? 0 : null,
    delay_reason: null,
    created_at: order.createdAt.toISOString(),
  };
}

function assertOrderOwnership(order: OrderDoc, auth: AuthContext): void {
  if (auth.role === 'admin') {
    return;
  }
  if (auth.role === 'customer' && order.customerId.toString() === auth.userId) {
    return;
  }
  if (auth.role === 'restaurant' && order.restaurantId.toString() === auth.userId) {
    return;
  }
  if (auth.role === 'rider' && order.riderId && order.riderId.toString() === auth.userId) {
    return;
  }
  throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
}

function resolveIdempotentReplay(existing: OrderDoc, requestHash: string): SerializedOrder {
  if (existing.requestHash !== requestHash) {
    throw new AppError(
      422,
      'IDEMPOTENCY_KEY_REUSED',
      'Idempotency-Key was already used with a different request payload',
    );
  }
  return serializeOrder(existing);
}

const STATUS_TIMESTAMP_FIELD: Partial<Record<OrderStatus, string>> = {
  ACCEPTED: 'acceptedAt',
  READY: 'readyAt',
  PICKED_UP: 'pickedUpAt',
  DELIVERED: 'deliveredAt',
  CANCELLED: 'cancelledAt',
};

export async function createOrder(
  customerId: string,
  input: CreateOrderInput,
  idempotencyKey: string,
): Promise<{ order: SerializedOrder; replayed: boolean }> {
  let drop = input.drop;
  if (!drop) {
    const customer = await User.findById(customerId).select({ location: 1 }).lean().exec();
    if (!customer?.location) {
      throw new AppError(
        422,
        'DROP_REQUIRED',
        'Drop location is required when no default customer location is saved',
      );
    }
    drop = { lat: customer.location.lat, lng: customer.location.lng };
  }

  const requestHash = hashOrderRequest(input.restaurant_id, input.items, drop);

  const existing = await Order.findOne({ customerId, idempotencyKey }).exec();
  if (existing) {
    return {
      order: resolveIdempotentReplay(existing as OrderDoc, requestHash),
      replayed: true,
    };
  }

  const restaurant = await User.findOne({ _id: input.restaurant_id, role: 'restaurant' })
    .select({ _id: 1 })
    .lean()
    .exec();
  if (!restaurant) {
    throw new AppError(404, 'NOT_FOUND', 'Restaurant not found');
  }

  const total = input.items.reduce((sum, item) => sum + item.qty * item.price, 0);

  try {
    const orderDoc = await Order.create({
      customerId: new mongoose.Types.ObjectId(customerId),
      restaurantId: new mongoose.Types.ObjectId(input.restaurant_id),
      riderId: null,
      items: input.items.map((item) => ({
        name: item.name,
        qty: item.qty,
        price: item.price,
      })),
      total,
      drop,
      status: 'PLACED',
      paymentStatus: 'PENDING',
      idempotencyKey,
      requestHash,
    });

    return { order: serializeOrder(orderDoc as OrderDoc), replayed: false };
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const winner = await Order.findOne({ customerId, idempotencyKey }).exec();
      if (winner) {
        return {
          order: resolveIdempotentReplay(winner as OrderDoc, requestHash),
          replayed: true,
        };
      }
    }
    throw err;
  }
}

export async function getOrderById(orderId: string, auth: AuthContext): Promise<SerializedOrder> {
  const order = await Order.findById(orderId).exec();
  if (!order) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found');
  }

  assertOrderOwnership(order as OrderDoc, auth);
  return serializeOrder(order as OrderDoc);
}

export async function listOrders(auth: AuthContext): Promise<{ orders: SerializedOrder[] }> {
  const filter: Record<string, unknown> = {};

  if (auth.role === 'customer') {
    filter.customerId = new mongoose.Types.ObjectId(auth.userId);
  } else if (auth.role === 'restaurant') {
    filter.restaurantId = new mongoose.Types.ObjectId(auth.userId);
  } else if (auth.role === 'rider') {
    filter.riderId = new mongoose.Types.ObjectId(auth.userId);
  }

  const docs = await Order.find(filter).sort({ createdAt: -1, _id: -1 }).limit(50).exec();

  return {
    orders: docs.map((doc) => serializeOrder(doc as OrderDoc)),
  };
}

export async function updateOrderStatus(
  orderId: string,
  auth: AuthContext,
  targetStatus: OrderStatus,
): Promise<SerializedOrder> {
  const session = await mongoose.startSession();
  let releasedRiderId: string | null = null;
  let updatedRiderId: string | null = null;
  try {
    let result: SerializedOrder | null = null;

    await session.withTransaction(async () => {
      const order = await Order.findById(orderId).session(session).exec();
      if (!order) {
        throw new AppError(404, 'NOT_FOUND', 'Order not found');
      }

      assertOrderOwnership(order as OrderDoc, auth);
      assertTransitionAllowed(order.status, targetStatus, auth.role);

      if (targetStatus === 'ACCEPTED' && order.paymentStatus !== 'PAID') {
        throw new AppError(
          409,
          'PAYMENT_REQUIRED',
          'Order payment must be completed before accepting',
        );
      }

      const updateFields: Record<string, unknown> = {
        status: targetStatus,
      };
      const tsField = STATUS_TIMESTAMP_FIELD[targetStatus];
      if (tsField) {
        const now = new Date();
        updateFields[tsField] = now;
        if (targetStatus === 'ACCEPTED') {
          const restaurant = await User.findById(order.restaurantId)
            .select({ location: 1 })
            .session(session)
            .lean()
            .exec();
          const restLoc = restaurant?.location ?? order.drop;
          const travelMs = travelSeconds(restLoc, order.drop) * 1000;
          updateFields.promisedAt = new Date(now.getTime() + 15 * 60_000 + travelMs + 5 * 60_000);
        }
      }
      if (targetStatus === 'CANCELLED' && order.paymentStatus === 'PAID') {
        updateFields.paymentStatus = 'REFUND_PENDING';
      }

      const updated = await Order.findOneAndUpdate(
        { _id: order._id, status: order.status },
        { $set: updateFields },
        { returnDocument: 'after', session },
      ).exec();

      if (!updated) {
        throw new AppError(
          409,
          'ILLEGAL_TRANSITION',
          'Order state changed concurrently; please retry',
        );
      }

      if (targetStatus === 'CANCELLED' || targetStatus === 'DELIVERED') {
        await Offer.updateMany(
          { orderId: order._id, status: 'PENDING' },
          { $set: { status: 'CANCELLED' } },
          { session },
        ).exec();

        if (order.riderId) {
          await User.updateOne(
            { _id: order.riderId, load: { $gt: 0 } },
            { $inc: { load: -1 } },
            { session },
          ).exec();
          releasedRiderId = order.riderId.toString();
        }
      }

      result = serializeOrder(updated as OrderDoc);
      updatedRiderId = updated.riderId ? updated.riderId.toString() : null;
    });

    if (!result) {
      throw new Error('Order status transaction completed without a result');
    }

    await publishOrderStatusEvent(orderId, targetStatus, updatedRiderId);

    if (targetStatus === 'READY') {
      try {
        await enqueueDispatch(orderId);
      } catch (err) {
        logger.error({ err, orderId }, 'Failed to enqueue dispatch after READY');
      }
    }

    if (releasedRiderId && (targetStatus === 'CANCELLED' || targetStatus === 'DELIVERED')) {
      try {
        await getRedis().srem(riderOrdersKey(releasedRiderId), orderId);
      } catch (err) {
        logger.error(
          { err, orderId, riderId: releasedRiderId },
          'Failed to remove order from Redis active set',
        );
      }
    }

    return result;
  } finally {
    await session.endSession();
  }
}
