import { logger } from '../../config/logger.js';
import { getRedis } from '../../config/redis.js';
import type { AuthContext } from '../../middleware/auth.js';
import { AppError } from '../../middleware/error.js';
import { User } from '../auth/auth.model.js';
import { Order, type OrderDoc } from '../orders/orders.model.js';
import type { OrderStatus } from '../orders/orders.stateMachine.js';
import { RIDERS_GEO_KEY, orderChannel } from '../riders/riders.service.js';

export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371;
const AVERAGE_SPEED_KMH = 20;
const PREP_SECONDS = 15 * 60;
const WAIT_FOR_RIDER_SECONDS = 5 * 60;

export function haversineKm(a: LatLng, b: LatLng): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLng / 2);
  const h = s1 * s1 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * s2 * s2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function travelSeconds(a: LatLng, b: LatLng): number {
  return (haversineKm(a, b) / AVERAGE_SPEED_KMH) * 3600;
}

export interface EtaParams {
  status: OrderStatus;
  restaurantLocation: LatLng;
  drop: LatLng;
  riderId: string | null;
  riderLocation: LatLng | null;
  acceptedAt?: Date | null;
  now?: Date;
}

export function computeEtaSeconds(params: EtaParams): number | null {
  const now = params.now ?? new Date();

  switch (params.status) {
    case 'PLACED':
    case 'CANCELLED':
      return null;
    case 'DELIVERED':
      return 0;
    case 'ACCEPTED': {
      const elapsedSec = params.acceptedAt
        ? Math.max(0, (now.getTime() - params.acceptedAt.getTime()) / 1000)
        : 0;
      const remainingPrepSec = Math.max(0, PREP_SECONDS - elapsedSec);
      return Math.round(remainingPrepSec + travelSeconds(params.restaurantLocation, params.drop));
    }
    case 'READY': {
      if (!params.riderId) {
        return Math.round(travelSeconds(params.restaurantLocation, params.drop) + WAIT_FOR_RIDER_SECONDS);
      }
      if (params.riderLocation) {
        return Math.round(
          travelSeconds(params.riderLocation, params.restaurantLocation) +
            travelSeconds(params.restaurantLocation, params.drop),
        );
      }
      return Math.round(travelSeconds(params.restaurantLocation, params.drop) + WAIT_FOR_RIDER_SECONDS);
    }
    case 'PICKED_UP': {
      if (params.riderLocation) {
        return Math.round(travelSeconds(params.riderLocation, params.drop));
      }
      return Math.round(travelSeconds(params.restaurantLocation, params.drop));
    }
  }
}

export async function getRiderLocationFromRedis(riderId: string): Promise<LatLng | null> {
  const pos = await getRedis().geopos(RIDERS_GEO_KEY, riderId);
  const entry = pos[0];
  if (!entry) {
    return null;
  }
  const [lngStr, latStr] = entry;
  const lat = Number(latStr);
  const lng = Number(lngStr);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }
  return { lat, lng };
}

export async function publishOrderStatusEvent(
  orderId: string,
  status: OrderStatus,
  riderId: string | null,
): Promise<void> {
  try {
    const payload = JSON.stringify({
      type: 'status',
      status,
      rider_id: riderId,
    });
    await getRedis().publish(orderChannel(orderId), payload);
  } catch (err) {
    logger.error({ err, orderId, status }, 'Failed to publish order status event');
  }
}

export interface TrackingContext {
  order: OrderDoc;
  restaurantLocation: LatLng;
}

export async function getTrackingContext(
  orderId: string,
  auth: AuthContext,
): Promise<TrackingContext> {
  const order = await Order.findById(orderId).exec();
  if (!order) {
    throw new AppError(404, 'NOT_FOUND', 'Order not found');
  }

  const isAllowed =
    auth.role === 'admin' ||
    (auth.role === 'customer' && order.customerId.toString() === auth.userId) ||
    (auth.role === 'restaurant' && order.restaurantId.toString() === auth.userId) ||
    (auth.role === 'rider' && Boolean(order.riderId && order.riderId.toString() === auth.userId));

  if (!isAllowed) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to track this order');
  }

  const restaurant = await User.findById(order.restaurantId).select({ location: 1 }).lean().exec();
  const restaurantLocation: LatLng = restaurant?.location
    ? { lat: restaurant.location.lat, lng: restaurant.location.lng }
    : { lat: order.drop.lat, lng: order.drop.lng };

  return { order: order as OrderDoc, restaurantLocation };
}

export interface TrackingSnapshot {
  status: OrderStatus;
  rider_location: LatLng | null;
  eta_seconds: number | null;
}

export async function buildTrackingSnapshot(
  order: OrderDoc,
  restaurantLocation: LatLng,
  now: Date = new Date(),
): Promise<TrackingSnapshot> {
  const riderId = order.riderId ? order.riderId.toString() : null;
  const riderLocation = riderId ? await getRiderLocationFromRedis(riderId) : null;
  const etaSeconds = computeEtaSeconds({
    status: order.status,
    restaurantLocation,
    drop: { lat: order.drop.lat, lng: order.drop.lng },
    riderId,
    riderLocation,
    acceptedAt: order.acceptedAt,
    now,
  });

  return {
    status: order.status,
    rider_location: riderLocation,
    eta_seconds: etaSeconds,
  };
}
