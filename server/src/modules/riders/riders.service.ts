import { getRedis } from '../../config/redis.js';
import type { RiderLocationInput, RiderLocationResponse } from './riders.schema.js';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_SEEN_KEY = 'riders:seen';
export const RIDER_ONLINE_WINDOW_MS = 60_000;

export function riderOrdersKey(riderId: string): string {
  return `rider:${riderId}:orders`;
}

export function orderChannel(orderId: string): string {
  return `order:${orderId}`;
}

export async function pingRiderLocation(
  riderId: string,
  location: RiderLocationInput,
  nowMs: number = Date.now(),
): Promise<RiderLocationResponse> {
  const redis = getRedis();

  // Write location & last-seen timestamp exclusively to Redis (never MongoDB).
  const writePipeline = redis.pipeline();
  writePipeline.geoadd(RIDERS_GEO_KEY, location.lng, location.lat, riderId);
  writePipeline.zadd(RIDERS_SEEN_KEY, nowMs, riderId);
  await writePipeline.exec();

  // Publish live location updates to any active order channels for this rider.
  const activeOrderIds = await redis.smembers(riderOrdersKey(riderId));
  if (activeOrderIds.length > 0) {
    const payload = JSON.stringify({
      type: 'location',
      lat: location.lat,
      lng: location.lng,
      at: new Date(nowMs).toISOString(),
    });
    const pubPipeline = redis.pipeline();
    for (const orderId of activeOrderIds) {
      pubPipeline.publish(orderChannel(orderId), payload);
    }
    await pubPipeline.exec();
  }

  return { ok: true };
}

export async function isRiderOnline(
  riderId: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const score = await getRedis().zscore(RIDERS_SEEN_KEY, riderId);
  if (score === null) {
    return false;
  }
  const seenAtMs = Number(score);
  if (!Number.isFinite(seenAtMs)) {
    return false;
  }
  return nowMs - seenAtMs <= RIDER_ONLINE_WINDOW_MS;
}

export async function sweepStaleRiders(nowMs: number = Date.now()): Promise<number> {
  const redis = getRedis();
  const cutoffMs = nowMs - RIDER_ONLINE_WINDOW_MS;
  const staleRiderIds = await redis.zrangebyscore(RIDERS_SEEN_KEY, '-inf', `(${cutoffMs}`);
  if (staleRiderIds.length === 0) {
    return 0;
  }
  return redis.zrem(RIDERS_GEO_KEY, ...staleRiderIds);
}
