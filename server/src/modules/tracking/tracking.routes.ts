import { Router } from 'express';
import { logger } from '../../config/logger.js';
import { createRedisClient } from '../../config/redis.js';
import { requireAuth } from '../../middleware/auth.js';
import { validate, type ValidatedData } from '../../middleware/validate.js';
import { orderParamsSchema } from '../orders/orders.schema.js';
import type { OrderStatus } from '../orders/orders.stateMachine.js';
import { orderChannel } from '../riders/riders.service.js';
import './tracking.schema.js';
import {
  buildTrackingSnapshot,
  computeEtaSeconds,
  getRiderLocationFromRedis,
  getTrackingContext,
} from './tracking.service.js';

const HEARTBEAT_INTERVAL_MS = 15_000;
const TERMINAL_STATUSES = new Set<OrderStatus>(['DELIVERED', 'CANCELLED']);

function writeSseEvent(res: { write: (chunk: string) => unknown }, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function createTrackingRouter(): Router {
  const router = Router();

  router.get(
    '/orders/:id/track',
    requireAuth,
    validate({ params: orderParamsSchema }),
    async (req, res) => {
      const validated = res.locals.validated as ValidatedData;
      const params = validated.params as { id: string };
      const orderId = params.id;

      // Authenticate, authorize, and load initial state before sending SSE headers.
      const { order, restaurantLocation } = await getTrackingContext(orderId, req.auth!);
      const drop = { lat: order.drop.lat, lng: order.drop.lng };
      const snapshot = await buildTrackingSnapshot(order, restaurantLocation);

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      writeSseEvent(res, 'snapshot', snapshot);

      if (TERMINAL_STATUSES.has(snapshot.status)) {
        res.end();
        return;
      }

      let currentStatus: OrderStatus = order.status;
      let currentRiderId: string | null = order.riderId ? order.riderId.toString() : null;
      let acceptedAt: Date | null = order.acceptedAt ?? null;
      let closed = false;

      const sub = createRedisClient();
      const channel = orderChannel(orderId);

      const heartbeat = setInterval(() => {
        if (!closed) {
          res.write(': heartbeat\n\n');
        }
      }, HEARTBEAT_INTERVAL_MS);
      heartbeat.unref();

      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        void sub
          .unsubscribe(channel)
          .catch(() => {})
          .finally(() => {
            void sub.quit().catch(() => {
              sub.disconnect();
            });
          });
      };

      req.on('close', cleanup);

      sub.on('message', (msgChannel, rawMessage) => {
        if (closed || msgChannel !== channel) return;
        void (async () => {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(rawMessage) as Record<string, unknown>;
          } catch {
            return;
          }

          if (parsed.type === 'status' && typeof parsed.status === 'string') {
            currentStatus = parsed.status as OrderStatus;
            currentRiderId =
              typeof parsed.rider_id === 'string'
                ? parsed.rider_id
                : parsed.rider_id === null
                  ? null
                  : currentRiderId;
            if (currentStatus === 'ACCEPTED' && !acceptedAt) {
              acceptedAt = new Date();
            }

            const riderLocation = currentRiderId
              ? await getRiderLocationFromRedis(currentRiderId)
              : null;
            const etaSeconds = computeEtaSeconds({
              status: currentStatus,
              restaurantLocation,
              drop,
              riderId: currentRiderId,
              riderLocation,
              acceptedAt,
            });

            if (closed) return;
            writeSseEvent(res, 'status', {
              status: currentStatus,
              rider_id: currentRiderId,
              eta_seconds: etaSeconds,
            });

            if (TERMINAL_STATUSES.has(currentStatus)) {
              cleanup();
              res.end();
            }
            return;
          }

          if (typeof parsed.lat === 'number' && typeof parsed.lng === 'number') {
            const riderLocation = { lat: parsed.lat, lng: parsed.lng };
            const etaSeconds = computeEtaSeconds({
              status: currentStatus,
              restaurantLocation,
              drop,
              riderId: currentRiderId,
              riderLocation,
              acceptedAt,
            });

            if (closed) return;
            writeSseEvent(res, 'location', {
              lat: parsed.lat,
              lng: parsed.lng,
              at: typeof parsed.at === 'string' ? parsed.at : new Date().toISOString(),
              eta_seconds: etaSeconds,
            });
          }
        })().catch((err) => {
          logger.error({ err, orderId }, 'Error handling tracking pub/sub message');
        });
      });

      try {
        await sub.connect();
        await sub.subscribe(channel);
      } catch (err) {
        logger.error({ err, orderId }, 'Failed to subscribe tracking SSE stream');
        cleanup();
        res.end();
      }
    },
  );

  return router;
}
