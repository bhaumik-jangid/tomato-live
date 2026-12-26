import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import type { AuthContext } from '../../middleware/auth.js';
import { AppError } from '../../middleware/error.js';
import { User } from '../auth/auth.model.js';
import { Order, OrderEvent, type OrderDoc, type OrderEventDoc } from './orders.model.js';
import type {
  CreateOrderInput,
  ListOrdersQuery,
  SerializedOrder,
  SerializedOrderEvent,
  SerializedOrderWithEvents,
  TransitionOrderInput,
} from './orders.schema.js';
import { assertTransitionAllowed } from './orders.stateMachine.js';

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 11000
  );
}

function hashOrderRequest(input: CreateOrderInput): string {
  const canonical = JSON.stringify({
    restaurant_id: input.restaurant_id,
    items: input.items.map((item) => ({
      name: item.name,
      qty: item.qty,
      unit_price_cents: item.unit_price_cents,
    })),
    dropoff: {
      lat: input.dropoff.lat,
      lng: input.dropoff.lng,
    },
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function serializeOrder(order: OrderDoc): SerializedOrder {
  const result: SerializedOrder = {
    id: order._id.toString(),
    customer_id: order.customerId.toString(),
    restaurant_id: order.restaurantId.toString(),
    rider_id: order.riderId ? order.riderId.toString() : null,
    items: order.items.map((item) => ({
      name: item.name,
      qty: item.qty,
      unit_price_cents: item.unitPriceCents,
    })),
    total_cents: order.totalCents,
    dropoff: {
      lat: order.dropoff.lat,
      lng: order.dropoff.lng,
    },
    status: order.status,
    version: order.version,
    created_at: order.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
  };

  if (order.cancelReason) {
    result.cancel_reason = order.cancelReason;
  }

  return result;
}

function serializeOrderEvent(event: OrderEventDoc): SerializedOrderEvent {
  const result: SerializedOrderEvent = {
    id: event._id.toString(),
    order_id: event.orderId.toString(),
    from: event.from ?? null,
    to: event.to,
    actor_id: event.actorId.toString(),
    actor_role: event.actorRole,
    created_at: event.createdAt.toISOString(),
  };

  if (event.reason) {
    result.reason = event.reason;
  }

  return result;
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
      409,
      'IDEMPOTENCY_CONFLICT',
      'Idempotency-Key was already used with a different request payload',
    );
  }
  return serializeOrder(existing);
}

export async function createOrder(
  customerId: string,
  input: CreateOrderInput,
  idempotencyKey?: string,
): Promise<{ order: SerializedOrder; replayed: boolean }> {
  const requestHash = idempotencyKey ? hashOrderRequest(input) : undefined;

  if (idempotencyKey && requestHash) {
    const existing = await Order.findOne({ customerId, idempotencyKey }).exec();
    if (existing) {
      return {
        order: resolveIdempotentReplay(existing as OrderDoc, requestHash),
        replayed: true,
      };
    }
  }

  const restaurant = await User.findOne({ _id: input.restaurant_id, role: 'restaurant' })
    .select({ _id: 1 })
    .lean()
    .exec();
  if (!restaurant) {
    throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
  }

  const totalCents = input.items.reduce((sum, item) => sum + item.qty * item.unit_price_cents, 0);

  const session = await mongoose.startSession();
  try {
    let createdOrder: OrderDoc | null = null;

    await session.withTransaction(async () => {
      const [orderDoc] = await Order.create(
        [
          {
            customerId: new mongoose.Types.ObjectId(customerId),
            restaurantId: new mongoose.Types.ObjectId(input.restaurant_id),
            items: input.items.map((item) => ({
              name: item.name,
              qty: item.qty,
              unitPriceCents: item.unit_price_cents,
            })),
            totalCents,
            dropoff: input.dropoff,
            status: 'PENDING_PAYMENT',
            version: 1,
            ...(idempotencyKey ? { idempotencyKey, requestHash } : {}),
          },
        ],
        { session },
      );

      if (!orderDoc) {
        throw new Error('Failed to create order document');
      }

      await OrderEvent.create(
        [
          {
            orderId: orderDoc._id,
            from: null,
            to: 'PENDING_PAYMENT',
            actorId: new mongoose.Types.ObjectId(customerId),
            actorRole: 'customer',
          },
        ],
        { session },
      );

      createdOrder = orderDoc as OrderDoc;
    });

    if (!createdOrder) {
      throw new Error('Order creation transaction completed without an order document');
    }

    return { order: serializeOrder(createdOrder), replayed: false };
  } catch (err) {
    if (idempotencyKey && requestHash && isDuplicateKeyError(err)) {
      const existing = await Order.findOne({ customerId, idempotencyKey }).exec();
      if (existing) {
        return {
          order: resolveIdempotentReplay(existing as OrderDoc, requestHash),
          replayed: true,
        };
      }
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

export async function getOrderById(
  orderId: string,
  auth: AuthContext,
): Promise<SerializedOrderWithEvents> {
  const order = await Order.findById(orderId).exec();
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  assertOrderOwnership(order as OrderDoc, auth);

  const events = await OrderEvent.find({ orderId: order._id })
    .sort({ createdAt: 1, _id: 1 })
    .exec();

  return {
    ...serializeOrder(order as OrderDoc),
    events: events.map((event) => serializeOrderEvent(event as OrderEventDoc)),
  };
}

export async function listOrders(
  auth: AuthContext,
  query: ListOrdersQuery,
): Promise<{ orders: SerializedOrder[]; next_cursor: string | null }> {
  const filter: Record<string, unknown> = {};

  if (auth.role === 'customer') {
    filter.customerId = new mongoose.Types.ObjectId(auth.userId);
  } else if (auth.role === 'restaurant') {
    filter.restaurantId = new mongoose.Types.ObjectId(auth.userId);
  } else if (auth.role === 'rider') {
    filter.riderId = new mongoose.Types.ObjectId(auth.userId);
  }

  if (query.status) {
    filter.status = query.status;
  }
  if (query.cursor) {
    filter._id = { $lt: new mongoose.Types.ObjectId(query.cursor) };
  }

  const docs = await Order.find(filter)
    .sort({ _id: -1 })
    .limit(query.limit + 1)
    .exec();

  const hasMore = docs.length > query.limit;
  const page = hasMore ? docs.slice(0, query.limit) : docs;
  const lastDoc = hasMore ? page[page.length - 1] : undefined;
  const nextCursor = lastDoc ? lastDoc._id.toString() : null;

  return {
    orders: page.map((doc) => serializeOrder(doc as OrderDoc)),
    next_cursor: nextCursor,
  };
}

export async function transitionOrder(
  orderId: string,
  auth: AuthContext,
  input: TransitionOrderInput,
): Promise<SerializedOrderWithEvents> {
  if (input.to === 'ASSIGNED' && input.rider_id) {
    const rider = await User.findOne({ _id: input.rider_id, role: 'rider' })
      .select({ _id: 1 })
      .lean()
      .exec();
    if (!rider) {
      throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
    }
  }

  const session = await mongoose.startSession();
  try {
    let result: SerializedOrderWithEvents | null = null;

    await session.withTransaction(async () => {
      const order = await Order.findById(orderId).session(session).exec();
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      assertOrderOwnership(order as OrderDoc, auth);
      assertTransitionAllowed(order.status, input.to, auth.role);

      const updateFields: Record<string, unknown> = {
        status: input.to,
      };
      if (input.to === 'CANCELLED' && input.reason) {
        updateFields.cancelReason = input.reason;
      }
      if (input.to === 'ASSIGNED' && input.rider_id) {
        updateFields.riderId = new mongoose.Types.ObjectId(input.rider_id);
      }

      const updated = await Order.findOneAndUpdate(
        { _id: order._id, status: order.status },
        { $set: updateFields, $inc: { version: 1 } },
        { returnDocument: 'after', session },
      ).exec();

      if (!updated) {
        throw new AppError(
          409,
          'INVALID_TRANSITION',
          'Order state changed concurrently; please retry',
        );
      }

      await OrderEvent.create(
        [
          {
            orderId: order._id,
            from: order.status,
            to: input.to,
            actorId: new mongoose.Types.ObjectId(auth.userId),
            actorRole: auth.role,
            ...(input.reason ? { reason: input.reason } : {}),
          },
        ],
        { session },
      );

      const events = await OrderEvent.find({ orderId: order._id })
        .sort({ createdAt: 1, _id: 1 })
        .session(session)
        .exec();

      result = {
        ...serializeOrder(updated as OrderDoc),
        events: events.map((event) => serializeOrderEvent(event as OrderEventDoc)),
      };
    });

    if (!result) {
      throw new Error('Order transition transaction completed without a result');
    }

    return result;
  } finally {
    await session.endSession();
  }
}
