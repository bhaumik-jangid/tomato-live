import { getRedis } from '../../config/redis.js';
import { User } from '../auth/auth.model.js';
import { Order, type OrderDoc } from '../orders/orders.model.js';
import type { SerializedOrder } from '../orders/orders.schema.js';
import { serializeOrder } from '../orders/orders.service.js';
import type { OrderStatus } from '../orders/orders.stateMachine.js';
import { RIDERS_SEEN_KEY } from '../riders/riders.service.js';
import { computeDelayInfo } from '../support/support.service.js';
import type { LatLng } from '../tracking/tracking.service.js';
import type { AdminDelayItem } from './admin.schema.js';

export async function listAdminOrders(
  status?: OrderStatus,
): Promise<{ orders: SerializedOrder[] }> {
  const filter: Record<string, unknown> = status ? { status } : {};
  const docs = await Order.find(filter).sort({ createdAt: -1, _id: -1 }).limit(50).exec();
  return {
    orders: docs.map((doc) => serializeOrder(doc as OrderDoc)),
  };
}

export async function listAdminDelays(
  now: Date = new Date(),
): Promise<{ delays: AdminDelayItem[] }> {
  const activeOrders = (await Order.find({
    status: { $in: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'] },
  })
    .sort({ createdAt: 1 })
    .exec()) as OrderDoc[];

  if (activeOrders.length === 0) {
    return { delays: [] };
  }

  const restaurantIds = [...new Set(activeOrders.map((o) => o.restaurantId.toString()))];
  const restaurants = await User.find({ _id: { $in: restaurantIds } })
    .select({ location: 1 })
    .lean()
    .exec();
  const restLocMap = new Map<string, LatLng>();
  for (const r of restaurants) {
    if (r.location) {
      restLocMap.set(r._id.toString(), { lat: r.location.lat, lng: r.location.lng });
    }
  }

  const redis = getRedis();
  const delays: AdminDelayItem[] = [];

  for (const order of activeOrders) {
    const restaurantLocation = restLocMap.get(order.restaurantId.toString()) ?? {
      lat: order.drop.lat,
      lng: order.drop.lng,
    };

    let riderSeenAtMs: number | null = null;
    if (order.riderId) {
      const score = await redis.zscore(RIDERS_SEEN_KEY, order.riderId.toString());
      if (score !== null && Number.isFinite(Number(score))) {
        riderSeenAtMs = Number(score);
      }
    }

    const info = computeDelayInfo(order, { restaurantLocation, riderSeenAtMs, now });
    if (info.reason) {
      delays.push({
        order_id: order._id.toString(),
        status: order.status,
        reason: info.reason,
        minutes_late: info.minutesLate,
      });
    }
  }

  return { delays };
}
